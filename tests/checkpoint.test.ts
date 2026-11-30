import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import {
  createActionIntentCheck,
  type ActionIntent,
  type Checkpoint,
  type TraceEvent,
} from '@tracemetis/core';
import { LocalArtifactStore } from '@tracemetis/local-store';
import {
  claudeCodeSource,
  codexSource,
  groupActions,
  updateTrajectory,
  type TrajectoryFormat,
  type TrajectorySession,
} from '@tracemetis/trajectory';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/dist/bin.js', import.meta.url));
const context = {
  runId: 'test',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tracemetis-checkpoint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function runCli(
  format: TrajectoryFormat,
  file: string,
  directory?: string,
  env = process.env,
) {
  const args = [cli, 'trajectory', format, file];
  if (directory) args.push('--work-dir', directory);
  const { stdout } = await exec(process.execPath, args, { env });
  return JSON.parse(stdout) as {
    runId: string;
    actionsView: string;
    revision: number;
    eventsRead: number;
    events: number;
    actions: number;
  };
}

async function intents(session: TrajectorySession): Promise<readonly ActionIntent[]> {
  let excerpts: readonly ActionIntent[] = [];
  const check = createActionIntentCheck({
    id: 'test.inspect',
    version: '1',
    execution: 'deterministic',
    target: 'trace.actions',
    async check(_, inputs) {
      excerpts = inputs.intents;
      return [];
    },
  });
  await check.check(
    session.actions,
    { 'trace.events': session.events, 'trace.actions': session.actions },
    { ...context, sessionId: session.sessionId, locale: 'en', revision: 1 },
  );
  return excerpts;
}

function byteRange(event: TraceEvent) {
  const m = /^bytes:(\d+)-(\d+)$/.exec(event.source.locator);
  assert.ok(m);
  return { start: Number(m[1]), end: Number(m[2]) };
}

// Claude Code transcript: pending reasoning followed by the second call in a group.
const claudeFixture = Buffer.from(
  [
    { type: 'user', uuid: 'u1', message: { content: 'Inspect a and b' } },
    {
      type: 'assistant',
      uuid: 'a1',
      message: {
        content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'a' } }],
      },
    },
    {
      type: 'assistant',
      uuid: 'a2',
      message: { content: [{ type: 'thinking', thinking: 'Next I will inspect B.' }] },
    },
    {
      type: 'assistant',
      uuid: 'a3',
      message: {
        content: [{ type: 'tool_use', id: 'b', name: 'Read', input: { file_path: 'b' } }],
      },
    },
    {
      type: 'user',
      uuid: 'r1',
      message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'late result' }] },
    },
    {
      type: 'user',
      uuid: 'r2',
      message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'b' }] },
    },
    { type: 'assistant', uuid: 'a4', message: { content: [{ type: 'text', text: 'Done' }] } },
  ]
    .map((row) => JSON.stringify({ sessionId: 'fixture', cwd: '/work/project', ...row }) + '\n')
    .join(''),
);

// Codex rollout: pending reasoning followed by the second call in a group.
const codexFixture = Buffer.from(
  [
    { type: 'session_meta', payload: { id: 'fixture', cwd: '/work/project' } },
    { type: 'turn_context', payload: { turn_id: 'one' } },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'a',
        name: 'read',
        arguments: '{"file_path":"a"}',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Next I will inspect B.' }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'b',
        name: 'read',
        arguments: '{"file_path":"b"}',
      },
    },
    {
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'a', output: 'late result' },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Done' }],
      },
    },
  ]
    .map((row) => JSON.stringify(row) + '\n')
    .join(''),
);

for (const format of ['claude-code', 'codex'] as const) {
  test(`${format} restart reads only appended records and reproduces one-shot actions and check evidence`, async (t) => {
    const dir = await scratch(t);
    const file = join(dir, 'trace.jsonl');
    const directory = join(dir, 'checkpoints');
    const sample = format === 'codex' ? process.env.TRACEMETIS_TEST_CODEX_ROLLOUT : undefined;
    const bytes = sample
      ? await readFile(sample)
      : format === 'claude-code'
        ? claudeFixture
        : codexFixture;
    await writeFile(file, bytes);
    const adapter = format === 'claude-code' ? claudeCodeSource : codexSource;
    const events: TraceEvent[] = [];
    for await (const batch of adapter.read(
      { uri: pathToFileURL(file).href, locator: 'file' },
      context,
    ))
      events.push(...batch.events);
    const full = { sessionId: events[0]!.sessionId, events, actions: groupActions(events) };
    const expectedIntents = await intents(full);
    const byId = new Map(events.map((e) => [e.id, e]));
    const candidates = expectedIntents.filter(
      (i) =>
        byteRange(byId.get(i.reasoningEventId)!).end < byteRange(byId.get(i.actionEventId)!).start,
    );
    assert.ok(
      candidates.length,
      'Fixture must include an intent followed by an action in a later record',
    );
    const crossing = candidates[Math.floor(candidates.length / 2)]!;
    // The old prefix includes reasoning and part of the following call. Keep the inode when appending.
    const split = byteRange(byId.get(crossing.actionEventId)!).start + 3;
    const prefixCount = events.filter((e) => byteRange(e).end <= split).length;
    await writeFile(file, bytes.subarray(0, split));
    const first = await runCli(format, file, directory);
    assert.equal(first.revision, 1);
    assert.equal(first.eventsRead, prefixCount);
    const firstView = await readFile(first.actionsView, 'utf8');
    await appendFile(file, bytes.subarray(split));
    const second = await runCli(format, file, directory);
    assert.equal(second.revision, 2);
    assert.equal(second.eventsRead, events.length - prefixCount);
    assert.equal(second.events, events.length);
    assert.equal(second.actions, full.actions.length);
    assert.equal(first.actionsView, second.actionsView);
    const project = dirname(first.actionsView);
    const records = async (suffix: string) =>
      (await readFile(join(project, 'trace.' + suffix), 'utf8'))
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
    assert.deepEqual(await records('actions.jsonl'), full.actions);
    assert.deepEqual(await records('events.jsonl'), events);
    assert.equal(
      await readFile(join(project, '.history', 'trace', '1', 'trace.actions_view.md'), 'utf8'),
      firstView,
    );
    const idle = await runCli(format, file, directory);
    assert.equal(idle.eventsRead, 0);
    assert.equal(idle.revision, 2);

    // Open the production store again. A no-op returns the committed actions without regrouping.
    const store = new LocalArtifactStore(directory);
    try {
      const update = await updateTrajectory(
        format,
        file,
        { ...context, runId: first.runId },
        store,
      );
      assert.equal(update.eventsRead, 0);
      assert.equal(update.checkpoint?.revision, 2);
      assert.equal(update.sessions.length, 1);
      const restored = update.sessions[0]!;
      assert.ok(
        isDeepStrictEqual(restored.events, events),
        'event values, order and source ranges',
      );
      assert.ok(
        isDeepStrictEqual(restored.actions, full.actions),
        'complete action values and evidence IDs',
      );
      assert.ok(
        isDeepStrictEqual(await intents(restored), expectedIntents),
        'complete check-only intent associations',
      );
      t.diagnostic(
        `${format}: ${prefixCount} + ${second.eventsRead} events, ${full.actions.length} actions, ${expectedIntents.length} intent excerpts`,
      );
      await appendFile(file, '{malformed}\n');
      await assert.rejects(runCli(format, file, directory), /Invalid JSON/);
      assert.deepEqual(await store.loadCheckpoint(first.runId, context), update.checkpoint);
    } finally {
      store.close();
    }
  });
}

test('a log a sync tool replaces by rename resumes when it grew and converts afresh when it changed', async (t) => {
  const dir = await scratch(t);
  const file = join(dir, 'trace.jsonl');
  const directory = join(dir, 'checkpoints');
  const row = (i: number, text = 'Step ' + i) =>
    JSON.stringify({
      sessionId: 'synced',
      uuid: 'm' + i,
      type: 'assistant',
      message: { content: [{ type: 'text', text }] },
    }) + '\n';
  const replace = async (text: string) => {
    await writeFile(file + '.tmp', text);
    await rename(file + '.tmp', file);
  };
  await writeFile(file, row(0) + row(1) + row(2));
  const first = await runCli('claude-code', file, directory);
  assert.equal(first.eventsRead, 3);
  const inode = (await stat(file)).ino;
  await replace(row(0) + row(1) + row(2) + row(3));
  assert.notEqual((await stat(file)).ino, inode, 'the rename gives the log a new inode');
  const grown = await runCli('claude-code', file, directory);
  assert.equal(grown.revision, 2);
  assert.equal(grown.eventsRead, 1, 'only the appended record is read');
  assert.equal(grown.events, 4);
  await replace(row(0) + row(1, 'Step one, edited') + row(2) + row(3));
  const rewritten = await runCli('claude-code', file, directory);
  assert.equal(rewritten.revision, 3);
  assert.equal(rewritten.eventsRead, 4, 'a changed prefix is converted from the start');
  assert.equal(rewritten.events, 4);
});

test('local store rejects missing content and concurrent stale writers across processes', async (t) => {
  const dir = await scratch(t);
  const file = join(dir, 'store');
  const store = new LocalArtifactStore(file);
  try {
    const ref = await store.write(Buffer.from('test'), 'text/plain', context);
    assert.equal(Buffer.from(await store.read(ref, context)).toString(), 'test');
    const cp: Checkpoint = {
      runId: context.runId,
      revision: 1,
      configurationHash: 'test',
      artifacts: [{ key: 'test', ref }],
      stages: [],
      cursors: [],
    };
    const missing = 'a'.repeat(64);
    await assert.rejects(
      store.commitCheckpoint(
        {
          ...cp,
          artifacts: [
            { key: 'test', ref: { ...ref, contentHash: missing, uri: 'sha256:' + missing } },
          ],
        },
        null,
        context,
      ),
      /Missing checkpoint artifact/,
    );
    assert.equal(await store.loadCheckpoint(context.runId, context), null);
    await store.commitCheckpoint(cp, null, context);
    const writer = `
        import {LocalArtifactStore} from '@tracemetis/local-store';
        const store=new LocalArtifactStore(process.argv[1]);
        try {await store.commitCheckpoint(JSON.parse(process.argv[2]),1,{signal:new AbortController().signal,runId:'test'});}
        finally {store.close();}
      `;
    const run = () =>
      exec(process.execPath, [
        '--input-type=module',
        '-e',
        writer,
        file,
        JSON.stringify({ ...cp, revision: 2 }),
      ]);
    const results = await Promise.allSettled([run(), run()]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(
      String(results.find((r) => r.status === 'rejected')?.reason),
      /Stale checkpoint revision/,
    );
    assert.equal((await store.loadCheckpoint(context.runId, context))?.revision, 2);
  } finally {
    store.close();
  }
});

test('a process exit just before the revision rename leaves the previous checkpoint readable', async (t) => {
  const directory = await scratch(t);
  const store = new LocalArtifactStore(directory);
  t.after(() => store.close());
  const first: Checkpoint = {
    runId: context.runId,
    revision: 1,
    configurationHash: 'test',
    artifacts: [],
    stages: [],
    cursors: [],
  };
  await store.commitCheckpoint(first, null, context);

  // Exit after the store flushed the candidate checkpoint but before publishing it.
  const writer = `
    import fs from 'node:fs/promises';
    import {syncBuiltinESMExports} from 'node:module';
    import {basename} from 'node:path';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (basename(to) === '2') process.exit(73);
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const {LocalArtifactStore} = await import('@tracemetis/local-store');
    const store = new LocalArtifactStore(process.argv[1]);
    const cp = JSON.parse(process.argv[2]);
    await store.commitCheckpoint(cp, 1, {runId: cp.runId, signal: new AbortController().signal});
  `;
  const second = { ...first, revision: 2 };
  await assert.rejects(
    exec(process.execPath, [
      '--input-type=module',
      '-e',
      writer,
      directory,
      JSON.stringify(second),
    ]),
    { code: 73 },
  );
  assert.deepEqual(await store.loadCheckpoint(context.runId, context), first);
  await store.commitCheckpoint(second, 1, context);
  assert.deepEqual(await store.loadCheckpoint(context.runId, context), second);
});

test('CLI creates the default work directory, applies environment and flag precedence, and groups by original cwd', async (t) => {
  const dir = await scratch(t);
  const env = { ...process.env, HOME: dir, TRACEMETIS_WORK_DIR: '' };
  const stem = 'ca4af464-fe77-4c41-8c01-bd5346979251';
  const input = join(dir, stem + '.jsonl');
  const relative = join('projects', '-work-project', stem + '.actions_view.md');
  const source = (cwd: string, text: string) =>
    JSON.stringify({
      type: 'user',
      sessionId: 's',
      uuid: 'u',
      cwd,
      message: { content: text },
    }) + '\n';
  await writeFile(input, source('/work/project', 'Read the brief'));
  const first = await runCli('claude-code', input, undefined, env);
  assert.equal(first.actionsView, join(dir, '.tracemetis', relative));
  assert.match(await readFile(first.actionsView, 'utf8'), /Read the brief/);
  await appendFile(
    input,
    JSON.stringify({
      type: 'assistant',
      sessionId: 's',
      uuid: 'a',
      cwd: '/later',
      message: {
        content: [
          { type: 'thinking', thinking: 'review only' },
          { type: 'text', text: 'Done' },
        ],
      },
    }) + '\n',
  );
  const next = await runCli('claude-code', input, undefined, env);
  assert.equal(next.actionsView, first.actionsView);
  assert.equal(next.eventsRead, 2);
  const view = await readFile(next.actionsView, 'utf8');
  assert.match(view, /Done/);
  assert.doesNotMatch(view, /review only/);
  env.TRACEMETIS_WORK_DIR = join(dir, 'environment');
  const overridden = await runCli('claude-code', input, undefined, env);
  assert.equal(overridden.actionsView, join(env.TRACEMETIS_WORK_DIR, relative));
  const explicit = join(dir, 'explicit');
  const codex = join(dir, stem + '.rollout.jsonl');
  await writeFile(codex, codexFixture);
  const result = await runCli('codex', codex, explicit, env);
  assert.equal(
    result.actionsView,
    join(explicit, 'projects', '-work-project', stem + '.rollout.actions_view.md'),
  );
  // A second input with the same project and filename keeps both action views.
  const copy = join(dir, 'other', stem + '.jsonl');
  await mkdir(dirname(copy));
  await writeFile(copy, source('/work/project', 'Second log'));
  const other = await runCli('claude-code', copy, undefined, env);
  assert.notEqual(other.actionsView, overridden.actionsView);
  assert.equal(dirname(other.actionsView), dirname(overridden.actionsView));
  assert.match(await readFile(other.actionsView, 'utf8'), /Second log/);
  assert.equal(await readFile(overridden.actionsView, 'utf8'), view);
});
