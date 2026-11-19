import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  AnyAgent,
  ClaudeAdapter,
  CodexAdapter,
  FileSessionStore,
  defineTool,
} from '@tracemetis/anyagent';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { collect, temporary } from './anyagent-helpers.ts';

const fixture = fileURLToPath(new URL('./fixtures/anyagent/codex-server.mjs', import.meta.url));
async function useBridge(config: { url: string; headers?: Record<string, string> }): Promise<void> {
  const client = new Client({ name: 'sdk-fixture', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: config.headers ? { headers: config.headers } : {},
      }),
    );
    assert.equal((await client.listTools()).tools[0]?.name, 'multiply');
    const result = await client.callTool({ name: 'multiply', arguments: { value: 3 } });
    assert.match(JSON.stringify(result), /6/);
  } finally {
    await client.close();
  }
}
function counter(execute: () => void) {
  return defineTool<{ value: number }>({
    name: 'multiply',
    description: 'Multiply by two',
    effect: 'write',
    inputSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
    execute: ({ value }) => {
      execute();
      return value * 2;
    },
  });
}
test('Claude translates a shared definition to MCP, normalizes output, and resumes its native session', async (t) => {
  const workspace = await temporary(t);
  let count = 0;
  let attempts = 0;
  const query = async function* ({ options }: { options: Options }) {
    attempts++;
    if (attempts === 2) assert.equal(options.resume, 'claude-session');
    const server = options.mcpServers!.anyagent!;
    assert.equal(server.type, 'http');
    await useBridge(server as { url: string; headers: Record<string, string> });
    yield { type: 'system', subtype: 'init', session_id: 'claude-session' };
    yield {
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Six.' } },
    };
    yield {
      type: 'result',
      subtype: 'success',
      session_id: 'claude-session',
      result: 'Six.',
      usage: { input_tokens: 10, output_tokens: 2 },
    };
  };
  const loader = async () => ({ query });
  const runtime = new AnyAgent({ adapters: [new ClaudeAdapter({ load: loader })] });
  const session = await runtime.createSession(
    { name: 'Portable', instructions: 'Double', tools: [counter(() => count++)] },
    { backend: 'claude', workspace },
  );
  const run = session.start('Go');
  const events = await collect(run, { approved: true });
  assert.equal((await run.result()).output, 'Six.');
  assert.equal(events.filter((e) => e.type === 'tool.started').length, 1);
  await collect(session.start('Again'), { approved: true });
  assert.equal(count, 2);
});
test('Codex subprocess protocol drives the same tool bridge and persists native thread identity', async (t) => {
  const workspace = await temporary(t);
  let count = 0;
  const adapter = new CodexAdapter({ command: process.execPath, args: [fixture] });
  const runtime = new AnyAgent({ adapters: [adapter] });
  const session = await runtime.createSession(
    { name: 'Portable', instructions: 'Double', tools: [counter(() => count++)] },
    { backend: 'codex', workspace },
  );
  const run = session.start('Go');
  await collect(run, { approved: true });
  assert.equal((await run.result()).status, 'completed');
  assert.match((await run.result()).output, /Six/);
  assert.equal(session.snapshot.state.threadId, 'thread-fixture');
  assert.equal(count, 1);
});
test('Codex native approval is answered without blocking the JSON-RPC receive loop', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [
      new CodexAdapter({
        command: process.execPath,
        args: [fixture],
        env: { ...process.env, FIXTURE_SCENARIO: 'approval' },
      }),
    ],
  });
  const run = (
    await runtime.createSession(
      { name: 'Approval', instructions: 'Go', builtins: true },
      { backend: 'codex', workspace },
    )
  ).start('Go');
  await collect(run, { approved: false });
  assert.equal((await run.result()).output, 'decline');
});
test('Codex cancellation interrupts and disposes the child process', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [
      new CodexAdapter({
        command: process.execPath,
        args: [fixture],
        env: { ...process.env, FIXTURE_SCENARIO: 'wait' },
      }),
    ],
  });
  const run = (
    await runtime.createSession(
      { name: 'Cancel', instructions: 'Go' },
      { backend: 'codex', workspace },
    )
  ).start('Go');
  for await (const event of run.events()) if (event.type === 'notice') run.cancel();
  assert.equal((await run.result()).status, 'cancelled');
});
test('missing backend executable fails with a terminal result', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [new CodexAdapter({ command: '/no-such-anyagent-executable' })],
  });
  const run = (
    await runtime.createSession(
      { name: 'Missing', instructions: 'Go' },
      { backend: 'codex', workspace },
    )
  ).start('Go');
  await collect(run);
  assert.equal((await run.result()).status, 'failed');
});

test('text-only Claude keeps its own session, excludes tools and counts cache tokens per turn', async (t) => {
  const workspace = await temporary(t);
  let calls = 0;
  const query = async function* ({ options }: { options: Options }) {
    assert.equal(options.resume, calls++ ? 'analysis-session' : undefined);
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.mcpServers, {});
    assert.equal(options.systemPrompt, 'Return JSON.');
    assert.equal(options.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '20');
    yield {
      type: 'system',
      subtype: 'init',
      session_id: 'analysis-session',
      tools: [],
      mcp_servers: [],
    };
    yield {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '{}',
      usage: {
        input_tokens: 5,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 8,
        output_tokens: 2,
      },
      modelUsage: { actual: {} },
    };
  };
  const runtime = new AnyAgent({
    adapters: [new ClaudeAdapter({ load: async () => ({ query }) })],
  });
  const session = await runtime.createSession(
    { name: 'labeler', instructions: 'Return JSON.', textOnly: true },
    { backend: 'claude', workspace, model: 'alias' },
  );
  for (const message of ['label', 'revise']) {
    const r = await session.start(message, { maxOutputTokens: 20 }).result();
    assert.equal(r.status, 'completed');
    assert.equal(r.requestedModel, 'alias');
    assert.equal(r.reportedModel, 'actual');
    assert.deepEqual(r.usage, { inputTokens: 16, outputTokens: 2 });
  }
  await assert.rejects(
    runtime.createSession(
      { ...session.agent, tools: [counter(() => {})] },
      session.snapshot.options,
    ),
    /no tools/,
  );
  await runtime.close();
});

test('text-only Codex disables environments, rejects ambient context and enforces output usage', async (t) => {
  const workspace = await temporary(t);
  for (const scenario of ['text', 'text-tools', 'text-input', 'text-usage', 'text-cap']) {
    const runtime = new AnyAgent({
      adapters: [
        new CodexAdapter({
          command: process.execPath,
          args: [fixture],
          env: { ...process.env, FIXTURE_SCENARIO: scenario },
        }),
      ],
    });
    const session = await runtime.createSession(
      { name: 'reviewer', instructions: 'Review', textOnly: true },
      { backend: 'codex', workspace, model: 'requested' },
    );
    const result = await session.start('Inspect', { maxOutputTokens: 10 }).result();
    assert.equal(
      result.status,
      scenario === 'text' ? 'completed' : 'failed',
      JSON.stringify(result),
    );
    if (scenario === 'text') assert.equal(result.reportedModel, 'resolved');
    await runtime.close();
  }
});

test('Claude scopes environment overrides to each SDK child and resumes from durable storage', async (t) => {
  const workspace = await temporary(t);
  const before = { ...process.env };
  const roots = [join(workspace, 'one'), join(workspace, 'two')];
  const run = async (root: string) => {
    const store = new FileSessionStore(join(root, 'sessions'));
    const definition = { name: 'isolated', instructions: 'Text', textOnly: true };
    let calls = 0;
    const load = async () => ({
      query: async function* ({ options }: { options: Options }) {
        assert.equal(options.env?.CLAUDE_CONFIG_DIR, root);
        assert.equal(options.env?.PATH, before.PATH);
        assert.equal(options.resume, calls++ ? root : undefined);
        assert.notEqual(options.persistSession, false);
        yield {
          type: 'result',
          subtype: 'success',
          session_id: root,
          result: '{}',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    });
    const runtime = () =>
      new AnyAgent({
        store,
        adapters: [new ClaudeAdapter({ load, env: { CLAUDE_CONFIG_DIR: root } })],
      });
    const first = runtime();
    const session = await first.createSession(definition, { backend: 'claude', workspace });
    assert.equal((await session.start('first').result()).status, 'completed');
    await first.close();
    const second = runtime();
    const resumed = await second.resumeSession(session.id, definition);
    assert.equal((await resumed.start('second').result()).status, 'completed');
    await second.close();
  };
  await Promise.all(roots.map(run));
  assert.ok(
    JSON.stringify({ ...process.env }) === JSON.stringify(before),
    'parent environment changed',
  );
});
