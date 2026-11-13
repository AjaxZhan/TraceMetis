// Validate input provenance and the published snapshot without making model calls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, basename, join } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { checkGoals, goalBatches, parseGoalSnapshot } from '../packages/core/dist/index.js';
const [file] = process.argv.slice(2);
if (!file?.endsWith('.json'))
  throw new Error('Usage: node tooling/audit-goal-run.mjs <session.goals.json>');
const path = resolve(file);
const read = async (filename) => JSON.parse(await readFile(filename, 'utf8'));
const snapshot = parseGoalSnapshot(await read(path));
const check = await read(path.slice(0, -5) + '.check.json');
const run = check.provenance.runDirectory;
const manifest = await read(join(run, 'manifest.json'));
const hash = createHash('sha256')
  .update(await readFile(manifest.inputPath))
  .digest('hex');
assert.equal(hash, manifest.inputHash);
const actionsPath = join(
  dirname(path),
  basename(path).replace(/\.goals\.json$/, '') + '.actions.jsonl',
);
const bytes = await readFile(actionsPath, 'utf8');
assert.equal(bytes, await readFile(join(run, 'actions.jsonl'), 'utf8'));
const actions = bytes
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
assert.equal(actions.length, manifest.actions);
async function auditWholeSession() {
  const requests = (await readdir(run)).filter((name) => name.endsWith('.request.json')).sort();
  const first = await read(
    join(
      run,
      requests.find((name) => name.includes('-labeler.')),
    ),
  );
  const firstInput = JSON.parse(first.messages.find((m) => m.role === 'user').content);
  assert.equal(firstInput.previous, undefined);
  assert.equal(firstInput.repair, undefined);
  assert.equal(firstInput.intents, undefined);
  assert.equal(firstInput.actions.length, actions.length);
  assert.ok(
    firstInput.actions.every((a) =>
      Object.keys(a).every((k) => ['id', 'eventIds', 'kind', 'description'].includes(k)),
    ),
  );
  const reviewerInputs = await Promise.all(
    requests
      .filter((name) => name.includes('-reviewer.'))
      .map(async (name) => {
        const request = await read(join(run, name));
        return JSON.parse(request.messages.find((m) => m.role === 'user').content);
      }),
  );
  assert.ok(reviewerInputs.length > 0);
  assert.ok(reviewerInputs.every((input) => input.intents.length > 0));
  return {
    initialIntents: false,
    reviewerCalls: reviewerInputs.length,
    intentExcerptsPerReviewer: reviewerInputs.map((input) => input.intents.length),
  };
}

async function auditBatches() {
  const ranges = await read(join(run, 'batches.json'));
  assert.deepEqual(ranges, goalBatches(actions));
  assert.equal(check.batches.length, ranges.length);
  let previous, previousState;
  const batches = [];
  for (const [i, range] of ranges.entries()) {
    const { from, to } = range;
    const directory = join(run, 'batch-' + String(i + 1).padStart(2, '0'));
    const [candidate, state, diff, changes, review] = await Promise.all(
      ['snapshot', 'state', 'diff', 'changes', 'check'].map((name) =>
        read(join(directory, name + '.json')),
      ),
    );
    parseGoalSnapshot(candidate);
    assert.equal(candidate.runId, snapshot.runId);
    assert.equal(candidate.sessionId, snapshot.sessionId);
    assert.equal(candidate.revision, i + 1);
    const prefix = actions.slice(0, to);
    assert.deepEqual(
      candidate.assignments.map((a) => a.actionId),
      prefix.map((a) => a.id),
    );
    assert.deepEqual(checkGoals(candidate, prefix, candidate), []);
    const requests = (await readdir(directory)).filter((f) => f.endsWith('.request.json')).sort();
    let labelerCalls = 0,
      reviewerCalls = 0;
    const numbers = Array.from({ length: to - from + 1 }, (_, offset) => 'a' + (from + offset));
    for (const name of requests) {
      const request = await read(join(directory, name));
      const input = JSON.parse(request.messages.find((m) => m.role === 'user').content);
      assert.equal(input.from, from);
      assert.equal(input.to, to);
      assert.equal(input.last, to === actions.length);
      assert.deepEqual(
        input.newActions.map((a) => a.action),
        numbers,
      );
      assert.deepEqual(
        input.before.map((a) => a.action),
        actions
          .slice(Math.max(0, from - 11), from - 1)
          .map((_, offset) => 'a' + (Math.max(1, from - 10) + offset)),
      );
      for (const a of [
        ...input.users,
        ...input.pendingActions,
        ...(input.plan ? [input.plan] : []),
      ])
        assert.ok(Number(a.action.slice(1)) <= to);
      const reviewer = name.includes('-reviewer.');
      if (reviewer) reviewerCalls++;
      else labelerCalls++;
      assert.equal(request.model, (reviewer ? manifest.reviewer : manifest.labeler).model);
      if (previous) {
        assert.equal(input.previous.revision, i);
        assert.equal(input.previous.runId, snapshot.runId);
        assert.deepEqual(
          input.previous.assignments.map((a) => a.actionId),
          previous.assignments.map((_, j) => 'a' + (j + 1)),
        );
        if (!reviewer) assert.deepEqual(input.state, previousState);
      } else {
        assert.deepEqual(input.previous, {});
        if (!reviewer) assert.deepEqual(input.state, { progress: {}, pending: {}, retired: [] });
      }
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(input.materials).map(([k, v]) => [
            k,
            createHash('sha256').update(v).digest('hex'),
          ]),
        ),
        manifest.materials,
      );
    }
    assert.ok(labelerCalls > 0 && reviewerCalls > 0);
    const finalRound = review.rounds.at(-1);
    assert.equal(finalRound.semanticReview, 'performed');
    assert.equal(review.accepted, !finalRound.issues.some((x) => x.severity === 'error'));
    assert.deepEqual(check.batches[i].issues, finalRound.issues);
    assert.deepEqual(
      candidate,
      await read(join(directory, 'round-' + review.rounds.length, 'snapshot.json')),
    );
    assert.deepEqual(diff.pending, Object.keys(state.pending));
    const local = (target) => target?.id.slice(candidate.sessionId.length + 1) ?? null;
    let reassignments = 0;
    for (const [j, a] of candidate.assignments.entries()) {
      const old = previous?.assignments[j];
      if (!old || local(old.target) !== local(a.target)) {
        const changed = diff.assignments.find((d) => d.action === 'a' + (j + 1));
        assert.ok(changed);
        assert.equal(changed.after, local(a.target));
        if (old) {
          assert.equal(changed.before, local(old.target));
          reassignments++;
        }
      }
    }
    for (const id of diff.priorJudgments) assert.ok(changes.some((c) => c.targets.includes(id)));
    for (const c of changes) assert.ok(numbers.includes(c.trigger) && c.why.trim());
    batches.push({
      from,
      to,
      goals: candidate.goals.length,
      assignments: candidate.assignments.length,
      pending: diff.pending.length,
      reassignments,
      labelerCalls,
      reviewerCalls,
      rounds: review.rounds.length,
      accepted: review.accepted,
    });
    previous = candidate;
    previousState = state;
  }
  assert.deepEqual(previous, snapshot);
  assert.deepEqual(previousState.pending, {});
  return { batches, reviewerCalls: batches.reduce((sum, b) => sum + b.reviewerCalls, 0) };
}
const audit = manifest.mode === 'incremental' ? await auditBatches() : await auditWholeSession();
const issues = checkGoals(snapshot, actions, {
  runId: snapshot.runId,
  sessionId: snapshot.sessionId,
  revision: snapshot.revision,
});
assert.deepEqual(issues, []);
const result = {
  inputHash: hash,
  actions: actions.length,
  assignments: snapshot.assignments.length,
  goals: snapshot.goals.length,
  constraints: snapshot.constraints.length,
  initialPreviousSnapshot: false,
  initialRepair: false,
  ...audit,
  ruleIssues: issues.length,
  accepted: check.accepted,
  note: 'This audits persisted inputs and source hashes. Backend identities remain subject to the client provenance notes.',
};
await writeFile(join(run, 'input-audit.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
