// Validate source provenance, committed batches and publication without model calls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, basename, join } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { GoalRun } from '../packages/cli/dist/goal-run.js';
import { checkGoals, parseGoalSnapshot } from '../packages/core/dist/index.js';
const [file] = process.argv.slice(2);
if (!file?.endsWith('.json'))
  throw new Error('Usage: node tooling/audit-goal-run.mjs <session.goals.json>');
const path = resolve(file);
const read = async (filename) => JSON.parse(await readFile(filename, 'utf8'));
const snapshot = parseGoalSnapshot(await read(path));
const check = await read(path.slice(0, -5) + '.check.json');
const directory = check.provenance.runDirectory;
const manifest = await read(join(directory, 'manifest.json'));
assert.equal(manifest.version, 2);
const hashes = new Map();
async function auditCursor(serialized, expectedHash) {
  const cursor = JSON.parse(serialized);
  assert.equal(cursor.v, 2);
  assert.equal(cursor.hash, expectedHash);
  assert.ok(Number.isSafeInteger(cursor.offset) && cursor.offset >= 0);
  if (!hashes.has(cursor.offset)) {
    const hash = createHash('sha256');
    let bytes = 0;
    if (cursor.offset) {
      for await (const chunk of createReadStream(manifest.inputPath, { end: cursor.offset - 1 })) {
        hash.update(chunk);
        bytes += chunk.length;
      }
    }
    assert.equal(bytes, cursor.offset, 'Consumed source was truncated');
    hashes.set(cursor.offset, hash.digest('hex'));
  }
  assert.equal(hashes.get(cursor.offset), cursor.hash, 'Consumed source bytes changed');
}
const run = await GoalRun.open({
  directory,
  input: manifest.inputPath,
  format: manifest.format,
  rounds: 1,
  materials: {},
  context: {
    ...snapshot,
    locale: 'zh-CN',
    signal: new globalThis.AbortController().signal,
    budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
  },
  models() {
    throw new Error('Audit must not call models');
  },
  async onUpdate() {},
});
const { checkpoint, batches } = run.view;
await auditCursor(checkpoint.cursor, checkpoint.inputHash);
assert.deepEqual(await read(join(directory, 'batches.json')), checkpoint.records);
assert.equal(check.batches.length, batches.length);
let previous;
const audit = [];
for (const [i, batch] of batches.entries()) {
  const { record, input, result } = batch;
  const folder = join(directory, record.directory);
  await auditCursor(input.cursor, input.inputHash);
  const requests = (await readdir(folder)).filter((name) => name.endsWith('.request.json')).sort();
  let labels = 0,
    reviews = 0;
  for (const name of requests) {
    const request = await read(join(folder, name));
    const supplied = JSON.parse(request.messages.find((m) => m.role === 'user').content);
    assert.equal(supplied.from, record.from);
    assert.equal(supplied.to, record.to);
    assert.equal(supplied.last, record.last);
    const reviewer = name.includes('-reviewer.');
    if (reviewer) reviews++;
    else labels++;
    assert.equal(request.model, (reviewer ? manifest.reviewer : manifest.labeler).model);
    assert.deepEqual(
      supplied.newActions.map((a) => a.action),
      input.actions.slice(record.from - 1).map((_, j) => 'a' + (record.from + j)),
    );
    assert.deepEqual(
      supplied.updatedActions.map((a) => a.action),
      record.updatedActions.map((n) => 'a' + n),
    );
    for (const action of [
      ...supplied.newActions,
      ...supplied.updatedActions,
      ...supplied.before,
      ...supplied.users,
      ...supplied.pendingActions,
      ...(supplied.observedActions ?? []),
      ...(supplied.plan ? [supplied.plan] : []),
    ]) {
      const index = Number(action.action.slice(1)) - 1;
      assert.ok(index >= 0 && index < input.actions.length);
      assert.equal(action.description, input.actions[index].description);
    }
    assert.equal(supplied.previous.revision, previous?.result.snapshot.revision);
    if (!reviewer)
      assert.deepEqual(
        supplied.state,
        previous?.result.state ?? { progress: {}, pending: {}, retired: [] },
      );
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(supplied.materials).map(([key, value]) => [
          key,
          createHash('sha256').update(value).digest('hex'),
        ]),
      ),
      manifest.materials,
    );
  }
  assert.ok(labels > 0 && reviews > 0);
  assert.deepEqual(await read(join(folder, 'snapshot.json')), result.snapshot);
  assert.deepEqual(await read(join(folder, 'state.json')), result.state);
  assert.deepEqual(check.batches[i].issues, result.rounds.at(-1).issues);
  assert.equal(check.batches[i].accepted, result.accepted);
  assert.deepEqual(result.diff.pending, Object.keys(result.state.pending));
  for (const change of result.changes) {
    const trigger = Number(change.trigger.slice(1));
    assert.ok(
      (trigger >= record.from && trigger <= record.to) ||
        record.updatedActions.includes(trigger) ||
        (record.last && trigger === record.to),
    );
    assert.ok(change.why.trim());
  }
  if (record.last) assert.deepEqual(result.state.pending, {});
  audit.push({
    ...record,
    labelerCalls: labels,
    reviewerCalls: reviews,
    accepted: result.accepted,
  });
  previous = batch;
}
assert.ok(previous);
assert.deepEqual(previous.result.snapshot, snapshot);
assert.equal(check.accepted, previous.result.accepted);
assert.equal(check.finished, checkpoint.finished);
const actionsPath = join(
  dirname(path),
  basename(path).replace(/\.goals\.json$/, '') + '.actions.jsonl',
);
const bytes = await readFile(actionsPath, 'utf8');
assert.equal(bytes, await readFile(join(directory, 'actions.jsonl'), 'utf8'));
const actions = bytes
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
assert.deepEqual(actions, previous.input.actions);
assert.deepEqual(checkGoals(snapshot, actions, snapshot), []);
const result = {
  inputHash: checkpoint.inputHash,
  finished: checkpoint.finished,
  actions: actions.length,
  goals: snapshot.goals.length,
  accepted: check.accepted,
  batches: audit,
};
await writeFile(join(directory, 'input-audit.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
