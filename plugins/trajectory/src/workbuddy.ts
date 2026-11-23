import type { JsonValue, TraceSource } from '@tracemetis/core';
import { discoverWorkBuddy } from './discover.js';
import { contentText, object, string, toolArguments, type JsonObject } from './json.js';
import { jsonlSource, recordSourceDirectory, type Decode, type Observation } from './jsonl.js';
import { sourcePlugin } from './plugin.js';
import {
  providerData,
  workbuddyBookkeeping,
  workbuddyQuery,
  workbuddyTime,
} from './workbuddy-log.js';

const texts = (value: JsonValue | undefined, key: string) =>
  Array.isArray(value)
    ? value
        .map((item: JsonValue) => (object(item) ? string(item[key]) : string(item)))
        .filter(Boolean)
        .join(' / ') || undefined
    : undefined;

/** WorkBuddy tool inputs name their target with keys the generic labels do not read. */
function label(name: string, input: JsonObject): string | undefined {
  const s = (key: string) => string(input[key]);
  switch (name) {
    case 'Grep':
    case 'Glob':
      return [s('pattern'), s('path') && 'in ' + s('path')].filter(Boolean).join(' ') || undefined;
    case 'WebSearch':
      return s('query');
    case 'WebFetch':
      return s('url');
    case 'Skill':
      return s('skill');
    case 'DeferExecuteTool':
      return s('toolName');
    case 'ToolSearch':
      return texts(input.tool_names, 'name') ?? texts(input.queries, 'query');
    case 'Task':
    case 'Agent': {
      const kind = s('subagent_type') ?? s('agent_type');
      const desc = s('description');
      return [kind && `[${kind}]`, desc].filter(Boolean).join(' ') || undefined;
    }
    case 'TaskCreate':
      return s('subject');
    case 'TaskUpdate':
      return [s('taskId'), s('status')].filter(Boolean).join(' ') || undefined;
    case 'AskUserQuestion':
      return texts(input.questions, 'question');
    case 'show_widget':
      return s('title');
    default:
      return undefined;
  }
}

/** Failures are reported by the tool in `providerData.toolResult`; shells add an exit code. */
function failed(row: JsonObject): boolean | undefined {
  const result = providerData(row).toolResult;
  if (object(result)) {
    if (string(result.error)) return true;
    if (object(result.rawResponse) && typeof result.rawResponse.exitCode === 'number')
      return result.rawResponse.exitCode !== 0;
  }
  return typeof row.status === 'string' ? row.status !== 'completed' : undefined;
}

const decode: Decode = (row, state, { offset }) => {
  if (row.type === 'user' || row.type === 'assistant')
    throw new Error('Expected a WorkBuddy session log, found a Claude Code record');
  if (row.type === 'session_meta' || row.type === 'response_item' || row.type === 'thread.started')
    throw new Error('Expected a WorkBuddy session log, found a Codex record');
  recordSourceDirectory(state, row.cwd);
  const session = string(row.sessionId);
  if (session && session !== state.session) {
    state.session = session;
    delete state.turn;
  }
  if (row.type === 'session-meta' || workbuddyBookkeeping.has(row.type)) return [];
  const native = string(row.id);
  const call = string(row.callId);
  const base = native
    ? String(row.type) +
      ':' +
      encodeURIComponent(native) +
      (call ? '/' + encodeURIComponent(call) : '')
    : 'byte:' + offset;
  const timestamp = workbuddyTime(row.timestamp);
  const event = { key: base, ...(timestamp ? { timestamp } : {}) };
  const request = string(providerData(row).conversationRequestId);
  if (request) state.turn = request;

  switch (row.type) {
    case 'message': {
      if (row.role !== 'user' && row.role !== 'assistant')
        throw new Error('Expected a user or assistant message');
      const content = row.content;
      if (typeof content !== 'string' && !Array.isArray(content))
        throw new Error('Invalid message content');
      const blocks: readonly JsonValue[] =
        typeof content === 'string' ? [{ type: 'input_text', text: content }] : content;
      const user = row.role === 'user';
      const events: Observation[] = [];
      for (const [index, block] of blocks.entries()) {
        if (!object(block)) throw new Error('Invalid WorkBuddy content block');
        const key = base + '/' + index;
        if (typeof block.text !== 'string') {
          events.push({ ...event, key, kind: 'unknown', payload: block });
          continue;
        }
        if (!block.text.trim()) continue;
        if (!user) {
          events.push({ ...event, key, kind: 'assistant-message', text: block.text });
          continue;
        }
        const query = workbuddyQuery(row, block.text);
        if (query && !request) state.turn = base;
        events.push({
          ...event,
          key,
          kind: query ? 'user-message' : 'unknown',
          text: query ?? block.text,
        });
      }
      return events;
    }
    case 'reasoning': {
      const text = contentText(row.content) || contentText(row.rawContent);
      return [{ ...event, kind: 'reasoning', ...(text ? { text } : {}) }];
    }
    case 'function_call': {
      const name = string(row.name);
      if (!name || !call) throw new Error('Invalid tool call');
      const input = toolArguments(row.arguments);
      const text = object(input) ? label(name, input) : undefined;
      return [
        {
          ...event,
          kind: 'tool-call',
          toolCallId: call,
          payload: { name, input, ...(text ? { label: text } : {}) },
        },
      ];
    }
    case 'function_call_result': {
      if (!call) throw new Error('Invalid tool result');
      const name = string(row.name);
      const output = row.output ?? null;
      const text = object(output) ? string(output.text) : contentText(output);
      const isError = failed(row);
      return [
        {
          ...event,
          kind: 'tool-result',
          toolCallId: call,
          ...(text !== undefined ? { text } : {}),
          payload: {
            ...(name ? { name } : {}),
            output,
            ...(isError !== undefined ? { isError } : {}),
          },
        },
      ];
    }
    default:
      return state.session ? [{ ...event, kind: 'unknown', payload: row }] : [];
  }
};

export const workbuddySource: TraceSource = {
  ...jsonlSource('workbuddy', decode),
  discover: discoverWorkBuddy,
};
export default sourcePlugin('source.workbuddy', 'Read WorkBuddy session JSONL', workbuddySource);
