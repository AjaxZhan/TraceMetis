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
const digest = (text) => createHash('sha256').update(text).digest('hex');
const snapshot = parseGoalSnapshot(await read(path));
const check = await read(path.slice(0, -5) + '.check.json');
const directory = check.provenance.runDirectory;
const manifest = await read(join(directory, 'manifest.json'));
assert.equal(manifest.version, 6);
assert.equal(manifest.workflow, 'ops');
const system = await readFile(join(directory, 'system.md'), 'utf8');
assert.equal(digest(system), manifest.systemHash);
assert.equal(digest(await readFile(join(directory, 'NAMES.md'), 'utf8')), manifest.namesHash);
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
const locale = manifest.language === 'en' ? 'en' : 'zh-CN';
const run = await GoalRun.open({
  directory,
  input: manifest.inputPath,
  format: manifest.format,
  context: {
    ...snapshot,
    locale,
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
  const { record, input, result, display } = batch;
  const folder = join(directory, record.directory);
  await auditCursor(input.cursor, input.inputHash);
  const view = await readFile(join(folder, 'batch.md'), 'utf8');
  assert.equal(view, result.view);
  assert.match(
    view,
    manifest.language === 'en'
      ? new RegExp(`^# Batch ${i + 1}: actions ${record.from}–${record.to}\\n`, 'u')
      : new RegExp(`^# 第 ${i + 1} 批：动作 ${record.from}–${record.to}\\n`, 'u'),
  );
  // Every new action is shown under its number with its own description.
  for (let n = record.from; n <= record.to; n++)
    assert.ok(view.includes(`\n${n}. `), `batch.md lacks action ${n}`);
  const requests = (await readdir(folder)).filter((name) => name.endsWith('.request.json')).sort();
  let labels = 0,
    names = 0;
  for (const name of requests) {
    const request = await read(join(folder, name));
    const stage = name.includes('-namer.')
      ? 'name'
      : name.includes('-reorganizer.')
        ? 'organize'
        : 'label';
    assert.equal(request.model ?? null, manifest.agents[stage]?.model ?? null);
    const user = request.messages.filter((m) => m.role === 'user')[0].content;
    if (stage === 'name') {
      names++;
      continue;
    }
    if (request.messages[0].content !== system) continue;
    labels++;
    assert.ok(
      manifest.language === 'en'
        ? user.includes(`(actions ${record.from}–${record.to})`)
        : user.includes(`（动作 ${record.from}–${record.to}）`),
    );
    assert.ok(user.includes(`<file name="batch.md">\n${view}\n</file>`));
  }
  assert.ok(labels > 0);
  if (manifest.naming) assert.ok(names > 0 || !Object.keys(display.goals).length || i > 0);
  assert.deepEqual(await read(join(folder, 'snapshot.json')), result.snapshot);
  assert.deepEqual(await read(join(folder, 'labels.json')), result.state.labels);
  assert.deepEqual(await read(join(folder, 'state.json')), result.state.progress);
  assert.deepEqual(await read(join(folder, 'changes.json')), result.changes);
  assert.deepEqual(await read(join(folder, 'display.json')), display);
  assert.deepEqual(check.batches[i].issues, result.issues);
  assert.equal(check.batches[i].accepted, result.accepted);
  assert.deepEqual(
    result.diff.pending,
    result.state.labels.labels.filter((l) => l.pending).map((l) => l.action),
  );
  for (const l of result.state.labels.labels) assert.ok(l.action >= 1 && l.action <= record.to);
  audit.push({ ...record, labelerCalls: labels, namerCalls: names, accepted: result.accepted });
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
if (check.accepted) assert.deepEqual(checkGoals(snapshot, actions, snapshot), []);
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
