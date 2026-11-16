import assert from 'node:assert/strict';
import { access, readdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  AnyAgentModelProvider,
  parseServices,
  type AgentCall,
  type AgentClient,
} from '@tracemetis/model-anyagent';
import { FileSessionStore, type AgentAdapter, type AdapterContext } from '@chao-peng/anyagent';
import type { ModelRequest, RunContext } from '@tracemetis/core';

async function storage(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tracemetis-agents-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const ctx: RunContext = {
  runId: 'run',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 4, maxInputTokens: 500, maxOutputTokens: 200, maxRepairRounds: 1 },
};
const request: ModelRequest = {
  model: 'alias',
  maxOutputTokens: 10,
  messages: [
    { role: 'system', content: 'Read text only.' },
    { role: 'user', content: 'label this action' },
  ],
};
test('independent conversation handles retain their own three-turn history and close with the provider', async (t) => {
  const prompts: AdapterContext[] = [];
  const provider = new AnyAgentModelProvider({
    stateDirectory: await storage(t),
    client: 'codex',
    role: 'reviewer',
    adapter: adapter(async (c) => {
      prompts.push(c);
      return { output: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
    }),
  });
  const a = await provider.openConversation(ctx),
    b = await provider.openConversation(ctx);
  const first = await a.generate(request, ctx),
    other = await b.generate(request, ctx);
  const next = {
    ...request,
    messages: [
      ...request.messages,
      { role: 'assistant' as const, content: '{}' },
      { role: 'user' as const, content: 'second turn' },
    ],
  };
  const second = await a.generate(next, ctx);
  const third = await a.generate(
    {
      ...next,
      messages: [
        ...next.messages,
        { role: 'assistant', content: '{}' },
        { role: 'user', content: 'third turn' },
      ],
    },
    ctx,
  );
  assert.equal(first.conversationId, second.conversationId);
  assert.equal(first.conversationId, third.conversationId);
  assert.notEqual(first.conversationId, other.conversationId);
  assert.equal(prompts[2]?.prompt, 'second turn');
  assert.equal(prompts[3]?.prompt, 'third turn');
  await provider.close();
  await assert.rejects(async () => a.generate(request, ctx), /abort/i);
  await assert.rejects(async () => b.generate(request, ctx), /abort/i);
});
function adapter(run: AgentAdapter['run']): AgentAdapter {
  return {
    id: 'codex',
    capabilities: {
      textOnly: true,
      outputLimit: 'result',
      resume: true,
      cancellation: true,
      tools: false,
      mcp: false,
      nativeToolApproval: false,
      nativeTools: false,
      textStreaming: false,
    },
    run,
  };
}
test('batch labeler continues through repair and fresh reviews use different native threads', async (t) => {
  const inputs: AdapterContext[] = [];
  const calls: AgentCall[] = [];
  const sdk = adapter(async (c) => {
    inputs.push(c);
    assert.deepEqual(await readdir(c.workspace), []);
    assert.equal(c.agent.textOnly, true);
    assert.deepEqual(c.tools, []);
    const id = c.state.threadId ?? 'thread-' + inputs.length;
    c.setState({ threadId: id });
    return { output: '{}', reportedModel: 'resolved', usage: { inputTokens: 5, outputTokens: 3 } };
  });
  const options = {
    stateDirectory: await storage(t),
    client: 'codex' as const,
    adapter: sdk,
    onResult: async (call: AgentCall) => {
      calls.push(call);
    },
  };
  const labeler = new AnyAgentModelProvider({ ...options, role: 'labeler' });
  const reviewer = new AnyAgentModelProvider({ ...options, role: 'reviewer' });
  t.after(() => labeler.close());
  await labeler.generate(request, ctx);
  await reviewer.generate(request, ctx);
  await labeler.generate(
    {
      ...request,
      messages: [
        ...request.messages,
        { role: 'assistant', content: '{}' },
        { role: 'user', content: 'correct the title' },
      ],
    },
    ctx,
  );
  await reviewer.generate(request, ctx);
  assert.equal(inputs[2]?.prompt, 'correct the title');
  assert.deepEqual(
    calls.map((c) => c.continued),
    [false, false, true, false],
  );
  assert.equal(calls[0]?.nativeSessionId, calls[2]?.nativeSessionId);
  assert.equal(new Set(calls.map((c) => c.nativeSessionId)).size, 3);
  assert.equal(new Set(calls.map((c) => c.runId)).size, 4);
  assert.equal(calls[0]?.identitySource, 'thread-model');
  assert.deepEqual(
    inputs.map((c) => c.maxOutputTokens),
    [10, 10, 10, 10],
  );
  await labeler.close();
  await labeler.generate(request, ctx);
  assert.notEqual(calls[4]?.sessionId, calls[0]?.sessionId);
  for (const c of inputs.slice(0, 4)) await access(c.workspace);
});

test('rejected usage never advances the labeler and unsuccessful outputs are withheld', async (t) => {
  const calls: AgentCall[] = [];
  let count = 0;
  const provider = new AnyAgentModelProvider({
    stateDirectory: await storage(t),
    client: 'codex',
    role: 'labeler',
    adapter: adapter(async () => ({
      output: 'rejected',
      usage: ++count === 1 ? { outputTokens: 3 } : { inputTokens: 1, outputTokens: 11 },
    })),
    onResult: async (call, output) => {
      calls.push(call);
      assert.equal(output, '');
    },
  });
  t.after(() => provider.close());
  await assert.rejects(provider.generate(request, ctx), /usage/);
  await assert.rejects(provider.generate(request, ctx), /failed/);
  assert.deepEqual(
    calls.map((c) => [c.status, c.continued]),
    [
      ['failed', false],
      ['failed', false],
    ],
  );
  assert.notEqual(calls[0]?.sessionId, calls[1]?.sessionId);
});

test('aborting an in-flight SDK turn cancels the underlying run and preserves recovery state', async (t) => {
  const ac = new AbortController();
  let workspace = '';
  const provider = new AnyAgentModelProvider({
    stateDirectory: await storage(t),
    client: 'codex',
    role: 'reviewer',
    adapter: adapter(async (c) => {
      workspace = c.workspace;
      setImmediate(() => ac.abort(new Error('cancel test')));
      await new Promise<void>((resolve) =>
        c.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      return { output: '' };
    }),
  });
  await assert.rejects(provider.generate(request, { ...ctx, signal: ac.signal }), /cancel test/);
  await access(workspace);
});

test('named service configuration requires environment references and clean credential-free URLs', () => {
  const service = {
    model: 'x',
    baseURL: 'https://gateway.example',
    apiKey: { env: 'TEAM_KEY' },
    type: 'litellm',
  };
  assert.deepEqual(parseServices(JSON.stringify({ team: service })), { team: service });
  assert.throws(
    () => parseServices(JSON.stringify({ team: { ...service, apiKey: 'plaintext' } })),
    /environment/,
  );
  assert.throws(
    () =>
      parseServices(
        JSON.stringify({ team: { ...service, baseURL: 'https://x:y@gateway.example' } }),
      ),
    /Invalid LLM/,
  );
});

for (const client of ['claude', 'codex', 'pi', 'cursor'] as const) {
  test(`${client} keeps isolated sessions and resumes across provider instances`, async (t) => {
    const stateDirectory = await storage(t);
    const before = { ...process.env };
    const calls: AgentCall[] = [];
    const inputs: AdapterContext[] = [];
    const sdk = {
      ...adapter(async (c) => {
        inputs.push(c);
        c.setState({
          sessionId: c.state.sessionId ?? 'native',
          threadId: c.state.threadId ?? 'native',
          entries: ['history'],
        });
        return { output: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
      }),
      id: client,
    };
    const options = {
      client,
      stateDirectory,
      adapter: sdk,
      role: 'labeler' as const,
      onResult: async (call: AgentCall) => {
        calls.push(call);
      },
    };
    const first = new AnyAgentModelProvider(options);
    await first.generate(request, ctx);
    await first.close();
    const id = calls[0]!.sessionId;
    const store = new FileSessionStore(join(stateDirectory, 'agents', client, 'sessions'));
    const snapshot = (await store.load(id))!;
    assert.ok(
      snapshot.options.workspace.startsWith(join(stateDirectory, 'agents', client, 'workspaces')),
    );
    await access(snapshot.options.workspace);
    assert.equal((await stat(join(store.directory, id + '.json'))).mode & 0o777, 0o600);
    const second = new AnyAgentModelProvider({ ...options, resumeSessionId: id });
    await second.generate(request, ctx);
    await second.close();
    assert.equal(calls[1]?.sessionId, id);
    assert.equal(calls[1]?.continued, true);
    assert.equal(inputs[1]?.workspace, inputs[0]?.workspace);
    assert.equal(inputs[1]?.state.sessionId, 'native');
    assert.equal((await store.load(id))?.messages.length, 4);
    const mismatch = new AnyAgentModelProvider({ ...options, resumeSessionId: id });
    await assert.rejects(
      mismatch.generate({ ...request, model: 'other' }, ctx),
      /same backend, model and service/,
    );
    assert.ok(
      JSON.stringify({ ...process.env }) === JSON.stringify(before),
      'parent environment changed',
    );
  });
}

test('different backends and concurrent providers never share session directories', async (t) => {
  const stateDirectory = await storage(t);
  const workspaces: string[] = [];
  const clients: AgentClient[] = ['claude', 'codex', 'pi', 'cursor', 'claude'];
  await Promise.all(
    clients.map(async (client) => {
      const provider = new AnyAgentModelProvider({
        stateDirectory,
        client,
        role: 'reviewer',
        adapter: {
          ...adapter(async (c) => {
            workspaces.push(c.workspace);
            assert.ok(c.workspace.startsWith(join(stateDirectory, 'agents', client, 'workspaces')));
            return { output: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
          }),
          id: client,
        },
      });
      await provider.generate(request, ctx);
      await provider.close();
    }),
  );
  assert.equal(new Set(workspaces).size, clients.length);
});
