import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  goalBatches,
  checkGoals,
  parseGoalSnapshot,
  type Action,
  type GoalSnapshot,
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
  const batches = goalBatches(input, 8, 14);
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
