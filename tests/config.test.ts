import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../packages/cli/dist/bin.js', import.meta.url));
const example = fileURLToPath(new URL('../examples/sdk-smoke/', import.meta.url));

async function sandbox(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tracemetis-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, '.tracemetis', 'config.json');
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    TRACEMETIS_WORK_DIR: join(dir, 'work'),
  };
  function run(args: string[], input?: string) {
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const proc = execFile(process.execPath, [cli, ...args], { env }, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(err);
          return;
        }
        resolve({ code: typeof err?.code === 'number' ? err.code : 0, stdout, stderr });
      });
      proc.stdin!.end(input);
    });
  }
  const config = (...args: string[]) => run(['config', ...args]);
  return { dir, file, config, run };
}

test('config reads and writes across processes, masks listed secrets and replaces credentials', async (t) => {
  const { config, run, file } = await sandbox(t);
  assert.equal((await config('--list')).stdout, '');
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.equal((await config('--global', 'engine', 'anyagent')).code, 0);
  assert.equal((await config('engine')).stdout, 'anyagent\n');
  assert.equal(
    (await config('set', '--global', 'service.Team.baseurl', 'https://gateway.example')).code,
    0,
  );
  assert.equal(
    (await run(['config', 'set', '--stdin', 'service.Team.apiKey'], 'temporary-demo-key\n')).code,
    0,
  );
  assert.equal((await config('get', 'service.Team.apiKey')).stdout, 'temporary-demo-key\n');
  const listed = (await config('list')).stdout;
  assert.match(listed, /service.Team.apiKey=\[redacted\]/);
  assert.doesNotMatch(listed, /temporary-demo-key/);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await config('service.Team.apiKeyEnv', 'TEAM_KEY')).code, 0);
  const json = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(json.services.Team, {
    baseURL: 'https://gateway.example',
    apiKey: { env: 'TEAM_KEY' },
  });
  assert.equal((await config('--get', 'service.Team.apiKeyEnv')).stdout, 'TEAM_KEY\n');
  assert.equal((await config('--unset', 'service.Team.apiKeyEnv')).code, 0);
  assert.equal((await config('get', 'service.Team.apiKeyEnv')).code, 1);
  assert.equal((await config('unset', 'service.Team.baseURL')).code, 0);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).services, {});
});

test('failed, interrupted and competing edits preserve the config and do not print its secrets', async (t) => {
  const { file, config } = await sandbox(t);
  await mkdir(dirname(file));
  await writeFile(file, '{"apiKey":"hidden-value",');
  const bad = await config('engine', 'cli');
  assert.equal(bad.code, 1);
  assert.doesNotMatch(bad.stderr, /hidden-value/);
  assert.equal(await readFile(file, 'utf8'), '{"apiKey":"hidden-value",');
  await writeFile(file, '{}\n');
  await writeFile(file + '.lock', 'pending-owner');
  assert.equal((await config('set', 'engine', 'cli')).code, 1);
  assert.equal(await readFile(file + '.lock', 'utf8'), 'pending-owner');
  await rm(file + '.lock');
  assert.equal(
    (await config('service.a.baseurl', 'https://user:hidden-value@example.org')).code,
    1,
  );
  assert.equal((await config('engine', 'bogus')).code, 1);
  assert.equal(await readFile(file, 'utf8'), '{}\n');
  await assert.rejects(stat(file + '.lock'), { code: 'ENOENT' });
});

test('analyze-goals resolves saved endpoint models and role overrides, resumes after key rotation, and honors --services', async (t) => {
  const { dir, file, config, run } = await sandbox(t);
  const runDir = join(dir, 'run');
  const out = join(dir, 'session.goals.json');
  const args = [
    'analyze-goals',
    'claude-code',
    join(example, 'trace.jsonl'),
    '--standards_dir',
    join(example, 'standards'),
    '--out',
    out,
    '--run_dir',
    runDir,
  ];
  // Use a verified checkpoint for an offline CLI round trip. Resolution must match
  // the manifest before the pipeline may read a completed batch.
  await cp(join(example, 'run-final'), runDir, { recursive: true });
  const path = join(runDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  const endpoint = {
    baseURL: 'https://gateway.example',
    model: manifest.labeler.model,
    type: 'litellm',
  };
  const bindingHash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  Object.assign(manifest, {
    inputPath: join(example, 'trace.jsonl'),
    labelService: 'test',
    reviewService: 'test',
    serviceHash: bindingHash([endpoint, endpoint]),
  });
  await writeFile(path, JSON.stringify(manifest));
  await mkdir(dirname(file));
  await writeFile(
    file,
    JSON.stringify({
      engine: 'anyagent',
      service: 'test',
      review_model: manifest.reviewer.model,
      services: { test: { ...endpoint, apiKey: 'test-key-one' } },
    }),
  );
  const analyze = (...extra: string[]) => run([...args, '--resume', ...extra]);
  assert.equal((await analyze()).code, 0);
  assert.equal((await config('service.test.apiKey', 'test-key-two')).code, 0);
  assert.equal((await config('label_service', 'not-configured')).code, 0);
  assert.match((await analyze()).stderr, /Unknown model service/);
  assert.equal((await analyze('--service', 'test')).code, 0);
  assert.equal(
    (await analyze('--service', 'wrong', '--label_service', 'test', '--review_service', 'test'))
      .code,
    0,
  );
  assert.match(
    (await analyze('--service', 'test', '--review_model', 'different')).stderr,
    /do not match manifest/,
  );
  assert.equal((await config('service.test.baseURL', 'https://changed.example')).code, 0);
  assert.match((await analyze('--service', 'test')).stderr, /do not match manifest/);
  const serviceFile = join(dir, 'services.json');
  const external = { ...endpoint, apiKey: { env: 'TEST_SERVICE_KEY' } };
  await writeFile(serviceFile, JSON.stringify({ test: external }));
  assert.equal((await analyze('--services', serviceFile, '--service', 'test')).code, 0);
  // Older manifests hashed the original --services JSON including the env reference.
  await writeFile(
    path,
    JSON.stringify({ ...manifest, serviceHash: bindingHash([external, external]) }),
  );
  assert.equal((await analyze('--services', serviceFile, '--service', 'test')).code, 0);
  assert.equal(
    await readFile(out, 'utf8'),
    await readFile(join(example, 'session.goals.json'), 'utf8'),
  );
});
