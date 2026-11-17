import { fileURLToPath } from 'node:url';
import type { JsonValue, TraceSource } from '@tracemetis/core';
import {
  cursorOrigin,
  cursorQuery,
  cursorTimestamp,
  sideChatStart,
  type CursorOrigin,
} from './cursor-log.js';
import { discoverCursor } from './discover.js';
import { object, string, type JsonObject } from './json.js';
import { jsonlSource, recordSourceDirectory, type Decode, type Observation } from './jsonl.js';
import { sourcePlugin } from './plugin.js';

const clip = (text: string) => (text.length > 160 ? text.slice(0, 159) + '…' : text);

/** Cursor tool inputs name their target with keys the generic labels do not read. */
function label(name: string, input: JsonObject): string | undefined {
  const s = (key: string) => string(input[key]);
  switch (name) {
    case 'Shell':
      return s('description') ?? s('command');
    case 'Read':
    case 'Write':
    case 'StrReplace':
    case 'Delete':
      return s('path');
    case 'EditNotebook':
      return s('target_notebook');
    case 'Grep':
      return [s('pattern'), s('path') && 'in ' + s('path')].filter(Boolean).join(' ') || undefined;
    case 'Glob':
      return (
        [s('glob_pattern'), s('target_directory') && 'in ' + s('target_directory')]
          .filter(Boolean)
          .join(' ') || undefined
      );
    case 'CallDynamicTool': {
      const details = object(input.mcpDetails) ? string(input.mcpDetails.description) : undefined;
      const tool = [s('namespace'), s('toolName')].filter(Boolean).join(' ');
      return [tool, details].filter(Boolean).join(': ') || undefined;
    }
    case 'GetDynamicTools':
      return s('namespace') ?? s('pattern');
    case 'Task':
      return s('description');
    case 'WebSearch':
      return s('search_term');
    case 'WebFetch':
      return s('url');
    case 'SendToCall':
      return s('message') && clip(s('message')!);
    case 'AskQuestion':
      return Array.isArray(input.questions)
        ? input.questions
            .filter(object)
            .map((q) => string(q.prompt))
            .filter(Boolean)
            .join(' / ') || undefined
        : undefined;
    default:
      return undefined;
  }
}

function decoder(origin: CursorOrigin, start: number): Decode {
  return (row, state, { offset }) => {
    if (row.type !== undefined && row.type !== 'turn_ended')
      throw new Error(
        'Expected a Cursor agent transcript, found a ' + String(row.type) + ' record',
      );
    state.session = origin.session;
    recordSourceDirectory(state, origin.directory);
    // A side chat's copy of its parent's conversation belongs to the parent.
    if (offset < start || row.type === 'turn_ended') return [];
    if (row.role !== 'user' && row.role !== 'assistant')
      throw new Error('Expected a user or assistant message');
    if (!object(row.message)) throw new Error('Missing Cursor message');
    const content = row.message.content;
    if (typeof content !== 'string' && !Array.isArray(content))
      throw new Error('Invalid message content');
    const blocks: readonly JsonValue[] =
      typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const user = row.role === 'user';
    const base = 'byte:' + offset;
    const events: Observation[] = [];
    for (const [index, block] of blocks.entries()) {
      if (!object(block)) throw new Error('Invalid Cursor content block');
      const key = base + '/' + index;
      switch (block.type) {
        case 'text': {
          if (typeof block.text !== 'string') throw new Error('Invalid text block');
          if (!block.text.trim()) break;
          if (!user) {
            events.push({ key, kind: 'assistant-message', text: block.text });
            break;
          }
          // The harness also sends context, reminders and side-chat markers as user messages.
          const query = cursorQuery(block.text);
          const timestamp = cursorTimestamp(block.text);
          if (query) state.turn = base;
          events.push({
            key,
            kind: query ? 'user-message' : 'unknown',
            text: query ?? block.text,
            ...(timestamp ? { timestamp } : {}),
          });
          break;
        }
        case 'tool_use': {
          const name = string(block.name);
          if (!name) throw new Error('Invalid tool call');
          const input = block.input ?? null;
          const text = object(input) ? label(name, input) : undefined;
          events.push({
            key,
            kind: 'tool-call',
            payload: { name, input, ...(text ? { label: text } : {}) },
          });
          break;
        }
        default:
          events.push({ key, kind: 'unknown', payload: block });
      }
    }
    return events;
  };
}

export const cursorSource: TraceSource = {
  async *read(source, context, cursor) {
    const path = source.uri.startsWith('file:') ? fileURLToPath(source.uri) : source.uri;
    const origin = await cursorOrigin(path);
    const start = origin.parent ? await sideChatStart(path) : 0;
    yield* jsonlSource('cursor', decoder(origin, start)).read(source, context, cursor);
  },
  discover: discoverCursor,
};
export default sourcePlugin('source.cursor', 'Read Cursor agent transcripts', cursorSource);
