import assert from 'node:assert/strict';
import { access, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { AnyAgentModelProvider, parseServices, type AgentCall } from '@tracemetis/model-anyagent';
import type { AgentAdapter, AdapterContext } from '@chao-peng/anyagent';
import type { ModelRequest, RunContext } from '@tracemetis/core';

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
  for (const c of inputs.slice(0, 4)) await assert.rejects(access(c.workspace), { code: 'ENOENT' });
});

test('rejected usage never advances the labeler and unsuccessful outputs are withheld', async (t) => {
  const calls: AgentCall[] = [];
  let count = 0;
  const provider = new AnyAgentModelProvider({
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

test('aborting an in-flight SDK turn cancels the underlying run and releases the workspace', async () => {
  const ac = new AbortController();
  let workspace = '';
  const provider = new AnyAgentModelProvider({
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
  await assert.rejects(access(workspace), { code: 'ENOENT' });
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
