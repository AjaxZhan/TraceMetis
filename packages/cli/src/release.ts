import { spawn, type StdioOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultWorkDirectory } from './paths.js';

export const PACKAGE = 'tracemetis';
const RELEASE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DAY = 24 * 60 * 60 * 1000;
/** A background check gives up on npm after this long. */
const CHECK_TIMEOUT = 60_000;

export interface NpmResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs npm; `capture` collects its output instead of showing it. */
export type Npm = (
  args: readonly string[],
  capture: boolean,
  timeout?: number,
) => Promise<NpmResult>;

export const npm: Npm = (args, capture, timeout) =>
  new Promise((done, fail) => {
    const shown = capture ? 'pipe' : 'inherit';
    const stdio: StdioOptions = ['ignore', shown, shown];
    const options = { stdio, ...(timeout ? { timeout } : {}) };
    // npm is a .cmd script on Windows, which only a shell starts; every argument is a fixed
    // word or a version that matched RELEASE.
    const child =
      process.platform === 'win32'
        ? spawn(['npm', ...args].join(' '), { ...options, shell: true })
        : spawn('npm', [...args], options);
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', fail);
    child.on('close', (code) => done({ code: code ?? 1, stdout, stderr }));
  });

/** The folder of this `tracemetis` package. */
export const packageRoot = () => dirname(dirname(fileURLToPath(import.meta.url)));

/** Orders two semantic versions as npm does; build metadata is ignored. */
export function compareVersions(a: string, b: string): number {
  const split = (version: string) => {
    const plain = version.split('+')[0]!;
    const dash = plain.indexOf('-');
    return {
      core: (dash < 0 ? plain : plain.slice(0, dash)).split('.').map(Number),
      pre: dash < 0 ? [] : plain.slice(dash + 1).split('.'),
    };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++)
    if (x.core[i] !== y.core[i]) return (x.core[i] ?? 0) - (y.core[i] ?? 0);
  // A release follows every prerelease of its version.
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** The version on the package's latest tag, from the registry npm is configured with. */
export async function latestVersion(run: Npm, timeout?: number): Promise<string> {
  const result = await run(['view', `${PACKAGE}@latest`, 'version', '--json'], true, timeout);
  if (result.code !== 0)
    throw new Error(
      'npm cannot read the latest release.' + (result.stderr ? '\n' + result.stderr.trim() : ''),
    );
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    value = undefined;
  }
  if (typeof value !== 'string' || !RELEASE.test(value))
    throw new Error(`npm reports no release of ${PACKAGE} on its latest tag.`);
  return value;
}

/** `<work>/latest-release.json`: the latest release npm reported, and when it was last asked. */
export interface LatestRelease {
  readonly version?: string;
  readonly checkedAt: string;
}

const releasePath = (workDirectory: string) => join(workDirectory, 'latest-release.json');

export async function readLatestRelease(workDirectory: string): Promise<LatestRelease | undefined> {
  try {
    const saved = JSON.parse(await readFile(releasePath(workDirectory), 'utf8')) as LatestRelease;
    if (typeof saved.checkedAt !== 'string') return undefined;
    return typeof saved.version === 'string' && RELEASE.test(saved.version)
      ? { version: saved.version, checkedAt: saved.checkedAt }
      : { checkedAt: saved.checkedAt };
  } catch {
    return undefined;
  }
}

async function writeLatestRelease(workDirectory: string, release: LatestRelease) {
  await mkdir(workDirectory, { recursive: true, mode: 0o700 });
  const path = releasePath(workDirectory);
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(release, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}

/** Asks npm for the latest release and records it; a failed check keeps the last one known. */
export async function refreshLatestRelease(workDirectory: string, run: Npm): Promise<void> {
  const known = await readLatestRelease(workDirectory);
  const kept = known?.version ? { version: known.version } : {};
  // Recorded first, so commands started while npm works do not start another check.
  await writeLatestRelease(workDirectory, { ...kept, checkedAt: new Date().toISOString() });
  const version = await latestVersion(run, CHECK_TIMEOUT).catch(() => undefined);
  if (version)
    await writeLatestRelease(workDirectory, { version, checkedAt: new Date().toISOString() });
}

export interface NoticeOptions {
  readonly root: string;
  readonly workDirectory: string;
  readonly env: NodeJS.ProcessEnv;
  /** Whether a person reads the error output. */
  readonly interactive: boolean;
  readonly now: Date;
  /** Starts a check that outlives the command; it must return at once. */
  readonly check: (workDirectory: string) => void;
}

function checkInBackground(workDirectory: string) {
  const script = fileURLToPath(new URL('./release-check.js', import.meta.url));
  const child = spawn(process.execPath, [script, workDirectory], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
}

const noticeDefaults = (): NoticeOptions => ({
  root: packageRoot(),
  workDirectory: defaultWorkDirectory(),
  env: process.env,
  interactive: process.stderr.isTTY === true,
  now: new Date(),
  check: checkInBackground,
});

/**
 * The line to show before a command when npm has reported a newer release. When the last report
 * is a day old, a check starts in the background and its answer shows from the next command on.
 * Nothing happens without a terminal, in CI, in a source checkout, for "upgrade" itself or with
 * TRACEMETIS_NO_UPDATE_CHECK set.
 */
export async function releaseNotice(
  args: readonly string[],
  version: string,
  options: Partial<NoticeOptions> = {},
): Promise<string | undefined> {
  const o = { ...noticeDefaults(), ...options };
  if (!o.interactive || o.env.CI || o.env.TRACEMETIS_NO_UPDATE_CHECK || args[0] === 'upgrade')
    return undefined;
  if (basename(dirname(o.root)) !== 'node_modules') return undefined;
  const known = await readLatestRelease(o.workDirectory);
  const age = o.now.getTime() - Date.parse(known?.checkedAt ?? '');
  if (!(age >= 0 && age < DAY)) o.check(o.workDirectory);
  if (!known?.version || !RELEASE.test(version) || compareVersions(known.version, version) <= 0)
    return undefined;
  const how = o.root.split(sep).includes('_npx')
    ? `"npx ${PACKAGE}@latest" runs it`
    : 'run "tracemetis upgrade" to install it';
  return `TraceMetis ${known.version} is available (this is ${version}); ${how}.\n`;
}
