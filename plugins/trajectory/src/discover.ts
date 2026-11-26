import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DiscoveredTrace, DiscoveryRequest, OperationContext } from '@tracemetis/core';
import {
  antigravityConversation,
  antigravityNotice,
  antigravityRequest,
  antigravityRoots,
  antigravitySteps,
  isAntigravityTranscript,
} from './antigravity-log.js';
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
  /** The name the agent or the user gave the session, else its first request. */
  readonly title?: string | undefined;
  /** The first request, when the title is a name. */
  readonly request?: string | undefined;
  readonly startedAt?: string | undefined;
  readonly directory?: string | undefined;
  readonly parentSession?: string | undefined;
}

type Head = { -readonly [K in keyof TraceHead]: TraceHead[K] };

/**
 * A name for a session log, for the files made from it: its file name without the extension.
 * Every Antigravity transcript has the same file name, so it is named after its conversation.
 */
export function traceName(path: string): string {
  return isAntigravityTranscript(path)
    ? basename(dirname(dirname(dirname(path))))
    : basename(path, extname(path));
}

const HEAD_BYTES = 256 * 1024;
const NAME_BYTES = 256 * 1024;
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

/** Titles the session by its name and keeps the first request beside it. */
function rename(head: Head, name: string | undefined) {
  const title = name && clip(name);
  if (!title) return;
  if (head.title && head.title !== title) head.request = head.title;
  head.title = title;
}

/**
 * Records holding `marker` within the first and last bytes of a file, in file order. Claude Code
 * and WorkBuddy append the names of a session while it runs and again at its end.
 */
async function markedRows(
  path: string,
  marker: string,
  signal: AbortSignal,
): Promise<JsonObject[]> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const spans: [start: number, length: number][] =
      size > 2 * NAME_BYTES
        ? [
            [0, NAME_BYTES],
            [size - NAME_BYTES, NAME_BYTES],
          ]
        : [[0, size]];
    const rows: JsonObject[] = [];
    for (const [start, length] of spans) {
      signal.throwIfAborted();
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, start);
      const text = buffer.subarray(0, bytesRead);
      let at = text.indexOf(marker);
      while (at >= 0) {
        const end = text.indexOf(10, at);
        const line = text.subarray(text.lastIndexOf(10, at) + 1, end < 0 ? undefined : end);
        try {
          const value: unknown = JSON.parse(line.toString('utf8'));
          if (object(value)) rows.push(value);
        } catch {
          // A line cut off by the window, or one still being written.
        }
        at = end < 0 ? -1 : text.indexOf(marker, end);
      }
    }
    return rows;
  } finally {
    await file.close();
  }
}

/** The title the user set with /rename, else the one the agent generated; the last of each. */
async function appendedName(path: string, signal: AbortSignal): Promise<string | undefined> {
  let custom: string | undefined, generated: string | undefined;
  for (const row of await markedRows(path, '-title"', signal)) {
    if (row.type === 'custom-title') custom = string(row.customTitle) ?? custom;
    else if (row.type === 'ai-title') generated = string(row.aiTitle) ?? generated;
  }
  return custom ?? generated;
}

const codexIndexes = new Map<string, { stamp: string; names: ReadonlyMap<string, string> }>();

/**
 * Codex names its threads in `<home>/session_index.jsonl`, beside the `sessions` and
 * `archived_sessions` folders; a later line renames the thread.
 */
async function codexName(path: string, thread: string): Promise<string | undefined> {
  let dir = dirname(path);
  while (basename(dir) !== 'sessions' && basename(dir) !== 'archived_sessions') {
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  const index = join(dirname(dir), 'session_index.jsonl');
  const info = await stat(index).catch(() => undefined);
  if (!info) return undefined;
  const stamp = `${info.mtimeMs}:${info.size}`;
  let cached = codexIndexes.get(index);
  if (cached?.stamp !== stamp) {
    const names = new Map<string, string>();
    for (const line of (await readFile(index, 'utf8')).split('\n')) {
      if (!line.trim()) continue;
      try {
        const row: unknown = JSON.parse(line);
        if (!object(row)) continue;
        const id = string(row.id),
          name = string(row.thread_name);
        if (id && name) names.set(id, name);
      } catch {
        // Codex may be appending this line right now.
      }
    }
    cached = { stamp, names };
    codexIndexes.set(index, cached);
  }
  return cached.names.get(thread);
}

/** Where apps keep their data below a home directory, per platform. */
const APP_DATA = [['Library', 'Application Support'], ['.config'], ['AppData', 'Roaming']];

/**
 * Global state databases of the Cursor apps below a home directory: `Cursor`, then other
 * instances with their own data directory, such as `Cursor-Second`. Every instance writes its
 * transcripts to the same `~/.cursor/projects`.
 */
async function cursorStates(home: string): Promise<string[]> {
  const states: string[] = [];
  for (const base of APP_DATA) {
    const directory = join(home, ...base);
    const names = await readdir(directory).catch(() => [] as string[]);
    const apps = names
      .filter((name) => /^Cursor(?:[- ].+)?$/u.test(name))
      .sort((a, b) => (a === 'Cursor' ? -1 : b === 'Cursor' ? 1 : a.localeCompare(b)));
    for (const app of apps) {
      const state = join(directory, app, 'User', 'globalStorage', 'state.vscdb');
      if (await stat(state).catch(() => undefined)) states.push(state);
    }
  }
  return states;
}

/**
 * Cursor names its chats in the app's state database, in the `composerData:<id>` rows of
 * `cursorDiskKV`, of the app instance the chat ran in. The app keeps it on the computer it runs
 * on, so the transcripts of a remote workspace have no name beside them.
 */
async function cursorName(path: string, chat: string): Promise<string | undefined> {
  const parts = path.split(sep);
  const at = parts.findLastIndex((part, i) => part === '.cursor' && parts[i + 1] === 'projects');
  if (at < 0) return undefined;
  return cursorAppName(chat, parts.slice(0, at).join(sep) || sep);
}

/**
 * The title a Cursor app below `home` keeps for a chat. A chat in a remote workspace keeps its
 * transcript on that host and its name in the app on this computer.
 */
export async function cursorChatTitle(chat: string, home = homedir()): Promise<string | undefined> {
  const name = await cursorAppName(chat, home);
  return name && clip(name);
}

async function cursorAppName(chat: string, home: string): Promise<string | undefined> {
  for (const database of await cursorStates(home)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(database, { readOnly: true, timeout: 1000 });
      const row = db
        .prepare(
          "SELECT json_extract(CAST(value AS TEXT), '$.name') AS name FROM cursorDiskKV WHERE key = ?",
        )
        .get('composerData:' + chat);
      const name = string(row?.name);
      if (name) return name;
    } catch {
      // Another version of the app, or one writing its database right now.
    } finally {
      db?.close();
    }
  }
  return undefined;
}

const claudeInternal =
  /^\s*<(?:local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args)|system-reminder)(?:\s|>)/;

/** Recognize a Claude Code transcript and read its session, project, name and first request. */
export async function claudeHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  let head: Head | null = null;
  let sidechainTitle: string | undefined;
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
    if (row.type !== 'user' || row.isMeta === true || head.title) continue;
    const message = object(row.message) ? row.message : {};
    const content = message.content;
    const texts =
      typeof content === 'string'
        ? [content]
        : Array.isArray(content)
          ? content.filter(object).flatMap((b) => (b.type === 'text' ? [string(b.text)] : []))
          : [];
    const text = texts.find((t): t is string => !!t && !claudeInternal.test(t));
    if (text) {
      if (row.isSidechain === true) sidechainTitle ??= clip(text);
      else head.title = clip(text);
    }
    if (head.title && head.directory && head.startedAt) break;
  }
  if (head && !head.title && sidechainTitle) head.title = sidechainTitle;
  if (head) rename(head, await appendedName(path, signal));
  return head;
}

const codexContext =
  /^\s*(?:<([\w -]+)(?:\s[^>]*)?>[\s\S]*<\/\1>\s*$|# AGENTS\.md instructions|<environment_context>)/;

/** Recognize a Codex rollout or exec stream and read its session, project, name and first request. */
export async function codexHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  let head: Head | null = null;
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
  if (head?.sessionId) rename(head, await codexName(path, head.sessionId));
  return head;
}

/** Recognize a Cursor agent transcript and read its session, workspace and first request. */
export async function cursorHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  const origin = await cursorOrigin(path);
  // A side chat is titled by its own first request, after the copy of its parent.
  const start = origin.parent ? await sideChatStart(path) : 0;
  let head: Head | null = null;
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
  if (head?.sessionId) rename(head, await cursorName(path, head.sessionId));
  return head;
}

/** Recognize a WorkBuddy session log and read its session, project, name and first request. */
export async function workbuddyHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  let head: Head | null = null;
  let recognized = false;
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
  rename(head, await appendedName(path, signal));
  return head;
}

/**
 * Recognize an Antigravity transcript and read its first request: what the person asked, or
 * the task the agent that started the conversation sent it. The app's summaries name the
 * conversation and its workspace, and the conversation that started it.
 */
export async function antigravityHead(
  path: string,
  signal: AbortSignal,
): Promise<TraceHead | null> {
  let head: Head | null = null;
  let rows = 0;
  for await (const row of headRows(path, signal)) {
    if (++rows > 400) break;
    if (typeof row.step_index !== 'number' || !antigravitySteps.has(row.type)) return null;
    head ??= {};
    head.startedAt ??= string(row.created_at);
    const content = typeof row.content === 'string' ? row.content : '';
    const notice = row.type === 'SYSTEM_MESSAGE' ? antigravityNotice(content) : undefined;
    const request =
      row.type === 'USER_INPUT'
        ? antigravityRequest(content).request
        : notice?.kind === 'message'
          ? notice.text
          : undefined;
    if (request) {
      head.title = clip(request);
      break;
    }
  }
  if (!head) return null;
  const { session, title, directory, parent } = await antigravityConversation(path);
  head.sessionId = session;
  if (directory) head.directory = directory;
  if (parent) head.parentSession = parent;
  rename(head, title);
  return head;
}

/** The name the person gave a Pi session with /name; the last one wins. */
async function piName(path: string, signal: AbortSignal): Promise<string | undefined> {
  let name: string | undefined;
  for (const row of await markedRows(path, '"session_info"', signal))
    if (row.type === 'session_info') name = string(row.name) ?? name;
  return name;
}

/** Recognize a Pi session log by its header and read its session, project, name and first request. */
export async function piHead(path: string, signal: AbortSignal): Promise<TraceHead | null> {
  let head: Head | null = null;
  let rows = 0;
  for await (const row of headRows(path, signal)) {
    if (++rows > 400) break;
    if (!head) {
      const session = string(row.id);
      if (row.type !== 'session' || !session || typeof row.version !== 'number') return null;
      head = { sessionId: session, startedAt: string(row.timestamp), directory: string(row.cwd) };
      continue;
    }
    const message = row.type === 'message' && object(row.message) ? row.message : undefined;
    if (message?.role !== 'user') continue;
    const content = message.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter(object).find((b) => b.type === 'text' && string(b.text)?.trim())?.text
          : undefined;
    if (typeof text === 'string' && text.trim()) {
      head.title = clip(text);
      break;
    }
  }
  if (head) rename(head, await piName(path, signal));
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
          ...(head.request ? { request: head.request } : {}),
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

export const piRoots = () => {
  const tilde = (path: string) => path.replace(/^~(?=$|[/\\])/u, homedir());
  const sessions = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (sessions) return [tilde(sessions)];
  const agent = process.env.PI_CODING_AGENT_DIR?.trim();
  return [join(agent ? tilde(agent) : join(homedir(), '.pi', 'agent'), 'sessions')];
};

/**
 * `~/.pi/agent/sessions/--<cwd>--/<timestamp>_<session>.jsonl`, or the files of the folder
 * `PI_CODING_AGENT_SESSION_DIR` names; a fork is a session of its own.
 */
export const discoverPi = discoverer({
  defaults: piRoots,
  depth: 1,
  accept: () => true,
  head: piHead,
});

/**
 * `~/.gemini/<app>/brain/<conversation>/.system_generated/logs/transcript_full.jsonl` of the
 * Antigravity app, CLI and IDE; subagents and forks are conversations of their own.
 */
export const discoverAntigravity = discoverer({
  defaults: antigravityRoots,
  depth: 3,
  accept: isAntigravityTranscript,
  head: antigravityHead,
});
