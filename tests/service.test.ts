import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { webToken } from '../packages/cli/dist/service.js';

test('the web token survives restarts, stays private and changes only when rotated', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracemetis-service-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  const file = join(work, 'web-token');
  const mode = async () => (await stat(file)).mode & 0o777;

  const first = await webToken(work);
  assert.match(first, /^[A-Za-z0-9_-]{32}$/);
  assert.equal((await readFile(file, 'utf8')).trim(), first);
  assert.equal(await mode(), 0o600);
  assert.equal(await webToken(work), first);

  await chmod(file, 0o644);
  assert.equal(await webToken(work), first);
  assert.equal(await mode(), 0o600);

  const rotated = await webToken(work, true);
  assert.notEqual(rotated, first);
  assert.equal(await webToken(work), rotated);
  assert.equal(await mode(), 0o600);

  await writeFile(file, 'short\n');
  const replaced = await webToken(work);
  assert.notEqual(replaced, rotated);
  assert.match(replaced, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(await mode(), 0o600);
});
