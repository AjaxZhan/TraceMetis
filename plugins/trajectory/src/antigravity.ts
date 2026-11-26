import { fileURLToPath } from 'node:url';
import type { TraceSource } from '@tracemetis/core';
import {
  antigravityConversation,
  antigravityNotice,
  antigravityOutput,
  antigravityRequest,
  antigravitySteps,
  exitedNonzero,
  isBackgroundTask,
  type AntigravityConversation,
} from './antigravity-log.js';
import { discoverAntigravity } from './discover.js';
import { relativeTo } from './documents.js';
import { object, string, type JsonObject } from './json.js';
import {
  jsonlSource,
  recordSourceDirectory,
  type Decode,
  type Observation,
  type ReadState,
} from './jsonl.js';
import { t } from './locales.gen.js';
import { sourcePlugin } from './plugin.js';

const head = (text: string, n: number) => Array.from(text).slice(0, n).join('');

const texts = (value: unknown, key: string) =>
  Array.isArray(value)
    ? value
        .filter(object)
        .map((item) => string(item[key]))
        .filter(Boolean)
        .join(' / ') || undefined
    : undefined;

/** Antigravity tool inputs name their targets with keys the generic labels do not read. */
function label(name: string, input: JsonObject, root: string | undefined): string | undefined {
  const s = (key: string) => string(input[key]);
  switch (name) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
      return s('Path') && relativeTo(s('Path')!, root);
    case 'run_command':
      return s('toolSummary') ?? s('CommandLine');
    case 'search_web':
      return s('query');
    case 'call_mcp_tool':
      return [s('ServerName'), s('ToolName')].filter(Boolean).join(' ') || undefined;
    case 'invoke_subagent': {
      const kind = s('TypeName');
      return [kind && `[${kind}]`, s('Role')].filter(Boolean).join(' ') || undefined;
    }
    case 'send_message': {
      const message = s('Message');
      return (
        [s('Recipient') && '→ ' + s('Recipient'), message && head(message, 140)]
          .filter(Boolean)
          .join(': ') || undefined
      );
    }
    case 'update_focus':
      return s('focus');
    case 'update_steps':
      return texts(input.steps, 'title');
    case 'manage_task':
    case 'manage_subagents':
      return [s('Action'), s('TaskId')].filter(Boolean).join(' ') || undefined;
    case 'ask_question':
      return texts(input.questions, 'question');
    case 'webview_browser':
      return s('intention');
    case 'search_marketplace':
      return Array.isArray(input.queries) ? input.queries.filter(string).join(' / ') : undefined;
    default:
      return undefined;
  }
}

/**
 * What the decoder keeps between reads: the last step number, how often the numbering started
 * again because the conversation was rewound, and the conversation whose messages instruct
 * this one, when another agent started it.
 */
interface Progress {
  readonly step: number;
  readonly rewinds: number;
  readonly parent?: string;
}

function progress(state: ReadState): Progress {
  const kept = state.custom;
  if (!kept) return { step: -1, rewinds: 0 };
  const whole = (value: unknown, least: number) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= least;
  if (
    !whole(kept.step, -1) ||
    !whole(kept.rewinds, 0) ||
    (kept.parent !== undefined && !string(kept.parent))
  )
    throw new Error('Invalid Antigravity read state');
  return {
    step: kept.step as number,
    rewinds: kept.rewinds as number,
    ...(string(kept.parent) ? { parent: kept.parent as string } : {}),
  };
}

function decoder(conversation: AntigravityConversation): Decode {
  return (row, state) => {
    const index = row.step_index;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)
      throw new Error('Expected an Antigravity transcript step');
    state.session = conversation.session;
    recordSourceDirectory(state, conversation.directory);
    const was = progress(state);
    // Rewinding writes the steps from the one it went back to again, below the old ones.
    const rewinds = index <= was.step ? was.rewinds + 1 : was.rewinds;
    let parent = was.parent;
    const step = (n: number) => (rewinds ? `rewind:${rewinds}/` : '') + 'step:' + n;
    const key = step(index);
    const timestamp = string(row.created_at);
    const at = timestamp ? { timestamp } : {};
    const content = typeof row.content === 'string' ? row.content : '';
    const media = row.media !== undefined ? { media: row.media } : {};
    const events: Observation[] = [];
    switch (antigravitySteps.has(row.type) ? row.type : undefined) {
      case 'USER_INPUT': {
        const { request, context } = antigravityRequest(content);
        if (request) {
          state.turn = key;
          const payload = row.media !== undefined ? { payload: media } : {};
          events.push({ ...at, key, kind: 'user-message', text: request, ...payload });
        }
        if (context) events.push({ ...at, key: key + '/context', kind: 'unknown', text: context });
        break;
      }
      case 'PLANNER_RESPONSE': {
        const thinking = string(row.thinking);
        if (thinking?.trim())
          events.push({ ...at, key: key + '/thinking', kind: 'reasoning', text: thinking });
        if (content.trim())
          events.push({ ...at, key: key + '/text', kind: 'assistant-message', text: content });
        const calls = row.tool_calls ?? [];
        if (!Array.isArray(calls)) throw new Error('Invalid tool calls');
        for (const [k, call] of calls.entries()) {
          const name = object(call) ? string(call.name) : undefined;
          if (!name || !object(call)) throw new Error('Invalid tool call');
          const input = call.args ?? null;
          const text = object(input) ? label(name, input, state.sourceDirectory) : undefined;
          events.push({
            ...at,
            key: `${key}/call:${k}`,
            kind: 'tool-call',
            // Call k of step p returns in step p + 1 + k; both carry that step as call ID.
            toolCallId: step(index + 1 + k),
            payload: {
              name,
              input,
              ...(name === 'update_steps' ? { tool: 'Plan' } : {}),
              ...(text ? { label: text } : {}),
            },
          });
        }
        break;
      }
      case 'GENERIC': {
        const output = antigravityOutput(content);
        // A tool sent to the background returns its output later, in a system step.
        if (row.status === 'RUNNING' && isBackgroundTask(output)) {
          events.push({ ...at, key, kind: 'unknown', text: output });
          break;
        }
        const error = string(row.error);
        const isError = row.status === 'ERROR' || !!error || exitedNonzero(output);
        events.push({
          ...at,
          key,
          kind: 'tool-result',
          toolCallId: key,
          text: output,
          payload: { ...(error ? { error } : {}), ...media, isError },
        });
        break;
      }
      case 'SYSTEM_MESSAGE': {
        const notice = antigravityNotice(content);
        if (notice.kind === 'task') {
          const isError = !notice.finished || exitedNonzero(notice.text);
          events.push({
            ...at,
            key,
            kind: 'tool-result',
            toolCallId: step(notice.step),
            text: notice.text,
            payload: { isError },
          });
        } else if (
          notice.kind === 'message' &&
          (notice.sender === parent || (!parent && !state.turn))
        ) {
          // The agent that started this conversation instructs it as a person would.
          parent = notice.sender;
          state.turn = key;
          events.push({
            ...at,
            key,
            kind: 'user-message',
            text: notice.text,
            payload: { sender: notice.sender },
          });
        } else if (notice.kind === 'message') {
          events.push({
            ...at,
            key,
            kind: 'tool-call',
            payload: {
              name: 'AgentReport',
              input: { who: notice.sender, text: head(notice.text, 12_000) },
              label: t(
                'antigravity.label.1',
                { who: notice.sender, p: head(notice.text, 240) },
                state.language,
              ),
            },
          });
        } else events.push({ ...at, key, kind: 'unknown', text: notice.text });
        break;
      }
      case 'CHECKPOINT':
        events.push({ ...at, key, kind: 'unknown', text: content });
        break;
      case 'ERROR_MESSAGE': {
        const error = string(row.error);
        events.push({
          ...at,
          key,
          kind: 'unknown',
          text: content || error || '',
          ...(error ? { payload: { error } } : {}),
        });
        break;
      }
      default:
        events.push({ ...at, key, kind: 'unknown', payload: row });
    }
    state.custom = { step: index, rewinds, ...(parent ? { parent } : {}) };
    return events;
  };
}

export const antigravitySource: TraceSource = {
  async *read(source, context, cursor) {
    const path = source.uri.startsWith('file:') ? fileURLToPath(source.uri) : source.uri;
    const conversation = await antigravityConversation(path);
    yield* jsonlSource('antigravity', decoder(conversation)).read(source, context, cursor);
  },
  discover: discoverAntigravity,
};
export default sourcePlugin(
  'source.antigravity',
  'Read Antigravity conversation transcripts',
  antigravitySource,
);
