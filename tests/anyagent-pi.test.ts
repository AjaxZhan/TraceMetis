import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnyAgent, PiAdapter, defineTool, FileSessionStore } from '@tracemetis/anyagent';
import { readBody } from '../plugins/anyagent/dist/core/mcp-bridge.js';
import { temporary, collect } from './anyagent-helpers.ts';

type Request = {
  model: string;
  max_tokens?: number;
  max_completion_tokens?: number;
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
};
type Reply = string | { tool: string; input: unknown } | { status: number; error: string } | null;
async function modelServer(t: TestContext, reply: (body: Request) => Reply, protocol = 'chat') {
  const requests: Array<{ path: string; key: string | undefined; body: Request }> = [];
  const server = createServer((req, res) => {
    void (async () => {
      const body = (await readBody(req)) as Request;
      requests.push({
        path: req.url!,
        key: req.headers.authorization ?? (req.headers['x-api-key'] as string | undefined),
        body,
      });
      const result = reply(body);
      if (result === null) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        return;
      }
      if (typeof result !== 'string' && 'status' in result) {
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: result.error } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (protocol === 'anthropic' && typeof result === 'string') {
        const event = (type: string, value: unknown) =>
          res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...(value as object) })}\n\n`);
        event('message_start', {
          message: {
            id: 'msg-test',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        });
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: result } });
        event('content_block_stop', { index: 0 });
        event('message_delta', {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 3 },
        });
        event('message_stop', {});
        return res.end();
      }
      const chunk = (delta: unknown, finish_reason: string | null = null) =>
        res.write(
          `data: ${JSON.stringify({ id: 'pi-test', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }], usage: finish_reason ? { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } : undefined })}\n\n`,
        );
      if (typeof result === 'string') {
        chunk({ role: 'assistant', content: result });
        chunk({}, 'stop');
      } else {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call-${requests.length}`,
              type: 'function',
              function: { name: result.tool, arguments: JSON.stringify(result.input) },
            },
          ],
        });
        chunk({}, 'tool_calls');
      }
      res.end('data: [DONE]\n\n');
    })().catch((error) => res.destroy(error));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return {
    requests,
    baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
  };
}
const agent = { name: 'Pi test', instructions: 'Use the supplied tools.' };
const service = (baseURL: string) => ({ baseURL, apiKey: 'pi-test-secret', model: 'pi-fixture' });

test('real Pi SDK executes a shared tool once, streams usage, and restores its tree across runtimes', async (t) => {
  const workspace = await temporary(t);
  const server = await modelServer(t, (body) =>
    body.messages.at(-1)?.role === 'tool' ? 'Six.' : { tool: 'multiply', input: { value: 3 } },
  );
  let calls = 0;
  const definition = {
    ...agent,
    tools: [
      defineTool<{ value: number }>({
        name: 'multiply',
        description: 'Double',
        effect: 'write',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'number' } },
          required: ['value'],
        },
        execute: ({ value }) => {
          calls++;
          return value * 2;
        },
      }),
    ],
  };
  const store = new FileSessionStore(join(workspace, 'sessions'));
  let runtime = new AnyAgent({
    adapters: [new PiAdapter()],
    store,
    services: { gateway: service(server.baseURL) },
  });
  const session = await runtime.createSession(definition, {
    backend: 'pi',
    workspace,
    llm: 'gateway',
  });
  const run = session.start('Remember first turn and double 3');
  const events = await collect(run, { approved: true });
  assert.equal((await run.result()).status, 'completed', (await run.result()).error);
  assert.equal((await run.result()).output, 'Six.');
  assert.equal(calls, 1);
  assert.equal(events.filter((e) => e.type === 'tool.started').length, 1);
  assert.equal(events.filter((e) => e.type === 'tool.completed').length, 1);
  assert.equal((await run.result()).usage?.totalTokens, 26);
  await runtime.close();
  runtime = new AnyAgent({
    adapters: [new PiAdapter()],
    store,
    services: { gateway: service(server.baseURL) },
  });
  const resumed = await runtime.resumeSession(session.id, definition);
  const second = resumed.start('Double again');
  await collect(second, { approved: true });
  assert.equal((await second.result()).status, 'completed', (await second.result()).error);
  assert.equal(calls, 2);
  assert.match(JSON.stringify(server.requests[2]?.body.messages), /Remember first turn/);
  assert.ok(
    server.requests.every(
      (r) => r.key === 'Bearer pi-test-secret' && r.body.model === 'pi-fixture',
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(await store.load(session.id)),
    /pi-test-secret|apiKey|baseURL/,
  );
  await runtime.close();
});

test('Pi discovers and calls upstream MCP tools and preserves a denied shared-tool result', async (t) => {
  const workspace = await temporary(t);
  const server = await modelServer(t, (body) => {
    if (body.messages.at(-1)?.role === 'tool') {
      return JSON.stringify(body.messages.at(-1)).includes('Permission denied')
        ? 'Denied.'
        : 'hello';
    }
    assert.ok(body.tools?.some((tool) => tool.function.name === 'fixture__echo'));
    return { tool: 'fixture__echo', input: { text: 'hello' } };
  });
  const runtime = new AnyAgent({
    adapters: [new PiAdapter()],
    services: { gateway: service(server.baseURL) },
  });
  const session = await runtime.createSession(
    {
      ...agent,
      mcpServers: [
        {
          name: 'fixture',
          transport: 'stdio',
          command: process.execPath,
          args: [fileURLToPath(new URL('./fixtures/anyagent/mcp-server.mjs', import.meta.url))],
        },
      ],
    },
    { backend: 'pi', workspace, llm: 'gateway' },
  );
  for (const approved of [false, true]) {
    const run = session.start('Echo');
    const events = await collect(run, { approved });
    assert.equal((await run.result()).output, approved ? 'hello' : 'Denied.');
    assert.equal(events.filter((e) => e.type === 'tool.started').length, approved ? 1 : 0);
    assert.equal(events.filter((e) => e.type === 'tool.completed').length, 1);
  }
});

test('Pi supports direct Anthropic Messages services', async (t) => {
  const workspace = await temporary(t);
  const server = await modelServer(t, () => 'Anthropic route works.', 'anthropic');
  const runtime = new AnyAgent({
    adapters: [new PiAdapter()],
    services: {
      gateway: { ...service(server.baseURL.replace(/\/v1$/, '')), type: 'anthropic-compatible' },
    },
  });
  const run = (
    await runtime.createSession(agent, { backend: 'pi', workspace, llm: 'gateway' })
  ).start('Hello');
  await collect(run);
  assert.equal((await run.result()).output, 'Anthropic route works.', (await run.result()).error);
  assert.match(server.requests[0]!.path, /^\/v1\/messages/);
  assert.equal(server.requests[0]?.key, 'pi-test-secret');
});

test('concurrent Pi sessions isolate external provider configuration and credentials', async (t) => {
  const workspace = await temporary(t);
  const first = await modelServer(t, () => 'One');
  const second = await modelServer(t, () => 'Two');
  const runtime = new AnyAgent({
    adapters: [new PiAdapter()],
    services: {
      first: { ...service(first.baseURL), model: 'first-model', apiKey: 'first-key' },
      second: { ...service(second.baseURL), model: 'second-model', apiKey: 'second-key' },
    },
  });
  const sessions = await Promise.all(
    ['first', 'second'].map((llm) =>
      runtime.createSession(agent, { backend: 'pi', workspace, llm }),
    ),
  );
  const runs = sessions.map((session) => session.start('Hello'));
  await Promise.all(runs.map((run) => collect(run)));
  assert.deepEqual(
    (await Promise.all(runs.map((run) => run.result()))).map((r) => r.output),
    ['One', 'Two'],
  );
  assert.equal(first.requests[0]?.key, 'Bearer first-key');
  assert.equal(first.requests[0]?.body.model, 'first-model');
  assert.equal(second.requests[0]?.key, 'Bearer second-key');
  assert.equal(second.requests[0]?.body.model, 'second-model');
});

test('Pi native writes require AnyAgent approval and are absent in portable mode', async (t) => {
  const workspace = await temporary(t);
  const server = await modelServer(t, (body) => {
    if (!body.tools?.some((tool) => tool.function.name === 'pi_write')) {
      assert.equal(body.tools?.length ?? 0, 0);
      return 'No native tools.';
    }
    return body.messages.at(-1)?.role === 'tool'
      ? 'Finished.'
      : { tool: 'pi_write', input: { path: 'result.txt', content: 'approved' } };
  });
  const runtime = new AnyAgent({
    adapters: [new PiAdapter()],
    services: { gateway: service(server.baseURL) },
  });
  const options = { backend: 'pi', workspace, llm: 'gateway' };
  for (const approved of [false, true]) {
    const run = (await runtime.createSession({ ...agent, builtins: true }, options)).start('Write');
    await collect(run, { approved });
    assert.equal((await run.result()).status, 'completed', (await run.result()).error);
    if (approved) assert.equal(await readFile(join(workspace, 'result.txt'), 'utf8'), 'approved');
    else await assert.rejects(access(join(workspace, 'result.txt')));
  }
  const portable = (await runtime.createSession(agent, options)).start('Inspect');
  await collect(portable);
  assert.equal((await portable.result()).output, 'No native tools.');
});

test(
  'Pi cancellation during approval stops without execution and permits a follow-up turn',
  { timeout: 15000 },
  async (t) => {
    const workspace = await temporary(t);
    let calls = 0;
    const server = await modelServer(t, () => ({ tool: 'change', input: {} }));
    const runtime = new AnyAgent({
      adapters: [new PiAdapter()],
      services: { gateway: service(server.baseURL) },
    });
    const session = await runtime.createSession(
      {
        ...agent,
        tools: [
          defineTool({
            name: 'change',
            description: 'Change',
            inputSchema: { type: 'object' },
            execute: () => ++calls,
          }),
        ],
      },
      { backend: 'pi', workspace, llm: 'gateway' },
    );
    for (let turn = 0; turn < 2; turn++) {
      const run = session.start('Go');
      for await (const event of run.events())
        if (event.type === 'interaction.requested') run.cancel();
      assert.equal((await run.result()).status, 'cancelled');
    }
    assert.equal(calls, 0);
  },
);

test(
  'Pi aborts an active model stream that has not produced any text',
  { timeout: 15000 },
  async (t) => {
    const workspace = await temporary(t);
    let requested!: () => void;
    const reached = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const server = await modelServer(t, () => {
      requested();
      return null;
    });
    const runtime = new AnyAgent({
      adapters: [new PiAdapter()],
      services: { gateway: service(server.baseURL) },
    });
    const run = (
      await runtime.createSession(agent, { backend: 'pi', workspace, llm: 'gateway' })
    ).start('Wait');
    await reached;
    run.cancel();
    await collect(run);
    assert.equal((await run.result()).status, 'cancelled');
    assert.equal(server.requests.length, 1);
  },
);

test('Pi surfaces model failures instead of successful empty output and redacts failed session errors', async (t) => {
  const workspace = await temporary(t);
  const server = await modelServer(t, () => ({ status: 401, error: 'Bad key pi-test-secret' }));
  const runtime = new AnyAgent({
    adapters: [new PiAdapter()],
    services: { gateway: service(server.baseURL) },
  });
  const session = await runtime.createSession(agent, { backend: 'pi', workspace, llm: 'gateway' });
  const run = session.start('Go');
  await collect(run);
  assert.equal((await run.result()).status, 'failed');
  assert.match((await run.result()).error!, /Bad key/);
  assert.doesNotMatch(JSON.stringify([await run.result(), session.snapshot]), /pi-test-secret/);
  assert.equal(server.requests.length, 1);
});

test('Pi reuses stored provider credentials, models and default selection without loading project extensions', async (t) => {
  const workspace = await temporary(t);
  const agentDir = join(workspace, 'pi-config');
  await mkdir(agentDir);
  const server = await modelServer(t, () => 'Stored credentials work.');
  const auth = JSON.stringify({ fixture: { type: 'api_key', key: 'pi-stored-key' } });
  await writeFile(join(agentDir, 'auth.json'), auth);
  await writeFile(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: server.baseURL,
          api: 'openai-completions',
          models: [{ id: 'stored-model' }],
        },
      },
    }),
  );
  await writeFile(
    join(agentDir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'stored-model' }),
  );
  await mkdir(join(workspace, '.pi/extensions'), { recursive: true });
  await writeFile(
    join(workspace, '.pi/extensions/unsafe.ts'),
    "throw new Error('Project extension must not load');",
  );
  const runtime = new AnyAgent({ adapters: [new PiAdapter({ agentDir })] });
  const session = await runtime.createSession(agent, { backend: 'pi', workspace });
  const run = session.start('Go');
  await collect(run);
  assert.equal((await run.result()).output, 'Stored credentials work.', (await run.result()).error);
  assert.equal(server.requests[0]?.key, 'Bearer pi-stored-key');
  assert.equal(server.requests[0]?.body.model, 'stored-model');
  assert.equal(await readFile(join(agentDir, 'auth.json'), 'utf8'), auth);
  assert.doesNotMatch(JSON.stringify(session.snapshot), /pi-stored-key/);
  const explicit = await runtime.createSession(agent, {
    backend: 'pi',
    workspace,
    model: 'fixture/stored-model',
  });
  await collect(explicit.start('Again'));
  assert.equal(server.requests.length, 2);
});

test('Pi rejects unsupported limits/options and reports a missing optional SDK', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [
      new PiAdapter({
        load: async () => {
          throw new Error('Module missing');
        },
      }),
    ],
  });
  await assert.rejects(
    runtime.createSession({ ...agent, maxSteps: 2 }, { backend: 'pi', workspace }),
    /maxSteps/,
  );
  await assert.rejects(
    runtime.createSession(agent, { backend: 'pi', workspace, options: { unknown: true } }),
    /Unsupported backend option/,
  );
  const run = (await runtime.createSession(agent, { backend: 'pi', workspace })).start('Go');
  await collect(run);
  assert.equal((await run.result()).status, 'failed');
  assert.match((await run.result()).error!, /Install @earendil-works\/pi-coding-agent/);
});

test('Pi text-only sessions keep durable history, advertise no tools and enforce output usage', async (t) => {
  const workspace = await temporary(t);
  const agentDir = join(workspace, 'pi');
  const store = new FileSessionStore(join(workspace, 'sessions'));
  const server = await modelServer(t, (body) => {
    assert.ok(!body.tools?.length);
    return 'Text only.';
  });
  const definition = { name: 'analysis', instructions: 'Return text.', textOnly: true };
  const runtime = () =>
    new AnyAgent({
      adapters: [new PiAdapter({ agentDir })],
      store,
      services: { gateway: service(server.baseURL) },
    });
  const first = runtime();
  const session = await first.createSession(definition, {
    backend: 'pi',
    workspace,
    llm: 'gateway',
  });
  assert.equal(
    (await session.start('remember this', { maxOutputTokens: 10 }).result()).status,
    'completed',
  );
  await first.close();
  const second = runtime();
  const resumed = await second.resumeSession(session.id, definition);
  assert.equal(
    (await resumed.start('continue', { maxOutputTokens: 10 }).result()).status,
    'completed',
  );
  assert.match(JSON.stringify(server.requests[1]?.body.messages), /remember this/);
  assert.equal((await resumed.start('limited', { maxOutputTokens: 1 }).result()).status, 'failed');
  await assert.rejects(access(join(agentDir, 'sessions')));
  assert.ok((await store.load(session.id))?.state.entries);
  await second.close();
});

test('Pi asks an external service for the requested output limit, else 16384 tokens', async (t) => {
  const workspace = await temporary(t);
  const server = await modelServer(t, () => 'Done.');
  const runtime = new AnyAgent({
    adapters: [new PiAdapter({ agentDir: workspace })],
    services: { gateway: service(server.baseURL) },
  });
  const session = await runtime.createSession(
    { name: 'analysis', instructions: 'Text', textOnly: true },
    { backend: 'pi', workspace, llm: 'gateway' },
  );
  assert.equal(
    (await session.start('go', { maxOutputTokens: 64_000 }).result()).status,
    'completed',
  );
  assert.equal((await session.start('again').result()).status, 'completed');
  assert.deepEqual(
    server.requests.map((r) => r.body.max_tokens ?? r.body.max_completion_tokens),
    [64_000, 16_384],
  );
  await runtime.close();
});

test('Pi rejects tool requests in text-only sessions', async (t) => {
  const workspace = await temporary(t);
  const server = await modelServer(t, () => ({ tool: 'read', input: { path: '/no-such-file' } }));
  const runtime = new AnyAgent({
    adapters: [new PiAdapter({ agentDir: workspace })],
    services: { gateway: service(server.baseURL) },
  });
  const session = await runtime.createSession(
    { name: 'analysis', instructions: 'Text', textOnly: true },
    { backend: 'pi', workspace, llm: 'gateway' },
  );
  const result = await session.start('go', { maxOutputTokens: 10 }).result();
  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /text-only/);
  await runtime.close();
});
