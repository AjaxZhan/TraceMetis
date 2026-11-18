import { cursorQuery } from './cursor-log.js';
import { object, string, type JsonObject } from './json.js';

/**
 * WorkBuddy runs CodeBuddy Code and keeps each conversation in
 * `~/.workbuddy/projects/<project>/<session>.jsonl`, with subagents in
 * `<session>/subagents/agent-<id>.jsonl`. Records are Responses-style items with millisecond
 * timestamps; `providerData.conversationRequestId` names the user turn a record belongs to.
 */
export const workbuddyRecords: ReadonlySet<unknown> = new Set([
  'session-meta',
  'message',
  'function_call',
  'function_call_result',
  'reasoning',
]);

/** Records that only maintain the app's own state. */
export const workbuddyBookkeeping: ReadonlySet<unknown> = new Set([
  'file-history-snapshot',
  'ai-title',
  'summary',
  'turn-metrics',
]);

export function workbuddyTime(value: unknown): string | undefined {
  if (typeof value !== 'number') return string(value);
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

export const providerData = (row: JsonObject): JsonObject =>
  object(row.providerData) ? row.providerData : {};

const HARNESS = /^\s*<(?:system-reminder|task-notification|cb_summary)[\s>]/;

/**
 * What the person typed in one user text block. The harness wraps it in `<user_query>` after
 * its reminders, and sends compaction summaries, task notices and retries as user messages.
 */
export function workbuddyQuery(row: JsonObject, text: string): string | undefined {
  const data = providerData(row);
  if (data.isMeta === true || data.isSummary === true || data.isCompactInternal === true)
    return undefined;
  return cursorQuery(text) ?? (HARNESS.test(text) ? undefined : text.trim() || undefined);
}
