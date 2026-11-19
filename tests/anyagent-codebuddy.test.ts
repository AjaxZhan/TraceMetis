import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionOptions as CodeBuddySessionOptions } from '@tencent-ai/agent-sdk';
import {
  AnyAgent,
  CodeBuddyAdapter,
  defineTool,
  FileSessionStore,
  type AgentSession,
} from '@tracemetis/anyagent';
import { readBody } from '../plugins/anyagent/dist/core/mcp-bridge.js';
import { temporary, collect } from './anyagent-helpers.ts';

type Request = {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
};
type Reply = string | { tool: string; input: unknown } | { status: number; error: string } | null;
async function modelServer(t: TestContext, reply: (body: Request) => Reply, protocol = 'chat') {
  const requests: Array<{ path: string; key: string | undefined; body: Request }> = [];
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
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
    })().catch((error) => {
      console.error(error);
      res.destroy(error);
    });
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
const agent = { name: 'CodeBuddy test', instructions: 'Use the supplied tools.' };
const service = (baseURL: string, model = 'codebuddy-fixture') => ({
  baseURL,
  apiKey: 'codebuddy-test-secret',
  model,
});
const adapter = (workspace: string) =>
  new CodeBuddyAdapter({
    env: {
      CODEBUDDY_CONFIG_DIR: join(workspace, 'codebuddy-config'),
      DISABLE_TELEMETRY: '1',
    },
  });
const deadline = (t: TestContext, run: ReturnType<AgentSession['start']>) => {
  const timer = setTimeout(() => run.cancel(), 25_000);
  t.after(() => clearTimeout(timer));
};

test('real CodeBuddy SDK calls shared tools once and resumes across runtimes', async (t) => {
  const workspace = await temporary(t, 10);
  let calls = 0;
  const server = await modelServer(t, (body) => {
    if (body.messages.at(-1)?.role === 'tool') return 'Six.';
    assert.ok(body.tools?.some((x) => x.function.name === 'mcp__anyagent__multiply'));
    assert.ok(!body.tools?.some((x) => ['Bash', 'Write'].includes(x.function.name)));
    return { tool: 'mcp__anyagent__multiply', input: { value: 3 } };
  });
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
    adapters: [adapter(workspace)],
    store,
    services: { gateway: service(server.baseURL) },
  });
  const session = await runtime.createSession(definition, {
    backend: 'codebuddy',
    workspace,
    llm: 'gateway',
  });
  for (let i = 0; i < 2; i++) {
    const current = i ? await runtime.resumeSession(session.id, definition) : session;
    const run = current.start(i ? 'Double again' : 'Remember first turn and double 3');
    deadline(t, run);
    const events = await collect(run, { approved: true });
    const result = await run.result();
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.output, 'Six.');
    assert.equal(events.filter((e) => e.type === 'interaction.requested').length, 1);
    assert.equal(events.filter((e) => e.type === 'tool.started').length, 1);
    assert.equal(events.filter((e) => e.type === 'tool.completed').length, 1);
    assert.ok(events.some((e) => e.type === 'message.delta'));
    await runtime.close();
    runtime = new AnyAgent({
      adapters: [adapter(workspace)],
      store,
      services: { gateway: service(server.baseURL) },
    });
  }
  await runtime.close();
  assert.equal(calls, 2);
  assert.match(JSON.stringify(server.requests[2]?.body.messages), /Remember first turn/);
  assert.ok(
    server.requests.every(
      (r) =>
        r.path === '/v1/chat/completions' &&
        r.body.model === 'codebuddy-fixture' &&
        (r.key === 'Bearer codebuddy-test-secret' || r.key === 'codebuddy-test-secret'),
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(await store.load(session.id)),
    /codebuddy-test-secret|apiKey|baseURL/,
  );
});

test('CodeBuddy discovers upstream MCP tools and preserves denial', async (t) => {
  const workspace = await temporary(t, 10);
  const server = await modelServer(t, (body) => {
    if (body.messages.at(-1)?.role === 'tool')
      return JSON.stringify(body.messages.at(-1)).includes('Permission denied')
        ? 'Denied.'
        : 'Echoed.';
    return { tool: 'mcp__anyagent__fixture__echo', input: { text: 'hello' } };
  });
  const runtime = new AnyAgent({
    adapters: [adapter(workspace)],
    services: { gateway: service(server.baseURL) },
  });
  t.after(() => runtime.close());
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
    { backend: 'codebuddy', workspace, llm: 'gateway' },
  );
  for (const approved of [false, true]) {
    const run = session.start('Echo hello');
    deadline(t, run);
    const events = await collect(run, { approved });
    assert.equal((await run.result()).status, 'completed', (await run.result()).error);
    assert.equal((await run.result()).output, approved ? 'Echoed.' : 'Denied.');
    assert.equal(events.filter((e) => e.type === 'interaction.requested').length, 1);
    assert.equal(events.filter((e) => e.type === 'tool.started').length, approved ? 1 : 0);
  }
});

test('CodeBuddy native writes honor approval exactly once', async (t) => {
  const workspace = await temporary(t, 10);
  const filename = join(workspace, 'native.txt');
  const server = await modelServer(t, (body) => {
    if (body.messages.at(-1)?.role === 'tool') return 'Finished.';
    return { tool: 'Write', input: { file_path: filename, content: 'approved' } };
  });
  const runtime = new AnyAgent({
    adapters: [adapter(workspace)],
    services: { gateway: service(server.baseURL) },
  });
  t.after(() => runtime.close());
  for (const approved of [false, true]) {
    const session = await runtime.createSession(
      { ...agent, builtins: true },
      { backend: 'codebuddy', workspace, llm: 'gateway' },
    );
    const run = session.start('Write the file');
    deadline(t, run);
    const events = await collect(run, { approved });
    assert.equal((await run.result()).status, 'completed', (await run.result()).error);
    assert.equal(events.filter((e) => e.type === 'interaction.requested').length, 1);
    if (approved) assert.equal(await readFile(filename, 'utf8'), 'approved');
    else await assert.rejects(access(filename));
  }
});

test('CodeBuddy cancels an active model request with no response text', async (t) => {
  const workspace = await temporary(t, 10);
  let reached!: () => void;
  const started = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const server = await modelServer(t, () => {
    reached();
    return null;
  });
  const runtime = new AnyAgent({
    adapters: [adapter(workspace)],
    services: { gateway: service(server.baseURL) },
  });
  t.after(() => runtime.close());
  const session = await runtime.createSession(agent, {
    backend: 'codebuddy',
    workspace,
    llm: 'gateway',
  });
  const run = session.start('Wait');
  deadline(t, run);
  await started;
  const before = Date.now();
  run.cancel();
  await collect(run);
  assert.equal((await run.result()).status, 'cancelled');
  assert.ok(Date.now() - before < 7000);
});

test('CodeBuddy cancellation while waiting for shared approval prevents execution', async (t) => {
  const workspace = await temporary(t, 10);
  let calls = 0;
  const server = await modelServer(t, () => ({ tool: 'mcp__anyagent__change', input: {} }));
  const runtime = new AnyAgent({
    adapters: [adapter(workspace)],
    services: { gateway: service(server.baseURL) },
  });
  t.after(() => runtime.close());
  const session = await runtime.createSession(
    {
      ...agent,
      tools: [
        defineTool({
          name: 'change',
          description: 'change',
          effect: 'write',
          inputSchema: { type: 'object' },
          execute: () => {
            calls++;
            return 'changed';
          },
        }),
      ],
    },
    { backend: 'codebuddy', workspace, llm: 'gateway' },
  );
  const run = session.start('Change');
  deadline(t, run);
  for await (const event of run.events()) if (event.type === 'interaction.requested') run.cancel();
  assert.equal((await run.result()).status, 'cancelled');
  assert.equal(calls, 0);
});

test('concurrent CodeBuddy sessions isolate endpoints, credentials and model aliases', async (t) => {
  const workspace = await temporary(t, 10);
  const servers = await Promise.all([modelServer(t, () => 'A.'), modelServer(t, () => 'B.')]);
  const runtime = new AnyAgent({
    adapters: [adapter(workspace)],
    services: {
      first: { ...service(servers[0]!.baseURL, 'claude-shaped-alias'), apiKey: 'first-secret' },
      second: { ...service(servers[1]!.baseURL, 'another-model'), apiKey: 'second-secret' },
    },
  });
  t.after(() => runtime.close());
  const results = await Promise.all(
    ['first', 'second'].map(async (llm) => {
      const session = await runtime.createSession(agent, { backend: 'codebuddy', workspace, llm });
      const run = session.start('Hello');
      deadline(t, run);
      await collect(run);
      return run.result();
    }),
  );
  assert.deepEqual(
    results.map((r) => [r.status, r.output]),
    [
      ['completed', 'A.'],
      ['completed', 'B.'],
    ],
  );
  for (const [index, server] of servers.entries()) {
    assert.ok(server.requests.length > 0);
    assert.ok(
      server.requests.every(
        (r) =>
          r.path === '/v1/chat/completions' &&
          r.body.model === (index ? 'another-model' : 'claude-shaped-alias') &&
          [
            index ? 'second-secret' : 'first-secret',
            index ? 'Bearer second-secret' : 'Bearer first-secret',
          ].includes(r.key!),
      ),
    );
  }
});

test('CodeBuddy reports model failure and never persists the selected service key in errors', async (t) => {
  const workspace = await temporary(t, 10);
  const server = await modelServer(t, () => ({
    status: 401,
    error: 'Rejected codebuddy-test-secret',
  }));
  const store = new FileSessionStore(join(workspace, 'sessions'));
  const runtime = new AnyAgent({
    adapters: [adapter(workspace)],
    store,
    services: { gateway: service(server.baseURL) },
  });
  t.after(() => runtime.close());
  const session = await runtime.createSession(agent, {
    backend: 'codebuddy',
    workspace,
    llm: 'gateway',
  });
  const run = session.start('Hello');
  deadline(t, run);
  const events = await collect(run);
  const result = await run.result();
  assert.equal(result.status, 'failed', result.error);
  assert.doesNotMatch(
    JSON.stringify([result, events, await store.load(session.id)]),
    /codebuddy-test-secret/,
  );
});

test('CodeBuddy is optional and rejects unknown options and incompatible service protocols', async (t) => {
  const workspace = await temporary(t, 10);
  const runtime = new AnyAgent({
    adapters: [
      new CodeBuddyAdapter({
        load: async () => {
          throw new Error('not installed');
        },
      }),
    ],
    services: { gateway: { ...service('http://127.0.0.1:1'), type: 'anthropic-compatible' } },
  });
  t.after(() => runtime.close());
  await assert.rejects(
    runtime.createSession(agent, {
      backend: 'codebuddy',
      workspace,
      options: { unsupported: true },
    }),
    /Unsupported backend option/,
  );
  await assert.rejects(
    runtime.createSession(agent, {
      backend: 'codebuddy',
      workspace,
      options: { effort: 'invalid' },
    }),
    /Unsupported CodeBuddy effort/,
  );
  await assert.rejects(
    runtime.createSession(agent, { backend: 'codebuddy', workspace, llm: 'gateway' }),
    /Supported protocols: chat-completions/,
  );
  const run = (await runtime.createSession(agent, { backend: 'codebuddy', workspace })).start(
    'Hello',
  );
  assert.equal((await run.result()).status, 'failed');
  assert.match((await run.result()).error!, /Install @tencent-ai\/agent-sdk/);
});

test('CodeBuddy preserves backend authentication without selecting an external service', async (t) => {
  const workspace = await temporary(t, 10);
  let options: CodeBuddySessionOptions | undefined;
  let closed = false;
  const runtime = new AnyAgent({
    adapters: [
      new CodeBuddyAdapter({
        env: { CODEBUDDY_API_KEY: 'existing-key', CODEBUDDY_AUTH_TOKEN: 'existing-token' },
        load: async () => ({
          unstable_v2_createSession: (received: typeof options) => {
            options = received;
            return {
              send: async () => {},
              close: () => {
                closed = true;
              },
              async *stream() {
                yield {
                  type: 'result',
                  subtype: 'success',
                  session_id: 'auth-fixture',
                  is_error: false,
                  result: 'Done.',
                  usage: { input_tokens: 2, output_tokens: 3 },
                };
              },
            };
          },
        }),
      }),
    ],
  });
  const run = (
    await runtime.createSession({ ...agent, maxSteps: 4 }, { backend: 'codebuddy', workspace })
  ).start('Hello');
  assert.equal((await run.result()).output, 'Done.');
  assert.equal(options?.env?.CODEBUDDY_API_KEY, 'existing-key');
  assert.equal(options?.env?.CODEBUDDY_AUTH_TOKEN, 'existing-token');
  assert.equal(options?.env?.CODEBUDDY_BASE_URL, undefined);
  assert.equal(options?.maxTurns, 4);
  assert.equal(closed, true);
  await runtime.close();
});

test('real CodeBuddy SDK text-only sessions send only the instructions, budget each turn and resume', async (t) => {
  const workspace = await temporary(t, 10);
  await mkdir(join(workspace, 'codebuddy-config'), { recursive: true });
  await writeFile(join(workspace, 'codebuddy-config', 'CODEBUDDY.md'), 'USER-MEMORY-MARKER');
  await writeFile(join(workspace, 'CODEBUDDY.md'), 'PROJECT-MEMORY-MARKER');
  const server = await modelServer(t, () => '{"ok":true}');
  const definition = { name: 'labeler', instructions: 'Read text only.', textOnly: true };
  const store = new FileSessionStore(join(workspace, 'sessions'));
  const open = () =>
    new AnyAgent({
      adapters: [adapter(workspace)],
      store,
      services: { gateway: service(server.baseURL) },
    });
  let runtime = open();
  const session = await runtime.createSession(definition, {
    backend: 'codebuddy',
    workspace,
    llm: 'gateway',
    policy: { mode: 'deny' },
    requiredCapabilities: ['textOnly', 'resume', 'cancellation'],
  });
  for (const [i, prompt] of ['Label the first batch', 'Fix the title'].entries()) {
    const current = i ? await runtime.resumeSession(session.id, definition) : session;
    const run = current.start(prompt, { maxOutputTokens: 50 });
    deadline(t, run);
    await collect(run);
    const result = await run.result();
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.output, '{"ok":true}');
    assert.equal(result.usage?.outputTokens, 3, 'usage covers this turn, not the session');
    assert.equal(result.reportedModel, 'codebuddy-fixture');
    await runtime.close();
    runtime = open();
  }
  await runtime.close();
  const sent = JSON.stringify(server.requests);
  assert.doesNotMatch(sent, /MEMORY-MARKER/);
  for (const { body } of server.requests) {
    assert.deepEqual(body.tools ?? [], []);
    assert.equal((body as { max_tokens?: number }).max_tokens, 50);
    assert.match(String(body.messages[0]?.content), /^Read text only\./);
  }
  assert.match(JSON.stringify(server.requests.at(-1)?.body.messages), /Label the first batch/);
});

test('CodeBuddy text-only runs fail on tool requests and on output beyond the turn budget', async (t) => {
  const workspace = await temporary(t, 10);
  const tool = await modelServer(t, () => ({ tool: 'Bash', input: { command: 'ls' } }));
  const text = await modelServer(t, () => 'Longer than allowed.');
  const runtime = new AnyAgent({
    adapters: [adapter(workspace)],
    services: { tool: service(tool.baseURL), text: service(text.baseURL) },
  });
  t.after(() => runtime.close());
  const definition = { name: 'labeler', instructions: 'Read text only.', textOnly: true };
  for (const [llm, limit, error] of [
    // The CLI refuses an undeclared tool itself; the adapter fails any tool request it forwards.
    ['tool', undefined, /Tool Bash not found|requested a tool in a text-only session/],
    ['text', 2, /out-of-budget output token usage/],
  ] as const) {
    const session = await runtime.createSession(definition, {
      backend: 'codebuddy',
      workspace,
      llm,
    });
    const run = session.start('Label', limit ? { maxOutputTokens: limit } : {});
    deadline(t, run);
    await collect(run);
    const result = await run.result();
    assert.equal(result.status, 'failed');
    assert.match(result.error!, error);
  }
});

test('CodeBuddy text-only options replace the system prompt and drop tools, MCP and memory', async (t) => {
  const workspace = await temporary(t);
  let options: CodeBuddySessionOptions | undefined;
  const runtime = new AnyAgent({
    adapters: [
      new CodeBuddyAdapter({
        env: { CODEBUDDY_CONFIG_DIR: join(workspace, 'state') },
        load: async () => ({
          unstable_v2_createSession: (received: typeof options) => {
            options = received;
            return {
              send: async () => {},
              close: () => {},
              async *stream() {
                yield {
                  type: 'assistant',
                  session_id: 'text-fixture',
                  parent_tool_use_id: null,
                  message: { model: 'served-model', content: [{ type: 'text', text: '{}' }] },
                };
                yield {
                  type: 'result',
                  subtype: 'success',
                  session_id: 'text-fixture',
                  is_error: false,
                  result: '{}',
                  usage: { input_tokens: 20, output_tokens: 9 },
                  _meta: {
                    'codebuddy.ai/turnUsage': {
                      version: 1,
                      scope: 'turn',
                      kind: 'snapshot',
                      total: { usage: { input_tokens: 2, output_tokens: 1 } },
                    },
                  },
                };
              },
            };
          },
        }),
      }),
    ],
  });
  t.after(() => runtime.close());
  const session = await runtime.createSession(
    { name: 'labeler', instructions: 'Read text only.', textOnly: true },
    { backend: 'codebuddy', workspace, model: 'requested-model' },
  );
  const run = session.start('Label', { maxOutputTokens: 7 });
  const result = await run.result();
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(result.usage, { inputTokens: 2, outputTokens: 1, totalTokens: 3 });
  assert.equal(result.requestedModel, 'requested-model');
  assert.equal(result.reportedModel, 'served-model');
  assert.equal(options?.systemPrompt, 'Read text only.');
  assert.deepEqual(options?.tools, []);
  assert.deepEqual(options?.mcpServers, {});
  assert.deepEqual(options?.settingSources, []);
  assert.equal(options?.env?.CODEBUDDY_CONFIG_DIR, join(workspace, 'state'));
  assert.equal(options?.env?.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS, '7');
  assert.equal(options?.env?.CODEBUDDY_DISABLE_SYSTEM_REMINDER_MD, '1');
  assert.equal(options?.env?.CODEBUDDY_DISABLE_PARENT_MEMORY, '1');
  const decision = await options!.canUseTool!('Read', {}, {
    signal: new AbortController().signal,
    toolUseID: 'call-1',
  } as Parameters<NonNullable<typeof options.canUseTool>>[2]);
  assert.equal(decision.behavior, 'deny');
  assert.equal(session.snapshot.state.sessionId, 'text-fixture');
});
