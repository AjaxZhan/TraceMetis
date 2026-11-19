import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import {
  AnyAgent,
  NativeAdapter,
  defineAgent,
  defineTool,
  FileSessionStore,
  MemorySessionStore,
} from '@tracemetis/anyagent';
import type { ModelProvider } from '@tracemetis/anyagent';
import { ScriptedModel, temporary, collect } from './anyagent-helpers.ts';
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
    const runtime = new AnyAgent({
      adapters: [new NativeAdapter(new ScriptedModel([]))],
      store,
    });
    const run = (await runtime.createSession(agent, { backend: 'native', workspace })).start('Go');
    const events = await collect(run);
    assert.equal((await run.result()).status, 'failed');
    assert.equal(events.filter((e) => e.type === 'run.completed').length, 0);
    assert.equal(events.at(-1)?.type, 'run.failed');
    assert.equal((await store.load(run.sessionId))?.lastRun?.status, 'failed');
  });
test('unsupported required capabilities fail before execution', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({ adapters: [new NativeAdapter()] });
  await assert.rejects(
    runtime.createSession(agent, {
      backend: 'native',
      workspace,
      requiredCapabilities: ['nativeToolApproval'],
    }),
    /does not support/,
  );
});
test('native runs a real tool once, validates arguments, and continues the model loop', async (t) => {
  const workspace = await temporary(t);
  let executions = 0;
  const model = new ScriptedModel([
    [{ type: 'tool', call: { id: 'call1', name: 'double', arguments: '{"value":4}' } }],
    [{ type: 'text', text: 'Eight.' }],
  ]);
  const tool = defineTool<{ value: number }>({
    name: 'double',
    description: 'Double a number',
    effect: 'read',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'number' } },
      required: ['value'],
      additionalProperties: false,
    },
    execute: ({ value }) => {
      executions++;
      return value * 2;
    },
  });
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const session = await runtime.createSession(
    { ...agent, tools: [tool] },
    { backend: 'native', workspace },
  );
  const run = session.start('Double four');
  const events = await collect(run);
  assert.equal(executions, 1);
  assert.equal((await run.result()).output, 'Eight.');
  assert.equal(model.requests[1]?.messages.at(-1)?.role, 'tool');
  assert.match(model.requests[1]?.messages.at(-1)?.content ?? '', /8/);
  assert.equal(events.filter((e) => e.type === 'tool.started').length, 1);
  assert.equal(events.filter((e) => e.type === 'run.completed').length, 1);
  assert.deepEqual(
    events.map((e) => e.sequence),
    events.map((_, i) => i),
  );
});
test('invalid arguments never invoke the function', async (t) => {
  let executions = 0;
  const workspace = await temporary(t);
  const model = new ScriptedModel([
    [{ type: 'tool', call: { id: 'bad', name: 'check', arguments: '{"value":"bad"}' } }],
    [{ type: 'text', text: 'Cannot do that.' }],
  ]);
  const tool = defineTool({
    name: 'check',
    description: 'Check',
    effect: 'read',
    inputSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
    execute: () => executions++,
  });
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const run = (
    await runtime.createSession({ ...agent, tools: [tool] }, { backend: 'native', workspace })
  ).start('Go');
  await collect(run);
  assert.equal(executions, 0);
  assert.match(model.requests[1]?.messages.at(-1)?.content ?? '', /Invalid arguments/);
});
test('denying an approval prevents the write and makes stale replies fail', async (t) => {
  const workspace = await temporary(t);
  let executions = 0;
  const model = new ScriptedModel([
    [{ type: 'tool', call: { id: 'write', name: 'change', arguments: '{}' } }],
  ]);
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const tool = defineTool({
    name: 'change',
    description: 'Change data',
    inputSchema: { type: 'object' },
    execute: () => executions++,
  });
  const run = (
    await runtime.createSession({ ...agent, tools: [tool] }, { backend: 'native', workspace })
  ).start('Change');
  const events = await collect(run, { approved: false });
  const request = events.find((e) => e.type === 'interaction.requested');
  assert.ok(request && request.type === 'interaction.requested');
  assert.equal(executions, 0);
  assert.throws(() => run.respond(request.requestId, { approved: true }), /answered or cancelled/);
  assert.match(model.requests[1]?.messages.at(-1)?.content ?? '', /Permission denied/);
});
test('approval allows exactly one execution', async (t) => {
  const workspace = await temporary(t);
  let executions = 0;
  const model = new ScriptedModel([
    [{ type: 'tool', call: { id: 'write', name: 'change', arguments: '{}' } }],
  ]);
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const run = (
    await runtime.createSession(
      {
        ...agent,
        tools: [
          defineTool({
            name: 'change',
            description: 'Change',
            inputSchema: { type: 'object' },
            execute: () => ++executions,
          }),
        ],
      },
      { backend: 'native', workspace },
    )
  ).start('Go');
  await collect(run, { approved: true });
  assert.equal(executions, 1);
});
test('cancellation while waiting resolves the run and never calls the tool', async (t) => {
  const workspace = await temporary(t);
  let executions = 0;
  const model = new ScriptedModel([
    [{ type: 'tool', call: { id: 'write', name: 'change', arguments: '{}' } }],
  ]);
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const session = await runtime.createSession(
    {
      ...agent,
      tools: [
        defineTool({
          name: 'change',
          description: 'Change',
          inputSchema: { type: 'object' },
          execute: () => ++executions,
        }),
      ],
    },
    { backend: 'native', workspace },
  );
  const run = session.start('Go');
  for await (const event of run.events()) if (event.type === 'interaction.requested') run.cancel();
  assert.equal((await run.result()).status, 'cancelled');
  assert.equal(executions, 0);
  assert.equal(run.interactions.length, 0);
  assert.equal(run.cancel().status, 'already_terminal');
  const next = session.start('Continue');
  await collect(next);
  assert.equal((await next.result()).status, 'completed');
});
test('cancellation does not hang on a model iterator that ignores abort', async (t) => {
  const workspace = await temporary(t);
  const model: ModelProvider = {
    async *stream() {
      await new Promise(() => {});
      yield { type: 'text', text: 'unreachable' };
    },
  };
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const run = (await runtime.createSession(agent, { backend: 'native', workspace })).start('Go');
  await setTimeout(10);
  run.cancel();
  assert.equal((await run.result()).status, 'cancelled');
});
test('one session cannot run two turns concurrently', async (t) => {
  const workspace = await temporary(t);
  const model: ModelProvider = {
    async *stream(request) {
      await setTimeout(30, undefined, { signal: request.signal });
      yield { type: 'text', text: 'done' };
    },
  };
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const session = await runtime.createSession(agent, { backend: 'native', workspace });
  const run = session.start('First');
  assert.throws(() => session.start('Second'), /active run/);
  await collect(run);
  assert.equal((await run.result()).status, 'completed');
});
test('file store resumes the native conversation across runtime instances', async (t) => {
  const workspace = await temporary(t);
  const store = new FileSessionStore(join(workspace, 'sessions'));
  const first = new AnyAgent({
    adapters: [new NativeAdapter(new ScriptedModel([[{ type: 'text', text: 'I remember 42.' }]]))],
    store,
  });
  const session = await first.createSession(agent, { backend: 'native', workspace });
  await collect(session.start('Remember 42'));
  await first.close();
  const model = new ScriptedModel([[{ type: 'text', text: '42' }]]);
  const second = new AnyAgent({ adapters: [new NativeAdapter(model)], store });
  const resumed = await second.resumeSession(session.id, agent);
  await collect(resumed.start('What number?'));
  assert.ok(model.requests[0]?.messages.some((m) => m.content === 'Remember 42'));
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
test('duplicate tools fail as a terminal run rather than leaving a pending result', async (t) => {
  const workspace = await temporary(t);
  const tool = defineTool({
    name: 'same',
    description: 'Same',
    effect: 'read',
    inputSchema: { type: 'object' },
    execute: () => 1,
  });
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(new ScriptedModel([]))] });
  const run = (
    await runtime.createSession({ ...agent, tools: [tool, tool] }, { backend: 'native', workspace })
  ).start('Go');
  await collect(run);
  assert.equal((await run.result()).status, 'failed');
});
test('native step limit prevents infinite tool loops', async (t) => {
  const workspace = await temporary(t);
  const model = new ScriptedModel([
    [{ type: 'tool', call: { id: 'missing', name: 'missing', arguments: '{}' } }],
  ]);
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const run = (
    await runtime.createSession({ ...agent, maxSteps: 1 }, { backend: 'native', workspace })
  ).start('Go');
  await collect(run);
  assert.match((await run.result()).error ?? '', /step limit/);
});
test('denyTools wins over automatic allow mode', async (t) => {
  const workspace = await temporary(t);
  let count = 0;
  const tool = defineTool({
    name: 'blocked',
    description: 'No',
    inputSchema: { type: 'object' },
    effect: 'read',
    execute: () => ++count,
  });
  const model = new ScriptedModel([
    [{ type: 'tool', call: { id: 'b', name: 'blocked', arguments: '{}' } }],
  ]);
  const runtime = new AnyAgent({
    adapters: [new NativeAdapter(model)],
    store: new MemorySessionStore(),
  });
  await collect(
    (
      await runtime.createSession(
        { ...agent, tools: [tool] },
        { backend: 'native', workspace, policy: { mode: 'allow', denyTools: ['blocked'] } },
      )
    ).start('Go'),
  );
  assert.equal(count, 0);
});
