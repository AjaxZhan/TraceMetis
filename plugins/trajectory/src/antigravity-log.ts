import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { originFile } from './cursor-log.js';
import { object, string } from './json.js';

/**
 * Antigravity keeps every conversation of its app, CLI and IDE in
 * `~/.gemini/<app>/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`, one step
 * per line. Steps are numbered from 0; rewinding a conversation starts the numbering again
 * from the step it went back to, below the steps already written. A tool call's result is the
 * step that follows its call's position: call `k` of step `p` returns in step `p + 1 + k`.
 * `<app>/conversation_summaries.db` keeps each conversation's title, workspaces and the
 * conversation that started it.
 */
export const ANTIGRAVITY_APPS = ['antigravity', 'antigravity-cli', 'antigravity-ide'] as const;

export const TRANSCRIPT_PATH = ['.system_generated', 'logs', 'transcript_full.jsonl'] as const;

/** The step types an Antigravity transcript holds. */
export const antigravitySteps: ReadonlySet<unknown> = new Set([
  'USER_INPUT',
  'PLANNER_RESPONSE',
  'GENERIC',
  'SYSTEM_MESSAGE',
  'CHECKPOINT',
  'ERROR_MESSAGE',
]);

/** The `brain` folders of the Antigravity app, CLI and IDE. */
export const antigravityRoots = () =>
  ANTIGRAVITY_APPS.map((app) => join(homedir(), '.gemini', app, 'brain'));

/** Whether `path` is the full transcript of a conversation below a `brain` folder. */
export function isAntigravityTranscript(path: string): boolean {
  const parts = path.split(sep);
  return (
    parts.length > TRANSCRIPT_PATH.length + 2 &&
    TRANSCRIPT_PATH.every((part, i) => parts.at(i - TRANSCRIPT_PATH.length) === part) &&
    parts.at(-TRANSCRIPT_PATH.length - 2) === 'brain'
  );
}

export interface AntigravityConversation {
  /** The conversation ID, the name of its folder below `brain`. */
  readonly session: string;
  readonly title?: string;
  /** The first workspace of the conversation. */
  readonly directory?: string;
  /** The conversation that started this one, as a subagent or a fork. */
  readonly parent?: string;
}

interface Summary {
  readonly title?: string;
  readonly directory?: string;
  readonly parent?: string;
}

const summaries = new Map<string, { stamp: string; rows: ReadonlyMap<string, Summary> }>();

const stampOf = async (path: string) => {
  const info = await stat(path).catch(() => undefined);
  return info ? `${info.mtimeMs}:${info.size}` : '-';
};

function open(database: string): DatabaseSync {
  try {
    return new DatabaseSync(database, { readOnly: true, timeout: 1000 });
  } catch {
    // A write-ahead log that cannot be opened read-only: read the database as last checkpointed.
    return new DatabaseSync(new URL(pathToFileURL(database).href + '?immutable=1'), {
      readOnly: true,
    });
  }
}

function workspace(uris: unknown): string | undefined {
  if (typeof uris !== 'string' || !uris.startsWith('[')) return undefined;
  try {
    const list: unknown = JSON.parse(uris);
    const first = Array.isArray(list) ? string(list[0]) : undefined;
    return first?.startsWith('file:') ? fileURLToPath(first) : undefined;
  } catch {
    return undefined;
  }
}

/** Titles, workspaces and parents by conversation, read again only when the database changes. */
async function summariesOf(database: string): Promise<ReadonlyMap<string, Summary>> {
  const stamp = (await stampOf(database)) + '/' + (await stampOf(database + '-wal'));
  const cached = summaries.get(database);
  if (cached?.stamp === stamp) return cached.rows;
  const rows = new Map<string, Summary>();
  if (!stamp.startsWith('-')) {
    let db: DatabaseSync | undefined;
    try {
      db = open(database);
      const all = db
        .prepare(
          'SELECT conversation_id, title, workspace_uris, parent_conversation_id FROM conversation_summaries',
        )
        .all();
      for (const row of all) {
        const id = string(row.conversation_id);
        if (!id) continue;
        const title = string(row.title)?.trim();
        const directory = workspace(row.workspace_uris);
        const parent = string(row.parent_conversation_id);
        rows.set(id, {
          ...(title ? { title } : {}),
          ...(directory ? { directory } : {}),
          ...(parent ? { parent } : {}),
        });
      }
    } catch {
      // Another version of the app, or one writing its database right now.
    } finally {
      db?.close();
    }
  }
  summaries.set(database, { stamp, rows });
  return rows;
}

/**
 * The conversation a transcript belongs to, from where it is kept: a copy names its original
 * beside it. The app's summaries add the title, workspace and parent when they are there. A
 * transcript kept elsewhere is named after its file.
 */
export async function antigravityConversation(path: string): Promise<AntigravityConversation> {
  let original = path;
  try {
    const hint: unknown = JSON.parse(await readFile(originFile(path), 'utf8'));
    if (object(hint) && string(hint.source)) original = String(hint.source);
  } catch {
    // Only copies carry a hint.
  }
  if (!isAntigravityTranscript(original)) return { session: basename(original, '.jsonl') };
  const folder = dirname(dirname(dirname(original)));
  const session = basename(folder);
  const app = dirname(dirname(folder));
  const summary = (await summariesOf(join(app, 'conversation_summaries.db'))).get(session);
  return { session, ...summary };
}

const BLOCK = /<([A-Z][A-Z_]*)>\n?([\s\S]*?)\n?<\/\1>/g;

/**
 * What the person wrote in a user step, and the context the app sent with it. The request is
 * inside `<USER_REQUEST>`; inputs the app writes for the person, such as file comments, have
 * no such block and keep everything outside the app's own blocks.
 */
export function antigravityRequest(content: string): {
  readonly request?: string;
  readonly context?: string;
} {
  const requests: string[] = [];
  const blocks: string[] = [];
  const rest = content.replace(BLOCK, (whole: string, tag: string, body: string) => {
    if (tag === 'USER_REQUEST') requests.push(body.trim());
    else blocks.push(whole.trim());
    return '';
  });
  const request = (requests.length ? requests.join('\n\n') : rest).trim();
  const context = (requests.length ? [rest.trim(), ...blocks] : blocks)
    .filter(Boolean)
    .join('\n\n');
  return { ...(request ? { request } : {}), ...(context ? { context } : {}) };
}

const SYSTEM = /\n<SYSTEM_MESSAGE>\n([\s\S]*)\n<\/SYSTEM_MESSAGE>\s*$/;
const MESSAGE = /^\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=([\s\S]*)$/;
const CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TASK = /\/task-(\d+)$/;
const TASK_RESULT = /^Task id "[^"]*" (finished with result|[^:\n]+?)[:.]?\n([\s\S]*)$/;

/** What the app tells the agent in a system step, read from inside its `<SYSTEM_MESSAGE>`. */
export type AntigravityNotice =
  /** A message from another conversation, such as the parent or a subagent. */
  | { readonly kind: 'message'; readonly sender: string; readonly text: string }
  /** The output of a tool that ran in the background, in the step its call returned in. */
  | {
      readonly kind: 'task';
      readonly step: number;
      readonly text: string;
      readonly finished: boolean;
    }
  /** Reminders and notices of the app itself. */
  | { readonly kind: 'notice'; readonly text: string };

export function antigravityNotice(content: string): AntigravityNotice {
  const inner = SYSTEM.exec(content)?.[1] ?? content;
  const message = MESSAGE.exec(inner);
  if (!message) return { kind: 'notice', text: inner.trim() };
  const [, sender, text] = message as unknown as [string, string, string];
  const task = TASK.exec(sender);
  if (task) {
    const result = TASK_RESULT.exec(text);
    return {
      kind: 'task',
      step: Number(task[1]),
      text: (result?.[2] ?? text).trim(),
      finished: !result || result[1] === 'finished with result',
    };
  }
  if (CONVERSATION.test(sender)) return { kind: 'message', sender, text: text.trim() };
  return { kind: 'notice', text: inner.trim() };
}

const STAMP = /^(?:Created|Completed) At: \d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)\r?\n/;

/** A tool's output without the creation and completion times the app writes above it. */
export function antigravityOutput(content: string): string {
  let text = content;
  for (let m = STAMP.exec(text); m; m = STAMP.exec(text)) text = text.slice(m[0].length);
  return text;
}

/** A tool step that went on in the background; its output comes later in a system step. */
export const isBackgroundTask = (output: string) =>
  /^Tool is running as a background task with task id: /.test(output);

const EXIT = /^Command exited with code (-?\d+)\./m;

/** Whether a command's output reports that it exited with a nonzero code. */
export function exitedNonzero(output: string): boolean {
  const code = EXIT.exec(output.slice(0, 400))?.[1];
  return code !== undefined && code !== '0';
}
