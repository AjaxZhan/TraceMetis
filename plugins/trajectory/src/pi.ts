import type { JsonValue, TraceSource } from '@tracemetis/core';
import { discoverPi } from './discover.js';
import { relativeTo } from './documents.js';
import { contentText, object, string, type JsonObject } from './json.js';
import { jsonlSource, recordSourceDirectory, type Decode, type Observation } from './jsonl.js';
import { sourcePlugin } from './plugin.js';

/** Entries that only keep Pi's own state and never reach the model. */
const bookkeeping: ReadonlySet<unknown> = new Set([
  'model_change',
  'thinking_level_change',
  'usage',
  'custom',
  'label',
  'session_info',
  'context_edit',
]);

/** Pi's tools name their target with keys the generic labels do not read. */
function label(name: string, input: JsonObject, root: string | undefined): string | undefined {
  const s = (key: string) => string(input[key]);
  const path = s('path') && relativeTo(s('path')!, root);
  switch (name) {
    case 'read':
    case 'write':
    case 'edit':
    case 'ls':
      return path;
    case 'grep':
    case 'find':
      return [s('pattern'), path && 'in ' + path].filter(Boolean).join(' ') || undefined;
    default:
      return undefined;
  }
}

/** Content blocks without the bytes of the images in them. */
const withoutImages = (content: JsonValue | undefined): JsonValue =>
  Array.isArray(content)
    ? content.map((block) =>
        object(block) && block.type === 'image'
          ? { type: 'image', ...(string(block.mimeType) ? { mimeType: block.mimeType } : {}) }
          : block,
      )
    : (content ?? null);

const blocksOf = (content: JsonValue | undefined): readonly JsonValue[] => {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  throw new Error('Invalid message content');
};

const decode: Decode = (row, state, { offset }) => {
  if (row.type === 'session') {
    const session = string(row.id);
    if (!session) throw new Error('Invalid Pi session header');
    if (session !== state.session) {
      state.session = session;
      delete state.turn;
    }
    recordSourceDirectory(state, row.cwd);
    return [];
  }
  if (!state.session) throw new Error('Expected a Pi session log, found no session header');
  if (bookkeeping.has(row.type)) return [];
  const id = string(row.id);
  const base = id ? String(row.type) + ':' + encodeURIComponent(id) : 'byte:' + offset;
  const event = { key: base };

  switch (row.type) {
    case 'message': {
      const message = object(row.message) ? row.message : undefined;
      if (!message) throw new Error('Invalid Pi message entry');
      switch (message.role) {
        case 'system':
          return [];
        case 'user': {
          const events: Observation[] = [];
          for (const [index, block] of blocksOf(message.content).entries()) {
            const key = base + '/' + index;
            if (object(block) && typeof block.text === 'string') {
              if (!block.text.trim()) continue;
              if (!events.some((e) => e.kind === 'user-message')) state.turn = base;
              events.push({ ...event, key, kind: 'user-message', text: block.text });
            } else events.push({ ...event, key, kind: 'unknown', payload: withoutImages([block]) });
          }
          return events;
        }
        case 'assistant': {
          const events: Observation[] = [];
          for (const [index, block] of blocksOf(message.content).entries()) {
            if (!object(block)) throw new Error('Invalid Pi content block');
            const key = base + '/' + index;
            if (block.type === 'text' && typeof block.text === 'string') {
              if (block.text.trim())
                events.push({ ...event, key, kind: 'assistant-message', text: block.text });
            } else if (block.type === 'thinking') {
              const text = string(block.thinking);
              events.push({ ...event, key, kind: 'reasoning', ...(text ? { text } : {}) });
            } else if (block.type === 'toolCall') {
              const name = string(block.name),
                call = string(block.id);
              if (!name || !call) throw new Error('Invalid tool call');
              const input = block.arguments ?? null;
              const text = object(input) ? label(name, input, state.sourceDirectory) : undefined;
              events.push({
                ...event,
                key,
                kind: 'tool-call',
                toolCallId: call,
                payload: { name, input, ...(text ? { label: text } : {}) },
              });
            } else events.push({ ...event, key, kind: 'unknown', payload: block });
          }
          const failure = string(message.errorMessage);
          if (failure && (message.stopReason === 'error' || message.stopReason === 'aborted'))
            events.push({ ...event, key: base + '/error', kind: 'unknown', text: failure });
          return events;
        }
        case 'toolResult': {
          const call = string(message.toolCallId);
          if (!call) throw new Error('Invalid tool result');
          const name = string(message.toolName);
          const text = contentText(message.content);
          return [
            {
              ...event,
              kind: 'tool-result',
              toolCallId: call,
              ...(text !== undefined ? { text } : {}),
              payload: {
                ...(name ? { name } : {}),
                output: withoutImages(message.content),
                isError: message.isError === true,
              },
            },
          ];
        }
        // A command the person ran with `!`, outside the model's turn.
        case 'bashExecution': {
          const command = string(message.command) ?? '';
          const exit = message.exitCode;
          return [
            {
              ...event,
              key: base + '/call',
              kind: 'tool-call',
              toolCallId: base,
              payload: { name: 'bash', input: { command }, label: command },
            },
            {
              ...event,
              key: base + '/result',
              kind: 'tool-result',
              toolCallId: base,
              text: typeof message.output === 'string' ? message.output : '',
              payload: {
                name: 'bash',
                output: message.output ?? null,
                isError: message.cancelled === true || (typeof exit === 'number' && exit !== 0),
              },
            },
          ];
        }
        default: {
          const text = contentText(message.content) ?? string(message.summary);
          return [{ ...event, kind: 'unknown', ...(text ? { text } : {}), payload: message }];
        }
      }
    }
    case 'compaction':
    case 'branch_summary': {
      const text = string(row.summary);
      return [{ ...event, kind: 'unknown', ...(text ? { text } : {}), payload: row }];
    }
    case 'custom_message': {
      const text = contentText(row.content);
      return [{ ...event, kind: 'unknown', ...(text ? { text } : {}), payload: row }];
    }
    default:
      return [{ ...event, kind: 'unknown', payload: row }];
  }
};

export const piSource: TraceSource = {
  ...jsonlSource('pi', decode),
  discover: discoverPi,
};
export default sourcePlugin('source.pi', 'Read Pi session JSONL', piSource);
