import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import * as sdk from '@grok/agent-sdk';
import { AnyAgent, CursorAdapter, FileSessionStore } from '@tracemetis/anyagent';
import type {
  AgentConfig,
  AgentServeHandle,
  SessionEvent,
  SessionEventPayload,
} from '@grok/agent-sdk';
import { collect, temporary } from './anyagent-helpers.ts';
import { join } from 'node:path';

// Real Agent SDK project discovery and HTTP server. Only model-turn HTTP responses are
// controlled; no model credentials.
function fixture(
  scenario: 'normal' | 'wait' | 'failed' | 'truncated' | 'admission' | 'unexpected-tool' = 'normal',
) {
  let handle: AgentServeHandle;
  let token = '';
  let turn = 0;
  let stopped = 0;
  let closed = 0;
  const history: SessionEvent[] = [];
  const configs: AgentConfig[] = [];
  const directories: string[] = [];
  const roots: string[] = [];
  const admissions: Record<string, unknown>[] = [];
  const tools: string[][] = [];
  let activeStream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamSignal: AbortSignal | undefined;
  const load = async () => ({
    ...sdk,
    serve: (async (directory, options) => {
      assert.equal(typeof directory, 'string');
      assert.equal(options?.host, '127.0.0.1');
      assert.equal(options?.mode, 'single');
      assert.equal(options?.schedules, false);
      assert.equal(options?.reminders, false);
      assert.ok(options?.authToken);
      token = options.authToken;
      directories.push(directory as string);
      roots.push(options.stateRoot!);
      const definition = await options.discovery!.importModule!(
        join(directory as string, 'bot/agent.ts'),
      );
      configs.push(definition.default as AgentConfig);
      assert.equal(
        await readFile(join(directory as string, 'bot/instructions.md'), 'utf8'),
        'Double',
      );
      handle = await sdk.serve(directory, options);
      tools.push(handle.agents[0]!.info.tools.map((t) => t.name));
      // The real SDK endpoint requires the per-run token.
      assert.equal((await fetch(`${handle.url}/v1/tools`)).status, 401);
      return {
        ...handle,
        async close() {
          closed++;
          await handle.close();
        },
      };
    }) satisfies typeof sdk.serve,
  });
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${token}`);
    if (url.pathname.endsWith('/events')) return Response.json({ events: history });
    if (url.pathname.endsWith('/stop')) {
      stopped++;
      if (activeStream) {
        activeStream.close();
        activeStream = undefined;
      }
      return Response.json({ ok: true });
    }
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      admissions.push(body);
      if (turn) {
        assert.equal(url.pathname, '/v1/session/ses_fixture');
        assert.equal(body.continuationToken, `http:token-${turn}`);
      } else assert.equal(url.pathname, '/v1/session');
      turn++;
      if (scenario === 'admission') await delay(60);
      return Response.json({
        ok: true,
        sessionId: 'ses_fixture',
        continuationToken: `http:token-${turn}`,
      });
    }
    assert.equal(url.pathname, '/v1/session/ses_fixture/stream');
    assert.equal(Number(url.searchParams.get('startIndex')), history.length);
    streamSignal = init?.signal ?? undefined;
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          activeStream = controller;
          streamSignal?.addEventListener(
            'abort',
            () => {
              if (activeStream === controller) {
                controller.error(streamSignal?.reason);
                activeStream = undefined;
              }
            },
            { once: true },
          );
          const emit = (payload: SessionEventPayload) => {
            const event = {
              ...payload,
              index: history.length,
              sessionId: 'ses_fixture',
              turnId: `turn-${turn}`,
              at: new Date().toISOString(),
            } as SessionEvent;
            history.push(event);
            const bytes = encoder.encode(JSON.stringify(event) + '\n');
            // Deliberately split JSON and multibyte text between chunks.
            for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
          };
          emit({ type: 'turn.started', data: {} });
          emit({ type: 'message.appended', data: { delta: '正在计算。', text: '正在计算。' } });
          if (scenario === 'wait') return;
          if (scenario === 'unexpected-tool')
            emit({
              type: 'actions.requested',
              data: { calls: [{ callId: 'unexpected', toolName: 'read', args: {} }] },
            });
          void (async () => {
            if (scenario === 'failed')
              emit({
                type: 'turn.failed',
                data: { message: 'Fixture backend failure', status: 'error' },
              });
            else if (scenario !== 'truncated') {
              emit({ type: 'message.completed', data: { text: 'Six.', finishReason: 'stop' } });
              emit({
                type: 'turn.completed',
                data: {
                  result: 'Six.',
                  usage: {
                    inputTokens: 8,
                    outputTokens: 2,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                  },
                },
              });
            }
            controller.close();
            activeStream = undefined;
          })().catch((error) => {
            controller.error(error);
            activeStream = undefined;
          });
        },
        cancel() {
          activeStream = undefined;
        },
      }),
    );
  };
  return {
    load,
    http,
    configs,
    directories,
    roots,
    admissions,
    tools,
    get stopped() {
      return stopped;
    },
    get closed() {
      return closed;
    },
    get streamSignal() {
      return streamSignal;
    },
  };
}

test(
  'Cursor Agent SDK streams a turn and resumes across runtime instances',
  { timeout: 30_000 },
  async (t) => {
    const workspace = await temporary(t);
    const fx = fixture();
    const definition = { name: 'Portable', instructions: 'Double' };
    const store = new FileSessionStore(join(workspace, 'sessions'));
    const stateRoot = join(await temporary(t), 'native-cursor');
    const first = new AnyAgent({
      adapters: [new CursorAdapter({ load: fx.load, http: fx.http, stateRoot })],
      store,
    });
    const session = await first.createSession(definition, {
      backend: 'cursor',
      workspace,
      model: 'fixture-model',
    });
    const run = session.start('Go');
    const events = await collect(run);
    assert.equal((await run.result()).status, 'completed', (await run.result()).error);
    assert.equal((await run.result()).output, 'Six.');
    assert.ok(events.some((e) => e.type === 'message.delta' && e.text === '正在计算。'));
    assert.deepEqual(fx.configs[0]?.tools, []);
    assert.ok(fx.configs[0]?.fs);
    assert.equal(fx.configs[0]?.model, 'fixture-model');
    assert.equal(fx.configs[0]?.skills, false);
    await first.close();
    const second = new AnyAgent({
      adapters: [new CursorAdapter({ load: fx.load, http: fx.http, stateRoot })],
      store,
    });
    const resumed = await second.resumeSession(session.id, definition);
    const next = resumed.start('Again');
    const nextEvents = await collect(next);
    assert.equal((await next.result()).status, 'completed');
    assert.equal(nextEvents.filter((e) => e.type === 'message.delta').length, 1);
    assert.equal(resumed.snapshot.state.continuationToken, 'http:token-2');
    assert.equal(fx.roots[0], fx.roots[1]);
    assert.equal(fx.roots[0], join(stateRoot, session.id));
    await access(fx.roots[0]!);
    await assert.rejects(access(join(workspace, '.anyagent')));
    assert.equal(fx.closed, 2);
    for (const path of fx.directories) await assert.rejects(access(path));
    await second.close();
  },
);

for (const scenario of ['wait', 'failed', 'truncated'] as const)
  test(
    `Cursor Agent SDK handles ${scenario} and closes its server`,
    { timeout: 30_000 },
    async (t) => {
      const workspace = await temporary(t);
      const fx = fixture(scenario);
      const runtime = new AnyAgent({
        adapters: [new CursorAdapter({ load: fx.load, http: fx.http })],
      });
      const run = (
        await runtime.createSession(
          { name: 'Terminal', instructions: 'Double' },
          { backend: 'cursor', workspace },
        )
      ).start('Go');
      if (scenario === 'wait') {
        for await (const event of run.events()) if (event.type === 'message.delta') run.cancel();
      } else await collect(run);
      assert.equal((await run.result()).status, scenario === 'wait' ? 'cancelled' : 'failed');
      assert.equal(fx.closed, 1);
      if (scenario !== 'failed') assert.equal(fx.stopped, 1);
    },
  );

test('Cursor Agent SDK rejects former SDK options and state', async (t) => {
  const workspace = await temporary(t);
  const adapter = new CursorAdapter();
  const runtime = new AnyAgent({ adapters: [adapter] });
  const definition = { name: 'Options', instructions: 'Double' };
  for (const options of [{ systemPrompt: true }])
    await assert.rejects(
      runtime.createSession(definition, { backend: 'cursor', workspace, options }),
      /Unsupported/,
    );
  const session = await runtime.createSession(definition, { backend: 'cursor', workspace });
  session.snapshot.state = { agentId: 'old-sdk-agent' };
  const run = session.start('Go');
  await collect(run);
  assert.match((await run.result()).error ?? '', /former low-level SDK/);
});

test(
  'Cursor cancellation during admission retains the session ID and stops the accepted turn',
  { timeout: 30_000 },
  async (t) => {
    const workspace = await temporary(t);
    const fx = fixture('admission');
    const runtime = new AnyAgent({
      adapters: [new CursorAdapter({ load: fx.load, http: fx.http })],
    });
    const session = await runtime.createSession(
      { name: 'Admission', instructions: 'Double' },
      { backend: 'cursor', workspace },
    );
    const run = session.start('Go');
    while (!fx.admissions.length) await delay(5);
    run.cancel();
    const result = await run.result();
    assert.equal(result.status, 'cancelled');
    assert.equal(session.snapshot.state.sessionId, 'ses_fixture');
    assert.equal(fx.stopped, 1);
    assert.equal(fx.closed, 1);
  },
);

test('Cursor text-only sessions have no tools, enforce usage and reject unexpected tool activity', async (t) => {
  const workspace = await temporary(t);
  const stateRoot = join(workspace, 'native');
  for (const scenario of ['normal', 'unexpected-tool'] as const) {
    const fx = fixture(scenario);
    const runtime = new AnyAgent({
      adapters: [new CursorAdapter({ load: fx.load, http: fx.http, stateRoot })],
    });
    const session = await runtime.createSession(
      { name: 'text', instructions: 'Double' },
      { backend: 'cursor', workspace },
    );
    const result = await session.start('go', { maxOutputTokens: 10 }).result();
    assert.equal(result.status, scenario === 'normal' ? 'completed' : 'failed', result.error);
    assert.deepEqual(fx.tools[0], []);
    assert.equal(fx.roots[0], join(stateRoot, session.id));
    if (scenario === 'normal')
      assert.equal(
        (await session.start('limited', { maxOutputTokens: 1 }).result()).status,
        'failed',
      );
    else assert.match(result.error ?? '', /text-only/);
    await runtime.close();
  }
});
