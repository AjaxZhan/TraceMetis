import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  analyzeGoalBatch,
  goalBatches,
  labelingSystem,
  nameBatch,
  emptyDisplay,
  type Action,
  type LabelerOptions,
  type ModelProvider,
  type ModelRequest,
  type TraceEvent,
  type SessionStageContext,
} from '@tracemetis/core';

const context: SessionStageContext = {
  sessionId: 's',
  runId: 'new',
  locale: 'zh-CN',
  revision: 1,
  signal: new AbortController().signal,
  budget: { maxModelCalls: 10, maxInputTokens: 10000, maxOutputTokens: 10000, maxRepairRounds: 2 },
};
const actions: Action[] = [
  { kind: 'user', description: '帮我写一份报告' },
  { kind: 'tool', description: 'Bash: Inspect sources' },
  { kind: 'tool', description: 'Write: Save report' },
  { kind: 'assistant', description: 'Report announced.' },
].map((a, i) => ({
  id: 's/' + i,
  sessionId: 's',
  agentId: 'main',
  turnId: 't',
  eventIds: ['s/' + i],
  ...(a as { kind: Action['kind']; description: string }),
}));
const source = { uri: 'mock:trace', locator: '1' };
const events: TraceEvent[] = actions.map((a) => ({
  schemaVersion: '0.1',
  id: a.id,
  sessionId: 's',
  agentId: 'main',
  turnId: 't',
  kind:
    a.kind === 'user' ? 'user-message' : a.kind === 'assistant' ? 'assistant-message' : 'tool-call',
  source,
}));
events.splice(2, 0, {
  ...events[1]!,
  id: 'intent',
  kind: 'reasoning',
  text: 'I will save this report.',
});

const system = labelingSystem({
  'GOAL_DEFINITION.md': '# 定义',
  'REQUIREMENTS.md': '# 要求',
  'INCREMENTAL.md': '# 增量\n\n## 输出\n\n写 labels.json。',
  'OPS.md': '# 操作\n\n## 输出\n\n只输出 ops。',
});
const ops = (...lines: object[]) =>
  '```ops\n' + lines.map((l) => JSON.stringify(l)).join('\n') + '\n```';
const name = JSON.stringify({ name: '写报告' });
const first = ops(
  {
    op: 'add',
    id: 'g2',
    parent: 'g1',
    name: '整理并保存报告',
    summary: '',
    progress: '在看资料',
    evidence: [{ action: 2 }],
  },
  { op: 'label', action: 2, goal: 'g2', why: '检查资料', pending: '等保存结果' },
  { op: 'label', action: 3, goal: 'g2', why: '保存报告' },
);

function fake(replies: (string | Error)[], options: { conversations?: boolean } = {}) {
  const requests: ModelRequest[] = [];
  let opened = 0;
  const generate: ModelProvider['generate'] = async (request) => {
    requests.push(request);
    const next = replies.shift();
    assert.ok(next !== undefined, 'unexpected call');
    if (next instanceof Error) throw next;
    return { model: 'fixture', content: next, inputTokens: 1, outputTokens: 1 };
  };
  const provider: ModelProvider = options.conversations
    ? {
        generate,
        async openConversation() {
          opened++;
          return { generate, close: async () => {} };
        },
      }
    : { generate };
  return { provider, requests, opened: () => opened };
}
const labeler = (provider: ModelProvider, extra: Partial<LabelerOptions> = {}): LabelerOptions => ({
  provider,
  model: 'fixture',
  system,
  maxOutputTokens: 100,
  actionSources: Object.fromEntries(actions.map((a) => [a.id, source])),
  retryDelayMs: 0,
  ...extra,
});

test('natural batches cut before announcements and plans, force a max and permit a short tail', () => {
  const examples = Array.from({ length: 31 }, (_, i) => ({
    ...actions[1]!,
    description: i === 8 ? 'Plan: confirm' : 'run',
  }));
  examples[23] = { ...examples[23]!, kind: 'assistant' };
  assert.deepEqual(goalBatches(examples, 8, 14), [
    { from: 1, to: 8 },
    { from: 9, to: 22 },
    { from: 23, to: 31 },
  ]);
  assert.deepEqual(goalBatches(examples.slice(0, 9), 8, 14), [
    { from: 1, to: 8 },
    { from: 9, to: 9 },
  ]);
  assert.deepEqual(goalBatches([]), []);
  assert.throws(() => goalBatches(examples, 0, 2));
});

test('batches default to 22–34 actions and count quiet probes as a quarter', () => {
  const run = { ...actions[1]!, description: 'Bash: run' };
  const wait = { ...actions[1]!, description: 'wait_agent: {"timeout_ms":30000}' };
  const failedWait = { ...wait, description: wait.description + ' [1 failed]' };
  assert.deepEqual(goalBatches(Array.from({ length: 70 }, () => run)), [
    { from: 1, to: 34 },
    { from: 35, to: 68 },
    { from: 69, to: 70 },
  ]);
  // 10 commands and 30 waits weigh 17.5, so the batch runs past the 34th action; failed waits
  // count fully and the 34th action closes the batch.
  const mixed = (w: typeof wait) => [
    ...Array.from({ length: 10 }, () => run),
    ...Array.from({ length: 30 }, () => w),
    { ...actions[3]! },
    ...Array.from({ length: 10 }, () => run),
  ];
  assert.deepEqual(goalBatches(mixed(wait)), [{ from: 1, to: 51 }]);
  assert.deepEqual(goalBatches(mixed(failedWait)), [
    { from: 1, to: 34 },
    { from: 35, to: 51 },
  ]);
  // Quiet actions alone are capped at twice the maximum.
  assert.deepEqual(
    goalBatches(
      Array.from({ length: 70 }, () => wait),
      22,
      34,
      false,
    ),
    [{ from: 1, to: 68 }],
  );
});

test('live batching retains short tails and the still-extensible final action', () => {
  const input = Array.from({ length: 15 }, () => actions[1]!);
  assert.deepEqual(goalBatches(input.slice(0, 7), 8, 14, false), []);
  assert.deepEqual(goalBatches(input.slice(0, 14), 8, 14, false), []);
  assert.deepEqual(goalBatches(input, 8, 14, false), [{ from: 1, to: 14 }]);
});

test('the first user message creates the root and one ops call labels the batch', async () => {
  const model = fake([name, first]);
  const views: string[] = [];
  const result = await analyzeGoalBatch(actions.slice(0, 3), events.slice(0, 4), context, {
    k: 1,
    from: 1,
    last: false,
    labeler: labeler(model.provider),
    onView: async (v) => void views.push(v),
  });
  assert.equal(result.accepted, true, result.issues.join('\n'));
  assert.equal(model.requests.length, 2);
  assert.match(model.requests[0]!.messages[0]!.content, /根目标起一个工作名/);
  assert.equal(model.requests[1]!.messages[0]!.content, system);
  const prompt = model.requests[1]!.messages.at(-1)!.content;
  assert.match(prompt, /第 1 批动作（动作 1–3）/);
  assert.match(prompt, /意图：I will save this report\./);
  assert.match(prompt, /已建立根目标 \*\*g1\*\*/);
  assert.equal(views[0], result.view);
  assert.deepEqual(
    result.snapshot.goals.map((g) => [g.id, g.parentId, g.title]),
    [
      ['s/g1', null, '写报告'],
      ['s/g2', 's/g1', '整理并保存报告'],
    ],
  );
  assert.equal(result.snapshot.goals[0]!.status, 'active');
  assert.deepEqual(
    result.userTurns.map((t) => [t.action, t.decision, t.root]),
    [[1, 'new_root', 'g1']],
  );
  assert.deepEqual(result.diff.added, ['g1', 'g2']);
  assert.deepEqual(result.diff.pending, [2]);
  assert.equal(result.state.progress.g2!.progress, '在看资料');
});

test('hard issues go back to the same conversation, and the next batch inherits the state', async () => {
  const model = fake([
    name,
    ops(
      {
        op: 'add',
        id: 'g2',
        parent: 'g1',
        name: '整理并保存报告',
        summary: '',
        progress: '在看资料',
        evidence: [{ action: 2 }],
      },
      { op: 'label', action: 2, goal: 'g2', why: '检查资料' },
    ),
    ops({ op: 'label', action: 3, goal: 'g2', why: '保存报告' }),
  ]);
  const previous = await analyzeGoalBatch(actions.slice(0, 3), events.slice(0, 4), context, {
    k: 1,
    from: 1,
    last: false,
    labeler: labeler(model.provider),
  });
  assert.equal(previous.accepted, true);
  assert.equal(previous.rounds.length, 2);
  assert.ok(previous.rounds[0]!.issues.some((i) => /没有标注/.test(i)));
  const fix = model.requests[2]!.messages;
  assert.deepEqual(
    fix.map((m) => m.role),
    ['system', 'user', 'assistant', 'user'],
  );
  assert.match(fix.at(-1)!.content, /只写改这些问题要的操作/);

  const next = fake([
    ops(
      { op: 'label', action: 4, goal: 'g2', why: '宣布交付' },
      { op: 'set', id: 'g2', summary: '报告已保存并宣布', progress: '完成' },
      { op: 'set', id: 'g1', summary: '写好了报告', progress: '完成' },
    ),
  ]);
  const batch = await analyzeGoalBatch(
    actions,
    events,
    { ...context, revision: 2 },
    {
      k: 2,
      from: 4,
      last: true,
      previous: { state: previous.state },
      labeler: labeler(next.provider),
    },
  );
  assert.equal(batch.accepted, true, batch.issues.join('\n'));
  const prompt = next.requests[0]!.messages.at(-1)!.content;
  assert.match(prompt, /## 当前的目标树[\s\S]*\*\*g2\*\* 整理并保存报告/);
  assert.match(prompt, /这一批之前的 3 个动作/);
  assert.match(prompt, /这是最后一批/);
  assert.equal(
    batch.snapshot.goals.find((g) => g.id === 's/g2')!.outcome!.text,
    '报告已保存并宣布',
  );
  assert.notEqual(batch.snapshot.goals[0]!.status, 'active');
  await assert.rejects(
    analyzeGoalBatch(
      actions.slice().reverse(),
      events,
      { ...context, revision: 2 },
      {
        k: 2,
        from: 2,
        last: true,
        previous: { state: batch.state },
        labeler: labeler(next.provider),
      },
    ),
    /prefix/,
  );
});

test('a batch commits with the issues left after its fix rounds', async () => {
  const bad = ops({ op: 'label', action: 2, goal: 'g9', why: '不存在的目标' });
  const model = fake([name, bad, bad]);
  const result = await analyzeGoalBatch(actions.slice(0, 3), events.slice(0, 4), context, {
    k: 1,
    from: 1,
    last: false,
    labeler: labeler(model.provider, { fixRounds: 1 }),
  });
  assert.equal(result.accepted, false);
  assert.equal(result.rounds.length, 2);
  assert.ok(result.issues.length);
  assert.equal(result.state.labels.goals[0]!.id, 'g1');
});

test('a failed or empty answer is retried in a fresh conversation', async () => {
  const model = fake([name, new Error('backend failed'), '  ', first], { conversations: true });
  const result = await analyzeGoalBatch(actions.slice(0, 3), events.slice(0, 4), context, {
    k: 1,
    from: 1,
    last: false,
    labeler: labeler(model.provider),
  });
  assert.equal(result.accepted, true);
  assert.equal(model.opened(), 4);
  const failing = fake([name, new Error('a'), new Error('b')], { conversations: true });
  await assert.rejects(
    analyzeGoalBatch(actions.slice(0, 3), events.slice(0, 4), context, {
      k: 1,
      from: 1,
      last: false,
      labeler: labeler(failing.provider, { attempts: 2 }),
    }),
    /b/,
  );
});

test('the model-call budget and reported usage are enforced', async () => {
  await assert.rejects(
    analyzeGoalBatch(
      actions.slice(0, 3),
      events.slice(0, 4),
      { ...context, budget: { ...context.budget, maxModelCalls: 1 } },
      { k: 1, from: 1, last: false, labeler: labeler(fake([name, first]).provider) },
    ),
    /budget/,
  );
  const silent: ModelProvider = {
    async generate() {
      return { model: 'fixture', content: name };
    },
  };
  await assert.rejects(
    analyzeGoalBatch(actions.slice(0, 3), events.slice(0, 4), context, {
      k: 1,
      from: 1,
      last: false,
      labeler: labeler(silent, { attempts: 1 }),
    }),
    /usage/,
  );
});

test('naming writes checked box text for new nodes and gets one fix round', async () => {
  const batch = await analyzeGoalBatch(actions.slice(0, 3), events.slice(0, 4), context, {
    k: 1,
    from: 1,
    last: false,
    labeler: labeler(fake([name, first]).provider),
  });
  const model = fake([
    '```json\n' +
      JSON.stringify({
        names: { g1: '写一份完整的报告文档', g2: '保存报告' },
        results: { g1: '', g2: '报告已保存。' },
      }) +
      '\n```',
    '```json\n' +
      JSON.stringify({
        names: { g1: '写报告', g2: '保存报告' },
        results: { g1: '', g2: '报告已保存' },
      }) +
      '\n```',
  ]);
  const named = await nameBatch(
    undefined,
    batch.state.labels,
    emptyDisplay(),
    {
      provider: model.provider,
      spec: '# NAMES',
      maxOutputTokens: 100,
      retryDelayMs: 0,
    },
    context,
  );
  assert.equal(named.fixRound, true);
  assert.deepEqual(named.issues, []);
  assert.match(model.requests[1]!.messages.at(-1)!.content, /g1 的名字超过 8 个字[\s\S]*不加句号/);
  assert.deepEqual(named.display, {
    goals: { g1: { short: '写报告', result: '' }, g2: { short: '保存报告', result: '报告已保存' } },
    constraints: {},
  });
  assert.deepEqual(named.todo.names, { g1: '新建', g2: '新建' });
  const again = await nameBatch(
    batch.state.labels,
    batch.state.labels,
    named.display,
    {
      provider: fake([]).provider,
      spec: '# NAMES',
      maxOutputTokens: 100,
    },
    context,
  );
  assert.deepEqual(again.display, named.display);
});
