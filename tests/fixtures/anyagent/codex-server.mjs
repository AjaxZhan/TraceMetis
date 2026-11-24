import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import process from 'node:process';
import { URL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const notify = (method, params) => send({ method, params });
let config;
const threadId = 'thread-fixture';
const turnId = 'turn-fixture';
const lines = createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', (line) => {
  void (async () => {
    const message = JSON.parse(line);
    if (message.id === 1001 && message.result) {
      notify('item/completed', {
        threadId,
        turnId,
        item: { id: 'a1', type: 'agentMessage', text: message.result.decision },
      });
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      return;
    }
    if (message.method === 'initialize')
      return send({ id: message.id, result: { userAgent: 'fixture' } });
    if (message.method === 'initialized') return;
    if (message.method === 'model/list')
      return send({
        id: message.id,
        result: message.params.cursor
          ? { data: [{ id: 'gpt-b', model: 'gpt-b', displayName: 'gpt-b' }], nextCursor: null }
          : {
              data: [
                { id: 'gpt-a', model: 'gpt-a', displayName: 'GPT A', isDefault: true },
                { id: 'gpt-old', model: 'gpt-old', displayName: 'Old', hidden: true },
              ],
              nextCursor: 'page-2',
            },
      });
    if (message.method === 'thread/start' || message.method === 'thread/resume') {
      if (process.env.FIXTURE_SCENARIO === 'external') {
        assert.ok(process.argv.includes('model_provider="anyagent_external"'));
        assert.ok(
          process.argv.includes(
            'model_providers.anyagent_external.base_url="http://localhost:4000/v1"',
          ),
        );
        assert.ok(!process.argv.join(' ').includes('codex-external-key'));
        assert.equal(message.params.modelProvider, 'anyagent_external');
        assert.equal(message.params.model, 'alias');
        const provider = message.params.config.model_providers.anyagent_external;
        assert.equal(provider.base_url, 'http://localhost:4000/v1');
        assert.equal(provider.wire_api, 'responses');
        assert.equal(provider.requires_openai_auth, false);
        assert.equal(process.env[provider.env_key], 'codex-external-key');
        assert.ok(!JSON.stringify(message).includes('codex-external-key'));
      }
      if (process.env.FIXTURE_SCENARIO?.startsWith('text')) {
        assert.deepEqual(message.params.environments, []);
        assert.equal(message.params.config.features.shell_tool, false);
        return send({
          id: message.id,
          result: { thread: { id: threadId }, model: 'resolved', instructionSources: [] },
        });
      }
      config = message.params.config.mcp_servers.anyagent;
      return send({ id: message.id, result: { thread: { id: threadId } } });
    }
    if (message.method === 'mcpServerStatus/list')
      return send({
        id: message.id,
        result: {
          data: process.env.FIXTURE_SCENARIO === 'text-tools' ? [{ name: 'ambient' }] : [],
        },
      });
    if (message.method === 'turn/interrupt') {
      send({ id: message.id, result: {} });
      return notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } });
    }
    if (message.method === 'turn/start') {
      send({ id: message.id, result: { turn: { id: turnId } } });
      notify('turn/started', { threadId, turn: { id: turnId } });
      if (process.env.FIXTURE_SCENARIO?.startsWith('text')) {
        assert.deepEqual(message.params.environments, []);
        if (process.env.FIXTURE_SCENARIO === 'text-input')
          return send({
            id: 1001,
            method: 'item/tool/requestUserInput',
            params: { threadId, turnId },
          });
        if (process.env.FIXTURE_SCENARIO !== 'text-usage')
          notify('thread/tokenUsage/updated', {
            threadId,
            tokenUsage: {
              last: {
                inputTokens: 20,
                outputTokens: process.env.FIXTURE_SCENARIO === 'text-cap' ? 11 : 2,
              },
            },
          });
        notify('item/completed', { threadId, item: { type: 'agentMessage', text: '{}' } });
        return notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      }
      if (process.env.FIXTURE_SCENARIO === 'external') {
        notify('item/completed', {
          threadId,
          turnId,
          item: { id: 'a1', type: 'agentMessage', text: 'External provider configured.' },
        });
        return notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      }
      if (process.env.FIXTURE_SCENARIO === 'wait') return;
      if (process.env.FIXTURE_SCENARIO === 'approval')
        return send({
          id: 1001,
          method: 'item/commandExecution/requestApproval',
          params: { threadId, turnId, itemId: 'exec1', command: 'touch result.txt' },
        });
      const client = new Client({ name: 'codex-fixture', version: '1' });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(config.url), {
            requestInit: { headers: config.http_headers },
          }),
        );
        const tools = await client.listTools();
        if (!tools.tools.some((tool) => tool.name === 'multiply'))
          throw new Error('Shared tool missing');
        const result = await client.callTool({ name: 'multiply', arguments: { value: 3 } });
        notify('item/agentMessage/delta', { threadId, turnId, itemId: 'a1', delta: 'Six.' });
        notify('item/completed', {
          threadId,
          turnId,
          item: { id: 'a1', type: 'agentMessage', text: `Six. ${result.content[0].text}` },
        });
        notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      } finally {
        await client.close();
      }
    }
  })().catch((error) => notify('error', { error: { message: error.message }, willRetry: false }));
});
