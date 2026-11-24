import type { JsonValue, TraceSource } from '@tracemetis/core';
import { discoverClaudeCode } from './discover.js';
import { relativeTo } from './documents.js';
import { contentText, object, string, type JsonObject } from './json.js';
import { jsonlSource, recordSourceDirectory, type Decode, type Observation } from './jsonl.js';
import { sourcePlugin } from './plugin.js';
import { parseTaskNotification } from './subagents.js';
import { workbuddyRecords } from './workbuddy-log.js';
import { t, type MessageLanguage } from './locales.gen.js';

/** What the person typed. Harness wrappers start with a tag; list content carries tool results. */
function userText(content: JsonValue): content is string {
  return typeof content === 'string' && !!content.trim() && !content.startsWith('<');
}

const head = (text: string, n: number) => Array.from(text).slice(0, n).join('');

/** The text of a tool call: the command, the file, the plan items or the start of the input. */
function callText(
  name: string,
  input: JsonObject,
  root: string | undefined,
  language: MessageLanguage = 'en',
): string {
  const s = (key: string) => string(input[key]);
  switch (name) {
    case 'Bash':
      return s('description') ?? s('command') ?? '';
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return relativeTo(s('file_path') ?? s('notebook_path') ?? '', root);
    case 'mcp__terminal__run_in_terminal':
      return s('command') ?? '';
    case 'mcp__terminal__read_terminal':
      return t('claudeCode.callText.1', {}, language);
    case 'TodoWrite':
    case 'mcp__ccd_turn__update_plan': {
      const items = input.items ?? input.todos;
      return Array.isArray(items)
        ? items.map((x) => (object(x) && string(x.content)) || '').join(' / ')
        : '';
    }
    case 'Agent':
    case 'Task': {
      const kind = s('subagent_type') ?? s('agent_type');
      const desc = s('description') ?? s('name');
      const prompt = s('prompt');
      if (kind && desc) return `[${kind}] ${desc}`;
      if (desc) return desc;
      if (kind && prompt) return `[${kind}] ${head(prompt, 140)}`;
      return head(prompt ?? JSON.stringify(input), 200);
    }
    case 'SendMessage': {
      const to = s('to') ?? s('recipient');
      const msg = s('summary') ?? s('message') ?? s('content');
      return (
        [to && '→ ' + to, msg && head(msg, 140)].filter(Boolean).join(': ') ||
        head(JSON.stringify(input), 200)
      );
    }
    default:
      return head(JSON.stringify(input), 200);
  }
}

function notificationObservation(
  key: string,
  agent: string,
  text: string,
  language: MessageLanguage = 'en',
): Observation | undefined {
  const note = parseTaskNotification(text);
  if (!note) return undefined;
  const who = note.taskId ?? 'subagent';
  const body = note.result ?? note.summary ?? '';
  const usage: JsonObject | undefined = note.usage
    ? {
        ...(note.usage.totalTokens !== undefined ? { totalTokens: note.usage.totalTokens } : {}),
        ...(note.usage.toolUses !== undefined ? { toolUses: note.usage.toolUses } : {}),
        ...(note.usage.durationMs !== undefined ? { durationMs: note.usage.durationMs } : {}),
      }
    : undefined;
  const input: JsonObject = {
    who,
    ...(note.toolUseId ? { toolUseId: note.toolUseId } : {}),
    ...(note.status ? { status: note.status } : {}),
    ...(note.summary ? { summary: note.summary } : {}),
    ...(usage ? { usage } : {}),
    text: head(body, 12_000),
  };
  return {
    key,
    agent,
    kind: 'tool-call',
    payload: {
      name: 'AgentReport',
      input,
      label: t(
        'claudeCode.label.1',
        {
          who,
          p: head(note.summary ? `${note.summary} — ${body}` : body, 240),
        },
        language,
      ),
    },
  };
}

const decode: Decode = (row, state, { offset, filename }) => {
  if (
    row.type === 'session_meta' ||
    row.type === 'response_item' ||
    row.type === 'thread.started'
  ) {
    throw new Error('Expected a Claude Code transcript, found a Codex record');
  }
  if (workbuddyRecords.has(row.type))
    throw new Error('Expected a Claude Code transcript, found a WorkBuddy record');
  recordSourceDirectory(state, row.cwd);
  const session = string(row.sessionId);
  if (session && session !== state.session) {
    state.session = session;
    delete state.claudeTurns;
    delete state.turn;
  }
  if (row.type === 'attachment' && object(row.attachment)) {
    const promptText = string(row.attachment.prompt);
    if (!promptText) return [];
    const native = string(row.uuid);
    const base = native ? 'uuid:' + encodeURIComponent(native) : 'byte:' + offset;
    const agent = string(row.agentId) ?? /^agent-(.+)\.jsonl$/.exec(filename)?.[1] ?? 'main';
    const note = notificationObservation(base + '/0', agent, promptText, state.language);
    return note ? [note] : [];
  }
  if (row.type !== 'user' && row.type !== 'assistant') return [];
  if (!object(row.message)) throw new Error('Missing Claude Code message');
  const content = row.message.content;
  if (typeof content !== 'string' && !Array.isArray(content))
    throw new Error('Invalid message content');
  const user = row.type === 'user';
  const blocks: readonly JsonValue[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  const agent = string(row.agentId) ?? /^agent-(.+)\.jsonl$/.exec(filename)?.[1] ?? 'main';
  const native = string(row.uuid);
  const base = native ? 'uuid:' + encodeURIComponent(native) : 'byte:' + offset;
  const turns = (state.claudeTurns ??= {});
  const agentKey = 'agent:' + agent;
  const prompt = string(row.turnId) ?? string(row.promptId);
  if (prompt) turns[agentKey] = prompt;
  else if (user && userText(content)) turns[agentKey] = base;
  const turn = turns[agentKey];
  if (turn) state.turn = turn;
  else delete state.turn;

  const events: Observation[] = [];
  for (const [index, block] of blocks.entries()) {
    if (!object(block)) throw new Error('Invalid Claude Code content block');
    const key = base + '/' + index;
    const event = { key, agent };
    switch (block.type) {
      case 'text': {
        if (typeof block.text !== 'string') throw new Error('Invalid text block');
        if (!block.text.trim()) break;
        const internal = user && !userText(content);
        if (internal) {
          const note = notificationObservation(key, agent, block.text, state.language);
          if (note) {
            events.push(note);
            break;
          }
        }
        events.push({
          ...event,
          kind: internal ? 'unknown' : user ? 'user-message' : 'assistant-message',
          text: block.text,
        });
        break;
      }
      case 'thinking':
      case 'redacted_thinking': {
        const text = string(block.thinking);
        events.push({ ...event, kind: 'reasoning', ...(text ? { text } : {}) });
        break;
      }
      case 'tool_use': {
        const name = string(block.name);
        if (!name || !string(block.id)) throw new Error('Invalid tool call');
        const input = block.input ?? null;
        events.push({
          ...event,
          kind: 'tool-call',
          toolCallId: String(block.id),
          payload: {
            name,
            input,
            label: callText(
              name,
              object(input) ? input : {},
              state.sourceDirectory,
              state.language,
            ),
          },
        });
        break;
      }
      case 'tool_result': {
        if (!string(block.tool_use_id)) throw new Error('Invalid tool result');
        const text = contentText(block.content);
        const toolRes = object(row.toolUseResult) ? row.toolUseResult : undefined;
        const agentId = toolRes ? string(toolRes.agentId) : undefined;
        const meta: JsonObject | undefined =
          toolRes &&
          (agentId ||
            typeof toolRes.isAsync === 'boolean' ||
            typeof toolRes.totalTokens === 'number' ||
            typeof toolRes.totalToolUseCount === 'number' ||
            typeof toolRes.totalDurationMs === 'number')
            ? {
                ...(agentId ? { agentId } : {}),
                ...(typeof toolRes.isAsync === 'boolean' ? { isAsync: toolRes.isAsync } : {}),
                ...(typeof toolRes.totalTokens === 'number'
                  ? { totalTokens: toolRes.totalTokens }
                  : {}),
                ...(typeof toolRes.totalToolUseCount === 'number'
                  ? { totalToolUseCount: toolRes.totalToolUseCount }
                  : {}),
                ...(typeof toolRes.totalDurationMs === 'number'
                  ? { totalDurationMs: toolRes.totalDurationMs }
                  : {}),
              }
            : undefined;
        events.push({
          ...event,
          kind: 'tool-result',
          toolCallId: String(block.tool_use_id),
          ...(text !== undefined ? { text } : {}),
          payload: {
            output: block.content ?? null,
            ...(typeof block.is_error === 'boolean' ? { isError: block.is_error } : {}),
            ...(meta ? { meta } : {}),
          },
        });
        break;
      }
      default:
        events.push({ ...event, kind: 'unknown', payload: block });
    }
  }
  return events;
};

export const claudeCodeSource: TraceSource = {
  ...jsonlSource('claude-code', decode),
  discover: discoverClaudeCode,
};
export default sourcePlugin(
  'source.claude-code',
  'Read Claude Code session JSONL',
  claudeCodeSource,
);
