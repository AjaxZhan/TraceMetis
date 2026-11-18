import { open, readFile, readdir } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { object, string, type JsonObject } from './json.js';

/**
 * Cursor keeps each agent conversation in
 * `~/.cursor/projects/<workspace>/agent-transcripts/<id>/<id>.jsonl`, with side chats and
 * subagents in `<id>/subagents/<child>.jsonl`. Lines hold `{role, message}` or a
 * `{type: "turn_ended"}` marker; there are no record IDs, timestamps or tool results.
 */
export interface CursorOrigin {
  readonly session: string;
  readonly parent?: string;
  readonly directory?: string;
}

/** A copy of a log names its original here, since the identity comes from the path. */
export const originFile = (path: string) => path + '.origin.json';

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const STAMP =
  /<timestamp>[^<]*?\b([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) ?([AP]M) \(UTC(?:([+-])(\d{1,2})(?::?(\d{2}))?)?\)<\/timestamp>/;

/** The harness stamps user messages to the minute, such as `Tuesday, Nov 17, 2026, 5:25 PM (UTC+8)`. */
export function cursorTimestamp(text: string): string | undefined {
  const m = STAMP.exec(text);
  if (!m) return undefined;
  const month = months.indexOf(m[1]!.toLowerCase());
  if (month < 0) return undefined;
  const hour = (Number(m[4]) % 12) + (m[6] === 'PM' ? 12 : 0);
  const offset = (m[7] === '-' ? -1 : 1) * (Number(m[8] ?? 0) * 60 + Number(m[9] ?? 0));
  const time = Date.UTC(Number(m[3]), month, Number(m[2]), hour, Number(m[5])) - offset * 60_000;
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

const QUERY = /<user_query>\n?([\s\S]*?)\n?<\/user_query>/g;

/** What the person typed; harness context outside `<user_query>` is left out. */
export function cursorQuery(text: string): string | undefined {
  const queries = [...text.matchAll(QUERY)].map((m) => m[1]!.trim()).filter(Boolean);
  return queries.length ? queries.join('\n\n') : undefined;
}

export const messageTexts = (row: JsonObject): string[] => {
  const content = object(row.message) ? row.message.content : undefined;
  if (typeof content === 'string') return [content];
  return Array.isArray(content)
    ? content.flatMap((b) =>
        object(b) && typeof b.text === 'string' && b.type === 'text' ? [b.text] : [],
      )
    : [];
};

const BOUNDARY = /^\s*(?:<timestamp>[^<]*<\/timestamp>\s*)?<side_chat_boundary>/;

/**
 * Cursor rewrites a transcript from the conversation now and then: it moves the turn-end
 * marker and the harness context it sends as user messages, and drops repeated lines.
 * These lines carry nothing the person or the agent did.
 */
export function cursorIncidental(line: string): boolean {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return false;
  }
  if (!object(row)) return false;
  if (row.type === 'turn_ended') return true;
  if (row.role !== 'user' || !object(row.message)) return false;
  const content = row.message.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(blocks) || !blocks.length) return false;
  return blocks.every(
    (b) =>
      object(b) &&
      b.type === 'text' &&
      typeof b.text === 'string' &&
      !cursorQuery(b.text) &&
      !BOUNDARY.test(b.text),
  );
}

const MARK = Buffer.from('side_chat_boundary');

/**
 * A side chat starts with a copy of its parent's conversation up to a boundary message;
 * the byte offset of that message, or 0 when the log has none. The copy is written with
 * the boundary when the side chat opens, so a later append cannot move it.
 */
export async function sideChatStart(path: string): Promise<number> {
  const file = await open(path, 'r');
  try {
    const size = (await file.stat()).size;
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size;) {
      const { bytesRead } = await file.read(bytes, at, size - at, at);
      if (!bytesRead) break;
      at += bytesRead;
    }
    for (let hit = bytes.indexOf(MARK); hit >= 0; hit = bytes.indexOf(MARK, hit + 1)) {
      const start = bytes.lastIndexOf(10, hit) + 1;
      const end = bytes.indexOf(10, hit);
      let row: unknown;
      try {
        row = JSON.parse(bytes.subarray(start, end < 0 ? size : end).toString('utf8'));
      } catch {
        continue;
      }
      if (object(row) && row.role === 'user' && messageTexts(row).some((t) => BOUNDARY.test(t)))
        return start;
    }
    return 0;
  } finally {
    await file.close();
  }
}

const encode = (name: string) => name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const workspaces = new Map<string, Promise<string | undefined>>();

/**
 * The project folder name is the workspace path with every other character turned into `-`,
 * so it is matched against the directories that exist, longest name first.
 */
export function cursorWorkspace(project: string): Promise<string | undefined> {
  const key = encode(project);
  let found = workspaces.get(key);
  if (!found) {
    const walk = async (directory: string, rest: string): Promise<string | undefined> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return undefined;
      }
      const names = entries
        .filter((e) => e.isDirectory() || e.isSymbolicLink())
        .map((e) => [e.name, encode(e.name)] as const)
        .filter(([, enc]) => enc && (rest === enc || rest.startsWith(enc + '-')))
        .sort((a, b) => b[1].length - a[1].length);
      for (const [name, enc] of names) {
        const path = join(directory, name);
        if (rest === enc) return path;
        const deeper = await walk(path, rest.slice(enc.length + 1));
        if (deeper) return deeper;
      }
      return undefined;
    };
    found = key ? walk(sep, key) : Promise.resolve(undefined);
    workspaces.set(key, found);
  }
  return found;
}

/** Session, parent and workspace of a transcript, from its original path. */
export async function cursorOrigin(path: string): Promise<CursorOrigin> {
  let original = path;
  try {
    const hint: unknown = JSON.parse(await readFile(originFile(path), 'utf8'));
    if (object(hint) && string(hint.source)) original = String(hint.source);
  } catch {
    // Only copies carry a hint.
  }
  const parts = original.split(sep);
  const session = basename(original).replace(/\.jsonl$/, '');
  const at = parts.lastIndexOf('agent-transcripts');
  const parent = parts.at(-2) === 'subagents' ? parts.at(-3) : undefined;
  const directory = at > 0 ? await cursorWorkspace(parts[at - 1]!) : undefined;
  return {
    session,
    ...(parent && parent !== 'agent-transcripts' ? { parent } : {}),
    ...(directory ? { directory } : {}),
  };
}
