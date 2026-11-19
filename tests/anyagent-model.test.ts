import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AnyAgent, NativeAdapter, OpenAIChatModel, defineTool } from '@tracemetis/anyagent';
import { readBody } from '../plugins/anyagent/dist/core/mcp-bridge.js';
import { collect, temporary } from './anyagent-helpers.ts';

test('real OpenAI client assembles fragmented tool calls and sends tool results on the next request', async (t) => {
  const workspace = await temporary(t);
  let requests = 0;
  let calls = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const body = (await readBody(request)) as {
        messages: Array<{ role: string; content: string }>;
      };
      requests++;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (delta: unknown, finish_reason: string | null = null) =>
        response.write(
          `data: ${JSON.stringify({ id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      if (requests === 1) {
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call-1',
              type: 'function',
              function: { name: 'calculate', arguments: '{"x":' },
            },
          ],
        });
        chunk({ tool_calls: [{ index: 0, function: { arguments: '21}' } }] });
        chunk({}, 'tool_calls');
      } else {
        assert.equal(body.messages.at(-1)?.role, 'tool');
        assert.match(body.messages.at(-1)?.content ?? '', /42/);
        chunk({ content: '42' });
        chunk({}, 'stop');
      }
      response.write('data: [DONE]\n\n');
      response.end();
    })().catch((error) => {
      response.destroy(error);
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
  const port = (server.address() as { port: number }).port;
  const runtime = new AnyAgent({
    adapters: [
      new NativeAdapter(
        new OpenAIChatModel({
          apiKey: 'fixture-key',
          baseURL: `http://127.0.0.1:${port}/v1`,
          model: 'fixture',
        }),
      ),
    ],
  });
  const tool = defineTool<{ x: number }>({
    name: 'calculate',
    description: 'Double',
    effect: 'read',
    inputSchema: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] },
    execute: ({ x }) => {
      calls++;
      return x * 2;
    },
  });
  const run = (
    await runtime.createSession(
      { name: 'HTTP test', instructions: 'Use calculate', tools: [tool] },
      { backend: 'native', workspace },
    )
  ).start('Double 21');
  await collect(run);
  assert.equal((await run.result()).output, '42');
  assert.equal(calls, 1);
  assert.equal(requests, 2);
});
