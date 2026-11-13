import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  analyzeGoals,
  goalBatches,
  checkGoals,
  createGoalReview,
  createGoalStage,
  parseGoalSnapshot,
  type Action,
  type GoalSnapshot,
  type ModelProvider,
  type ModelRequest,
  type SessionStageContext,
} from '@tracemetis/core';

const context: SessionStageContext = {
  runId: 'r',
  sessionId: 's',
  revision: 1,
  locale: 'zh-CN',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 8, maxInputTokens: 10000, maxOutputTokens: 10000, maxRepairRounds: 3 },
};
const evidence = [
  { source: { uri: 'test:trace', locator: '1' }, eventId: 'a', quote: 'write report' },
];
const claim = { text: 'Produces the requested report', basis: 'inferred' as const, evidence };
const actions: Action[] = [
  {
    id: 'a',
    sessionId: 's',
    agentId: 'main',
    kind: 'tool',
    eventIds: ['a'],
    description: 'write report',
  },
];
function valid(): GoalSnapshot {
  return {
    schemaVersion: '0.1',
    runId: 'r',
    sessionId: 's',
    revision: 1,
    goals: [
      {
        id: 's/g1',
        parentId: null,
        kind: 'goal',
        track: 'main',
        title: 'Report delivered',
        status: 'achieved',
        evidence,
        versions: [],
        requirements: [],
        incidents: [],
        skippedSteps: [],
      },
    ],
    constraints: [],
    assignments: [{ actionId: 'a', target: { kind: 'goal', id: 's/g1' }, rationale: claim }],
    relations: [],
    uncertainties: [],
  };
}
function codes(snapshot: GoalSnapshot) {
  return checkGoals(snapshot, actions, context).map((i) => i.code);
}
function provider(responses: unknown[], requests: ModelRequest[] = []): ModelProvider {
  return {
    async generate(request) {
      requests.push(request);
      assert.ok(responses.length, 'unexpected model call');
      return {
        content: JSON.stringify(responses.shift()),
        model: 'fake',
        inputTokens: 10,
        outputTokens: 10,
      };
    },
  };
}
const config = (p: ModelProvider) => ({
  provider: p,
  model: 'fake',
  standards: 'Results must have evidence.',
  maxOutputTokens: 1000,
});

test('goal JSON rejects malformed wire data before traversal', () => {
  assert.deepEqual(parseGoalSnapshot(valid()), valid());
  for (const input of [
    null,
    {},
    { ...valid(), revision: -1 },
    { ...valid(), goals: [null] },
    { ...valid(), labels: [] },
    { ...valid(), assignments: [{ actionId: 'a', target: 'g1', rationale: claim }] },
  ]) {
    assert.throws(() => parseGoalSnapshot(input), /Invalid goal JSON/);
  }
});

test('checks scope, complete unique assignment and wrong-kind references', () => {
  assert.deepEqual(codes(valid()), []);
  assert.ok(codes({ ...valid(), revision: 2 }).includes('goal.scope'));
  assert.ok(codes({ ...valid(), assignments: [] }).includes('goal.assignment-missing'));
  assert.ok(
    codes({ ...valid(), assignments: [...valid().assignments, ...valid().assignments] }).includes(
      'goal.assignment-duplicate',
    ),
  );
  assert.ok(
    codes({
      ...valid(),
      assignments: [
        { actionId: 'a', target: { kind: 'constraint', id: 's/g1' }, rationale: claim },
      ],
    }).includes('goal.assignment-target'),
  );
  assert.ok(
    codes({
      ...valid(),
      assignments: [{ actionId: 'missing', target: null, rationale: claim }],
    }).includes('goal.assignment-action'),
  );
});

test('checks parent cycles without hanging, provenance, quote and unsupported goals', () => {
  const g = valid().goals[0]!;
  assert.ok(
    codes({ ...valid(), goals: [{ ...g, parentId: 's/g1' }] }).includes('goal.parent-cycle'),
  );
  assert.ok(
    codes({ ...valid(), goals: [{ ...g, parentId: 'absent' }] }).includes('goal.parent-missing'),
  );
  assert.ok(
    codes({
      ...valid(),
      goals: [
        {
          ...g,
          versions: [
            { version: 0, description: 'initial', evidence, requirements: [] },
            {
              version: 1,
              description: 'clarified',
              evidence: [],
              requirements: [],
              producedBy: 'absent',
            },
          ],
        },
      ],
    }).includes('goal.version-provenance'),
  );
  assert.ok(
    codes({
      ...valid(),
      goals: [{ ...g, evidence: [{ ...evidence[0]!, quote: 'invented' }] }],
    }).includes('goal.evidence-quote'),
  );
  assert.ok(
    codes({
      ...valid(),
      assignments: [{ actionId: 'a', target: null, rationale: claim }],
    }).includes('goal.unsupported'),
  );
  assert.ok(
    codes({ ...valid(), goals: [{ ...g, status: 'not-attempted' }] }).includes('goal.attempted'),
  );
});

test('checks ordering cycles including mixed dependency and precedence direction', () => {
  const g = valid().goals[0]!;
  const snapshot: GoalSnapshot = {
    ...valid(),
    goals: [g, { ...g, id: 's/g2', status: 'not-attempted' }],
    relations: [
      { kind: 'precedes', from: 's/g1', to: 's/g2', rationale: claim },
      { kind: 'depends-on', from: 's/g1', to: 's/g2', rationale: claim },
    ],
  };
  assert.ok(codes(snapshot).includes('goal.relation-cycle'));
  assert.ok(
    !codes({ ...snapshot, relations: snapshot.relations.slice(0, 1) }).includes(
      'goal.relation-cycle',
    ),
  );
});

test('generation excludes reasoning while reviewer receives intent excerpts', async () => {
  const generationRequests: ModelRequest[] = [];
  const stage = createGoalStage(config(provider([valid()], generationRequests)));
  const enriched = [{ ...actions[0]!, reasoning: 'private reasoning', intent: ['private intent'] }];
  await stage.run({ inputs: { 'trace.actions': enriched } }, context);
  assert.ok(!JSON.stringify(generationRequests).includes('private reasoning'));
  assert.ok(!JSON.stringify(generationRequests).includes('private intent'));
  const reviewRequests: ModelRequest[] = [];
  const reviewer = createGoalReview(config(provider([{ issues: [] }], reviewRequests)));
  await reviewer.check(
    valid(),
    {
      'trace.actions': actions,
      'trace.events': [
        {
          schemaVersion: '0.1',
          id: 'thought',
          sessionId: 's',
          agentId: 'main',
          kind: 'reasoning',
          source: { uri: 'test:trace', locator: '0' },
          text: 'I will write the report.',
        },
        {
          schemaVersion: '0.1',
          id: 'a',
          sessionId: 's',
          agentId: 'main',
          kind: 'tool-call',
          source: evidence[0]!.source,
        },
      ],
    },
    context,
  );
  assert.match(reviewRequests[0]!.messages[1]!.content, /I will write the report/);
});

test('analysis repairs an invalid assignment then performs semantic review', async () => {
  const labelRequests: ModelRequest[] = [];
  const result = await analyzeGoals(actions, context, {
    labeler: config(provider([{ ...valid(), assignments: [] }, valid()], labelRequests)),
    reviewer: config(provider([{ issues: [] }])),
    events: [],
  });
  assert.equal(result.accepted, true);
  assert.equal(result.semanticReview, 'performed');
  assert.equal(result.rounds.length, 2);
  assert.equal(result.rounds[0]!.semanticReview, 'not-run');
  assert.equal(result.rounds[1]!.semanticReview, 'performed');
  assert.deepEqual(result.rounds[1]!.snapshot, valid());
  assert.match(labelRequests[1]!.messages[1]!.content, /goal.assignment-missing/);
});

test('analysis stops when repair does not reduce errors and enforces model call budget', async () => {
  const bad = { ...valid(), assignments: [] };
  const result = await analyzeGoals(actions, context, { labeler: config(provider([bad, bad])) });
  assert.equal(result.accepted, false);
  assert.equal(result.rounds.length, 2);
  assert.equal(result.semanticReview, 'not-run');
  await assert.rejects(
    analyzeGoals(
      actions,
      { ...context, budget: { ...context.budget, maxModelCalls: 0 } },
      { labeler: config(provider([])) },
    ),
    /budget exhausted/,
  );
  await assert.rejects(
    analyzeGoals(actions, context, {
      labeler: config(provider([])),
      reviewer: config(provider([])),
    }),
    /requires trace events/,
  );
});

test('G5-C published snapshot covers all 128 actions and passes structural checks', async () => {
  const snapshot = parseGoalSnapshot(
    JSON.parse(
      await readFile(new URL('../examples/g5c/session.goals.json', import.meta.url), 'utf8'),
    ) as unknown,
  );
  const input = (
    await readFile(new URL('../examples/g5c/session.actions.jsonl', import.meta.url), 'utf8')
  )
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s) as Action);
  assert.equal(input.length, 128);
  const batches = goalBatches(input);
  assert.equal(batches.length, 14);
  assert.ok(snapshot.goals.length > 1);
  assert.equal(snapshot.assignments.length, 128);
  assert.ok(snapshot.constraints.length >= 1);
  assert.ok(Array.isArray(snapshot.uncertainties));
  assert.deepEqual(
    checkGoals(snapshot, input, {
      ...context,
      revision: batches.length,
      runId: snapshot.runId,
      sessionId: snapshot.sessionId,
    }),
    [],
  );
});

test('malformed label JSON gets exactly one format correction without loading a prior snapshot', async () => {
  const requests: ModelRequest[] = [];
  const stage = createGoalStage(config(provider(['not-a-snapshot', valid()], requests)));
  assert.deepEqual(await stage.run({ inputs: { 'trace.actions': actions } }, context), valid());
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.messages.at(-2)!.role, 'assistant');
  assert.match(requests[1]!.messages.at(-1)!.content, /failed JSON\/wire validation/);
  await assert.rejects(
    createGoalStage(config(provider([null, null]))).run(
      { inputs: { 'trace.actions': actions } },
      context,
    ),
    /Invalid goal JSON/,
  );
});

test('compact labeling expands source references and keeps compact aliases through repair', async () => {
  const requests: ModelRequest[] = [];
  const draft = JSON.parse(JSON.stringify(valid())) as Record<string, unknown>;
  const compact = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(compact);
    if (!value || typeof value !== 'object') return value;
    const item = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(item).map(([key, field]) => {
        if (key === 'evidence') return [key, [{ action: 'a1', quote: 'write report' }]];
        if (key === 'actionId') return [key, 'a1'];
        return [key, compact(field)];
      }),
    );
  };
  const stage = createGoalStage({
    ...config(provider([compact(draft), compact(draft)], requests)),
    compactEvidence: true,
    actionSources: { a: evidence[0]!.source },
  });
  const first = await stage.run({ inputs: { 'trace.actions': actions } }, context);
  assert.deepEqual(first, valid());
  const payload = JSON.parse(requests[0]!.messages[1]!.content) as {
    actions: { id: string }[];
    actionSources?: unknown;
  };
  assert.equal(payload.actions[0]!.id, 'a1');
  assert.equal(payload.actionSources, undefined);
  const repaired = await stage.repair!(
    { inputs: { 'trace.actions': actions }, rejected: first, issues: [], round: 1 },
    context,
  );
  assert.deepEqual(repaired, valid());
  const repairPayload = JSON.parse(requests[1]!.messages[1]!.content) as {
    repair: { rejected: { assignments: { actionId: string }[] } };
  };
  assert.equal(repairPayload.repair.rejected.assignments[0]!.actionId, 'a1');
});

test('a complete JSON code fence is unwrapped without another model call', async () => {
  const requests: ModelRequest[] = [];
  const stage = createGoalStage(
    config({
      async generate(request) {
        requests.push(request);
        return {
          content: '```json\n' + JSON.stringify(valid()) + '\n```',
          model: 'fake',
          inputTokens: 1,
          outputTokens: 1,
        };
      },
    }),
  );
  assert.deepEqual(await stage.run({ inputs: { 'trace.actions': actions } }, context), valid());
  assert.equal(requests.length, 1);
});
