import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { AnyAgent, defineAgent, FileSessionStore, MemorySessionStore } from '@tracemetis/anyagent';
import { ScriptedAdapter, temporary, collect } from './anyagent-helpers.ts';
import type { AgentEvent } from '@tracemetis/anyagent';

const agent = defineAgent({ name: 'Test', instructions: 'Be useful.' });
for (const failureType of ['run.completed', 'run.started'] as const)
  test(`${failureType} persistence failure is never reported as successful completion`, async (t) => {
    const workspace = await temporary(t);
    class FailingStore extends MemorySessionStore {
      override async append(event: AgentEvent): Promise<void> {
        if (event.type === failureType) throw new Error('Disk full');
        return super.append(event);
      }
    }
    const store = new FailingStore();
    const runtime = new AnyAgent({ adapters: [new ScriptedAdapter()], store });
    const run = (await runtime.createSession(agent, { backend: 'scripted', workspace })).start(
      'Go',
    );
    const events = await collect(run);
    assert.equal((await run.result()).status, 'failed');
    assert.equal(events.filter((e) => e.type === 'run.completed').length, 0);
    assert.equal(events.at(-1)?.type, 'run.failed');
    assert.equal((await store.load(run.sessionId))?.lastRun?.status, 'failed');
  });
test('unsupported required capabilities fail before execution', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({ adapters: [new ScriptedAdapter()] });
  await assert.rejects(
    runtime.createSession(agent, {
      backend: 'scripted',
      workspace,
      requiredCapabilities: ['customModelEndpoint'],
    }),
    /does not support/,
  );
});
test('a completed run numbers its events and reports the output', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({ adapters: [new ScriptedAdapter(() => 'Eight.')] });
  const run = (await runtime.createSession(agent, { backend: 'scripted', workspace })).start(
    'Double four',
  );
  const events = await collect(run);
  assert.equal((await run.result()).output, 'Eight.');
  assert.deepEqual(
    events.map((e) => e.type),
    ['run.started', 'message.completed', 'run.completed'],
  );
  assert.deepEqual(
    events.map((e) => e.sequence),
    events.map((_, i) => i),
  );
});
test('cancellation resolves the run and the session takes the next turn', async (t) => {
  const workspace = await temporary(t);
  let turns = 0;
  const runtime = new AnyAgent({
    adapters: [
      new ScriptedAdapter(async ({ signal }) => {
        if (turns++ === 0) await setTimeout(60_000, undefined, { signal });
        return 'Continued';
      }),
    ],
  });
  const session = await runtime.createSession(agent, { backend: 'scripted', workspace });
  const run = session.start('Go');
  await setTimeout(10);
  run.cancel();
  assert.equal((await run.result()).status, 'cancelled');
  assert.equal(run.cancel().status, 'already_terminal');
  const next = session.start('Continue');
  await collect(next);
  assert.equal((await next.result()).status, 'completed');
});
test('one session cannot run two turns concurrently', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [new ScriptedAdapter(() => setTimeout(30, 'done'))],
  });
  const session = await runtime.createSession(agent, { backend: 'scripted', workspace });
  const run = session.start('First');
  assert.throws(() => session.start('Second'), /active run/);
  await collect(run);
  assert.equal((await run.result()).status, 'completed');
});
test('file store resumes the conversation across runtime instances', async (t) => {
  const workspace = await temporary(t);
  const store = new FileSessionStore(join(workspace, 'sessions'));
  const first = new AnyAgent({ adapters: [new ScriptedAdapter(() => 'I remember 42.')], store });
  const session = await first.createSession(agent, { backend: 'scripted', workspace });
  await collect(session.start('Remember 42'));
  await first.close();
  const adapter = new ScriptedAdapter(() => '42');
  const second = new AnyAgent({ adapters: [adapter], store });
  const resumed = await second.resumeSession(session.id, agent);
  await collect(resumed.start('What number?'));
  assert.deepEqual(adapter.turns, [{ prompt: 'What number?', history: ['Remember 42'] }]);
  assert.equal((await store.list()).length, 1);
  assert.equal(
    (await store.events(session.id)).filter((e) => e.type === 'run.completed').length,
    2,
  );
  await assert.rejects(
    second.resumeSession(session.id, { ...agent, instructions: 'Changed' }),
    /same agent definition/,
  );
  await assert.rejects(store.load('../escape'), /Invalid session ID/);
});
