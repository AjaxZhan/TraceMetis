import type { JsonValue, TraceSource } from '@tracemetis/core';
import { discoverClaudeCode } from './discover.js';
import { contentText, object, string } from './json.js';
import { jsonlSource, recordSourceDirectory, type Decode, type Observation } from './jsonl.js';
import { sourcePlugin } from './plugin.js';
import { workbuddyRecords } from './workbuddy-log.js';

function internalText(text: unknown): boolean {
  return (
    typeof text === 'string' &&
    /^\s*<(?:local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args)|system-reminder)(?:\s|>)/.test(
      text,
    )
  );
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
  else if (
    user &&
    !row.isMeta &&
    blocks.some((b) => object(b) && b.type === 'text' && !internalText(b.text))
  )
    turns[agentKey] = base;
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
        // Claude also uses the user role for local command wrappers and internal messages.
        const internal = user && (row.isMeta === true || internalText(block.text));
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
      case 'tool_use':
      case 'server_tool_use': {
        if (!string(block.name) || !string(block.id)) throw new Error('Invalid tool call');
        events.push({
          ...event,
          kind: 'tool-call',
          toolCallId: String(block.id),
          payload: { name: block.name!, input: block.input ?? null },
        });
        break;
      }
      case 'tool_result': {
        if (!string(block.tool_use_id)) throw new Error('Invalid tool result');
        const text = contentText(block.content);
        events.push({
          ...event,
          kind: 'tool-result',
          toolCallId: String(block.tool_use_id),
          ...(text !== undefined ? { text } : {}),
          payload: {
            output: block.content ?? null,
            ...(typeof block.is_error === 'boolean' ? { isError: block.is_error } : {}),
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
