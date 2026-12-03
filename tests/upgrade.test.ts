import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runCli } from 'tracemetis';
import type { NpmResult } from '../packages/cli/dist/release.js';
import { runUpgrade } from '../packages/cli/dist/upgrade.js';

const base = await realpath(await mkdtemp(join(tmpdir(), 'tracemetis-upgrade-')));
process.env.TRACEMETIS_WORK_DIR = join(base, 'work');
test.after(() => rm(base, { recursive: true, force: true }));

async function installation(t: TestContext, folders: readonly string[], latest: unknown) {
  const top = await mkdtemp(join(base, 'copy-'));
  t.after(() => rm(top, { recursive: true, force: true }));
  const root = join(top, ...folders, 'tracemetis');
  await mkdir(root, { recursive: true });
  const manifest = (version: string) =>
    writeFile(join(root, 'package.json'), JSON.stringify({ name: 'tracemetis', version }));
  await manifest('0.1.0');
  const calls: string[][] = [];
  const ok = (stdout: string): NpmResult => ({ code: 0, stdout, stderr: '' });
  const host = {
    root,
    async npm(args: readonly string[]) {
      calls.push([...args]);
      if (args[0] === 'view') return ok(JSON.stringify(latest) + '\n');
      if (args[0] === 'root') return ok(join(top, 'global', 'node_modules') + '\n');
      await manifest(args[2]!.split('@')[1]!);
      return ok('');
    },
  };
  const out = { stdout: '', stderr: '' };
  const output = {
    stdout: (text: string) => void (out.stdout += text),
    stderr: (text: string) => void (out.stderr += text),
  };
  return { root, host, calls, out, output };
}

test('a global npm copy installs the exact release it checked', async (t) => {
  const run = await installation(t, ['global', 'node_modules'], '0.2.0');
  assert.equal(await runUpgrade(['--check'], run.output, '0.1.0', run.host), 0);
  assert.match(run.out.stdout, /TraceMetis 0\.2\.0 is available; this is 0\.1\.0/);
  assert.match(run.out.stdout, /Run "tracemetis upgrade"/);
  assert.ok(!run.calls.some((c) => c[0] === 'install'));

  run.out.stdout = '';
  assert.equal(await runUpgrade([], run.output, '0.1.0', run.host), 0);
  assert.deepEqual(run.calls.at(-1), ['install', '--global', 'tracemetis@0.2.0']);
  assert.match(run.out.stdout, /Upgraded TraceMetis from 0\.1\.0 to 0\.2\.0/);
  assert.equal(JSON.parse(await readFile(join(run.root, 'package.json'), 'utf8')).version, '0.2.0');
  assert.equal(run.out.stderr, '');
});

test('an up-to-date or newer copy installs nothing', async (t) => {
  const run = await installation(t, ['global', 'node_modules'], '0.1.0');
  assert.equal(await runUpgrade([], run.output, '0.1.0', run.host), 0);
  assert.match(run.out.stdout, /0\.1\.0 is the latest release/);
  assert.equal(await runUpgrade([], run.output, '0.2.0-dev.0', run.host), 0);
  assert.match(run.out.stdout, /\(0\.2\.0-dev\.0\) is newer than the latest release, 0\.1\.0/);
  assert.deepEqual(
    run.calls.map((c) => c[0]),
    ['view', 'view'],
  );
});

test('copies that npm install --global does not manage are left alone', async (t) => {
  for (const [folders, advice] of [
    [['.npm', '_npx', 'a1b2', 'node_modules'], /npx tracemetis@latest/],
    [['project', 'node_modules'], /not in npm's global folder.*npm install tracemetis@latest/],
    [['checkout', 'packages'], /not from an npm installation.*git pull/],
  ] as const) {
    const run = await installation(t, folders, '0.2.0');
    assert.equal(await runUpgrade([], run.output, '0.1.0', run.host), 1);
    assert.match(run.out.stderr, advice);
    assert.equal(await runUpgrade(['--check'], run.output, '0.1.0', run.host), 0);
    assert.match(run.out.stdout, advice);
    assert.ok(!run.calls.some((c) => c[0] === 'install'), folders.join('/'));
  }
});

test('a running service or an unusable registry answer stops the upgrade', async (t) => {
  const run = await installation(t, ['global', 'node_modules'], '0.2.0');
  const work = process.env.TRACEMETIS_WORK_DIR!;
  await mkdir(work, { recursive: true });
  await writeFile(
    join(work, 'service.json'),
    JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:1/', port: 1, token: 'x' }),
  );
  t.after(() => rm(join(work, 'service.json'), { force: true }));
  assert.equal(await runUpgrade([], run.output, '0.1.0', run.host), 1);
  assert.match(run.out.stderr, new RegExp(`running \\(process ${process.pid}\\).*Stop it`));
  assert.ok(!run.calls.some((c) => c[0] === 'install'));

  for (const latest of ['0.2.0 && echo hacked', null, 'latest']) {
    const odd = await installation(t, ['global', 'node_modules'], latest);
    assert.equal(await runUpgrade([], odd.output, '0.1.0', odd.host), 1);
    assert.match(odd.out.stderr, /no release of tracemetis on its latest tag/);
    assert.deepEqual(odd.calls, [['view', 'tracemetis@latest', 'version', '--json']]);
  }
});

test('the upgrade command parses its options before reaching npm', async () => {
  const out = { stdout: '', stderr: '' };
  const output = {
    stdout: (text: string) => void (out.stdout += text),
    stderr: (text: string) => void (out.stderr += text),
  };
  assert.equal(await runCli(['upgrade', '--help'], '0.1.0', output), 0);
  assert.match(out.stdout, /^Usage: tracemetis upgrade \[--check\]/);
  assert.equal(await runCli(['upgrade', '--force'], '0.1.0', output), 2);
  assert.match(out.stderr, /^Usage: tracemetis upgrade/);
  assert.equal(await runCli(['upgrade', 'now'], '0.1.0', output), 2);
});
