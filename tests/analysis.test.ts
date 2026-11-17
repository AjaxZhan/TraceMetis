import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ClaudeAdapter, type AdapterContext } from '@chao-peng/anyagent';
import { runCli } from 'tracemetis';
import { runAnalysis } from '../packages/cli/dist/analysis.js';
import { standardFiles, readStandards } from '../packages/cli/dist/standards.js';
import type { UserConfig } from '../packages/cli/dist/config.js';
import { parseGoalSnapshot } from '@tracemetis/runtime';
import { parseActions, parseEvents, parsePresentation, buildPage } from '@tracemetis/html-export';

type Call = {
  phase: string;
  session: string;
  prompt: string;
  model: string;
  from?: number;
  last?: boolean;
};
const ops = (rows: object[]) =>
  '```ops\n' + rows.map((o) => JSON.stringify(o)).join('\n') + '\n```';
const fenced = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```';
function phaseOf(prompt: string) {
  if (prompt.includes('## 用户的第一条消息') || prompt.includes('## 新出现的用户输入'))
    return 'turn';
  if (prompt.startsWith('程序检查发现下面这些问题，请输出改好的完整 names.json')) return 'name-fix';
  if (prompt.startsWith('程序执行了你的操作')) return 'fix';
  if (prompt.includes('按 NAMES.md 写 names.json')) return 'name';
  if (/第 \d+ 批动作（动作 \d+–\d+）/u.test(prompt)) return 'label';
  if (prompt.includes('节点数据：')) return 'questions';
  if (prompt.includes('先给出一条核心结论')) return 'card';
  return 'layout';
}
function backend(t: TestContext) {
  const calls: Call[] = [];
  const batches = new Map<string, { from: number; to: number }>();
  let failPhase = '',
    rejects = 0;
  let intercept: ((c: AdapterContext, phase: string) => Promise<void>) | undefined;
  t.mock.method(ClaudeAdapter.prototype, 'run', async (c: AdapterContext) => {
    const phase = phaseOf(c.prompt);
    const call: Call = { phase, session: c.sessionId, prompt: c.prompt, model: c.model! };
    calls.push(call);
    await intercept?.(c, phase);
    if (failPhase === phase) {
      failPhase = '';
      throw new Error('fixture interrupted');
    }
    let output: string;
    if (phase === 'turn')
      output = JSON.stringify(
        c.prompt.includes('## 用户的第一条消息')
          ? { name: '完成任务' }
          : { decision: 'existing', continue: true, why: '同一任务' },
      );
    else if (phase === 'label') {
      const m = /第 \d+ 批动作（动作 (\d+)–(\d+)）/u.exec(c.prompt)!;
      const from = Number(m[1]),
        to = Number(m[2]),
        last = c.prompt.includes('这是最后一批');
      call.from = from;
      call.last = last;
      batches.set(c.sessionId, { from, to });
      const rows: object[] = [];
      if (!c.prompt.includes('**g1**'))
        rows.push({
          op: 'add',
          id: 'g1',
          parent: null,
          name: '完成任务',
          summary: '',
          progress: '开始',
          evidence: [{ action: from }],
        });
      for (let n = from; n <= to; n++)
        rows.push({
          op: 'label',
          action: n,
          goal: rejects > 0 && n === from ? 'g9' : 'g1',
          why: '动作 ' + n,
        });
      rejects--;
      rows.push({
        op: 'set',
        id: 'g1',
        progress: '已观察',
        ...(last ? { summary: '任务完成' } : {}),
      });
      output = ops(rows);
    } else if (phase === 'fix') {
      const batch = batches.get(c.sessionId)!;
      output = ops([{ op: 'label', action: batch.from, goal: 'g1', why: '补上归属' }]);
    } else if (phase === 'name' || phase === 'name-fix') {
      const ids = [...new Set([...c.prompt.matchAll(/\*\*(g\d+)\*\*/gu)].map((x) => x[1]!))];
      output = fenced({
        names: Object.fromEntries(ids.map((id) => [id, '完成任务'])),
        results: Object.fromEntries(ids.map((id) => [id, '任务完成'])),
      });
    } else if (phase === 'questions')
      output = JSON.stringify({
        questions: [{ id: 'q1', heading: '任务结果', question: '做成了什么？' }],
      });
    else if (phase === 'card') {
      const fact = { text: '任务完成', basis: 'reported', refs: ['a1'] };
      output = JSON.stringify({
        summary: { ...fact, id: 'summary', label: '结论' },
        sections: [
          { id: 'q1', heading: '任务结果', facts: [{ ...fact, id: 'f1', label: '产物' }] },
        ],
      });
    } else
      output = JSON.stringify({
        lead: 'summary',
        sections: [{ id: 'q1', layout: 'fields', facts: ['f1'] }],
      });
    return { output, usage: { inputTokens: 2, outputTokens: 3 }, reportedModel: c.model };
  });
  return {
    calls,
    fail: (phase: string) => {
      failPhase = phase;
    },
    reject: (count = 1) => {
      rejects = count;
    },
    intercept: (callback: typeof intercept) => {
      intercept = callback;
    },
  };
}
const message = (i: number) => ({
  sessionId: 'pipeline',
  uuid: 'm' + i,
  type: 'assistant',
  message: { content: [{ type: 'text', text: '动作 ' + i }] },
});
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
async function fixture(t: TestContext, format = 'claude-code', count = 17) {
  const root = await mkdtemp(join(tmpdir(), 'tracemetis-analysis-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'trace.jsonl'),
    out = join(root, 'output');
  const rows =
    format === 'claude-code'
      ? Array.from({ length: count }, (_, i) => message(i))
      : [
          { type: 'session_meta', payload: { id: 'pipeline-codex' } },
          ...Array.from({ length: count }, (_, i) => ({
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              id: 'm' + i,
              content: [{ type: 'output_text', text: '动作 ' + i }],
            },
          })),
        ];
  await writeFile(input, jsonl(rows));
  const model = backend(t),
    configuration: UserConfig = {
      services: {},
      labeler: 'claude',
      label_model: 'fixture-label',
    };
  const args = [
    format,
    input,
    '--out',
    out,
    '--presentation_model',
    'fixture-present',
    '--state_dir',
    join(root, 'private-agents'),
    '--concurrency',
    '1',
  ];
  let stderr = '',
    stdout = '';
  const output = {
    stdout: (s: string) => {
      stdout += s;
    },
    stderr: (s: string) => {
      stderr += s;
    },
  };
  const run = (extra: string[] = [], signal?: AbortSignal) =>
    runAnalysis([...args, ...extra], output, { configuration, ...(signal ? { signal } : {}) });
  return {
    root,
    input,
    out,
    args,
    model,
    configuration,
    output,
    run,
    errors: () => stderr,
    result: () => stdout,
  };
}
for (const format of ['claude-code', 'codex'])
  test(`${format}: raw log to checked incremental tree, three-turn cards and offline HTML`, async (t) => {
    const f = await fixture(t, format);
    f.model.reject();
    assert.equal(await f.run(), 0, f.errors());
    const labels = f.model.calls.filter((c) => c.phase === 'label'),
      fixes = f.model.calls.filter((c) => c.phase === 'fix'),
      names = f.model.calls.filter((c) => c.phase === 'name');
    assert.deepEqual(
      labels.map((c) => c.from),
      [1, 9, 17],
    );
    assert.deepEqual(
      fixes.map((c) => c.session),
      [labels[0]!.session],
      'the fix round continued the labeler',
    );
    assert.ok(names.length >= 1 && names[0]!.prompt.includes('**g1**'), 'new boxes are named');
    assert.ok(names.every((c) => labels.every((l) => l.session !== c.session)));
    assert.equal(labels.at(-1)!.last, true);
    assert.equal(f.model.calls.at(-1)!.phase, 'layout');
    const details = f.model.calls.filter((c) => ['questions', 'card', 'layout'].includes(c.phase));
    assert.deepEqual(
      details.map((c) => c.phase),
      ['questions', 'card', 'layout'],
    );
    assert.equal(new Set(details.map((c) => c.session)).size, 1);
    const snapshot = parseGoalSnapshot(await json(join(f.out, 'session.goals.json')));
    const presentation = parsePresentation(
      await json(join(f.out, 'session.presentation.json')),
      snapshot,
    );
    const actions = parseActions(
      (await readFile(join(f.out, 'session.actions.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s)),
    );
    const events = parseEvents(
      (await readFile(join(f.out, 'session.events.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s)),
    );
    const page = buildPage({
      sessions: [{ sessionId: snapshot.sessionId, snapshot, presentation, actions, events }],
    });
    assert.equal(actions.length, 17);
    assert.equal(snapshot.revision, 3);
    assert.equal(page.sessions[0]!.actions.length, 17);
    const html = await readFile(join(f.out, 'session.html'), 'utf8');
    assert.ok(html.includes('任务结果'));
    assert.ok(html.includes('assistant-message'));
    assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
    const report = JSON.parse(f.result());
    assert.equal(report.cards, 1);
    assert.equal(report.batches, 3);
    const before = f.model.calls.length;
    await writeFile(join(f.out, 'session.html'), 'damaged derived output');
    assert.equal(await f.run(['--resume']), 0, f.errors());
    assert.equal(f.model.calls.length, before);
    assert.equal(await readFile(join(f.out, 'session.html'), 'utf8'), html);
    assert.ok(!(await readdir(f.out)).includes('.running'));
  });

test('an interrupted presentation resumes without repeating goal analysis or naming', async (t) => {
  const f = await fixture(t);
  f.model.fail('card');
  assert.equal(await f.run(), 1);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).phase, 'presentation');
  await assert.rejects(readFile(join(f.out, 'session.html')), /ENOENT/);
  const before = f.model.calls.length;
  assert.equal(await f.run(['--resume']), 0, f.errors());
  assert.deepEqual(
    f.model.calls.slice(before).map((c) => c.phase),
    ['questions', 'card', 'layout'],
  );
  assert.equal((await json(join(f.out, 'presentation/nodes/n1/accepted.json'))).attempt, 2);
  assert.ok((await readdir(join(f.out, 'presentation/nodes/n1'))).includes('attempt-001'));
});
test('interrupted goal labeling retains earlier accepted batches and resumes the pipeline', async (t) => {
  const f = await fixture(t),
    abort = new AbortController();
  f.model.intercept(async (c, phase) => {
    if (phase === 'label' && c.prompt.includes('（动作 9–')) {
      setImmediate(() => abort.abort());
      await new Promise<void>((resolve) =>
        c.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
  });
  assert.equal(await f.run([], abort.signal), 130);
  f.model.intercept(undefined);
  assert.equal((await json(join(f.out, 'goals/checkpoint.json'))).records.length, 1);
  assert.equal(
    f.model.calls.some((c) => c.phase === 'questions'),
    false,
  );
  const before = f.model.calls.length;
  assert.equal(await f.run(['--resume']), 0, f.errors());
  assert.deepEqual(
    f.model.calls
      .slice(before)
      .filter((c) => c.phase === 'label')
      .map((c) => c.from),
    [9, 17],
  );
});
test('a final batch left with issues blocks presentation and a resume relabels it', async (t) => {
  const f = await fixture(t, 'claude-code', 1);
  f.model.reject(2);
  assert.equal(await f.run(['--rounds', '1']), 1, f.errors());
  assert.deepEqual(
    f.model.calls.filter((c) => c.phase === 'label').length,
    2,
    'the unaccepted final batch is relabeled once per invocation',
  );
  assert.equal((await json(join(f.out, 'session.goals.check.json'))).accepted, false);
  await assert.rejects(readFile(join(f.out, 'session.html')), /ENOENT/);
  assert.equal(await f.run(['--resume', '--rounds', '1']), 0, f.errors());
  assert.equal((await json(join(f.out, 'session.goals.check.json'))).accepted, true);
});
test('cancellation propagates into AnyAgent and releases both pipeline and stage locks', async (t) => {
  const f = await fixture(t, 'claude-code', 1),
    abort = new AbortController();
  f.model.intercept(async (c, phase) => {
    if (phase === 'card') {
      setImmediate(() => abort.abort());
      await new Promise<void>((resolve) =>
        c.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
  });
  const listeners = process.listenerCount('SIGINT');
  assert.equal(await f.run([], abort.signal), 130);
  assert.equal(process.listenerCount('SIGINT'), listeners);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'cancelled');
  assert.ok(!(await readdir(f.out)).includes('.running'));
  assert.ok(!(await readdir(join(f.out, 'presentation'))).includes('.running'));
  f.model.intercept(undefined);
  assert.equal(await f.run(['--resume']), 0, f.errors());
});
test('resume rejects changed sources, archived evidence and model settings before new calls', async (t) => {
  const f = await fixture(t, 'claude-code', 1);
  assert.equal(await f.run(), 0, f.errors());
  const before = f.model.calls.length,
    raw = await readFile(f.input, 'utf8');
  await writeFile(f.input, raw.replace('动作', '改动'));
  assert.equal(await f.run(['--resume']), 1);
  await writeFile(f.input, raw);
  assert.equal(await f.run(['--resume', '--presentation_model', 'different']), 1);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
  await writeFile(join(f.out, 'inputs/session.jsonl'), raw + '\n');
  assert.equal(await f.run(['--resume']), 1);
  assert.equal(f.model.calls.length, before);
});
test('system defaults flow through all stages and resume without injecting model overrides', async (t) => {
  const f = await fixture(t);
  delete f.configuration.label_model;
  const modelFlag = f.args.indexOf('--presentation_model');
  f.args.splice(modelFlag, 2);
  // An endpoint definition is inert until explicitly selected.
  f.configuration.services.unused = { model: 'must-not-be-selected' };
  f.model.intercept(async (c) => {
    assert.equal(c.model, undefined);
    assert.equal(c.llm, undefined);
  });
  assert.equal(await f.run(), 0, f.errors());
  const manifest = JSON.parse(await readFile(join(f.out, 'analysis.manifest.json'), 'utf8'));
  for (const role of ['labeler', 'presenter']) {
    assert.equal(manifest[role].model, undefined);
    assert.equal(manifest[role].service, undefined);
  }
  assert.deepEqual(
    new Set(f.model.calls.map((c) => c.phase)),
    new Set(['label', 'name', 'questions', 'card', 'layout']),
  );
  const before = f.model.calls.length;
  assert.equal(await f.run(['--resume']), 0, f.errors());
  assert.equal(f.model.calls.length, before);
  f.configuration.label_model = 'new-override';
  assert.equal(await f.run(['--resume']), 1);
  assert.equal(f.model.calls.length, before);
});

test('preflight rejects incomplete presentation configuration and existing output directories', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run(['--presentation_service', 'missing']), 1);
  assert.equal(f.model.calls.length, 0);
  await assert.rejects(readdir(f.out), /ENOENT/);
  assert.equal(await f.run(['--concurrency', '0']), 1);
  assert.equal(f.model.calls.length, 0);
  f.configuration.services.incompatible = {
    type: 'anthropic-compatible',
    baseURL: 'https://fixture.invalid',
    model: 'fixture',
    apiKey: 'test-key',
  };
  assert.equal(await f.run(['--labeler', 'codex', '--label_service', 'incompatible']), 1);
  assert.equal(f.model.calls.length, 0);
  assert.match(f.errors(), /not compatible with codex/);
  assert.equal(await f.run(), 0, f.errors());
  const before = f.model.calls.length;
  assert.equal(await f.run(), 1);
  assert.equal(f.model.calls.length, before);
});
test('the complete command is registered and bundles original goal standards', async () => {
  let output = '';
  assert.equal(
    await runCli(['analyze', '--help'], 'test', {
      stdout: (s) => {
        output += s;
      },
      stderr() {},
    }),
    0,
  );
  assert.match(output, /three|completed log/);
  const bundled = await readStandards();
  for (const name of standardFiles)
    assert.equal(bundled[name], await readFile(resolve(name), 'utf8'));
});
test('saved model services are applied consistently without recording credentials in shared artifacts', async (t) => {
  const f = await fixture(t, 'claude-code', 1),
    secret = 'fixture-service-key-only';
  f.configuration.service = 'team';
  f.configuration.services.team = {
    type: 'anthropic-compatible',
    baseURL: 'https://fixture.invalid',
    model: 'service-default',
    apiKey: secret,
  };
  delete f.configuration.label_model;
  assert.equal(await f.run(), 0, f.errors());
  const manifest = await json(join(f.out, 'analysis.manifest.json'));
  assert.equal(manifest.labeler.model, 'service-default');
  assert.equal(manifest.presenter.model, 'fixture-present');
  assert.equal(manifest.presenter.service, 'team');
  const scan = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await scan(path);
      else assert.ok(!(await readFile(path, 'utf8')).includes(secret), path);
    }
  };
  await scan(f.out);
  const before = f.model.calls.length;
  f.configuration.services.team.baseURL = 'https://changed.invalid';
  assert.equal(await f.run(['--resume']), 1);
  assert.equal(f.model.calls.length, before);
});
test('offline input snapshots stay fixed when the original log and material change during labeling', async (t) => {
  const f = await fixture(t, 'claude-code', 1),
    material = join(f.root, 'brief.md');
  await writeFile(material, 'Original brief');
  const raw = await readFile(f.input, 'utf8');
  let changed = false;
  f.model.intercept(async (_c, phase) => {
    if (phase === 'label' && !changed) {
      changed = true;
      await writeFile(f.input, raw + jsonl([message(99)]));
      await writeFile(material, 'Later brief');
    }
  });
  assert.equal(await f.run(['--material', material]), 0, f.errors());
  assert.equal((await json(join(f.out, 'analysis.report.json'))).actions, 1);
  assert.equal(await readFile(join(f.out, 'inputs/materials/brief.md'), 'utf8'), 'Original brief');
  assert.ok(f.model.calls.find((c) => c.phase === 'questions')!.prompt.includes('Original brief'));
  assert.ok(!f.model.calls.find((c) => c.phase === 'questions')!.prompt.includes('Later brief'));
});
test('active analyses reject a competing writer without disturbing the owning run', async (t) => {
  const f = await fixture(t, 'claude-code', 1);
  let attempted = false;
  f.model.intercept(async (_c, phase) => {
    if (phase === 'label' && !attempted) {
      attempted = true;
      assert.equal(await f.run(['--resume']), 1);
    }
  });
  assert.equal(await f.run(), 0, f.errors());
  assert.match(f.errors(), /Analysis is locked/);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
});
for (const invalid of ['empty', 'partial', 'multiple sessions'])
  test(`${invalid} input produces no complete webpage`, async (t) => {
    const f = await fixture(t, 'claude-code', 1);
    await writeFile(
      f.input,
      invalid === 'empty'
        ? ''
        : invalid === 'partial'
          ? '{"sessionId":'
          : jsonl([message(1), { ...message(2), sessionId: 'other' }]),
    );
    assert.equal(await f.run(), 1);
    assert.equal(f.model.calls.length, 0);
    await assert.rejects(readFile(join(f.out, 'session.html')), /ENOENT/);
  });
test('G5-C replays all 128 raw actions in 14 batches through the complete pipeline with a scripted SDK adapter', async (t) => {
  const f = await fixture(t);
  await writeFile(f.input, await readFile('examples/g5c/raw/session.jsonl'));
  assert.equal(await f.run(), 0, f.errors());
  const report = await json(join(f.out, 'analysis.report.json'));
  assert.equal(report.actions, 128);
  assert.equal(report.batches, 14);
  const count = (phase: string) => f.model.calls.filter((c) => c.phase === phase).length;
  assert.equal(count('label'), 14);
  assert.ok(count('name') >= 1);
  assert.equal(count('fix'), 0);
  const users = (await readFile(join(f.out, 'session.actions.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .filter((line) => JSON.parse(line).kind === 'user').length;
  assert.ok(users > 0);
  assert.equal(count('turn'), users, 'every user message gets one turn decision');
  assert.equal(f.model.calls.length, 14 + count('name') + count('turn') + 3);
});
