import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { GoalRun, type GoalRunView } from '../packages/cli/dist/goal-run.js';
import { runGoalAnalysis } from '../packages/cli/dist/analyze.js';
import { CliModelProvider } from '@tracemetis/model-cli';
import type { ModelRequest, ModelResponse, SessionStageContext } from '@tracemetis/core';

const context: SessionStageContext = {
  runId: 'run',
  sessionId: '',
  revision: 1,
  locale: 'zh-CN',
  signal: new AbortController().signal,
  budget: {
    maxModelCalls: 20,
    maxInputTokens: 100000,
    maxOutputTokens: 100000,
    maxRepairRounds: 0,
  },
};
type Input = {
  from: number;
  to: number;
  last: boolean;
  newActions: { action: string; description: string }[];
  updatedActions: { action: string; description: string }[];
  previous: { goals?: { id: string }[] };
  state: { pending: Record<string, string> };
};

function fixtureModel() {
  const labels: Input[] = [];
  let failures = 0,
    rejects = 0;
  const generate = async (request: ModelRequest): Promise<ModelResponse> => {
    const reviewer = request.messages[0]!.content.includes('Independently check');
    const input = JSON.parse(request.messages.at(-1)!.content) as Input;
    let value: unknown;
    if (reviewer) {
      value = {
        issues:
          rejects-- > 0 ? [{ code: 'goal.semantic', severity: 'error', message: '补充证据' }] : [],
      };
    } else {
      labels.push(input);
      if (failures-- > 0) throw new Error('fixture model interrupted');
      const previous = !!input.previous.goals?.length;
      const trigger =
        input.updatedActions[0]?.action ?? input.newActions.at(-1)?.action ?? 'a' + input.to;
      const changes: string[] = [];
      const assignments: { action: string; target: string; why: string; pending?: string }[] =
        input.newActions.map((a) => ({ action: a.action, target: 'g1', why: a.description }));
      for (const a of input.updatedActions) {
        assignments.push({ action: a.action, target: 'g1', why: '新证据：' + a.description });
        changes.push(a.action);
      }
      if (!previous && !input.last && assignments[0]) assignments[0].pending = '等待后续结果';
      if (input.last)
        for (const action of Object.keys(input.state.pending)) {
          if (!assignments.some((a) => a.action === action))
            assignments.push({ action, target: 'g1', why: '结果已确认' });
          changes.push(action);
        }
      if (previous && input.last) changes.push('g1');
      value = {
        goals: !previous
          ? [
              {
                id: 'g1',
                title: '完成任务',
                evidence: [{ action: 'a1' }],
                ...(input.last
                  ? {
                      status: 'achieved',
                      outcome: {
                        text: '任务完成',
                        basis: 'observed',
                        evidence: [{ action: trigger }],
                      },
                    }
                  : {}),
              },
            ]
          : input.last
            ? [
                {
                  id: 'g1',
                  status: 'achieved',
                  outcome: { text: '任务完成', basis: 'observed', evidence: [{ action: trigger }] },
                },
              ]
            : [],
        assignments,
        progress: { g1: '已观察 ' + input.to + ' 个动作' },
        changes: changes.length
          ? [{ targets: [...new Set(changes)], trigger, why: '根据新增证据更新' }]
          : [],
      };
    }
    return { model: 'fixture', content: JSON.stringify(value), inputTokens: 1, outputTokens: 1 };
  };
  return {
    generate,
    labels,
    fail: () => {
      failures = 1;
    },
    reject: () => {
      rejects = 1;
    },
  };
}

const message = (n: number) => ({
  sessionId: 'live',
  uuid: 'm' + n,
  type: 'assistant',
  message: { content: [{ type: 'text', text: '动作 ' + n }] },
});
const jsonl = (rows: readonly unknown[]) => rows.map((r) => JSON.stringify(r) + '\n').join('');
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'goal-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'trace.jsonl');
  await writeFile(file, '');
  const model = fixtureModel();
  const updates: GoalRunView[] = [];
  async function open(name = 'run', rounds = 1, format: 'claude-code' | 'codex' = 'claude-code') {
    const directory = join(root, name);
    await mkdir(directory, { recursive: true });
    return GoalRun.open({
      directory,
      input: file,
      format,
      context,
      rounds,
      materials: {},
      models: (_directory, actions, events) => ({
        labeler: {
          provider: model,
          model: 'fixture',
          standards: '',
          maxOutputTokens: 1000,
          actionSources: Object.fromEntries(
            actions.map((a) => [a.id, events.find((e) => e.id === a.id)!.source]),
          ),
        },
        reviewer: { provider: model, model: 'fixture', standards: '', maxOutputTokens: 1000 },
        async close() {},
      }),
      async onUpdate(view) {
        updates.push(view);
      },
    });
  }
  return { root, file, model, updates, open };
}

test('complete replay and appended reads publish the same successive trees without future actions', async (t) => {
  const f = await fixture(t);
  const rows = Array.from({ length: 25 }, (_, i) => message(i));
  await writeFile(f.file, jsonl(rows));
  const full = await f.open('full');
  const fullView = await full.update(true);
  assert.deepEqual(
    fullView.batches.map((b) => [b.record.from, b.record.to, b.record.last]),
    [
      [1, 8, false],
      [9, 16, false],
      [17, 24, false],
      [25, 25, true],
    ],
  );
  assert.deepEqual(
    f.model.labels.map((i) => i.to),
    [8, 16, 24, 25],
  );
  assert.doesNotMatch(JSON.stringify(f.model.labels[0]), /动作 8"/);
  await writeFile(f.file, jsonl(rows.slice(0, 3)));
  let live = await f.open('live');
  assert.equal((await live.update()).batches.length, 0);
  for (const [start, end] of [
    [3, 9],
    [9, 17],
    [17, 25],
  ]) {
    await appendFile(f.file, jsonl(rows.slice(start, end)));
    live = await f.open('live');
    await live.update();
  }
  const before = f.model.labels.length;
  const idle = await live.update();
  assert.equal(f.model.labels.length, before);
  assert.equal(idle.bufferedActions, 1);
  assert.equal(idle.checkpoint.finished, false);
  assert.ok(idle.batches.at(-1)!.result.state.pending.a1);
  const final = await live.update(true);
  assert.deepEqual(
    final.batches.map((b) => b.result.snapshot),
    fullView.batches.map((b) => b.result.snapshot),
  );
  assert.deepEqual(final.batches.at(-1)!.result.state.pending, {});
  assert.equal(final.checkpoint.finished, true);
  await live.update(true);
  assert.equal(f.model.labels.length, before + 1);
});

test('late tool results revise an existing assignment while action count is unchanged', async (t) => {
  const f = await fixture(t);
  const call = {
    sessionId: 'live',
    uuid: 'tool',
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'call', name: 'Write', input: { file_path: 'report' } }],
    },
  };
  await writeFile(f.file, jsonl([call, ...Array.from({ length: 8 }, (_, i) => message(i))]));
  const run = await f.open();
  await run.update();
  assert.equal(run.view.batches.length, 1);
  await appendFile(
    f.file,
    jsonl([
      {
        sessionId: 'live',
        uuid: 'result',
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'call', is_error: true, content: 'failed' },
          ],
        },
      },
    ]),
  );
  await run.update();
  assert.equal(run.view.observedActions, 9);
  assert.equal(run.view.batches.length, 2);
  const input = f.model.labels.at(-1)!;
  assert.deepEqual(input.newActions, []);
  assert.deepEqual(
    input.updatedActions.map((a) => a.action),
    ['a1'],
  );
  assert.match(input.updatedActions[0]!.description, /failed/);
  assert.equal(run.view.batches.at(-1)!.result.diff.assignments[0]!.revised, true);
  const restored = await f.open();
  await restored.update();
  assert.equal(restored.view.batches.length, 2);
});

test('a completed tree can continue after an append that extends its last action', async (t) => {
  const f = await fixture(t);
  const tool = (id: string) => ({
    sessionId: 'live',
    uuid: id,
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: id } }] },
  });
  await writeFile(f.file, jsonl([tool('first')]));
  const run = await f.open();
  await run.update(true);
  await appendFile(f.file, jsonl([tool('second')]));
  await run.update();
  assert.equal(run.view.observedActions, 1);
  assert.equal(run.view.checkpoint.finished, false);
  assert.deepEqual(
    f.model.labels.at(-1)!.updatedActions.map((a) => a.action),
    ['a1'],
  );
  await run.update(true);
  assert.equal(run.view.checkpoint.finished, true);
  assert.deepEqual(f.model.labels.at(-1)!.newActions, []);
});

test('incomplete trailing UTF-8 and JSON stay buffered and prevent finalization', async (t) => {
  const f = await fixture(t);
  const bytes = Buffer.from(jsonl([message(1)]));
  const split = bytes.indexOf(Buffer.from('动作')) + 1;
  await writeFile(f.file, bytes.subarray(0, split));
  let run = await f.open();
  await run.update();
  assert.equal(f.model.labels.length, 0);
  await assert.rejects(run.update(true), /incomplete trailing/);
  await appendFile(f.file, bytes.subarray(split));
  run = await f.open();
  await run.update(true);
  assert.equal(run.view.batches.at(-1)!.result.snapshot.assignments.length, 1);
});

test('interrupted model calls preserve committed batches and buffered input across restart', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl(Array.from({ length: 9 }, (_, i) => message(i))));
  let run = await f.open();
  await run.update();
  const first = run.view.batches[0]!.result.snapshot;
  f.model.fail();
  await appendFile(f.file, jsonl(Array.from({ length: 8 }, (_, i) => message(i + 9))));
  await assert.rejects(run.update(), /interrupted/);
  run = await f.open();
  assert.equal(run.view.batches.length, 1);
  await run.update(true);
  assert.deepEqual(run.view.batches[0]!.result.snapshot, first);
  assert.deepEqual(
    f.model.labels.map((i) => i.from),
    [1, 9, 9, 17],
  );
});

test('source rewrites and truncation fail before any new model call', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl(Array.from({ length: 9 }, (_, i) => message(i))));
  const run = await f.open();
  await run.update();
  const bytes = await readFile(f.file, 'utf8');
  const count = f.model.labels.length;
  await writeFile(f.file, bytes.replace('动作 0', '动作 X'));
  await assert.rejects(run.update(), /trace bytes changed/);
  await writeFile(f.file, '');
  await assert.rejects(run.update(), /Invalid cursor/);
  assert.equal(f.model.labels.length, count);
});

test('final semantic repair keeps the tree revision and cumulative round history', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl([message(1)]));
  f.model.reject();
  let run = await f.open();
  await run.update(true);
  assert.equal(run.view.batches[0]!.result.accepted, false);
  run = await f.open('run', 2);
  await run.update(true);
  assert.equal(run.view.batches.length, 1);
  assert.equal(run.view.batches[0]!.result.snapshot.revision, 1);
  assert.equal(run.view.batches[0]!.result.rounds.length, 2);
  assert.equal(run.view.batches[0]!.result.accepted, true);
});

test('CLI watch publishes each batch, stops without finalizing, and resumes to finish', async (t) => {
  const f = await fixture(t);
  const abort = new AbortController();
  t.mock.method(CliModelProvider.prototype, 'generate', f.model.generate);
  await writeFile(f.file, jsonl(Array.from({ length: 9 }, (_, i) => message(i))));
  const args = [
    'claude-code',
    f.file,
    '--out',
    join(f.root, 'session.goals.json'),
    '--run_dir',
    join(f.root, 'cli'),
    '--standards_dir',
    process.cwd(),
    '--engine',
    'cli',
    '--label_model',
    'fixture',
    '--review_model',
    'fixture',
  ];
  const states: { revision: number; finished: boolean }[] = [];
  let appending: Promise<void> | undefined;
  const code = await runGoalAnalysis(
    [...args, '--watch', '--poll_ms', '5'],
    {
      stdout(text) {
        const state = JSON.parse(text) as { revision: number; finished: boolean };
        states.push(state);
        if (state.revision === 1 && !appending)
          appending = appendFile(
            f.file,
            jsonl(Array.from({ length: 8 }, (_, i) => message(i + 9))),
          );
        if (state.revision === 2) abort.abort();
      },
      stderr() {},
    },
    { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) },
  );
  await appending;
  assert.equal(code, 130);
  assert.deepEqual(
    states.filter((s) => s.revision).map((s) => s.revision),
    [1, 2],
  );
  assert.ok(states.every((s) => !s.finished));
  let errors = '';
  const finished = await runGoalAnalysis([...args, '--resume', '--finish'], {
    stdout() {},
    stderr(text) {
      errors += text;
    },
  });
  assert.equal(finished, 0, errors);
  const status = JSON.parse(await readFile(join(f.root, 'session.goals.state.json'), 'utf8')) as {
    finished: boolean;
    revision: number;
  };
  assert.equal(status.finished, true);
  assert.equal(status.revision, 3);
});

test('Codex complete replay and append resume use identical incremental snapshots', async (t) => {
  const f = await fixture(t);
  const header = { type: 'session_meta', payload: { id: 'codex-live' } };
  const rows = Array.from({ length: 17 }, (_, i) => ({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      id: 'm' + i,
      content: [{ type: 'output_text', text: '动作 ' + i }],
    },
  }));
  await writeFile(f.file, jsonl([header, ...rows]));
  const full = await f.open('full', 1, 'codex');
  await full.update(true);
  await writeFile(f.file, jsonl([header, ...rows.slice(0, 9)]));
  let live = await f.open('live', 1, 'codex');
  await live.update();
  await appendFile(f.file, jsonl(rows.slice(9)));
  live = await f.open('live', 1, 'codex');
  await live.update(true);
  assert.deepEqual(
    live.view.batches.map((b) => b.result.snapshot),
    full.view.batches.map((b) => b.result.snapshot),
  );
});

test('failed updates can retry the same runner without skipping observed evidence', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl(Array.from({ length: 17 }, (_, i) => message(i))));
  const run = await f.open();
  f.model.fail();
  await assert.rejects(run.update(), /interrupted/);
  await run.update(true);
  assert.deepEqual(
    f.model.labels.map((i) => i.from),
    [1, 1, 9, 17],
  );
});

test('duplicate appends are no-ops; conflicting repeated events fail before model calls', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl([message(1)]));
  const run = await f.open();
  await run.update(true);
  await appendFile(f.file, jsonl([message(1)]));
  await run.update();
  assert.equal(run.view.checkpoint.finished, true);
  assert.equal(f.model.labels.length, 1);
  const changed = message(1);
  changed.message.content[0]!.text = 'changed';
  await appendFile(f.file, jsonl([changed]));
  await assert.rejects(run.update(), /Conflicting repeated/);
  assert.equal(f.model.labels.length, 1);
});

test('empty and reasoning-only traces finish without model calls', async (t) => {
  const f = await fixture(t);
  const run = await f.open();
  await run.update(true);
  assert.equal(run.view.checkpoint.finished, true);
  await appendFile(
    f.file,
    jsonl([
      {
        sessionId: 'live',
        uuid: 'thinking',
        type: 'assistant',
        message: { content: [{ type: 'thinking', thinking: 'no action yet' }] },
      },
    ]),
  );
  await run.update();
  assert.equal(run.view.checkpoint.finished, false);
  await run.update(true);
  assert.equal(run.view.checkpoint.finished, true);
  assert.equal(f.model.labels.length, 0);
});

test('invalid checkpoint counters and corrupted committed snapshots are rejected on resume', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl([message(1)]));
  const run = await f.open();
  await run.update(true);
  const path = join(f.root, 'run', 'checkpoint.json');
  const original = await readFile(path, 'utf8');
  await writeFile(path, JSON.stringify({ ...JSON.parse(original), observed: -1 }));
  await assert.rejects(f.open(), /Invalid goal run checkpoint/);
  await writeFile(path, original);
  const resultPath = join(f.root, 'run', run.view.batches[0]!.record.directory, 'result.json');
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  result.snapshot.assignments = [];
  await writeFile(resultPath, JSON.stringify(result));
  await assert.rejects(f.open(), /Invalid goal batch checkpoint/);
  assert.equal(f.model.labels.length, 1);
});

test('CLI persists model calls and the source audit accepts completed and reopened runs', async (t) => {
  const f = await fixture(t);
  const bin = join(f.root, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    `#!/usr/bin/env node
let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
const input = JSON.parse(prompt.trim().split('\\n').at(-1));
const reviewer = process.argv.includes('review');
const prior = !!input.previous.goals?.length;
const value = reviewer ? { issues: [] } : {
  goals: prior ? [] : [{ id: 'g1', title: '任务', evidence: [{ action: 'a1' }], outcome: { text: '已观察', basis: 'observed', evidence: [{ action: 'a1' }] } }],
  assignments: input.newActions.map(a => ({action:a.action, target:'g1', why:a.description})),
  progress: {g1:'已观察'}
};
process.stdout.write(JSON.stringify({is_error:false,subtype:'success',result:JSON.stringify(value),usage:{input_tokens:1,output_tokens:1,cache_read_input_tokens:0,cache_creation_input_tokens:0},modelUsage:{fixture:{}}}));
`,
    { mode: 0o755 },
  );
  const env = { ...process.env, HOME: f.root, PATH: bin + ':' + process.env.PATH };
  const execute = promisify(execFile);
  const out = join(f.root, 'session.goals.json');
  const args = [
    'packages/cli/dist/bin.js',
    'analyze-goals',
    'claude-code',
    f.file,
    '--engine',
    'cli',
    '--labeler',
    'claude',
    '--reviewer',
    'claude',
    '--label_model',
    'label',
    '--review_model',
    'review',
    '--standards_dir',
    process.cwd(),
    '--run_dir',
    join(f.root, 'cli'),
    '--out',
    out,
  ];
  await writeFile(f.file, jsonl([message(1)]));
  await execute(process.execPath, [...args, '--finish'], { env });
  const audit = async () =>
    JSON.parse((await execute(process.execPath, ['tooling/audit-goal-run.mjs', out])).stdout) as {
      finished: boolean;
      actions: number;
    };
  assert.equal((await audit()).finished, true);
  await appendFile(f.file, jsonl([message(2)]));
  await execute(process.execPath, [...args, '--resume'], { env });
  assert.equal((await audit()).finished, false);
  await execute(process.execPath, [...args, '--resume', '--finish'], { env });
  assert.equal((await audit()).actions, 2);
});
