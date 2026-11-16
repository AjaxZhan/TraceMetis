import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  analyzeGoalBatch,
  goalBatches,
  type Action,
  type GoalModelOptions,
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
const actions: Action[] = ['Inspect', 'Save report', 'Announce report'].map((description, i) => ({
  id: 's/' + i,
  sessionId: 's',
  agentId: 'main',
  turnId: 't',
  eventIds: ['s/' + i],
  kind: 'tool',
  description,
}));
const source = { uri: 'mock:trace', locator: '1' };
const events: TraceEvent[] = actions.map((a) => ({
  schemaVersion: '0.1',
  id: a.id,
  sessionId: 's',
  agentId: 'main',
  turnId: 't',
  kind: 'tool-call',
  source,
}));
events.splice(1, 0, {
  ...events[0]!,
  id: 'intent',
  kind: 'reasoning',
  text: 'I will save this report.',
});
function model(replies: unknown[], prompts: string[] = []): GoalModelOptions {
  return {
    model: 'fixture',
    standards: 'fixture',
    maxOutputTokens: 100,
    actionSources: Object.fromEntries(actions.map((a) => [a.id, source])),
    provider: {
      async generate(request) {
        prompts.push(request.messages.at(-1)!.content);
        assert.ok(replies.length, 'unexpected call');
        return {
          model: 'fixture',
          content: JSON.stringify(replies.shift()),
          inputTokens: 1,
          outputTokens: 1,
        };
      },
    },
  };
}
const initial = {
  goals: [{ id: 'g1', title: '报告', evidence: [{ action: 'a1' }] }],
  assignments: [
    { action: 'a1', target: 'g1', why: '检查资料', pending: '等候保存结果' },
    { action: 'a2', target: 'g1', why: '写报告' },
  ],
  progress: { g1: '已保存报告' },
};
test('natural batches cut before announcements and plans, force a max and permit a short tail', () => {
  const examples = Array.from({ length: 31 }, (_, i) => ({
    ...actions[0]!,
    description: i === 8 ? 'Plan: confirm' : 'run',
  }));
  examples[23] = { ...examples[23]!, kind: 'assistant' };
  assert.deepEqual(goalBatches(examples), [
    { from: 1, to: 8 },
    { from: 9, to: 22 },
    { from: 23, to: 31 },
  ]);
  assert.deepEqual(goalBatches(examples.slice(0, 9)), [
    { from: 1, to: 8 },
    { from: 9, to: 9 },
  ]);
  assert.deepEqual(goalBatches([]), []);
  assert.throws(() => goalBatches(examples, 0, 2));
});
test('one wire repair identifies all unknown delta fields and the expected batch format', async () => {
  const prompts: string[] = [];
  const result = await analyzeGoalBatch(actions.slice(0, 2), events.slice(0, 3), context, {
    from: 1,
    last: false,
    labeler: model([{ schemaVersion: '0.1', goalUpdates: [] }, initial], prompts),
    reviewer: model([{ issues: [] }]),
  });
  assert.equal(result.accepted, true);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /schemaVersion, goalUpdates/);
  assert.match(prompts[1]!, /Allowed top-level fields: goals, constraints, remove, assignments/);
  assert.match(prompts[1]!, /a1 through a2/);
});
test('prefix only, independent review and repaired changes preserve the original handoff', async () => {
  const prompts: string[] = [],
    checks: string[] = [];
  const previous = await analyzeGoalBatch(actions.slice(0, 2), events.slice(0, 3), context, {
    from: 1,
    last: false,
    labeler: model([initial], prompts),
    reviewer: model([{ issues: [] }], checks),
  });
  assert.equal(previous.accepted, true);
  assert.match(prompts[0]!, /I will save this report/);
  assert.doesNotMatch(prompts[0]!, /Announce report/);
  assert.match(checks[0]!, /I will save this report/);
  const patch = {
    goals: [
      {
        id: 'g1',
        status: 'achieved',
        outcome: { text: '报告已发', basis: 'observed', evidence: [{ action: 'a3' }] },
      },
    ],
    progress: { g1: '报告已发' },
    assignments: [
      { action: 'a1', target: 'g1', why: '检查报告资料' },
      { action: 'a3', target: 'g1', why: '宣布交付' },
    ],
  };
  const corrected = {
    ...patch,
    changes: [{ targets: ['g1', 'a1'], trigger: 'a3', why: '交付证实工作目的' }],
  };
  const batch = await analyzeGoalBatch(
    actions,
    events,
    { ...context, revision: 2 },
    {
      from: 3,
      last: true,
      previous,
      labeler: model([patch, corrected, corrected]),
      reviewer: model([
        { issues: [{ code: 'goal.semantic', severity: 'error', message: '核对归属' }] },
        { issues: [] },
      ]),
    },
  );
  assert.equal(batch.accepted, true);
  assert.deepEqual(
    batch.rounds.map((r) => r.semanticReview),
    ['not-run', 'performed', 'performed'],
  );
  assert.match(batch.rounds[0]!.issues[0]!.message, /Missing change/);
  assert.deepEqual(batch.diff.resolved, ['a1']);
  assert.equal(batch.snapshot.assignments.length, 3);
  assert.equal(batch.snapshot.goals[0]!.id, 's/g1');
  assert.equal(batch.snapshot.goals[0]!.outcome!.evidence[0]!.eventId, 's/2');
  assert.ok(previous.state.pending.a1);
  assert.equal(previous.snapshot.goals[0]!.status, 'active');
  assert.equal(batch.diff.assignments[0]!.previousRationale, '检查资料');
});
test('future citations, unresolved final pending and changed prefix identity cannot pass', async () => {
  const opts = { from: 1, last: true, labeler: model([initial]), reviewer: model([]) };
  const end = await analyzeGoalBatch(
    actions.slice(0, 2),
    events.slice(0, 3),
    { ...context, budget: { ...context.budget, maxRepairRounds: 0 } },
    opts,
  );
  assert.equal(end.accepted, false);
  assert.ok(end.rounds[0]!.issues.some((v) => v.message.includes('pending')));
  const invalid = { ...initial, goals: [{ ...initial.goals[0], evidence: [{ action: 'a3' }] }] };
  await assert.rejects(
    analyzeGoalBatch(actions.slice(0, 2), events.slice(0, 3), context, {
      ...opts,
      labeler: model([invalid, invalid]),
    }),
    /Unknown compact evidence/,
  );
  await assert.rejects(
    analyzeGoalBatch(
      actions.slice().reverse(),
      events,
      { ...context, revision: 2 },
      { ...opts, from: 3, previous: end },
    ),
    /prefix/,
  );
});

test('repair resumes a rejected final delta and verifies its checkpoint before calling the model', async () => {
  const endpointContext = { ...context, budget: { ...context.budget, maxRepairRounds: 0 } };
  const inputs = actions.slice(0, 2);
  const patch = {
    ...initial,
    goals: [
      {
        ...initial.goals[0],
        status: 'achieved',
        outcome: { text: '报告已保存', basis: 'observed', evidence: [{ action: 'a2' }] },
      },
    ],
    assignments: initial.assignments.map((a) => ({
      action: a.action,
      why: a.why,
      target: a.target,
    })),
  };
  const issue = { code: 'goal.semantic', severity: 'error', message: '补充结果依据' };
  const rejected = await analyzeGoalBatch(inputs, events.slice(0, 3), endpointContext, {
    last: true,
    from: 1,
    labeler: model([patch]),
    reviewer: model([{ issues: [issue] }]),
  });
  assert.equal(rejected.accepted, false);
  const prompts: string[] = [];
  const options = {
    last: true,
    from: 1,
    repair: { content: JSON.stringify(patch), result: rejected },
    labeler: model([patch], prompts),
    reviewer: model([{ issues: [] }]),
  };
  const result = await analyzeGoalBatch(inputs, events.slice(0, 3), context, options);
  assert.deepEqual(JSON.parse(prompts[0]!).feedback.issues, [issue]);
  assert.equal(result.accepted, true);
  await assert.rejects(
    analyzeGoalBatch(inputs, events.slice(0, 3), context, {
      ...options,
      repair: {
        result: rejected,
        content: JSON.stringify({ ...patch, progress: { g1: '修改后的进度' } }),
      },
    }),
    /does not match/,
  );
});

test('live batching retains short tails and the still-extensible final action', () => {
  const input = Array.from({ length: 15 }, () => actions[0]!);
  assert.deepEqual(goalBatches(input.slice(0, 7), 8, 14, false), []);
  assert.deepEqual(goalBatches(input.slice(0, 14), 8, 14, false), []);
  assert.deepEqual(goalBatches(input, 8, 14, false), [{ from: 1, to: 14 }]);
});

test('incremental labeling and review share a model-call budget and require valid usage', async () => {
  const opts = {
    from: 1,
    last: false,
    labeler: model([initial]),
    reviewer: model([{ issues: [] }]),
  };
  await assert.rejects(
    analyzeGoalBatch(
      actions.slice(0, 2),
      events.slice(0, 3),
      {
        ...context,
        budget: { ...context.budget, maxModelCalls: 1 },
      },
      opts,
    ),
    /budget/,
  );
  for (const usage of [{}, { inputTokens: 1, outputTokens: 101 }]) {
    await assert.rejects(
      analyzeGoalBatch(actions.slice(0, 2), events.slice(0, 3), context, {
        ...opts,
        labeler: {
          ...model([]),
          provider: {
            async generate() {
              return { model: 'fixture', content: JSON.stringify(initial), ...usage };
            },
          },
        },
      }),
      /usage|token|limit/i,
    );
  }
});
