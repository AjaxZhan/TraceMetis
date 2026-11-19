import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DiscoveredTrace, DiscoveryRequest, OperationContext } from '@tracemetis/core';
import {
  cursorOrigin,
  cursorQuery,
  cursorTimestamp,
  messageTexts,
  sideChatStart,
} from './cursor-log.js';
import { contentText, object, record, string, type JsonObject } from './json.js';
import { workbuddyQuery, workbuddyRecords, workbuddyTime } from './workbuddy-log.js';

/** Metadata read from the first records of a trace file. */
export interface TraceHead {
  readonly sessionId?: string | undefined;
  readonly title?: string | undefined;
  readonly startedAt?: string | undefined;
  readonly directory?: string | undefined;
  readonly parentSession?: string | undefined;
}

const HEAD_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

/**
 * Complete JSON lines from the start of a file. The first line is read to its end, since Codex
 * stores long instructions there; later lines are read within a fixed byte budget.
 */
async function* headRows(path: string, signal: AbortSignal, start = 0): AsyncIterable<JsonObject> {
  const file = await open(path, 'r');
  try {
    let buffer = Buffer.alloc(0);
    let position = start;
    let firstLineEnd: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) return;
      position += bytesRead;
      buffer = Buffer.concat([buffer, chunk.subarray(0, bytesRead)]);
      let lf: number;
      while ((lf = buffer.indexOf(10)) >= 0) {
        const line = buffer.subarray(0, lf).toString('utf8').trim();
        buffer = buffer.subarray(lf + 1);
        firstLineEnd ??= position - buffer.length;
        if (!line) continue;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          return;
        }
        if (!object(value)) return;
        yield value;
      }
      if (buffer.length > MAX_LINE_BYTES) return;
      if (firstLineEnd !== undefined && position - firstLineEnd >= HEAD_BYTES) return;
    }
  } finally {
    await file.close();
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const clip = (text: string) => {
  const chars = Array.from(oneLine(text));
  return chars.length > 160 ? chars.slice(0, 159).join('') + '…' : chars.join('');
};

const claudeInternal =
  /^\s*<(?:local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args)|system-reminder)(?:\s|>)/;

/** Recognize a Claude Code transcript and read its session, project and first request. */
export async function claudeHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  let head: { -readonly [K in keyof TraceHead]: TraceHead[K] } | null = null;
  let rows = 0;
  for await (const row of headRows(path, signal)) {
    if (++rows > 400) break;
    if (row.type === 'session_meta' || row.type === 'response_item') return null;
    if (workbuddyRecords.has(row.type)) return null;
    const session = string(row.sessionId);
    if (!session) continue;
    head ??= { sessionId: session };
    head.directory ??= string(row.cwd);
    head.startedAt ??= string(row.timestamp);
    if (row.type !== 'user' || row.isMeta === true || row.isSidechain === true || head.title)
      continue;
    const message = object(row.message) ? row.message : {};
    const content = message.content;
    const texts =
      typeof content === 'string'
        ? [content]
        : Array.isArray(content)
          ? content.filter(object).flatMap((b) => (b.type === 'text' ? [string(b.text)] : []))
          : [];
    const text = texts.find((t): t is string => !!t && !claudeInternal.test(t));
    if (text) head.title = clip(text);
    if (head.title && head.directory && head.startedAt) break;
  }
  return head;
}

const codexContext =
  /^\s*(?:<([\w -]+)(?:\s[^>]*)?>[\s\S]*<\/\1>\s*$|# AGENTS\.md instructions|<environment_context>)/;

/** Recognize a Codex rollout or exec stream and read its session, project and first request. */
export async function codexHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  let head: { -readonly [K in keyof TraceHead]: TraceHead[K] } | null = null;
  let rows = 0;
  for await (const row of headRows(path, signal)) {
    if (++rows > 400) break;
    if (!head) {
      if (row.type === 'session_meta') {
        const meta = record(row.payload);
        const source = object(meta.source) ? meta.source : {};
        head = {
          sessionId: string(meta.id),
          directory: string(meta.cwd),
          startedAt: string(meta.timestamp) ?? string(row.timestamp),
          parentSession: object(source.subagent)
            ? (string(meta.parent_thread_id) ?? string(meta.forked_from_id) ?? 'unknown')
            : undefined,
        };
        continue;
      }
      if (row.type === 'thread.started' && string(row.thread_id)) {
        head = { sessionId: String(row.thread_id) };
        continue;
      }
      return null;
    }
    if (head.title) break;
    if (row.type === 'turn_context') head.directory ??= string(record(row.payload).cwd);
    const item = row.type === 'response_item' ? record(row.payload) : undefined;
    if (item?.type === 'message' && item.role === 'user' && Array.isArray(item.content)) {
      const text = contentText(
        item.content.filter((b) => !(object(b) && codexContext.test(String(b.text ?? '')))),
      );
      if (text && !codexContext.test(text)) head.title = clip(text);
    }
  }
  return head;
}

/** Recognize a Cursor agent transcript and read its session, workspace and first request. */
export async function cursorHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  const origin = await cursorOrigin(path);
  // A side chat is titled by its own first request, after the copy of its parent.
  const start = origin.parent ? await sideChatStart(path) : 0;
  let head: { -readonly [K in keyof TraceHead]: TraceHead[K] } | null = null;
  let rows = 0;
  for await (const row of headRows(path, signal, start)) {
    if (++rows > 400) break;
    if (row.type !== undefined && row.type !== 'turn_ended') return null;
    if (row.type === 'turn_ended') continue;
    if ((row.role !== 'user' && row.role !== 'assistant') || !object(row.message)) return null;
    head ??= {
      sessionId: origin.session,
      directory: origin.directory,
      parentSession: origin.parent,
    };
    if (row.role !== 'user') continue;
    for (const text of messageTexts(row)) {
      const query = cursorQuery(text);
      if (!query) continue;
      head.startedAt ??= cursorTimestamp(text);
      // A side chat quotes the selected text before asking about it.
      head.title = clip(query.replace(/```chat_selection\n[\s\S]*?\n```/g, '').trim() || query);
      break;
    }
    if (head.title) break;
  }
  return head;
}

/** Recognize a WorkBuddy session log and read its session, project and first request. */
export async function workbuddyHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  let head: { -readonly [K in keyof TraceHead]: TraceHead[K] } | null = null;
  let recognized = false;
  let aiTitle: string | undefined;
  let rows = 0;
  for await (const row of headRows(path, signal)) {
    if (++rows > 400) break;
    if (
      row.type === 'user' ||
      row.type === 'assistant' ||
      row.type === 'session_meta' ||
      row.type === 'response_item' ||
      row.type === 'thread.started'
    )
      return null;
    if (workbuddyRecords.has(row.type)) recognized = true;
    if (row.type === 'ai-title') aiTitle ??= string(row.aiTitle);
    const session = string(row.sessionId);
    if (session) head ??= { sessionId: session };
    if (!head) continue;
    head.directory ??= string(row.cwd);
    if (row.type !== 'message') continue;
    head.startedAt ??= workbuddyTime(row.timestamp);
    if (head.title || row.role !== 'user' || !Array.isArray(row.content)) continue;
    for (const block of row.content) {
      const query =
        object(block) && typeof block.text === 'string'
          ? workbuddyQuery(row, block.text)
          : undefined;
      if (query) {
        head.title = clip(query);
        break;
      }
    }
    if (head.title && head.directory && head.startedAt) break;
  }
  if (!recognized || !head) return null;
  if (!head.title && aiTitle) head.title = clip(aiTitle);
  return head;
}

async function* files(
  directory: string,
  depth: number,
  signal: AbortSignal,
): AsyncIterable<string> {
  signal.throwIfAborted();
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') return;
    throw error;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && depth > 0) yield* files(path, depth - 1, signal);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
  }
}

interface Layout {
  readonly defaults: () => readonly string[];
  readonly depth: number;
  readonly accept: (path: string) => boolean;
  readonly head: (path: string, signal: AbortSignal) => Promise<TraceHead | null>;
}

function discoverer(layout: Layout) {
  return async function* discover(
    request: DiscoveryRequest,
    context: OperationContext,
  ): AsyncIterable<DiscoveredTrace> {
    const roots = request.roots?.map((uri) => (uri.startsWith('file:') ? fileURLToPath(uri) : uri));
    for (const root of roots ?? layout.defaults()) {
      for await (const path of files(root, layout.depth, context.signal)) {
        if (!layout.accept(path)) continue;
        let info, head;
        try {
          info = await stat(path);
          head = await layout.head(path, context.signal);
        } catch (error) {
          if (context.signal.aborted) throw error;
          continue;
        }
        if (!head) continue;
        yield {
          source: { uri: pathToFileURL(path).href, locator: 'file' },
          ...(head.title ? { title: head.title } : {}),
          ...(head.startedAt ? { startedAt: head.startedAt } : {}),
          updatedAt: info.mtime.toISOString(),
          sizeBytes: info.size,
          ...(head.directory ? { directory: head.directory } : {}),
          ...(head.parentSession ? { parentSession: head.parentSession } : {}),
        };
      }
    }
  };
}

/** Directories a discovery without explicit roots reads, honoring each agent's home override. */
export const claudeCodeRoots = () => [
  join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'),
];
export const codexRoots = () => {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  return [join(home, 'sessions'), join(home, 'archived_sessions')];
};

/** `~/.claude/projects/<project>/<session>.jsonl`; child-agent logs belong to their session. */
export const discoverClaudeCode = discoverer({
  defaults: claudeCodeRoots,
  depth: 1,
  accept: (path) => !basename(path).startsWith('agent-'),
  head: claudeHead,
});

export const cursorRoots = () => [join(homedir(), '.cursor', 'projects')];

/** `~/.cursor/projects/<workspace>/agent-transcripts/<id>/<id>.jsonl` and its side chats. */
export const discoverCursor = discoverer({
  defaults: cursorRoots,
  depth: 4,
  accept: (path) => path.split(sep).includes('agent-transcripts'),
  head: cursorHead,
});

/** `~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl` and archived rollouts. */
export const discoverCodex = discoverer({
  defaults: codexRoots,
  depth: 3,
  accept: () => true,
  head: codexHead,
});

export const workbuddyRoots = () => [
  join(process.env.WORKBUDDY_CONFIG_DIR?.trim() || join(homedir(), '.workbuddy'), 'projects'),
];

/** `~/.workbuddy/projects/<project>/<session>.jsonl`; subagent logs stay in their session's folder. */
export const discoverWorkBuddy = discoverer({
  defaults: workbuddyRoots,
  depth: 1,
  accept: () => true,
  head: workbuddyHead,
});
