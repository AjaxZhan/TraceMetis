import type { JsonValue, TraceSource } from '@tracemetis/core';
import { discoverCodex } from './discover.js';
import { execCall } from './documents.js';
import { contentText, record, string, toolArguments, type JsonObject } from './json.js';
import { jsonlSource, recordSourceDirectory, type Decode, type Observation } from './jsonl.js';
import { sourcePlugin } from './plugin.js';
import { t, type MessageLanguage } from './locales.gen.js';

// Harness blocks such as <environment_context> surround the user's words, and can nest.
const AMBIENT = /<([A-Za-z_][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gu;
const REQUEST = '## My request:';
const HARNESS_MESSAGE = ['<', '# AGENTS.md instructions'];
const FAILED_OUTPUT = /^\s*(?:Script failed|Script error|Error)/u;

const head = (s: string, n: number) => Array.from(s).slice(0, n).join('');

function userText(text: string): string {
  for (let previous = ''; previous !== text;) {
    previous = text;
    text = text.replace(AMBIENT, '');
  }
  text = text.trim();
  const i = text.indexOf(REQUEST);
  return (i >= 0 ? text.slice(i + REQUEST.length) : text).trim();
}

const AGENT_TOOLS: Readonly<Record<string, string>> = {
  spawn_agent: 'SpawnAgent',
  wait_agent: 'WaitAgent',
  send_message: 'MsgAgent',
  followup_task: 'MsgAgent',
  interrupt_agent: 'StopAgent',
  list_agents: 'ListAgents',
  sleep: 'Wait',
  wait: 'Wait',
  js: 'ComputerUse',
};

function agentCall(
  name: string,
  args: JsonValue | undefined,
  language: MessageLanguage = 'en',
): string {
  const a = typeof args === 'string' && args.startsWith('{') ? record(toolArguments(args)) : {};
  const who = String(a.task_name || a.nickname || a.target || a.agent_role || '');
  const brief = head(
    String(a.message ?? a.prompt ?? a.instructions ?? a.task ?? '')
      .replace(/\s+/gu, ' ')
      .trim(),
    96,
  );
  const colon = language === 'zh' ? '：' : ': ';
  const seconds = (ms: JsonValue | undefined) => Math.floor(Number(ms || 0) / 1000);
  switch (name) {
    case 'spawn_agent':
      return (
        t('codex.agentCall.7', { who }, language).trim() + (brief ? `${colon}${brief}` : '')
      ).trim();
    case 'send_message':
    case 'followup_task':
      return (
        t('codex.agentCall.6', { who }, language).trim() + (brief ? `${colon}${brief}` : '')
      ).trim();
    case 'interrupt_agent':
      return t('codex.agentCall.5', { who }, language).trim();
    case 'wait_agent':
      return t('codex.agentCall.4', { timeout_ms: seconds(a.timeout_ms) }, language);
    case 'sleep':
    case 'wait':
      return t('codex.agentCall.3', { p: seconds(a.duration_ms || a.yield_time_ms) }, language);
    case 'list_agents':
      return t('codex.agentCall.2', {}, language);
    default:
      return string(a.title) || t('codex.agentCall.1', {}, language);
  }
}

function response(
  item: JsonObject,
  offset: number,
  root: string | undefined,
  language: MessageLanguage = 'en',
): Observation[] {
  const native = string(item.id);
  const key = native ? 'response:' + encodeURIComponent(native) : 'byte:' + offset;
  const call = string(item.call_id) ?? (item.type === 'local_shell_call' ? native : undefined);
  const callId = call ? { toolCallId: call } : {};
  switch (item.type) {
    case 'message': {
      if (item.role === 'assistant') {
        const text = contentText(item.content);
        return [
          {
            key,
            kind: 'assistant-message',
            ...(text !== undefined ? { text } : {}),
            payload: item.content ?? null,
          },
        ];
      }
      if (item.role !== 'user') return [];
      const raw = contentText(item.content);
      const text = userText(raw ?? '');
      const request = !!text && !HARNESS_MESSAGE.some((p) => text.startsWith(p));
      return [
        {
          key,
          kind: request ? 'user-message' : 'unknown',
          ...(request ? { text } : raw !== undefined ? { text: raw } : {}),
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
          ? toolArguments(item.arguments)
          : (item.input ?? item.action ?? null);
      const shown =
        item.type === 'custom_tool_call' && name === 'exec'
          ? execCall(typeof input === 'string' ? input : '', root, language)
          : item.type === 'function_call' && Object.hasOwn(AGENT_TOOLS, name)
            ? { tool: AGENT_TOOLS[name]!, label: agentCall(name, item.arguments, language) }
            : {};
      return [{ key, ...callId, kind: 'tool-call', payload: { name, input, ...shown } }];
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const text = contentText(item.output);
      const failed = FAILED_OUTPUT.test(text ?? '');
      return [
        {
          key,
          ...callId,
          kind: 'tool-result',
          ...(text !== undefined ? { text } : {}),
          payload: { output: item.output ?? null, ...(failed ? { isError: true } : {}) },
        },
      ];
    }
    case 'agent_message': {
      const body = contentText(item.content) ?? '';
      const at = body.indexOf('Payload:');
      const report = (at >= 0 ? body.slice(at + 'Payload:'.length) : body).trim();
      const who = (string(item.author) ?? '').split('/').at(-1)!;
      return [
        {
          key,
          kind: 'tool-call',
          payload: {
            name: 'AgentReport',
            input: { who, text: head(report, 12_000) },
            label: t('codex.label.1', { who, report: head(report, 240) }, language),
          },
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
      return response(record(row.payload), offset, state.sourceDirectory, state.language);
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
