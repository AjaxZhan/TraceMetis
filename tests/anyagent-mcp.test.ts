import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AnyAgent, NativeAdapter, defineAgent, defineTool } from '@tracemetis/anyagent';
import { startToolBridge } from '../plugins/anyagent/dist/core/mcp-bridge.js';
import type { AgentAdapter } from '@tracemetis/anyagent';
import { ScriptedModel, temporary, collect } from './anyagent-helpers.ts';

test('native discovers and calls tools on a real stdio MCP server', async (t) => {
  const workspace = await temporary(t);
  const model = new ScriptedModel([
    [
      {
        type: 'tool',
        call: { id: 'm1', name: 'fixture__echo', arguments: '{"text":"hello MCP"}' },
      },
    ],
    [{ type: 'text', text: 'Done' }],
  ]);
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const agent = defineAgent({
    name: 'MCP test',
    instructions: 'Use tools',
    mcpServers: [
      {
        name: 'fixture',
        transport: 'stdio',
        command: process.execPath,
        args: [fileURLToPath(new URL('./fixtures/anyagent/mcp-server.mjs', import.meta.url))],
        effect: 'read',
      },
    ],
  });
  const run = (await runtime.createSession(agent, { backend: 'native', workspace })).start('Echo');
  await collect(run);
  assert.equal((await run.result()).status, 'completed');
  assert.equal(model.requests[0]?.tools[0]?.name, 'fixture__echo');
  assert.match(model.requests[1]?.messages.at(-1)?.content ?? '', /hello MCP/);
});
test('HTTP bridge enforces authentication and routes calls through the shared registry', async (t) => {
  const workspace = await temporary(t);
  let calls = 0;
  const adapter: AgentAdapter = {
    id: 'bridge-test',
    capabilities: { ...new NativeAdapter().capabilities },
    async run(context) {
      const bridge = await startToolBridge(context);
      const client = new Client({ name: 'test', version: '1' });
      try {
        const denied = await fetch(bridge.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        assert.equal(denied.status, 401);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(bridge.url), {
            requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
          }),
        );
        assert.equal((await client.listTools()).tools[0]?.name, 'counter');
        const result = await client.callTool({ name: 'counter', arguments: {} });
        assert.equal(result.isError, false);
        return { output: 'Bridge works' };
      } finally {
        await client.close();
        await bridge.close();
      }
    },
  };
  const runtime = new AnyAgent({ adapters: [adapter] });
  const tool = defineTool({
    name: 'counter',
    description: 'Count',
    inputSchema: { type: 'object' },
    execute: () => {
      calls++;
      return { content: [{ type: 'text', text: 'counted' }], isError: false };
    },
  });
  const run = (
    await runtime.createSession(
      { name: 'bridge', instructions: 'Go', tools: [tool] },
      { backend: 'bridge-test', workspace },
    )
  ).start('Go');
  const events = await collect(run, { approved: true });
  assert.equal((await run.result()).status, 'completed');
  assert.equal(calls, 1);
  assert.equal(events.filter((e) => e.type === 'interaction.requested').length, 1);
});
test('MCP tools remain protected when the remote caller asks for a write', async (t) => {
  const workspace = await temporary(t);
  const model = new ScriptedModel([
    [
      {
        type: 'tool',
        call: { id: 'm1', name: 'fixture__echo', arguments: '{"text":"protected"}' },
      },
    ],
  ]);
  const runtime = new AnyAgent({ adapters: [new NativeAdapter(model)] });
  const run = (
    await runtime.createSession(
      {
        name: 'MCP policy',
        instructions: 'Use tools',
        mcpServers: [
          {
            name: 'fixture',
            transport: 'stdio',
            command: process.execPath,
            args: [fileURLToPath(new URL('./fixtures/anyagent/mcp-server.mjs', import.meta.url))],
          },
        ],
      },
      { backend: 'native', workspace },
    )
  ).start('Go');
  const events = await collect(run, { approved: false });
  assert.equal(events.filter((e) => e.type === 'interaction.requested').length, 1);
  assert.equal(events.filter((e) => e.type === 'tool.started').length, 0);
  assert.match(model.requests[1]?.messages.at(-1)?.content ?? '', /Permission denied/);
});
