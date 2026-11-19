import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import {
  AnyAgent,
  NativeAdapter,
  ClaudeAdapter,
  CursorAdapter,
  CodexAdapter,
  FileSessionStore,
  LlmServices,
} from '@tracemetis/anyagent';
import { readBody } from '../plugins/anyagent/dist/core/mcp-bridge.js';
import { collect, temporary } from './anyagent-helpers.ts';

const agent = { name: 'External models', instructions: 'Be helpful.' };
async function endpoint(t: TestContext) {
  const requests: Array<{ path: string; key: string; body: Record<string, unknown> }> = [];
  const server = createServer((req, res) => {
    void (async () => {
      const body = (await readBody(req)) as Record<string, unknown>;
      requests.push({ path: req.url!, key: req.headers.authorization!, body });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ id: 'test', choices: [{ index: 0, delta: { content: `Hello ${body.model}` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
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
  return { baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests };
}

test('concurrent model services isolate keys, endpoints and models without persisting credentials', async (t) => {
  const workspace = await temporary(t);
  const { baseURL, requests } = await endpoint(t);
  const store = new FileSessionStore(join(workspace, 'sessions'));
  const runtime = new AnyAgent({
    adapters: [new NativeAdapter()],
    store,
    services: {
      first: { baseURL: `${baseURL}/first`, apiKey: 'secret-first', model: 'first-model' },
      second: {
        type: 'litellm',
        baseURL: `${baseURL}/v1/`,
        apiKey: 'secret-second',
        model: 'second-model',
      },
    },
  });
  const sessions = await Promise.all(
    ['first', 'second'].map((llm) =>
      runtime.createSession(agent, { backend: 'native', workspace, llm }),
    ),
  );
  const runs = sessions.map((s) => s.start('Hello'));
  await Promise.all(runs.map((run) => collect(run)));
  assert.deepEqual(
    (await Promise.all(runs.map((run) => run.result()))).map((r) => r.output),
    ['Hello first-model', 'Hello second-model'],
  );
  assert.deepEqual(requests.map((r) => [r.path, r.key, r.body.model]).sort(), [
    ['/first/chat/completions', 'Bearer secret-first', 'first-model'],
    ['/v1/chat/completions', 'Bearer secret-second', 'second-model'],
  ]);
  for (const s of sessions) {
    const data = JSON.stringify([
      await store.load(s.id),
      await store.events(s.id),
      runtime.modelServices(),
    ]);
    assert.doesNotMatch(data, /secret-first|secret-second|apiKey/);
  }
});

test('resume allows key rotation but rejects changed endpoints, and missing keys never fall back', async (t) => {
  const workspace = await temporary(t);
  const { baseURL, requests } = await endpoint(t);
  const store = new FileSessionStore(join(workspace, 'sessions'));
  const service = { baseURL, apiKey: 'original-key', model: 'original-model' };
  const runtime = new AnyAgent({
    adapters: [new NativeAdapter()],
    store,
    services: { gateway: service },
  });
  const session = await runtime.createSession(agent, {
    backend: 'native',
    workspace,
    llm: 'gateway',
    model: 'override-model',
  });
  await collect(session.start('First'));
  await runtime.close();
  const rotated = new AnyAgent({
    adapters: [new NativeAdapter()],
    store,
    services: { gateway: { ...service, apiKey: 'rotated-key', model: 'new-default' } },
  });
  const resumed = await rotated.resumeSession(session.id, agent);
  await collect(resumed.start('Again'));
  assert.equal(requests[1]?.key, 'Bearer rotated-key');
  assert.equal(requests[1]?.body.model, 'override-model');
  const changed = new AnyAgent({
    adapters: [new NativeAdapter()],
    store,
    services: { gateway: { ...service, baseURL: `${baseURL}/different` } },
  });
  await assert.rejects(changed.resumeSession(session.id, agent), /endpoint or protocol changed/);
  const missing = new AnyAgent({
    adapters: [new NativeAdapter()],
    store,
    services: { gateway: { ...service, apiKey: { env: 'ANYAGENT_TEST_MISSING_KEY_9401' } } },
  });
  const run = (await missing.resumeSession(session.id, agent)).start('No key');
  await collect(run);
  assert.equal((await run.result()).status, 'failed');
  assert.match((await run.result()).error!, /ANYAGENT_TEST_MISSING_KEY_9401/);
  assert.equal(requests.length, 2);
});

test('LiteLLM binds each backend protocol, and Cursor rejects external endpoints before loading', async (t) => {
  const workspace = await temporary(t);
  const service = {
    type: 'litellm' as const,
    baseURL: 'http://localhost:4000/v1/',
    apiKey: 'test',
    model: 'alias',
  };
  const services = new LlmServices({ gateway: service });
  const native = services.resolve('gateway', new NativeAdapter());
  const claude = services.resolve('gateway', new ClaudeAdapter());
  const codex = services.resolve('gateway', new CodexAdapter());
  assert.deepEqual(
    [
      native.protocol,
      native.baseURL,
      claude.protocol,
      claude.baseURL,
      codex.protocol,
      codex.baseURL,
    ],
    [
      'chat-completions',
      'http://localhost:4000/v1',
      'anthropic-messages',
      'http://localhost:4000',
      'responses',
      'http://localhost:4000/v1',
    ],
  );
  const runtime = new AnyAgent({
    adapters: [new CursorAdapter(), new ClaudeAdapter()],
    services: {
      gateway: service,
      openai: { ...service, type: 'openai-compatible' },
    },
  });
  await assert.rejects(
    runtime.createSession(agent, { backend: 'cursor', workspace, llm: 'gateway' }),
    /Cursor Agent SDK requires/,
  );
  await assert.rejects(
    runtime.createSession(agent, { backend: 'claude', workspace, llm: 'openai' }),
    /cannot use LLM service/,
  );
  assert.throws(
    () => new LlmServices({ bad: { ...service, baseURL: 'https://user:secret@example.test/v1' } }),
    /Invalid LLM service/,
  );
});

test('Claude uses a per-query gateway environment and preserves the login path and parent environment', async (t) => {
  const workspace = await temporary(t);
  for (const [name, value] of Object.entries({
    ANTHROPIC_AUTH_TOKEN: 'inherited-token',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_USE_GATEWAY: '1',
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1',
    ANYAGENT_CLAUDE_TEST_KEY: 'gateway-key',
  })) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const seen: Options[] = [];
  const adapter = new ClaudeAdapter({
    env: {
      CLAUDE_CONFIG_DIR: join(workspace, 'claude'),
      ANTHROPIC_API_KEY: 'ignored-override',
      ANTHROPIC_AUTH_TOKEN: 'ignored-token',
    },
    load: async () => ({
      query: async function* ({ options }: { options: Options }) {
        seen.push(options);
        yield { type: 'result', subtype: 'success', session_id: 'test', result: 'OK', usage: {} };
      },
    }),
  });
  const runtime = new AnyAgent({
    adapters: [adapter],
    services: {
      gateway: {
        type: 'litellm',
        baseURL: 'http://localhost:4000',
        model: 'alias',
        apiKey: { env: 'ANYAGENT_CLAUDE_TEST_KEY' },
      },
    },
  });
  for (const llm of ['gateway', undefined]) {
    const run = (await runtime.createSession(agent, { backend: 'claude', workspace, llm })).start(
      'Go',
    );
    await collect(run);
    assert.equal((await run.result()).status, 'completed');
  }
  assert.equal(seen[0]?.env?.ANTHROPIC_API_KEY, 'gateway-key');
  assert.equal(seen[0]?.env?.ANTHROPIC_BASE_URL, 'http://localhost:4000');
  assert.equal(seen[0]?.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'alias');
  assert.equal(seen[0]?.env?.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(seen[0]?.env?.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(seen[0]?.env?.CLAUDE_CODE_USE_GATEWAY, undefined);
  assert.equal(seen[0]?.env?.CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD, undefined);
  assert.equal(seen[1]?.env?.CLAUDE_CONFIG_DIR, join(workspace, 'claude'));
  assert.equal(seen[0]?.env?.CLAUDE_CONFIG_DIR, join(workspace, 'claude'));
  assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, 'inherited-token');
  assert.equal(process.env.CLAUDE_CODE_USE_BEDROCK, '1');
});

test('adapter failures redact the selected service key in terminal events', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [
      {
        id: 'failure',
        llmProtocols: ['chat-completions'],
        capabilities: new NativeAdapter().capabilities,
        async run(context) {
          throw new Error(`Request rejected: ${context.llm!.apiKey}`);
        },
      },
    ],
    services: {
      test: { baseURL: 'http://localhost:4000', model: 'alias', apiKey: 'secret-to-redact' },
    },
  });
  const session = await runtime.createSession(agent, {
    backend: 'failure',
    workspace,
    llm: 'test',
  });
  const run = session.start('Go');
  const events = await collect(run);
  assert.match((await run.result()).error!, /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(events), /secret-to-redact/);
});

test('Codex registers a Responses provider and passes credentials only in its child environment', async (t) => {
  const workspace = await temporary(t);
  const fixture = fileURLToPath(new URL('./fixtures/anyagent/codex-server.mjs', import.meta.url));
  const runtime = new AnyAgent({
    adapters: [
      new CodexAdapter({
        command: process.execPath,
        args: [fixture],
        env: { ...process.env, FIXTURE_SCENARIO: 'external' },
      }),
    ],
    services: {
      gateway: {
        type: 'litellm',
        baseURL: 'http://localhost:4000',
        model: 'alias',
        apiKey: 'codex-external-key',
      },
    },
  });
  const session = await runtime.createSession(agent, {
    backend: 'codex',
    workspace,
    llm: 'gateway',
  });
  for (let turn = 0; turn < 2; turn++) {
    const run = session.start('Go');
    await collect(run);
    assert.equal((await run.result()).output, 'External provider configured.');
  }
  assert.doesNotMatch(JSON.stringify(session.snapshot), /codex-external-key/);
});
