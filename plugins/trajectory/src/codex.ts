import type { JsonValue, TraceSource } from '@tracemetis/core';
import { discoverCodex } from './discover.js';
import { contentText, object, record, string, type JsonObject } from './json.js';
import { jsonlSource, recordSourceDirectory, type Decode, type Observation } from './jsonl.js';
import { sourcePlugin } from './plugin.js';

function argumentsOf(value: JsonValue | undefined): JsonValue {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return value;
  }
}

// Match an entire harness-supplied block. A real request can share a message with one.
function contextBlock(block: JsonValue): boolean {
  return (
    object(block) &&
    typeof block.text === 'string' &&
    /^\s*<(environment_context|permissions instructions|external_codex_apps_[\w-]+)(?:\s[^>]*)?>[\s\S]*<\/\1>\s*$/.test(
      block.text,
    )
  );
}

function response(item: JsonObject, offset: number): Observation[] {
  const native = string(item.id);
  const key = native ? 'response:' + encodeURIComponent(native) : 'byte:' + offset;
  const call = string(item.call_id) ?? (item.type === 'local_shell_call' ? native : undefined);
  const callId = call ? { toolCallId: call } : {};
  switch (item.type) {
    case 'message': {
      if (item.role !== 'user' && item.role !== 'assistant') return [];
      const blocks =
        item.role === 'user' && Array.isArray(item.content)
          ? item.content.filter((block: JsonValue) => !contextBlock(block))
          : item.content;
      const context =
        Array.isArray(blocks) &&
        !blocks.length &&
        Array.isArray(item.content) &&
        item.content.length > 0;
      const text = contentText(context ? item.content : blocks);
      return [
        {
          key,
          kind: context ? 'unknown' : item.role === 'user' ? 'user-message' : 'assistant-message',
          ...(text !== undefined ? { text } : {}),
          payload: item.content ?? null,
        },
      ];
    }
    case 'reasoning': {
      const text = contentText(item.summary) || contentText(item.content);
      return [{ key, kind: 'reasoning', ...(text ? { text } : {}) }];
    }
    case 'function_call':
    case 'custom_tool_call':
    case 'local_shell_call':
    case 'web_search_call': {
      const name = string(item.name) ?? String(item.type);
      const input =
        item.type === 'function_call'
          ? argumentsOf(item.arguments)
          : (item.input ?? item.action ?? null);
      return [{ key, ...callId, kind: 'tool-call', payload: { name, input } }];
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const text = contentText(item.output);
      return [
        {
          key,
          ...callId,
          kind: 'tool-result',
          ...(text !== undefined ? { text } : {}),
          payload: { output: item.output ?? null },
        },
      ];
    }
    case 'additional_tools':
      return [];
    default:
      return [{ key, kind: 'unknown', payload: item }];
  }
}

function execItem(
  type: JsonValue | undefined,
  item: JsonObject,
  offset: number,
  turn: string | undefined,
): Observation[] {
  const native = string(item.id);
  const key = native
    ? 'exec:' + encodeURIComponent(turn ?? '') + '/' + encodeURIComponent(native) + '/' + type
    : 'exec:byte:' + offset;
  const done = type === 'item.completed';
  switch (item.type) {
    case 'agent_message':
    case 'reasoning':
      return done
        ? [
            {
              key,
              kind: item.type === 'reasoning' ? 'reasoning' : 'assistant-message',
              ...(typeof item.text === 'string' ? { text: item.text } : {}),
            },
          ]
        : [];
    case 'command_execution':
    case 'mcp_tool_call':
    case 'file_change':
    case 'web_search':
    case 'collab_tool_call': {
      const call = native ? { toolCallId: native } : {};
      const name = string(item.tool) ?? String(item.type);
      if (!done)
        return [
          {
            key,
            ...call,
            kind: 'tool-call',
            payload: { name, input: item.command ?? item.arguments ?? item },
          },
        ];
      const output = item.aggregated_output ?? item.result ?? item;
      const statusKnown =
        item.status === 'failed' ||
        item.status === 'completed' ||
        typeof item.exit_code === 'number';
      return [
        {
          key,
          ...call,
          kind: 'tool-result',
          payload: {
            name,
            output,
            ...(statusKnown
              ? {
                  isError:
                    item.status === 'failed' ||
                    (typeof item.exit_code === 'number' && item.exit_code !== 0),
                }
              : {}),
          },
        },
      ];
    }
    default:
      return done ? [{ key, kind: 'unknown', payload: item }] : [];
  }
}

const decode: Decode = (row, state, { offset }) => {
  if (row.type === 'user' || row.type === 'assistant')
    throw new Error('Expected a Codex trace, found a Claude Code record');
  if (row.type === 'session_meta' || row.type === 'turn_context')
    recordSourceDirectory(state, record(row.payload).cwd);
  if (row.type === 'session_meta' || row.type === 'thread.started') {
    const id =
      row.type === 'session_meta'
        ? (string(record(row.payload).id) ?? string(record(row.payload).session_id))
        : string(row.thread_id);
    if (!id) throw new Error('Missing Codex session ID');
    if (id !== state.session) delete state.turn;
    state.session = id;
    return [];
  }
  if (!state.session) throw new Error('Expected a Codex session_meta or thread.started header');
  switch (row.type) {
    case 'event_msg':
    case 'turn_context': {
      const p = record(row.payload);
      if (row.type === 'turn_context' || p.type === 'task_started' || p.type === 'turn_started') {
        const id = string(p.turn_id);
        if (id) state.turn = id;
      }
      // Response items carry the canonical transcript. UI event mirrors would double count it.
      return [];
    }
    case 'response_item':
      return response(record(row.payload), offset);
    case 'turn.started':
      state.turn = string(row.turn_id) ?? 'byte:' + offset;
      return [];
    case 'item.started':
    case 'item.completed':
      return execItem(row.type, record(row.item), offset, state.turn);
    case 'turn.failed':
    case 'error':
      return [{ key: 'byte:' + offset, kind: 'unknown', payload: row }];
    default:
      return [];
  }
};

export const codexSource: TraceSource = {
  ...jsonlSource('codex', decode),
  discover: discoverCodex,
};
export default sourcePlugin('source.codex', 'Read Codex rollout and exec JSONL', codexSource);
