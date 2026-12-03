import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  compareVersions,
  readLatestRelease,
  refreshLatestRelease,
  releaseNotice,
  type NpmResult,
} from '../packages/cli/dist/release.js';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-03T12:00:00Z');

async function folder(t: TestContext) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'tracemetis-release-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function record(work: string, release: object) {
  await mkdir(work, { recursive: true });
  await writeFile(join(work, 'latest-release.json'), JSON.stringify(release));
}

/** A notice for an npm-installed 0.1.0, counting the background checks it starts. */
async function setup(t: TestContext, folders: readonly string[] = ['lib', 'node_modules']) {
  const top = await folder(t);
  const work = join(top, 'work');
  const checks: string[] = [];
  const options = {
    root: join(top, ...folders, 'tracemetis'),
    workDirectory: work,
    env: {},
    interactive: true,
    now,
    check: (directory: string) => void checks.push(directory),
  };
  return { work, checks, options };
}

test('versions order as npm orders them', () => {
  const ordered = [
    '0.0.0',
    '0.1.0-dev.0',
    '0.1.0-dev.2',
    '0.1.0-dev.10',
    '0.1.0-rc.1',
    '0.1.0',
    '0.1.1',
    '0.10.0',
    '1.0.0',
  ];
  for (let i = 0; i < ordered.length; i++)
    for (let j = 0; j < ordered.length; j++)
      assert.equal(
        Math.sign(compareVersions(ordered[i]!, ordered[j]!)),
        Math.sign(i - j),
        `${ordered[i]} against ${ordered[j]}`,
      );
  assert.equal(compareVersions('1.2.3+build.5', '1.2.3'), 0);
});

test('a check records the latest release and keeps the last one when npm fails', async (t) => {
  const work = join(await folder(t), 'work');
  const answer = (result: NpmResult) => async () => result;
  await refreshLatestRelease(work, answer({ code: 0, stdout: '"0.2.0"\n', stderr: '' }));
  const first = await readLatestRelease(work);
  assert.equal(first?.version, '0.2.0');
  assert.ok(Date.now() - Date.parse(first!.checkedAt) < 60_000);

  await refreshLatestRelease(work, answer({ code: 1, stdout: '', stderr: 'ENOTFOUND' }));
  assert.equal((await readLatestRelease(work))?.version, '0.2.0');
  await refreshLatestRelease(work, answer({ code: 0, stdout: '"0.3.0; rm -rf /"', stderr: '' }));
  assert.equal((await readLatestRelease(work))?.version, '0.2.0');
});

test('a known newer release shows a line, and a day-old answer is checked again', async (t) => {
  const { work, checks, options } = await setup(t);
  assert.equal(await releaseNotice(['web'], '0.1.0', options), undefined);
  assert.deepEqual(checks, [work]);

  await record(work, {
    version: '0.2.0',
    checkedAt: new Date(now.getTime() - 60_000).toISOString(),
  });
  assert.equal(
    await releaseNotice(['web'], '0.1.0', options),
    'TraceMetis 0.2.0 is available (this is 0.1.0); run "tracemetis upgrade" to install it.\n',
  );
  assert.equal(checks.length, 1);
  assert.equal(await releaseNotice(['sessions', 'list'], '0.2.0', options), undefined);
  assert.equal(await releaseNotice(['sessions', 'list'], '0.3.0-dev.0', options), undefined);

  for (const checkedAt of [now.getTime() - 2 * DAY, now.getTime() + DAY]) {
    await record(work, { version: '0.2.0', checkedAt: new Date(checkedAt).toISOString() });
    assert.match((await releaseNotice([], '0.1.0', options))!, /0\.2\.0 is available/);
  }
  assert.equal(checks.length, 3);

  await record(work, { version: '<script>', checkedAt: now.toISOString() });
  assert.equal(await releaseNotice([], '0.1.0', options), undefined);
});

test('an npx copy is told to run the latest release through npx', async (t) => {
  const { work, options } = await setup(t, ['.npm', '_npx', 'a1b2', 'node_modules']);
  await record(work, { version: '0.2.0', checkedAt: now.toISOString() });
  assert.match(
    (await releaseNotice(['web'], '0.1.0', options))!,
    /"npx tracemetis@latest" runs it/,
  );
});

test('scripts, CI, source checkouts, opt-outs and upgrade itself neither check nor notify', async (t) => {
  const { work, checks, options } = await setup(t);
  await record(work, { version: '0.2.0', checkedAt: '2020-01-01T00:00:00Z' });
  const source = await setup(t, ['checkout', 'packages']);
  for (const [args, quiet] of [
    [['web'], { interactive: false }],
    [['web'], { env: { CI: 'true' } }],
    [['web'], { env: { TRACEMETIS_NO_UPDATE_CHECK: '1' } }],
    [['upgrade'], {}],
    [['web'], { root: source.options.root }],
  ] as const)
    assert.equal(await releaseNotice(args, '0.1.0', { ...options, ...quiet }), undefined);
  assert.deepEqual(checks, []);
});

test('the background check runs detached and does not hold up the command', async (t) => {
  if (process.platform === 'win32') return t.skip('the fake npm is a shell script');
  const top = await folder(t);
  const bin = join(top, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'npm'), `#!/bin/sh\nsleep 1\necho '"9.9.9"'\n`);
  await chmod(join(bin, 'npm'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  t.after(() => void (process.env.PATH = path));
  const work = join(top, 'work');
  const options = { root: join(top, 'node_modules', 'tracemetis'), workDirectory: work, env: {} };

  const interactive = { ...options, interactive: true };
  assert.equal(await releaseNotice(['web'], '0.1.0', interactive), undefined);
  assert.equal((await readLatestRelease(work))?.version, undefined);
  let release;
  for (let i = 0; i < 100 && !release?.version; i++) {
    await new Promise((r) => setTimeout(r, 100));
    release = await readLatestRelease(work);
  }
  assert.equal(release?.version, '9.9.9');
  assert.equal(
    await releaseNotice(['web'], '0.1.0', interactive),
    'TraceMetis 9.9.9 is available (this is 0.1.0); run "tracemetis upgrade" to install it.\n',
  );
});

test('the command prints nothing extra without a terminal', async () => {
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [join(import.meta.dirname, '../packages/cli/dist/bin.js'), '--version'],
    { env: { ...process.env, TRACEMETIS_WORK_DIR: join(tmpdir(), 'tracemetis-no-such-work') } },
  );
  assert.match(stdout, /^\d+\.\d+\.\d+\S*\n$/);
  assert.equal(stderr, '');
  await assert.rejects(readFile(join(tmpdir(), 'tracemetis-no-such-work', 'latest-release.json')));
});
