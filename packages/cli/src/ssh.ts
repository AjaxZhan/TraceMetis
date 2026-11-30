import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import {
  AGENT_FORMATS,
  HostError,
  type AgentFormat,
  type PathCompletion,
  type PathEntry,
  type SshTarget,
} from '@tracemetis/web';
import { AGENT_CLIENTS } from './config.js';
import { DATED, completion, typedPath } from './paths.js';

/**
 * Reading session logs on other computers over SSH. Every connection runs without prompts, so
 * a host must accept a key or the SSH agent; the remote side needs only a POSIX shell, `find`
 * and the usual file tools.
 */
export interface SshOptions {
  /** The ssh program; `ssh` on the PATH when omitted. */
  readonly command?: string;
  /** A configuration file read instead of `~/.ssh/config`, and passed to ssh. */
  readonly config?: string;
}

type Target = { -readonly [K in keyof SshTarget]: SshTarget[K] };

const MAX_INCLUDES = 16;

const words = (text: string) => [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);

/** Paths matching `*` and `?` in any part, as ssh expands an `Include`. */
async function glob(pattern: string): Promise<string[]> {
  if (!/[*?]/.test(pattern)) return [pattern];
  let paths = [isAbsolute(pattern) ? sep : '.'];
  for (const part of pattern.split(/[\\/]/).filter(Boolean)) {
    if (!/[*?]/.test(part)) {
      paths = paths.map((p) => join(p, part));
      continue;
    }
    const match = new RegExp(
      '^' +
        part
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.') +
        '$',
    );
    const next: string[] = [];
    for (const path of paths) {
      const names = await readdir(path).catch(() => [] as string[]);
      for (const name of names.sort())
        if (match.test(name) && (part.startsWith('.') || !name.startsWith('.')))
          next.push(join(path, name));
    }
    paths = next;
  }
  return paths;
}

/**
 * The hosts an SSH configuration names, in file order, following `Include`. Patterns with
 * wildcards or negations match hosts rather than name one, so they are left out; `HostName`,
 * `User` and `Port` come from the blocks that name a host.
 */
export async function sshTargets(options: SshOptions = {}, home = homedir()): Promise<SshTarget[]> {
  const found = new Map<string, Target>();
  let block: string[] = [];
  const read = async (file: string, depth: number) => {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return;
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const parsed = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line);
      if (!parsed) continue;
      const key = parsed[1]!.toLowerCase();
      const args = words(parsed[2]!);
      if (key === 'host') {
        block = args.filter((name) => !/[*?!%,]/.test(name));
        for (const name of block) if (!found.has(name)) found.set(name, { name });
      } else if (key === 'match') block = [];
      else if (key === 'include' && depth < MAX_INCLUDES) {
        const outer = block;
        for (const arg of args) {
          const path =
            arg === '~' || arg.startsWith('~/')
              ? join(home, arg.slice(1))
              : isAbsolute(arg)
                ? arg
                : join(home, '.ssh', arg);
          for (const included of await glob(path)) await read(included, depth + 1);
        }
        block = outer;
      } else if ((key === 'hostname' || key === 'user' || key === 'port') && args[0])
        for (const name of block) found.get(name)![key] ??= args[0];
    }
  };
  await read(options.config ?? join(home, '.ssh', 'config'), 0);
  return [...found.values()];
}

/** Single quotes for a POSIX shell. */
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Options and tools every remote script starts with; `each` prints size, mtime and path. */
const PRELUDE = `LC_ALL=C; export LC_ALL
if find / -maxdepth 0 -printf '' >/dev/null 2>&1; then
  each() { find "$@" -printf '%s\\t%T@\\t%p\\n' 2>/dev/null; }
elif stat -c %s / >/dev/null 2>&1; then
  each() { find "$@" -exec stat -c '%s\t%Y\t%n' {} + 2>/dev/null; }
else
  each() { find "$@" -exec stat -f '%z\t%m\t%N' {} + 2>/dev/null; }
fi
real() { (cd "$1" 2>/dev/null && pwd -P); }
home() { case "$1" in "~") printf '%s' "$HOME" ;; "~/"*) printf '%s/%s' "$HOME" "\${1#??}" ;; /*) printf '%s' "$1" ;; *) printf '%s/%s' "$HOME" "$1" ;; esac; }
`;

const PROMPTLESS = [
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=15',
  '-o',
  'ServerAliveInterval=15',
  '-o',
  'ServerAliveCountMax=4',
];

const configArgs = (options: SshOptions) => (options.config ? ['-F', options.config] : []);

/** The settings ssh would use for a host, from `ssh -G`; nothing is connected. */
function effective(target: string, options: SshOptions): Promise<Map<string, string>> {
  return new Promise((resolve) => {
    const settings = new Map<string, string>();
    const child = spawn(options.command ?? 'ssh', [...configArgs(options), '-G', '--', target], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    let text = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
    child.once('error', () => resolve(settings));
    child.once('close', () => {
      for (const line of text.split('\n')) {
        const at = line.indexOf(' ');
        if (at > 0) settings.set(line.slice(0, at).toLowerCase(), line.slice(at + 1).trim());
      }
      resolve(settings);
    });
  });
}

/** A private folder for connection sockets, short enough for a socket path. */
async function socketDirectory(): Promise<string | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const directory = `/tmp/tracemetis-ssh-${uid}`;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await stat(directory);
    return info.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0
      ? directory
      : undefined;
  } catch {
    return undefined;
  }
}

const sharing = new Map<string, Promise<string[]>>();

/**
 * Connections to a host share one login. A configuration that shares them already keeps its
 * own sockets, so a login made in a terminal, such as one asking for a second factor, serves
 * TraceMetis too; otherwise TraceMetis keeps a socket of its own for a minute.
 */
function multiplexing(target: string, options: SshOptions): Promise<string[]> {
  if (process.platform === 'win32') return Promise.resolve([]);
  const key = [options.command ?? 'ssh', options.config ?? '', target].join('\0');
  let found = sharing.get(key);
  if (!found) {
    found = (async () => {
      const settings = await effective(target, options);
      const path = settings.get('controlpath');
      if (path && path !== 'none') {
        const master = settings.get('controlmaster') ?? 'false';
        const persist = settings.get('controlpersist') ?? 'no';
        return !['false', 'no'].includes(master) && ['false', 'no'].includes(persist)
          ? ['-o', 'ControlPersist=60']
          : [];
      }
      const directory = await socketDirectory();
      return directory
        ? [
            '-o',
            'ControlMaster=auto',
            '-o',
            `ControlPath=${directory}/%C`,
            '-o',
            'ControlPersist=60',
          ]
        : [];
    })();
    sharing.set(key, found);
  }
  return found;
}

function failure(target: string, code: number | null, stderr: string): HostError {
  const said = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('Warning: Permanently added'))
    .at(-1);
  if (code !== 255)
    return new HostError(
      `A command on ${target} failed${said ? ': ' + said : code === null ? '' : ` (exit ${code})`}`,
    );
  const login = /permission denied|host key verification|passphrase|password|authenticat/i.test(
    said ?? '',
  );
  return new HostError(
    `Could not connect to ${target}${said ? ': ' + said : ''}.` +
      (login
        ? ` TraceMetis connects without prompts, so the host must accept your key or SSH agent and be in known_hosts; run "ssh ${target}" in a terminal once to check.`
        : ''),
  );
}

interface Remote {
  readonly stdout: AsyncIterable<Buffer>;
  /** Settles once ssh exits; rejects when the connection or the script failed. */
  readonly done: Promise<void>;
  /** Ends the connection before the script is done. */
  readonly stop: () => void;
}

/** Runs `script` on the host with its POSIX shell. */
async function run(
  target: string,
  script: string,
  options: SshOptions,
  signal: AbortSignal,
): Promise<Remote> {
  signal.throwIfAborted();
  const args = [
    ...configArgs(options),
    ...PROMPTLESS,
    ...(await multiplexing(target, options)),
    '--',
    target,
    '/bin/sh -s',
  ];
  const child = spawn(options.command ?? 'ssh', args, { stdio: ['pipe', 'pipe', 'pipe'], signal });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        signal.aborted
          ? signal.reason
          : error.code === 'ENOENT'
            ? new HostError('ssh was not found; install OpenSSH, or put ssh on the PATH')
            : error,
      ),
    );
    child.once('close', (code) =>
      signal.aborted
        ? reject(signal.reason)
        : code === 0
          ? resolve()
          : reject(failure(target, code, stderr)),
    );
  });
  done.catch(() => {});
  child.stdin.on('error', () => {});
  child.stdin.end(script);
  return { stdout: child.stdout, done, stop: () => child.kill() };
}

/** Reads lines and byte runs from a stream, in order. */
class Reader {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly chunks: AsyncIterator<Buffer>;

  constructor(stream: AsyncIterable<Buffer>) {
    this.chunks = stream[Symbol.asyncIterator]();
  }

  private async more(): Promise<boolean> {
    const next = await this.chunks.next();
    if (next.done) return false;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, next.value]) : next.value;
    return true;
  }

  async line(): Promise<string | undefined> {
    for (let from = 0; ;) {
      const lf = this.buffer.indexOf(10, from);
      if (lf >= 0) {
        const line = this.buffer.subarray(0, lf).toString('utf8');
        this.buffer = this.buffer.subarray(lf + 1);
        return line;
      }
      from = this.buffer.length;
      if (!(await this.more())) return undefined;
    }
  }

  async bytes(count: number): Promise<Buffer | undefined> {
    const parts: Buffer[] = [];
    for (let have = 0; have < count;) {
      if (!this.buffer.length && !(await this.more())) return undefined;
      const part = this.buffer.subarray(0, count - have);
      this.buffer = this.buffer.subarray(part.length);
      parts.push(part);
      have += part.length;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, count);
  }
}

/**
 * Starts a script whose output begins after a marker line, so what a shell profile prints when
 * the host logs in is skipped.
 */
async function script(
  target: string,
  body: string,
  options: SshOptions,
  signal: AbortSignal,
): Promise<{ readonly reader: Reader; readonly done: Promise<void>; readonly stop: () => void }> {
  const mark = 'TRACEMETIS-' + randomBytes(9).toString('hex');
  // Agents that are not installed leave tests false; the output tells what was found.
  const remote = await run(
    target,
    `${PRELUDE}printf '%s\\n' ${mark}\n${body}\nexit 0\n`,
    options,
    signal,
  );
  const reader = new Reader(remote.stdout);
  try {
    for (;;) {
      const line = await reader.line();
      if (line === mark) return { reader, done: remote.done, stop: remote.stop };
      if (line === undefined) {
        await remote.done;
        throw new HostError(`${target} did not run the script; it needs a POSIX shell`);
      }
    }
  } catch (error) {
    remote.stop();
    throw error;
  }
}

/** The lines a script prints after its marker. */
async function lines(
  target: string,
  body: string,
  options: SshOptions,
  signal: AbortSignal,
): Promise<string[]> {
  const { reader, done, stop } = await script(target, body, options, signal);
  const out: string[] = [];
  try {
    for (let line = await reader.line(); line !== undefined; line = await reader.line())
      out.push(line);
  } catch (error) {
    stop();
    throw error;
  }
  await done;
  return out;
}

export interface RemoteFile {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** A line of `each`: size, modification time in seconds and an absolute path. */
function fileLine(line: string): RemoteFile | undefined {
  const parsed = /^(\d+)\t(\d+(?:\.\d+)?)\t(\/.*)$/.exec(line);
  return parsed
    ? {
        size: Number(parsed[1]),
        mtimeMs: Math.round(Number(parsed[2]) * 1000),
        path: posix.normalize(parsed[3]!),
      }
    : undefined;
}

export interface RemoteListing {
  readonly home: string;
  /** The session folders of each agent on the host, symbolic links resolved. */
  readonly roots: Readonly<Record<AgentFormat, readonly string[]>>;
  /** Session logs, the child-agent logs beside them and the files their names come from. */
  readonly files: readonly RemoteFile[];
}

/** Where TraceMetis runs its agents on a computer whose home folder is `home`. */
export const ownAgentsDirectory = (home: string) => posix.join(home, '.tracemetis', 'agents');

/**
 * The working directory TraceMetis makes for each agent it runs: `<role>-` and six random
 * characters in `agents/<agent>/workspaces` or `agents/<agent>/cli-workspaces` of its state
 * directory, which `--state-dir` or a work directory may move anywhere. `separator` stands
 * between the parts: a slash in a path, a dash in the name Claude Code gives the folder.
 */
const ownWorkspace = (separator: string) =>
  new RegExp(
    `(?:^|${separator})agents${separator}(?:${AGENT_CLIENTS.join('|')})${separator}` +
      `(?:cli-)?workspaces${separator}[a-z]+-[A-Za-z0-9]{6}(?:${separator}|$)`,
  );
const OWN_WORKSPACE = ownWorkspace('[\\\\/]');
const OWN_CLAUDE_WORKSPACE = ownWorkspace('-');

/** Whether `directory` is, or is in, the working directory of an agent TraceMetis ran. */
export const isOwnWorkspace = (directory: string) => OWN_WORKSPACE.test(directory);

/**
 * The prefix of the Claude Code project folders of TraceMetis's own agents, which Claude Code
 * names after their working directories with every other character than a letter or a digit
 * made a dash. A scan skips their sessions, so a host's are not copied.
 */
export const ownClaudeProjects = (home: string) =>
  ownAgentsDirectory(home).replace(/[^A-Za-z0-9]/g, '-');

/** Whether a Claude Code project folder is one of TraceMetis's own agents. */
export const isOwnClaudeProject = (name: string, home: string) => {
  const own = ownClaudeProjects(home);
  return name === own || name.startsWith(own + '-') || OWN_CLAUDE_WORKSPACE.test(name);
};

/**
 * The session logs of every agent on a host, below the folders a local scan reads, honoring
 * the same overrides of each agent's home.
 */
export async function listRemote(
  target: string,
  options: SshOptions,
  signal: AbortSignal,
): Promise<RemoteListing> {
  const body = `printf 'H\\t%s\\n' "$HOME"
root() { f=$1; d=$(real "$2"); n=$3; shift 3; [ -n "$d" ] || return 0; printf 'R\\t%s\\t%s\\n' "$f" "$d"; each "$d" -maxdepth "$n" -type f "$@"; }
c=$(real "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}")
x=$(real "\${CODEX_HOME:-$HOME/.codex}")
u=$(real "$HOME/.cursor")
w=$(real "\${WORKBUDDY_CONFIG_DIR:-$HOME/.workbuddy}")
p=$(real "\${PI_CODING_AGENT_SESSION_DIR:-\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/sessions}")
o=$(printf '%s' "$HOME/.tracemetis/agents" | tr -c 'A-Za-z0-9' '-')
[ -n "$c" ] && root claude-code "$c/projects" 4 -name '*.jsonl' ! -path "*/$o/*" ! -path "*/$o-*/*"
if [ -n "$x" ]; then
  root codex "$x/sessions" 4 -name '*.jsonl'
  root codex "$x/archived_sessions" 4 -name '*.jsonl'
  printf 'R\\t\\t\\n'
  each "$x/session_index.jsonl" -maxdepth 0 -type f
fi
[ -n "$u" ] && root cursor "$u/projects" 5 -path '*/agent-transcripts/*' -name '*.jsonl'
[ -n "$w" ] && root workbuddy "$w/projects" 4 -name '*.jsonl'
[ -n "$p" ] && root pi "$p" 2 -name '*.jsonl'
for a in antigravity antigravity-cli antigravity-ide; do
  root antigravity "$HOME/.gemini/$a/brain" 4 -path '*/.system_generated/logs/transcript_full.jsonl'
done`;
  let home = '';
  const roots = Object.fromEntries(AGENT_FORMATS.map((f) => [f, [] as string[]])) as Record<
    AgentFormat,
    string[]
  >;
  const files = new Map<string, RemoteFile>();
  for (const line of await lines(target, body, options, signal)) {
    if (line.startsWith('H\t')) home = line.slice(2);
    else if (line.startsWith('R\t')) {
      const [, format, directory] = line.split('\t');
      if (directory && AGENT_FORMATS.includes(format as AgentFormat))
        roots[format as AgentFormat].push(posix.normalize(directory));
    } else {
      const file = fileLine(line);
      if (file) files.set(file.path, file);
    }
  }
  if (!home.startsWith('/')) throw new HostError(`${target} did not report its home folder`);
  // `find` can leave out only the agents of the state directory in the home folder.
  const claude = roots['claude-code'].map((root) => root + '/');
  const own = (path: string) =>
    claude.some(
      (root) =>
        path.startsWith(root) && isOwnClaudeProject(path.slice(root.length).split('/')[0]!, home),
    );
  return { home, roots, files: [...files.values()].filter((file) => !own(file.path)) };
}

/**
 * The files of a listing a scan copies: the logs of `agents` written since `since`, in
 * milliseconds, the files in the folders named after those logs, where child agents' logs are
 * kept, and the Codex thread names.
 */
export function filesInScope(
  listing: RemoteListing,
  agents: readonly AgentFormat[],
  since: number,
): RemoteFile[] {
  const roots = agents.flatMap((format) => listing.roots[format].map((root) => root + '/'));
  const index = (file: RemoteFile) =>
    agents.includes('codex') && posix.basename(file.path) === 'session_index.jsonl';
  const ours = listing.files.filter(
    (file) => index(file) || roots.some((root) => file.path.startsWith(root)),
  );
  const folders = new Set(
    ours.filter((file) => file.mtimeMs >= since).map((file) => file.path.replace(/\.jsonl$/, '')),
  );
  const inFolder = (path: string) => {
    for (let at = posix.dirname(path); at !== '/' && at !== '.'; at = posix.dirname(at))
      if (folders.has(at)) return true;
    return false;
  };
  return ours.filter((file) => file.mtimeMs >= since || index(file) || inFolder(file.path));
}

/**
 * One log on a host, by a path that may start with `~/` or be relative to the home folder,
 * and the files a conversion reads beside it: child-agent logs and Codex thread names.
 */
export async function statRemote(
  target: string,
  path: string,
  options: SshOptions,
  signal: AbortSignal,
): Promise<{ readonly file: RemoteFile; readonly related: readonly RemoteFile[] }> {
  const body = `p=$(home ${quote(path)})
if [ -d "$p" ]; then printf 'D\\t%s\\n' "$p"; exit 0; fi
if [ ! -f "$p" ]; then printf 'N\\t%s\\n' "$p"; exit 0; fi
r=$(readlink -f "$p" 2>/dev/null) && [ -n "$r" ] && p=$r
d=$(real "\${p%/*}/"); n=\${p##*/}
each "$d/$n" -maxdepth 0 -type f
printf 'R\\n'
s=\${n%.jsonl}
for sub in "$d/$s/subagents" "$d/subagents"; do [ -d "$sub" ] && each "$sub" -maxdepth 1 -type f -name '*.jsonl'; done
each "$d" -maxdepth 1 -type f -name 'agent-*.jsonl'
q=$d
while [ -n "$q" ] && [ "$q" != / ]; do
  case "\${q##*/}" in sessions|archived_sessions) each "\${q%/*}/session_index.jsonl" -maxdepth 0 -type f; break ;; esac
  q=\${q%/*}
done`;
  const out = await lines(target, body, options, signal);
  const [first] = out;
  if (first?.startsWith('D\t')) throw new HostError(`Not a file on ${target}: ${first.slice(2)}`);
  if (first?.startsWith('N\t'))
    throw new HostError(`No such file on ${target}: ${first.slice(2)}`, 404);
  const file = first && fileLine(first);
  if (!file) throw new HostError(`Could not read ${path} on ${target}`);
  const related = out
    .slice(out.indexOf('R') + 1)
    .map(fileLine)
    .filter((f): f is RemoteFile => !!f && f.path !== file.path);
  return { file, related };
}

/** The folders and `.jsonl` files a partly typed path on a host can continue with. */
export async function completeRemotePath(
  target: string,
  input: string,
  options: SshOptions,
  signal: AbortSignal,
): Promise<PathCompletion> {
  const { base, prefix } = typedPath(input);
  const body = `cd "$(home ${quote(base || '.')})" 2>/dev/null || exit 0
k=0
for f in * .[!.]* ..?*; do
  if [ -d "$f" ]; then printf 'd\\t%s\\n' "$f"
  elif [ -f "$f" ]; then
    case "$f" in *.[jJ][sS][oO][nN][lL]) k=$((k + 1)); printf 'f\\t%s\\n' "$f" ;; esac
  fi
done
[ "$k" -le ${DATED} ] && each . -mindepth 1 -maxdepth 1 -type f -iname '*.jsonl'`;
  const directories: string[] = [];
  const logs = new Map<string, PathEntry>();
  const matches = (name: string) => name.toLowerCase().startsWith(prefix);
  for (const line of await lines(target, body, options, signal)) {
    if (line.startsWith('d\t') && matches(line.slice(2))) directories.push(line.slice(2));
    else if (line.startsWith('f\t') && matches(line.slice(2)))
      logs.set(line.slice(2), { name: line.slice(2), directory: false });
    else {
      const dated = /^\d+\t(\d+(?:\.\d+)?)\t\.\/(.+)$/.exec(line);
      const known = dated && logs.get(dated[2]!);
      if (known)
        logs.set(known.name, {
          ...known,
          modified: new Date(Math.round(Number(dated[1]) * 1000)).toISOString(),
        });
    }
  }
  return completion(base, directories, [...logs.values()]);
}

/** Where a host's logs are copied: below `mirror`, at their path on the host. */
export function mirrorPath(mirror: string, remote: string): string {
  const path = posix.normalize(remote);
  if (!path.startsWith('/') || path.split('/').includes('..'))
    throw new HostError('Unexpected path on the host: ' + remote);
  return join(mirror, ...path.split('/').filter(Boolean));
}

/** The path on the host of a copy below `mirror`. */
export function remotePathOf(mirror: string, local: string): string | undefined {
  const path = relative(mirror, local);
  if (!path || path.startsWith('..') || isAbsolute(path)) return undefined;
  return '/' + path.split(sep).join('/');
}

/**
 * Removes the copies of the Claude Code project folders of TraceMetis's own agents below
 * `roots`, the host's Claude Code project folders, which scans before they were skipped
 * copied. Returns how many folders went.
 */
export async function pruneOwnClaudeProjects(
  mirror: string,
  roots: readonly string[],
  home: string,
): Promise<number> {
  let removed = 0;
  for (const root of roots) {
    const local = mirrorPath(mirror, root);
    const names = await readdir(local).catch(() => [] as string[]);
    for (const name of names.filter((n) => isOwnClaudeProject(n, home))) {
      await rm(join(local, name), { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}

/** A folder name for a host's copies, readable when the alias allows it. */
export function mirrorName(target: string): string {
  return /^[A-Za-z0-9][\w.-]*$/.test(target)
    ? target
    : target.replace(/[^\w.-]+/g, '_') +
        '-' +
        createHash('sha256').update(target).digest('hex').slice(0, 8);
}

export interface CopyProgress {
  readonly files: number;
  readonly total: number;
  readonly bytes: number;
  readonly totalBytes: number;
  readonly current?: string;
}

/** Bytes of one read on the host; a larger file is copied in several. */
const PIECE = 8 * 1024 * 1024;
/** Bytes before the new ones that must match the copy for it to be extended. */
const OVERLAP = 4096;
/** Modification times within this are the same; some file systems keep whole seconds. */
const SAME_TIME_MS = 1000;

interface Plan {
  readonly file: RemoteFile;
  readonly local: string;
  /** Where the read starts; bytes before `known` must match the copy. */
  readonly from: number;
  readonly known: number;
  readonly whole: boolean;
}

async function plan(file: RemoteFile, local: string): Promise<Plan | undefined> {
  const have = await stat(local).catch(() => undefined);
  if (have && have.size === file.size && Math.abs(have.mtimeMs - file.mtimeMs) < SAME_TIME_MS)
    return undefined;
  if (!have?.isFile() || have.size > file.size)
    return { file, local, from: 0, known: 0, whole: true };
  const overlap = Math.min(have.size, OVERLAP);
  return { file, local, from: have.size - overlap, known: have.size, whole: false };
}

/**
 * Copies `files` below `mirror` at their paths on the host. A log that grew gets only its new
 * bytes once the bytes before them match the copy; one that changed otherwise is copied again
 * and replaces the copy at once. A copy keeps its file's modification time, so an unchanged
 * file is not read again. All reads share one connection.
 */
export async function mirrorFiles(
  target: string,
  files: readonly RemoteFile[],
  mirror: string,
  options: SshOptions,
  signal: AbortSignal,
  onProgress: (progress: CopyProgress) => void = () => {},
): Promise<void> {
  const plans = (
    await Promise.all(files.map((file) => plan(file, mirrorPath(mirror, file.path))))
  ).filter((p): p is Plan => !!p);
  const progress = {
    files: 0,
    total: plans.length,
    bytes: 0,
    totalBytes: plans.reduce((n, p) => n + p.file.size - p.known, 0),
  };
  onProgress(progress);
  let round = plans;
  // A log rewritten between two reads is copied whole once more; a later scan catches up.
  for (let attempt = 0; round.length && attempt < 2; attempt++) {
    const again = await copy(target, round, options, signal, (bytes, done, current) => {
      progress.bytes += bytes;
      progress.files += done;
      onProgress({ ...progress, current });
    });
    progress.totalBytes += again.reduce((n, p) => n + p.file.size, 0);
    round = again.map((p) => ({ ...p, from: 0, known: 0, whole: true }));
  }
}

/** One connection's worth of reads; returns the plans whose copies no longer match. */
async function copy(
  target: string,
  plans: readonly Plan[],
  options: SshOptions,
  signal: AbortSignal,
  advance: (bytes: number, done: number, current: string) => void,
): Promise<Plan[]> {
  type Read = { readonly plan: Plan; readonly start: number; readonly length: number };
  const reads: Read[] = [];
  for (const p of plans) {
    if (p.file.size === p.from) reads.push({ plan: p, start: p.from, length: 0 });
    for (let at = p.from; at < p.file.size; at += PIECE)
      reads.push({ plan: p, start: at, length: Math.min(PIECE, p.file.size - at) });
  }
  const body = `t=$(mktemp 2>/dev/null || echo "\${TMPDIR:-/tmp}/tracemetis.$$")
trap 'rm -f "$t"' EXIT
g() { if [ -f "$3" ] && [ -r "$3" ] && tail -c +"$1" "$3" 2>/dev/null | head -c "$2" > "$t"; then printf '%s\\n' "$(wc -c < "$t" | tr -d ' ')"; cat "$t"; else printf '%s\\n' -1; fi; }
${reads.map((r) => `g ${r.start + 1} ${r.length} ${quote(r.plan.file.path)}`).join('\n')}`;
  const { reader, done, stop } = await script(target, body, options, signal);
  const mismatched: Plan[] = [];
  let open: { readonly plan: Plan; readonly write: Writer; skip: boolean } | undefined;
  let finished = false;
  try {
    for (const [i, r] of reads.entries()) {
      signal.throwIfAborted();
      const header = await reader.line();
      const count = Number(header);
      const bytes =
        header !== undefined && Number.isSafeInteger(count)
          ? count > 0
            ? await reader.bytes(count)
            : Buffer.alloc(0)
          : undefined;
      if (!bytes) {
        await done;
        throw new HostError(`The copy from ${target} was cut off`);
      }
      if (open?.plan !== r.plan) open = { plan: r.plan, write: await writer(r.plan), skip: false };
      // A file gone or unreadable since it was listed keeps its copy.
      if (count < 0) open.skip = true;
      else if (!open.skip && !(await open.write(bytes))) {
        open.skip = true;
        mismatched.push(r.plan);
      }
      advance(Math.max(0, count), 0, r.plan.file.path);
      if (reads[i + 1]?.plan !== r.plan) {
        const current = open;
        open = undefined;
        await (current.skip ? current.write.abandon() : current.write.finish());
        advance(0, 1, r.plan.file.path);
      }
    }
    await done;
    finished = true;
  } finally {
    if (!finished) stop();
    await open?.write.abandon();
  }
  return mismatched;
}

interface Writer {
  /** Writes the next bytes read; false when they show the copy no longer matches the file. */
  (bytes: Buffer): Promise<boolean>;
  finish(): Promise<void>;
  abandon(): Promise<void>;
}

/** Writes one file's reads: into a new file that replaces the copy, or onto the copy's end. */
async function writer(p: Plan): Promise<Writer> {
  await mkdir(dirname(p.local), { recursive: true, mode: 0o700 });
  const path = p.whole ? `${p.local}.tmp-${randomBytes(4).toString('hex')}` : p.local;
  const file = await open(path, p.whole ? 'wx' : 'r+', 0o600);
  let position = p.known;
  let checked = p.whole;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await file.close();
  };
  const write = (async (bytes: Buffer) => {
    let rest = bytes;
    if (!checked) {
      const overlap = p.known - p.from;
      if (rest.length < overlap) return false;
      const kept = Buffer.alloc(overlap);
      await file.read(kept, 0, overlap, p.from);
      if (!kept.equals(rest.subarray(0, overlap))) return false;
      rest = rest.subarray(overlap);
      checked = true;
    }
    if (rest.length) await file.write(rest, 0, rest.length, position);
    position += rest.length;
    return true;
  }) as Writer;
  write.finish = async () => {
    await file.sync();
    await close();
    const time = new Date(p.file.mtimeMs);
    await utimes(path, time, time);
    if (p.whole) await rename(path, p.local);
  };
  write.abandon = async () => {
    if (closed) return;
    await close();
    if (p.whole) await rm(path, { force: true });
  };
  return write;
}

/** Cursor names a project's folder after its workspace path, other characters turned into `-`. */
const encode = (name: string) => name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** Order of two branches of the search; a branch before a found match may still beat it. */
function before(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return a.length <= b.length;
}

/**
 * The workspace folders on a host that Cursor's project folders were named after, found as a
 * local scan finds them: longest matching folder name first, one level of every search per
 * connection.
 */
export async function cursorWorkspaces(
  target: string,
  projects: readonly string[],
  options: SshOptions,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  type Branch = { project: string; directory: string; rest: string; order: number[] };
  const found = new Map<string, { path: string; order: number[] }>();
  let branches: Branch[] = projects
    .map((project) => ({ project, directory: '/', rest: encode(project), order: [] }))
    .filter((b) => b.rest);
  for (let depth = 0; branches.length && depth < 32; depth++) {
    const directories = [...new Set(branches.map((b) => b.directory))];
    const listed = new Map<string, string[]>();
    let current: string[] = [];
    const body = `for d in ${directories.map(quote).join(' ')}; do
  printf 'D\\t%s\\n' "$d"
  cd "$d" 2>/dev/null || continue
  for f in * .[!.]* ..?*; do [ -d "$f" ] && printf 'e\\t%s\\n' "$f"; done
done`;
    for (const line of await lines(target, body, options, signal)) {
      if (line.startsWith('D\t')) listed.set(line.slice(2), (current = []));
      else if (line.startsWith('e\t')) current.push(line.slice(2));
    }
    const next: Branch[] = [];
    for (const b of branches) {
      const names = (listed.get(b.directory) ?? [])
        .map((name) => [name, encode(name)] as const)
        .filter(([, e]) => e && (b.rest === e || b.rest.startsWith(e + '-')))
        .sort((x, y) => y[1].length - x[1].length);
      names.forEach(([name, e], i) => {
        const path = posix.join(b.directory, name);
        const order = [...b.order, i];
        if (b.rest !== e)
          next.push({ ...b, directory: path, rest: b.rest.slice(e.length + 1), order });
        else if (!found.has(b.project) || before(order, found.get(b.project)!.order))
          found.set(b.project, { path, order });
      });
    }
    branches = next.filter(
      (b) => !found.has(b.project) || before(b.order, found.get(b.project)!.order),
    );
  }
  return new Map([...found].map(([project, { path }]) => [project, path]));
}
