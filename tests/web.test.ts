import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test, type TestContext } from 'node:test';
import type { Action, Goal, GoalSnapshot, TimelineFrame } from '@tracemetis/core';
import {
  DEFAULT_DETAIL_WIDTH,
  HostError,
  MAX_DETAIL_WIDTH,
  MIN_DETAIL_WIDTH,
  buildFlowUnits,
  clampDetailWidth,
  decodeFrames,
  describeToolCall,
  encodeFrames,
  formatToolResult,
  isCjkPredominant,
  layoutFlowUnit,
  looksLikeMarkdown,
  parseViewerLayout,
  parseWebExportOptions,
  reduceSiblingDag,
  renderStaticPage,
  solveOrientLayout,
  startWebServer,
  toolParts,
  type AgentActionOptions,
  type AnalysisControl,
  type AnalysisEvent,
  type AnalysisSnapshot,
  type AnalysisSummary,
  type CleanUpRequest,
  type DetailRequest,
  type AgentTestRequest,
  type HealthTarget,
  type HostEvent,
  type OrientNodeInput,
  type ScanSourcesRequest,
  type ServiceEvent,
  type StartAnalysesRequest,
  type GuideId,
  type Theme,
  type WebHost,
} from '@tracemetis/web';

const goal = (id: string, title: string, parentId: string | null = null): Goal => ({
  id,
  parentId,
  kind: 'goal',
  track: 'main',
  title,
  status: 'active',
  evidence: [],
  versions: [],
  requirements: [],
  incidents: [],
  skippedSteps: [],
});

function frame(revision: number, goals: Goal[], labels: TimelineFrame['labels'] = {}) {
  const snapshot: GoalSnapshot = {
    schemaVersion: '0.1',
    runId: 'run',
    sessionId: 's',
    revision,
    goals,
    constraints: [],
    assignments: goals.map((g, i) => ({
      actionId: 'a' + i,
      target: { kind: 'goal', id: g.id },
      rationale: { text: 'work on ' + g.id, basis: 'inferred', evidence: [] },
    })),
    relations: [],
    uncertainties: [],
  };
  return {
    revision,
    actions: { from: revision, to: revision },
    committedAt: `2026-01-01T00:00:0${revision}.000Z`,
    accepted: true,
    snapshot,
    labels,
  } satisfies TimelineFrame;
}

test('frame deltas restore every frame exactly, including removals, renames and reordering', () => {
  const frames = [
    frame(1, [goal('g1', 'root')], { g1: { title: 'Root' } }),
    frame(2, [goal('g1', 'root'), goal('g2', 'child', 'g1')], {
      g1: { title: 'Root', result: 'half done' },
      g2: { title: 'Child' },
    }),
    // g2 is renamed and moved before a new g3; g1 loses its label.
    frame(3, [goal('g3', 'new', 'g1'), goal('g2', 'renamed', 'g1'), goal('g1', 'root')], {
      g2: { title: 'Renamed' },
    }),
    frame(4, [goal('g1', 'root')]),
  ];
  const deltas = encodeFrames(frames);
  assert.deepEqual(decodeFrames(deltas), frames);
  assert.ok(deltas[0]!.base, 'the first frame carries the snapshot identity');
  assert.equal(deltas[1]!.base, undefined);
  assert.deepEqual(
    deltas[1]!.goals?.set?.map((g) => g.id),
    ['g2'],
    'unchanged goals are not resent',
  );
  assert.deepEqual(deltas[2]!.goals?.order, ['g3', 'g2', 'g1']);
  assert.deepEqual(deltas[2]!.labels?.del, ['g1']);
  assert.deepEqual(deltas[3]!.goals?.del, ['g3', 'g2']);
  // A suffix decodes against the frame before it, as the live stream sends it.
  assert.deepEqual(
    decodeFrames(encodeFrames(frames.slice(2), frames[1]), frames[1]),
    frames.slice(2),
  );
  assert.throws(() => decodeFrames(deltas.slice(1)), /identity/);
});

test('static pages are self-contained and cannot be broken out of by recorded text', async () => {
  const html = await renderStaticPage({
    title: 'A <b>title</b>',
    generatedAt: '2026-01-01T00:00:00.000Z',
    analyses: [],
  });
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'/);
  assert.ok(html.includes('<title>A &lt;b&gt;title&lt;/b&gt;</title>'));
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);
  assert.match(html, /<html lang="en"><head>/, 'without a theme the system decides');
  assert.ok(html.includes('localStorage.getItem("tracemetis.theme")'), 'the reader’s pick wins');
  for (const notice of [
    'Copyright (c) Microsoft Corporation',
    'Lucide Icons and Contributors',
    'Cole Bemis',
    'Copyright (c) 2023 LobeHub',
    'Copyright (c) 2023 Berri AI',
  ])
    assert.ok(html.includes(notice), `the page keeps the icon notice: ${notice}`);
  const dark = await renderStaticPage({
    title: 't',
    generatedAt: '2026-01-01T00:00:00.000Z',
    analyses: [],
    theme: 'dark',
  });
  assert.match(dark, /<html lang="en" data-theme="dark"><head>/);
  assert.deepEqual(parseWebExportOptions({ theme: 'light' }), { theme: 'light' });
  assert.throws(() => parseWebExportOptions({ theme: 'sepia' }), /theme must be/);
  const hostile = await renderStaticPage({
    title: 't',
    generatedAt: '2026-01-01T00:00:00.000Z',
    analyses: [
      {
        summary: summary('x'),
        actions: [],
        frames: [],
        events: [
          {
            schemaVersion: '0.1',
            id: 'e',
            sessionId: 's',
            agentId: 'main',
            kind: 'tool-result',
            source: { uri: 'trace', locator: 'line:1' },
            text: '</script><script>alert(1)</script>\u2028',
          },
        ],
      },
    ],
  });
  const data = /<script id="tracemetis-page" type="application\/json">(.*?)<\/script>/s.exec(
    hostile,
  );
  assert.ok(data && !data[1]!.includes('<'), 'embedded data contains no markup');
  assert.equal(
    JSON.parse(data[1]!).analyses[0].events[0].text,
    '</script><script>alert(1)</script>\u2028',
  );
  assert.ok(!/src=|href="http/.test(hostile), 'nothing is loaded from elsewhere');
});

function summary(id: string, extra: Partial<AnalysisSummary> = {}): AnalysisSummary {
  return {
    id,
    directory: '/tmp/' + id,
    mode: 'live',
    state: 'watching',
    batches: 0,
    goals: 0,
    analyzedActions: 0,
    observedActions: 0,
    managed: true,
    ...extra,
  };
}

function fakeHost() {
  const listeners = new Set<(event: HostEvent) => void>();
  const actions: Action[] = [
    {
      id: 'a0',
      eventIds: ['e0'],
      kind: 'user',
      sessionId: 's',
      agentId: 'main',
      description: 'go',
    },
  ];
  const state: {
    frames: TimelineFrame[];
    consent: boolean;
    started: StartAnalysesRequest[];
    controlled: [string, AnalysisControl][];
    checked: (HealthTarget | undefined)[];
    agentActions: [string, string, AgentActionOptions | undefined][];
    listed: string[];
    details: [string, DetailRequest][];
    tests: AgentTestRequest[];
    deleted: string[];
    theme: Theme;
    uiLanguage: 'en' | 'zh' | undefined;
    guidesSeen: GuideId[];
    actionDetails: [string, number][];
    completed: string[];
    scanned: (string | undefined)[];
    imported: [string, string | undefined][];
    cleaned: CleanUpRequest[];
    sources: ScanSourcesRequest[];
  } = {
    frames: [],
    consent: false,
    started: [],
    controlled: [],
    checked: [],
    agentActions: [],
    listed: [],
    details: [],
    tests: [],
    deleted: [],
    theme: 'auto',
    uiLanguage: undefined,
    guidesSeen: [],
    actionDetails: [],
    completed: [],
    scanned: [],
    imported: [],
    cleaned: [],
    sources: [],
  };
  const unsupported = async (): Promise<never> => {
    throw new HostError('not in this test', 501);
  };
  const host: WebHost = {
    async state() {
      return {
        version: 'test',
        mode: 'service',
        workDirectory: '/work',
        consent: { decided: state.consent, granted: state.consent },
        scan: { state: 'idle', found: 0, converted: 0, failed: 0, pending: 0 },
        scanRoots: {},
        defaultScanRoots: {},
        sessionCounts: {},
        analysisCount: 1,
        health: [],
        theme: state.theme,
        ...(state.uiLanguage ? { uiLanguage: state.uiLanguage } : {}),
        guidesSeen: state.guidesSeen,
      };
    },
    async setConsent(granted) {
      state.consent = granted;
      return { decided: true, granted };
    },
    async setTheme(theme) {
      state.theme = theme;
      return host.state();
    },
    async setUiLanguage(language) {
      state.uiLanguage = language;
      return host.state();
    },
    async setGuidesSeen(seen) {
      state.guidesSeen = [...seen];
      return host.state();
    },
    async setScanSources(request) {
      state.sources.push(request);
      return host.state();
    },
    async sessions() {
      return [];
    },
    async scan(target) {
      state.scanned.push(target);
      return {
        state: target ? 'copying' : 'discovering',
        ...(target ? { target } : {}),
        found: 0,
        converted: 0,
        failed: 0,
        pending: 0,
      };
    },
    async importSession(path, _format, target) {
      state.imported.push([path, target]);
      return {
        id: 'i1',
        format: 'codex',
        path: '/work/remote/box/home/me/s.jsonl',
        origin: 'import',
        ...(target ? { remote: { target, path: '/home/me/s.jsonl' } } : {}),
        analyses: [],
      };
    },
    async completePath(path, target) {
      state.completed.push(target ? `${target}:${path}` : path);
      return { base: '~/', entries: [{ name: 'logs', directory: true }], more: false };
    },
    async sshTargets() {
      return [{ name: 'box', hostname: 'box.example' }];
    },
    async cleanUp(request) {
      state.cleaned.push(request);
      return {
        dryRun: !!request.dryRun,
        sessions: 2,
        cacheBytes: request.cache ? 100 : 0,
        mirrors: request.mirrors ? 1 : 0,
        mirrorBytes: request.mirrors ? 50 : 0,
        analyses: 0,
        analysisBytes: 0,
        running: 0,
      };
    },
    followSession: unsupported,
    async sessionActions(id) {
      if (id !== 's1') throw new HostError('Unknown session ' + id, 404);
      return {
        session: { id, format: 'codex', path: '/logs/s1.jsonl', origin: 'scan', analyses: [] },
        actions,
      };
    },
    async sessionActionDetail(id, index) {
      state.actionDetails.push([id, index]);
      if (id !== 's1' || !actions[index - 1]) throw new HostError('Unknown action', 404);
      return { index, action: actions[index - 1]!, events: [] };
    },
    async analyses() {
      return [summary('x')];
    },
    async startAnalyses(request) {
      state.started.push(request);
      return [];
    },
    attach: unsupported,
    async control(id, action) {
      state.controlled.push([id, action]);
      return summary(id);
    },
    async requestDetails(id, request) {
      state.details.push([id, request]);
      return summary(id, { state: 'queued' });
    },
    async deleteAnalysis(id) {
      if (id !== 'x') throw new HostError('Unknown analysis', 404);
      state.deleted.push(id);
      return { id, removedFiles: true };
    },
    async analysis(id): Promise<AnalysisSnapshot> {
      if (id !== 'x') throw new HostError('Unknown analysis', 404);
      return {
        summary: summary('x', { batches: state.frames.length }),
        actions,
        frames: state.frames,
      };
    },
    actionDetail: unsupported,
    exportPage: unsupported,
    log: unsupported,
    config: unsupported,
    saveConfig: unsupported,
    discoverModels: unsupported,
    async agentModels({ client }) {
      state.listed.push(client);
      return { models: [{ id: 'opus', name: 'Opus', isDefault: true }] };
    },
    async testAgents(request) {
      state.tests.push(request);
      const target = { client: 'claude', model: 'opus', stages: ['label' as const] };
      return {
        dryRun: !!request.dryRun,
        entries: [
          request.dryRun ? target : { ...target, outcome: { ok: true, reply: 'OK', elapsedMs: 5 } },
        ],
      };
    },
    async checkHealth(target) {
      state.checked.push(target);
      return [];
    },
    async installAgent(id, options) {
      state.agentActions.push([id, 'install', options]);
      return [];
    },
    async logInAgent(id, options) {
      state.agentActions.push([id, 'login', options]);
      return [];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    host,
    state,
    commit(next: TimelineFrame) {
      state.frames = [...state.frames, next];
      for (const listener of listeners) listener({ type: 'analysis', id: 'x' });
    },
  };
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

/** Reads server-sent events until `until` returns true. */
function events<T>(port: number, path: string, token: string, until: (seen: T[]) => boolean) {
  return new Promise<T[]>((resolve, reject) => {
    const seen: T[] = [];
    const req = request(
      { host: '127.0.0.1', port, path, headers: { authorization: 'Bearer ' + token } },
      (res) => {
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = block
              .split('\n')
              .filter((line) => line.startsWith('data: '))
              .map((line) => line.slice(6))
              .join('\n');
            if (data) seen.push(JSON.parse(data) as T);
          }
          if (until(seen)) {
            req.destroy();
            resolve(seen);
          }
        });
      },
    );
    req.on('error', (error) => {
      if (!req.destroyed) reject(error);
    });
    req.end();
  });
}

async function serve(t: TestContext) {
  const fake = fakeHost();
  const server = await startWebServer(fake.host);
  t.after(() => server.close());
  return { ...fake, server, port: server.port, token: server.token };
}

test('the local service admits only its own pages and holders of the printed address', async (t) => {
  const { port, token, server } = await serve(t);
  const host = `127.0.0.1:${port}`;
  assert.match(server.loginUrl, new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?token=`));
  // DNS rebinding: a foreign host name never reaches the API, even with the token.
  assert.equal(
    (
      await call(port, '/api/state', {
        headers: { host: 'evil.example', authorization: 'Bearer ' + token },
      })
    ).status,
    421,
  );
  assert.equal((await call(port, '/api/state', { headers: { host } })).status, 401);
  assert.equal((await call(port, '/?token=wrong', { headers: { host } })).status, 403);
  const login = await call(port, '/?token=' + encodeURIComponent(token), { headers: { host } });
  assert.equal(login.status, 303);
  assert.equal(login.headers.location, '/');
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  assert.match(String(login.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  const state = await call(port, '/api/state', { headers: { host, cookie } });
  assert.equal(state.status, 200);
  assert.equal(JSON.parse(state.body).mode, 'service');
  // Another site cannot make the browser change state, even with the cookie attached.
  const forged = await call(port, '/api/consent', {
    method: 'POST',
    headers: { host, cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
    body: '{"granted":true}',
  });
  assert.equal(forged.status, 403);
  const consent = await call(port, '/api/consent', {
    method: 'POST',
    headers: { host, cookie, origin: `http://${host}`, 'content-type': 'application/json' },
    body: '{"granted":true}',
  });
  assert.equal(consent.status, 200);
  assert.equal(JSON.parse(consent.body).granted, true);
  const shell = await call(port, '/', { headers: { host } });
  assert.equal(shell.status, 200);
  assert.match(String(shell.headers['content-security-policy']), /script-src 'self'/);
  assert.match(shell.body, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);
  const app = await call(port, '/app.js', { headers: { host } });
  assert.equal(app.status, 200);
  // Pages of one build share their event streams through the worker of that build.
  const workerPath = /\/streams\.js\?v=[0-9a-f]{16}/.exec(app.body)?.[0];
  assert.ok(workerPath, 'the app names its stream worker by digest');
  const worker = await call(port, workerPath, { headers: { host } });
  assert.equal(worker.status, 200);
  assert.match(String(worker.headers['content-type']), /^text\/javascript/);
  assert.equal(worker.headers['content-security-policy'], "default-src 'none'; connect-src 'self'");
  const missing = await call(port, '/api/analyses/nope', {
    headers: { host, authorization: 'Bearer ' + token },
  });
  assert.equal(missing.status, 404);
  assert.match(JSON.parse(missing.body).error.message, /Unknown analysis/);
});

test('deleting an analysis needs the token and this origin, and reaches the host', async (t) => {
  const { port, token, state } = await serve(t);
  const host = `127.0.0.1:${port}`;
  const remove = (id: string, headers: Record<string, string>) =>
    call(port, '/api/analyses/' + id, { method: 'DELETE', headers: { host, ...headers } });
  assert.equal((await remove('x', {})).status, 401);
  const auth = { authorization: 'Bearer ' + token };
  assert.equal((await remove('x', { ...auth, origin: 'https://evil.example' })).status, 403);
  assert.equal(state.deleted.length, 0);
  const deleted = await remove('x', { ...auth, origin: `http://${host}` });
  assert.equal(deleted.status, 200);
  assert.deepEqual(JSON.parse(deleted.body), { id: 'x', removedFiles: true });
  assert.equal((await remove('nope', auth)).status, 404);
  assert.deepEqual(state.deleted, ['x']);
});

test('a session lists its converted actions and opens one with its events', async (t) => {
  const { port, token, state } = await serve(t);
  const get = (
    path: string,
    headers: Record<string, string> = { authorization: 'Bearer ' + token },
  ) => call(port, path, { headers });
  assert.equal((await get('/api/sessions/s1/actions', {})).status, 401);
  const list = await get('/api/sessions/s1/actions');
  assert.equal(list.status, 200);
  const body = JSON.parse(list.body);
  assert.equal(body.session.id, 's1');
  assert.deepEqual(
    body.actions.map((a: Action) => a.description),
    ['go'],
  );
  assert.equal((await get('/api/sessions/nope/actions')).status, 404);
  const one = await get('/api/sessions/s1/actions/1');
  assert.equal(one.status, 200);
  assert.equal(JSON.parse(one.body).action.id, 'a0');
  for (const index of ['0', '-1', '1.5', 'x'])
    assert.equal((await get('/api/sessions/s1/actions/' + index)).status, 400);
  assert.equal((await get('/api/sessions/s1/actions/9')).status, 404);
  assert.deepEqual(state.actionDetails, [
    ['s1', 1],
    ['s1', 9],
  ]);
});

test('a typed path reaches the host for completion', async (t) => {
  const { port, token, state } = await serve(t);
  const host = `127.0.0.1:${port}`;
  const get = (query: string, headers: Record<string, string> = {}) =>
    call(port, '/api/sessions/complete' + query, { headers: { host, ...headers } });
  const auth = { authorization: 'Bearer ' + token };
  assert.equal((await get('?path=~/')).status, 401);
  assert.equal((await get('?path=' + 'a'.repeat(5000), auth)).status, 400);
  const found = await get('?path=' + encodeURIComponent('~/my logs/ro'), auth);
  assert.equal(found.status, 200);
  assert.deepEqual(JSON.parse(found.body).entries, [{ name: 'logs', directory: true }]);
  assert.equal((await get('', auth)).status, 200);
  assert.equal((await get('?path=~/&target=box', auth)).status, 200);
  assert.deepEqual(state.completed, ['~/my logs/ro', '', 'box:~/']);
  const upload = await call(port, '/api/sessions/upload?name=s.jsonl', {
    method: 'POST',
    headers: { host, ...auth, 'content-type': 'application/octet-stream' },
    body: '{}',
  });
  assert.equal(upload.status, 404, 'files are added by their path only');
});

test('scans, added files and the host list reach the host with the SSH host chosen', async (t) => {
  const { port, token, state } = await serve(t);
  const headers = {
    host: `127.0.0.1:${port}`,
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
  };
  const post = (path: string, body?: unknown) =>
    call(port, path, {
      method: 'POST',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const targets = await call(port, '/api/ssh/targets', { headers });
  assert.equal(targets.status, 200);
  assert.deepEqual(JSON.parse(targets.body), [{ name: 'box', hostname: 'box.example' }]);

  assert.equal((await post('/api/sessions/scan')).status, 202);
  assert.equal((await post('/api/sessions/scan', {})).status, 202);
  const remote = await post('/api/sessions/scan', { target: 'box' });
  assert.equal(remote.status, 202);
  assert.equal(JSON.parse(remote.body).target, 'box');
  assert.equal((await post('/api/sessions/scan', { target: 3 })).status, 400);
  assert.deepEqual(state.scanned, [undefined, undefined, 'box']);

  const added = await post('/api/sessions/import', { path: '~/s.jsonl', target: 'box' });
  assert.equal(added.status, 200);
  assert.deepEqual(JSON.parse(added.body).remote, { target: 'box', path: '/home/me/s.jsonl' });
  assert.equal(
    (await post('/api/sessions/import', { path: '/tmp/s.jsonl', target: '' })).status,
    200,
  );
  assert.equal((await post('/api/sessions/import', { path: 's', target: ['box'] })).status, 400);
  assert.deepEqual(state.imported, [
    ['~/s.jsonl', 'box'],
    ['/tmp/s.jsonl', undefined],
  ]);

  const flags = { cache: true, mirrors: false, analyses: false };
  const preview = await post('/api/sessions/clean', { days: 30, ...flags, dryRun: true });
  assert.equal(preview.status, 200);
  assert.equal(JSON.parse(preview.body).cacheBytes, 100);
  assert.equal((await post('/api/sessions/clean', { days: 30, ...flags })).status, 200);
  assert.equal((await post('/api/sessions/clean', { days: -1, ...flags })).status, 400);
  assert.equal((await post('/api/sessions/clean', { days: 1.5, ...flags })).status, 400);
  assert.equal((await post('/api/sessions/clean', { days: 3, cache: 'yes' })).status, 400);
  assert.deepEqual(state.cleaned, [
    { days: 30, ...flags, dryRun: true },
    { days: 30, ...flags },
  ]);
});

test('the saved theme reaches the host and colors the page before its script runs', async (t) => {
  const { port, token, state } = await serve(t);
  const host = `127.0.0.1:${port}`;
  const put = (value: unknown) =>
    call(port, '/api/theme', {
      method: 'PUT',
      headers: { host, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
  const page = async () => (await call(port, '/', { headers: { host } })).body;
  assert.match(await page(), /<html lang="en">/);
  const dark = await put({ theme: 'dark' });
  assert.equal(dark.status, 200);
  assert.equal(JSON.parse(dark.body).theme, 'dark');
  assert.equal(state.theme, 'dark');
  assert.match(await page(), /<html lang="en" data-theme="dark">/);
  assert.equal((await put({ theme: 'sepia' })).status, 400);
  assert.equal(state.theme, 'dark');
  assert.equal((await put({ theme: 'auto' })).status, 200);
  assert.match(await page(), /<html lang="en">/);
});

test('the interface language the header picks reaches the host and returns with the state', async (t) => {
  const { port, token, state } = await serve(t);
  const headers = {
    host: `127.0.0.1:${port}`,
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
  };
  const put = (value: unknown) =>
    call(port, '/api/ui-language', { method: 'PUT', headers, body: JSON.stringify(value) });
  const saved = async () =>
    (JSON.parse((await call(port, '/api/state', { headers })).body) as { uiLanguage?: string })
      .uiLanguage;
  assert.equal(await saved(), undefined, 'without one the browser decides');
  const zh = await put({ uiLanguage: 'zh' });
  assert.equal(zh.status, 200);
  assert.equal(JSON.parse(zh.body).uiLanguage, 'zh');
  assert.equal(state.uiLanguage, 'zh');
  assert.equal(await saved(), 'zh');
  for (const value of [{ uiLanguage: 'fr' }, { language: 'en' }, {}])
    assert.equal((await put(value)).status, 400, JSON.stringify(value));
  assert.equal(state.uiLanguage, 'zh');
});

test('the guides a user finished or skipped reach the host once each, and only known ones', async (t) => {
  const { port, token, state } = await serve(t);
  const put = (value: unknown) =>
    call(port, '/api/guides', {
      method: 'PUT',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(value),
    });
  const seen = await put({ seen: ['home', 'sessions', 'home'] });
  assert.equal(seen.status, 200);
  assert.deepEqual(JSON.parse(seen.body).guidesSeen, ['home', 'sessions']);
  assert.equal((await put({ seen: ['tour'] })).status, 400);
  assert.equal((await put({ seen: 'home' })).status, 400);
  assert.deepEqual(state.guidesSeen, ['home', 'sessions']);
  assert.equal((await put({ seen: [] })).status, 200);
  assert.deepEqual(state.guidesSeen, []);
});

test('the folders of a session source reach the host for one known agent', async (t) => {
  const { port, token, state } = await serve(t);
  const put = (value: unknown) =>
    call(port, '/api/config/sources', {
      method: 'PUT',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(value),
    });
  assert.equal((await put({ agent: 'codex', folders: ['~/a', '/b'] })).status, 200);
  assert.equal((await put({ agent: 'codex' })).status, 200);
  assert.equal((await put({ agent: 'codex', folders: null })).status, 200);
  for (const bad of [
    { agent: 'vim', folders: ['/a'] },
    { folders: ['/a'] },
    { agent: 'codex', folders: '/a' },
    { agent: 'codex', folders: [3] },
    { agent: 'codex', folders: Array.from({ length: 101 }, (_, i) => `/f${i}`) },
  ])
    assert.equal((await put(bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  assert.deepEqual(state.sources, [
    { agent: 'codex', folders: ['~/a', '/b'] },
    { agent: 'codex' },
    { agent: 'codex' },
  ]);
});

test('dark theme tokens stay in sync with auto dark mode and keep readable contrast', async (t) => {
  const { port } = await serve(t);
  const css = (await call(port, '/app.css')).body;
  const parseVars = (block: string) => {
    const out = new Map<string, string>();
    for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      out.set(m[1]!, m[2]!.trim().replace(/\s+/g, ' '));
    }
    return out;
  };
  const explicitMatch = css.match(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/);
  const autoMatch = css.match(
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{([^}]+)\}/,
  );
  assert.ok(explicitMatch, 'explicit dark theme block exists');
  assert.ok(autoMatch, 'system dark theme block exists');
  const explicitVars = parseVars(explicitMatch[1]!);
  const autoVars = parseVars(autoMatch[1]!);
  assert.deepEqual(autoVars, explicitVars, 'auto dark mode matches explicit dark mode tokens');

  const lum = (hex: string) => {
    const clean = hex.replace('#', '');
    const [r, g, b] = [0, 2, 4].map((i) => {
      const c = parseInt(clean.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (l1! + 0.05) / (l2! + 0.05);
  };

  // Distinct strictly ascending surface elevation ladder: bg < surface-root < surface < surface-2 < surface-3
  const ladder = ['--bg', '--surface-root', '--surface', '--surface-2', '--surface-3'].map((k) =>
    lum(explicitVars.get(k)!),
  );
  for (let i = 1; i < ladder.length; i++) {
    assert.ok(ladder[i]! > ladder[i - 1]!, `surface step ${i} is lighter than step ${i - 1}`);
  }

  // Secondary and faint text remain WCAG AA readable (>= 4.5:1) even on elevated nested cards
  const s2 = explicitVars.get('--surface-2')!;
  assert.ok(contrast(explicitVars.get('--text')!, s2) >= 10);
  assert.ok(contrast(explicitVars.get('--muted')!, s2) >= 6.5);
  assert.ok(contrast(explicitVars.get('--faint')!, s2) >= 4.5);

  // Status badge foreground (--on-st) stays crisp on every filled status circle
  const onSt = explicitVars.get('--on-st')!;
  for (const st of ['--ok', '--warn', '--bad', '--run', '--abandoned', '--faint']) {
    assert.ok(
      contrast(onSt, explicitVars.get(st)!) >= 4.5,
      `${st} keeps >= 4.5:1 contrast with --on-st`,
    );
  }
});

test('start choices, controls, detail requests and health checks reach the host as sent', async (t) => {
  const { port, token, state } = await serve(t);
  const post = (path: string, value: unknown) =>
    call(port, path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
  const agents = { agent: { client: 'codex' }, stages: { name: { model: 'quick' } } };
  const started = await post('/api/analyses', {
    sessions: ['s1'],
    agents,
    language: 'zh',
    details: false,
  });
  assert.equal(started.status, 202);
  assert.equal(
    (await post('/api/analyses', { sessions: ['s1', 's2'], concurrency: 3 })).status,
    202,
  );
  assert.deepEqual(state.started, [
    { sessions: ['s1'], agents, language: 'zh', details: false },
    { sessions: ['s1', 's2'], concurrency: 3 },
  ]);
  assert.equal((await post('/api/analyses', { sessions: ['s1'], agents: 'x' })).status, 400);
  assert.equal((await post('/api/analyses', { sessions: ['s1'], details: 'no' })).status, 400);
  assert.equal((await post('/api/analyses', { sessions: ['s1'], concurrency: '3' })).status, 400);

  for (const action of ['cancel', 'resume', 'finish', 'watch'])
    assert.equal((await post(`/api/analyses/x/${action}`, {})).status, 200);
  assert.equal((await post('/api/analyses/x/pause', {})).status, 404);
  assert.deepEqual(state.controlled, [
    ['x', 'cancel'],
    ['x', 'resume'],
    ['x', 'finish'],
    ['x', 'watch'],
  ]);

  assert.equal((await post('/api/analyses/x/details', { targets: 'all' })).status, 202);
  assert.equal((await post('/api/analyses/x/details', { targets: ['s/g2'] })).status, 202);
  for (const targets of [[], 'some', [3], undefined])
    assert.equal((await post('/api/analyses/x/details', { targets })).status, 400);
  assert.deepEqual(state.details, [
    ['x', { targets: 'all' }],
    ['x', { targets: ['s/g2'] }],
  ]);

  assert.equal((await post('/api/health', { kind: 'provider', id: 'gw' })).status, 200);
  assert.equal((await post('/api/health', {})).status, 200);
  assert.equal((await post('/api/health', { kind: 'disk', id: 'x' })).status, 400);
  assert.deepEqual(state.checked, [{ kind: 'provider', id: 'gw' }, undefined]);
  // An install or sign-in runs for minutes; its request must not hold a connection that long.
  assert.equal((await post('/api/health/install', { id: 'codex' })).status, 202);
  assert.equal((await post('/api/health/login', { id: 'cursor' })).status, 202);
  assert.equal((await post('/api/health/install', {})).status, 400);
  assert.deepEqual(state.agentActions, [
    ['codex', 'install', { background: true }],
    ['cursor', 'login', { background: true }],
  ]);

  const listing = await post('/api/config/agent-models', { client: 'claude' });
  assert.equal(listing.status, 200);
  assert.deepEqual(JSON.parse(listing.body), {
    models: [{ id: 'opus', name: 'Opus', isDefault: true }],
  });
  for (const client of [undefined, '', 3])
    assert.equal((await post('/api/config/agent-models', { client })).status, 400);
  assert.deepEqual(state.listed, ['claude']);

  const plan = await post('/api/agents/test', { agents, dryRun: true });
  assert.equal(plan.status, 200);
  assert.equal(JSON.parse(plan.body).entries[0].outcome, undefined, 'a dry run asks nobody');
  const tested = await post('/api/agents/test', {});
  assert.equal(JSON.parse(tested.body).entries[0].outcome.reply, 'OK');
  for (const body of [{ agents: 'x' }, { agents: null }, { dryRun: 'yes' }])
    assert.equal((await post('/api/agents/test', body)).status, 400);
  assert.deepEqual(state.tests, [{ agents, dryRun: true }, {}]);
});

test('analysis streams start with the committed state and append each new batch', async (t) => {
  const { port, token, commit } = await serve(t);
  commit(frame(1, [goal('g1', 'root')]));
  const received = events<AnalysisEvent>(port, '/api/analyses/x/stream', token, (seen) =>
    seen.some((e) => e.type === 'frames'),
  );
  // The stream subscribes before its first message; commit once it is open.
  setTimeout(() => commit(frame(2, [goal('g1', 'root'), goal('g2', 'child', 'g1')])), 200);
  const seen = await received;
  assert.equal(seen[0]!.type, 'init');
  const init = seen[0] as Extract<AnalysisEvent, { type: 'init' }>;
  const first = decodeFrames(init.data.frames);
  assert.equal(first.length, 1);
  const update = seen.find((e) => e.type === 'frames') as Extract<
    AnalysisEvent,
    { type: 'frames' }
  >;
  assert.equal(update.from, 1, 'earlier frames are kept');
  const [second] = decodeFrames(update.frames, first[0]);
  assert.deepEqual(
    second!.snapshot.goals.map((g) => g.id),
    ['g1', 'g2'],
  );
  const global = await events<ServiceEvent>(port, '/api/events', token, (s) => s.length > 0);
  assert.equal(global[0]!.type, 'state');
});

test('sibling flow keeps ordered chains whole, reduces transitive edges and decomposes forks and merges', () => {
  const starts: Record<string, number> = { p0: 1, a: 10, x: 30, b: 50, c: 90 };
  const dag = reduceSiblingDag(['a', 'x', 'b', 'c', 'p0'], (id) => starts[id] ?? Infinity, [
    ['a', 'b'],
    ['b', 'c'],
    ['a', 'c'],
  ]);
  assert.deepEqual(dag.orderedIds, ['p0', 'a', 'b', 'c', 'x']);
  assert.deepEqual(dag.edges, [
    ['a', 'b'],
    ['b', 'c'],
  ]);

  // Diamond with unequal branch lengths: 0 -> { 1 -> 2, 3 } -> 4, plus standalone 5.
  const diamond = buildFlowUnits(
    6,
    [
      [0, 1],
      [1, 2],
      [0, 3],
      [2, 4],
      [3, 4],
    ],
    (s) => [10, 20, 30, 25, 40, 15][s]!,
  );
  assert.equal(diamond.length, 2);
  assert.equal(diamond[0]!.branched, true);
  assert.deepEqual(diamond[0]!.root, {
    kind: 'series',
    items: [
      { kind: 'slot', slotIndex: 0 },
      {
        kind: 'parallel',
        align: 'start',
        branches: [
          {
            kind: 'series',
            items: [
              { kind: 'slot', slotIndex: 1 },
              { kind: 'slot', slotIndex: 2 },
            ],
          },
          { kind: 'slot', slotIndex: 3 },
        ],
      },
      { kind: 'slot', slotIndex: 4 },
    ],
  });
  assert.deepEqual(diamond[1]!, {
    slots: [5],
    edges: [],
    branched: false,
    root: { kind: 'slot', slotIndex: 5 },
  });

  // Head merge with unequal branches: { 0 -> 1, 2 } -> 3 aligns branches to the right ('end').
  const headMerge = buildFlowUnits(
    4,
    [
      [0, 1],
      [1, 3],
      [2, 3],
    ],
    (s) => [10, 20, 15, 30][s]!,
  );
  assert.equal(headMerge.length, 1);
  assert.deepEqual(headMerge[0]!.root, {
    kind: 'series',
    items: [
      {
        kind: 'parallel',
        align: 'end',
        branches: [
          {
            kind: 'series',
            items: [
              { kind: 'slot', slotIndex: 0 },
              { kind: 'slot', slotIndex: 1 },
            ],
          },
          { kind: 'slot', slotIndex: 2 },
        ],
      },
      { kind: 'slot', slotIndex: 3 },
    ],
  });

  // Per-column skyline packing: when slot 0 (col 1) is tall (242px) and slot 1 (col 2) is
  // compact (94px), slot 2 (`align: 'end'`, col 2) tucks right below slot 1 (`y = 104`)
  // instead of waiting for slot 0's bottom (`y = 252`).
  const mergeLayout = layoutFlowUnit(
    headMerge[0]!,
    (s) =>
      [
        { w: 332, h: 242 },
        { w: 332, h: 94 },
        { w: 332, h: 242 },
        { w: 332, h: 60 },
      ][s]!,
  );
  assert.deepEqual(mergeLayout.positions.get(0), { x: 0, y: 0 });
  assert.deepEqual(mergeLayout.positions.get(1), { x: 360, y: 0 });
  assert.deepEqual(mergeLayout.positions.get(2), { x: 360, y: 104 });
  assert.deepEqual(mergeLayout.positions.get(3), { x: 720, y: 0 });
  assert.equal(mergeLayout.height, 346);

  // In a diamond (`0 -> { 1 -> 2, 3 } -> 4`), if slot 2 (col 2) is tall (300px), slot 3's
  // outgoing wire `3 -> 4` crosses col 2, so slot 3 clears slot 2 instead of cutting through it.
  const diamondLayout = layoutFlowUnit(
    diamond[0]!,
    (s) =>
      [
        { w: 316, h: 80 },
        { w: 316, h: 80 },
        { w: 316, h: 300 },
        { w: 316, h: 80 },
        { w: 316, h: 80 },
      ][s]!,
  );
  assert.ok((diamondLayout.positions.get(3)?.y ?? 0) + 18 > 300);

  // Asymmetric 2 -> 4 bipartite flow (`{0, 1} -> {2, 3, 4, 5}` where `0 -> {2,3,4,5}` and `1 -> 5`):
  // - When left cards are compact, slot 1 relaxes downward to align directly opposite slot 5, and
  //   distinct vertical rails prevent slot 1's wire from visually colliding with slot 0's trunk.
  // - When slot 1 is a tall unfolded card (`600px`), its side exit port slides down to connect
  //   horizontally (`dy === 0`) to slot 5 with staggered entry tips on slot 5.
  const bipartite = buildFlowUnits(
    6,
    [
      [0, 2],
      [0, 3],
      [0, 4],
      [0, 5],
      [1, 5],
    ],
    (s) => s,
  )[0]!;
  const compactLeft = layoutFlowUnit(
    bipartite,
    (s) =>
      [
        { w: 332, h: 112 },
        { w: 332, h: 112 },
        { w: 332, h: 280 },
        { w: 332, h: 480 },
        { w: 332, h: 540 },
        { w: 332, h: 380 },
      ][s]!,
  );
  assert.equal(compactLeft.positions.get(0)?.y, 0);
  assert.equal(
    compactLeft.positions.get(1)?.y,
    compactLeft.positions.get(5)?.y,
    'shorter parallel source relaxes downward to align with its bottom target',
  );
  const compactRoute05 = compactLeft.routes.find((r) => r.u === 0 && r.v === 5)!;
  const compactRoute15 = compactLeft.routes.find((r) => r.u === 1 && r.v === 5)!;
  assert.notEqual(compactRoute05.y2, compactRoute15.y2, 'merged target staggers arrowheads');

  // If slot 1's target is offset so both `0` and `1` need vertical segments, they get distinct xRails.
  const twoJogLeft = layoutFlowUnit(
    bipartite,
    (s) =>
      [
        { w: 332, h: 320 },
        { w: 332, h: 100 },
        { w: 332, h: 90 },
        { w: 332, h: 90 },
        { w: 332, h: 90 },
        { w: 332, h: 90 },
      ][s]!,
  );
  const jog0 = twoJogLeft.routes.find((r) => r.u === 0 && r.v === 5)!;
  const jog1 = twoJogLeft.routes.find((r) => r.u === 1 && r.v === 5)!;
  assert.notEqual(jog0.xRail, jog1.xRail, 'two vertical sources in 2->4 get separate xRail lanes');

  const tallLeft = layoutFlowUnit(
    bipartite,
    (s) =>
      [
        { w: 332, h: 380 },
        { w: 332, h: 1400 },
        { w: 332, h: 280 },
        { w: 332, h: 480 },
        { w: 332, h: 112 },
        { w: 332, h: 112 },
      ][s]!,
  );
  const tallRoute15 = tallLeft.routes.find((r) => r.u === 1 && r.v === 5)!;
  assert.equal(
    tallRoute15.y1,
    tallRoute15.y2,
    'tall source card slides its side port down to connect horizontally to bottom target',
  );

  // Co-flipped horizontal swimlanes (`06-aivillage-event` `{ 1028x186, 1712x520 } -> { 4 tall stacks }`):
  // both single-slot swimlanes left-align at `x = 0` and pack tightly (`y = 0` and `y = 196`)
  // instead of sliding the lower swimlane down and leaving an empty vertical chasm in the middle.
  const swimlaneLeft = layoutFlowUnit(
    bipartite,
    (s) =>
      [
        { w: 1028, h: 186 },
        { w: 1712, h: 520 },
        { w: 332, h: 369 },
        { w: 332, h: 370 },
        { w: 332, h: 432 },
        { w: 332, h: 308 },
      ][s]!,
  );
  assert.deepEqual(swimlaneLeft.positions.get(0), { x: 0, y: 0 });
  assert.deepEqual(
    swimlaneLeft.positions.get(1),
    { x: 0, y: 196 },
    'lower horizontal swimlane packs tightly right below upper swimlane with zero middle void',
  );
});

test('dynamic child orientation widens towering sub-goals while guarding flat strips, runner-ups and vertical-wraps-horizontal', () => {
  const mkNode = (
    key: string,
    childKeys: readonly string[],
    open = childKeys.length > 0,
    edges: readonly [number, number][] = [],
  ): OrientNodeInput => ({
    key,
    hasChildren: childKeys.length > 0,
    open,
    title: '目标节点标题',
    hasResult: true,
    constraintCount: 0,
    slots: open ? childKeys.map((ck) => ({ kind: 'goal' as const, key: ck })) : [],
    units: open ? buildFlowUnits(childKeys.length, edges, (i) => i) : [],
  });

  // 1. Towering outlier sibling (`g18`) next to two compact `d1` siblings flips to horizontal,
  //    while a 6-leaf flat sibling (`flat`) stays vertical.
  const outlierNodes = new Map<string, OrientNodeInput>();
  outlierNodes.set('s1', mkNode('s1', []));
  outlierNodes.set('s2', mkNode('s2', ['s2a', 's2b'], false));
  const flatLeaves = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'];
  for (const fk of flatLeaves) outlierNodes.set(fk, mkNode(fk, []));
  outlierNodes.set('flat', mkNode('flat', flatLeaves, true));

  const subParents = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  for (const pk of subParents) {
    const kids = [`${pk}a`, `${pk}b`, `${pk}c`];
    for (const kk of kids) outlierNodes.set(kk, mkNode(kk, []));
    outlierNodes.set(pk, mkNode(pk, kids, true));
  }
  outlierNodes.set('g18', mkNode('g18', subParents, true));
  outlierNodes.set('root', mkNode('root', ['s1', 's2', 'flat', 'g18'], true));

  const res1 = solveOrientLayout({ roots: ['root'], nodes: outlierNodes });
  assert.equal(res1.rowGoals.has('root'), true, 'top-level root is always horizontal');
  assert.equal(res1.rowGoals.has('g18'), true, 'towering outlier sub-goal flips to horizontal');
  assert.equal(res1.rowGoals.has('flat'), false, '6 flat leaf children stay vertical');
  assert.ok((res1.boxes.get('g18')?.h ?? 9999) < 400, 'flipped g18 height becomes compact');

  // 2. Dominated runner-up: if an un-flippable 10-slot sibling already holds the row at ~1700px,
  //    flipping `g18` yields zero row-height reduction and must be reverted.
  const dominatedNodes = new Map(outlierNodes);
  const tenKids = Array.from({ length: 10 }, (_, i) => `t${i}`);
  for (const tk of tenKids) {
    const grand = [`${tk}a`, `${tk}b`];
    for (const gk of grand) dominatedNodes.set(gk, mkNode(gk, []));
    dominatedNodes.set(tk, mkNode(tk, grand, true));
  }
  dominatedNodes.set('unflippable', mkNode('unflippable', tenKids, true));
  dominatedNodes.set('root', mkNode('root', ['unflippable', 'g18'], true));

  const res2 = solveOrientLayout({ roots: ['root'], nodes: dominatedNodes });
  assert.equal(res2.rowGoals.has('root'), true);
  assert.equal(res2.rowGoals.has('unflippable'), false);
  assert.equal(res2.rowGoals.has('g18'), false, 'dominated runner-up stays vertical');

  // 3. Structural invariant: if a `d1` parent stays vertical (`> MAX_ROW_SLOTS`),
  //    none of its `d2` children may flip to horizontal (no vertical-wraps-horizontal).
  const nestedUnderCol = new Map(dominatedNodes);
  const nineWithTallChild = [...tenKids.slice(0, 9), 'g18'];
  nestedUnderCol.set('colParent', mkNode('colParent', nineWithTallChild, true));
  nestedUnderCol.set('root2', mkNode('root2', ['colParent'], true));
  const res3 = solveOrientLayout({ roots: ['root2'], nodes: nestedUnderCol });
  assert.equal(res3.rowGoals.has('colParent'), false);
  assert.equal(res3.rowGoals.has('g18'), false, 'child inside vertical parent never flips to row');

  // 4. English / Latin trees use wider column metrics and still widen 7-slot skyscrapers cleanly.
  assert.equal(isCjkPredominant(['Rework comparison widget', 'Build Widget 05']), false);
  assert.equal(isCjkPredominant(['重做对比组件', '构建 Widget 05']), true);
  const enNodes = new Map<string, OrientNodeInput>();
  const mkEnNode = (key: string, childKeys: string[], open = false): OrientNodeInput => ({
    key,
    hasChildren: childKeys.length > 0,
    open,
    title: 'Rework comparison widget',
    hasResult: true,
    constraintCount: 0,
    slots: open ? childKeys.map((ck) => ({ kind: 'goal' as const, key: ck })) : [],
    units: open ? buildFlowUnits(childKeys.length, [], (i) => i) : [],
  });
  enNodes.set('e1', mkEnNode('e1', []));
  enNodes.set('e2', mkEnNode('e2', ['e2a', 'e2b'], false));
  const sevenParents = Array.from({ length: 7 }, (_, i) => `ep${i}`);
  for (const pk of sevenParents) {
    const kids = [`${pk}a`, `${pk}b`, `${pk}c`];
    for (const kk of kids) enNodes.set(kk, mkEnNode(kk, []));
    enNodes.set(pk, mkEnNode(pk, kids, true));
  }
  enNodes.set('wideEn', mkEnNode('wideEn', sevenParents, true));
  enNodes.set('enRoot', mkEnNode('enRoot', ['e1', 'e2', 'wideEn'], true));
  const resEn = solveOrientLayout({ roots: ['enRoot'], nodes: enNodes });
  assert.equal(resEn.boxes.get('e1')?.w, 332, 'English d1 column uses wider Latin card metric');
  assert.equal(resEn.rowGoals.has('wideEn'), true, '7-slot English skyscraper flips horizontally');

  // 5a. Parallel branch area/height efficiency guard (`06-aivillage-event` `2 -> 4` shape):
  //     when the 4 downstream targets (`r1..r4`) already hold the unit tall (`~1400px`), widening
  //     `wideEn` next to a narrow peer (`e2`) saves little unit height while bloating bounding-box
  //     area `> 2x` into an L-shaped void, so `wideEn` stays vertical (`col`).
  const parallelEnNodes = new Map(enNodes);
  for (const rk of ['r1', 'r2', 'r3', 'r4']) {
    const rKids = [`${rk}a`, `${rk}b`, `${rk}c`, `${rk}d`];
    for (const kk of rKids) parallelEnNodes.set(kk, mkEnNode(kk, []));
    parallelEnNodes.set(rk, mkEnNode(rk, rKids, true));
  }
  const parKids = ['e2', 'wideEn', 'r1', 'r2', 'r3', 'r4'];
  parallelEnNodes.set('parRoot', {
    key: 'parRoot',
    hasChildren: true,
    open: true,
    title: 'Host SF in-person event',
    hasResult: true,
    constraintCount: 0,
    slots: parKids.map((ck) => ({ kind: 'goal' as const, key: ck })),
    units: buildFlowUnits(
      parKids.length,
      [
        [0, 2],
        [0, 3],
        [0, 4],
        [0, 5],
        [1, 5],
      ],
      (i) => i,
    ),
  });
  const resPar = solveOrientLayout({ roots: ['parRoot'], nodes: parallelEnNodes });
  assert.equal(resPar.rowGoals.has('parRoot'), true);
  assert.equal(
    resPar.rowGoals.has('wideEn'),
    false,
    'inefficient parallel flip in 2->4 stays vertical instead of carving an L-shaped void',
  );

  // 5b. Central bottleneck preservation (`11-hf-lvwerra-dna-widgets` `{ 0 -> 1, 2 } -> 3` shape):
  //     when `wideEn` is the dominant towering hub whose horizontal layout cuts unit height by
  //     `> 60%` without bounding-box area bloat, it MUST flip to `row` instead of being squashed.
  const hubKids = ['e1', 'wideEn', 'e2', 'r1'];
  parallelEnNodes.set('hubRoot', {
    key: 'hubRoot',
    hasChildren: true,
    open: true,
    title: 'Build interactive widgets page',
    hasResult: true,
    constraintCount: 0,
    slots: hubKids.map((ck) => ({ kind: 'goal' as const, key: ck })),
    units: buildFlowUnits(
      hubKids.length,
      [
        [0, 1],
        [1, 3],
        [2, 3],
      ],
      (i) => i,
    ),
  });
  const resHub = solveOrientLayout({ roots: ['hubRoot'], nodes: parallelEnNodes });
  assert.equal(
    resHub.rowGoals.has('wideEn'),
    true,
    'central multi-widget bottleneck flips horizontally instead of being squashed into a tall narrow strip',
  );

  // 5c. Guarded parallel buddy co-flip (`{ trackA, trackB } -> mergeStep`):
  //     when `trackB` (`~680px` tall, 4 open 2-child stages) flips and `trackA` is a slightly
  //     shorter (`~490px` tall, 3 open 2-child stages) structured parallel peer of comparable
  //     horizontal width (`1012px` vs `1348px` <= `1.75x`), `trackA` co-flips into matched
  //     horizontal swimlanes instead of leaving one narrow box above a wide row.
  const swimNodes = new Map<string, OrientNodeInput>();
  const trackAParents = ['ta0', 'ta1', 'ta2'];
  for (const pk of trackAParents) {
    const kids = [`${pk}a`, `${pk}b`];
    for (const kk of kids) swimNodes.set(kk, mkEnNode(kk, []));
    swimNodes.set(pk, mkEnNode(pk, kids, true));
  }
  swimNodes.set('trackA', {
    key: 'trackA',
    hasChildren: true,
    open: true,
    title: 'Build backend service track',
    hasResult: true,
    constraintCount: 0,
    slots: trackAParents.map((ck) => ({ kind: 'goal' as const, key: ck })),
    units: buildFlowUnits(
      3,
      [
        [0, 1],
        [1, 2],
      ],
      (i) => i,
    ),
  });

  const trackBParents = ['tb0', 'tb1', 'tb2', 'tb3'];
  for (const pk of trackBParents) {
    const kids = [`${pk}a`, `${pk}b`];
    for (const kk of kids) swimNodes.set(kk, mkEnNode(kk, []));
    swimNodes.set(pk, mkEnNode(pk, kids, true));
  }
  swimNodes.set('trackB', {
    key: 'trackB',
    hasChildren: true,
    open: true,
    title: 'Build frontend client track',
    hasResult: true,
    constraintCount: 0,
    slots: trackBParents.map((ck) => ({ kind: 'goal' as const, key: ck })),
    units: buildFlowUnits(
      4,
      [
        [0, 1],
        [1, 2],
        [2, 3],
      ],
      (i) => i,
    ),
  });
  swimNodes.set('mergeStep', mkEnNode('mergeStep', []));
  const swimKids = ['trackA', 'trackB', 'mergeStep'];
  swimNodes.set('swimRoot', {
    key: 'swimRoot',
    hasChildren: true,
    open: true,
    title: 'Ship full-stack feature',
    hasResult: true,
    constraintCount: 0,
    slots: swimKids.map((ck) => ({ kind: 'goal' as const, key: ck })),
    units: buildFlowUnits(
      3,
      [
        [0, 2],
        [1, 2],
      ],
      (i) => i,
    ),
  });
  const resSwim = solveOrientLayout({ roots: ['swimRoot'], nodes: swimNodes });
  assert.equal(resSwim.rowGoals.has('trackB'), true, 'taller parallel track flips');
  assert.equal(
    resSwim.rowGoals.has('trackA'),
    true,
    'comparable structured parallel buddy co-flips into matched horizontal swimlanes',
  );

  // 5d. Twin sequential pillars (`twinA -> twinB`): flipping only one saves zero container height,
  //     and neither is an outlier over the peer median, yet the joint energy solver flips BOTH.
  const twinNodes = new Map(swimNodes);
  const twinBCloneParents = ['tc0', 'tc1', 'tc2', 'tc3'];
  for (const pk of twinBCloneParents) {
    const kids = [`${pk}a`, `${pk}b`];
    for (const kk of kids) twinNodes.set(kk, mkEnNode(kk, []));
    twinNodes.set(pk, mkEnNode(pk, kids, true));
  }
  twinNodes.set('twinB2', {
    key: 'twinB2',
    hasChildren: true,
    open: true,
    title: 'Deploy and verify production track',
    hasResult: true,
    constraintCount: 0,
    slots: twinBCloneParents.map((ck) => ({ kind: 'goal' as const, key: ck })),
    units: buildFlowUnits(
      4,
      [
        [0, 1],
        [1, 2],
        [2, 3],
      ],
      (i) => i,
    ),
  });
  twinNodes.set('twinRoot', {
    key: 'twinRoot',
    hasChildren: true,
    open: true,
    title: 'End-to-end delivery',
    hasResult: true,
    constraintCount: 0,
    slots: [
      { kind: 'goal', key: 'trackB' },
      { kind: 'goal', key: 'twinB2' },
    ],
    units: buildFlowUnits(2, [[0, 1]], (i) => i),
  });
  const resTwin = solveOrientLayout({ roots: ['twinRoot'], nodes: twinNodes });
  assert.equal(resTwin.rowGoals.has('trackB'), true, 'first twin pillar flips');
  assert.equal(resTwin.rowGoals.has('twinB2'), true, 'second twin pillar jointly flips');

  // 5e. Comfort-height guard: when keeping all children vertical already sits below `comfortH`
  //     (`<= 480px`), a short 3-step child (`~246px`) stays vertical without gratuitous flattening.
  const compactNodes = new Map<string, OrientNodeInput>();
  for (const lk of ['c0', 'c1', 'c2', 's0', 's1']) compactNodes.set(lk, mkEnNode(lk, []));
  compactNodes.set('shortFlow', {
    key: 'shortFlow',
    hasChildren: true,
    open: true,
    title: 'Publish to shared Space',
    hasResult: true,
    constraintCount: 0,
    slots: ['c0', 'c1', 'c2'].map((ck) => ({ kind: 'goal' as const, key: ck })),
    units: buildFlowUnits(
      3,
      [
        [0, 1],
        [1, 2],
      ],
      (i) => i,
    ),
  });
  compactNodes.set('compactRoot', mkEnNode('compactRoot', ['s0', 'shortFlow', 's1'], true));
  const resCompact = solveOrientLayout({ roots: ['compactRoot'], nodes: compactNodes });
  assert.equal(
    resCompact.rowGoals.has('shortFlow'),
    false,
    'already-comfortable container keeps short 3-leaf flow vertical',
  );
});

test('viewer layout bounds clamp corrupt or oversized detail widths and keep canvas space', () => {
  assert.equal(clampDetailWidth(Number.NaN, 1400), DEFAULT_DETAIL_WIDTH);
  assert.equal(clampDetailWidth(Number.POSITIVE_INFINITY, 1400), DEFAULT_DETAIL_WIDTH);
  assert.equal(clampDetailWidth(120, 1400), MIN_DETAIL_WIDTH);
  // On a 1280px window, 60% (768px) caps a wider drag while leaving 512px for the tree.
  assert.equal(clampDetailWidth(950, 1280), 768);
  // On a 920px window, bodyWidth - 360 (560px) and 60% (552px) cap at 552px.
  assert.equal(clampDetailWidth(800, 920), 552);
  // On an ultrawide 2400px window, MAX_DETAIL_WIDTH (960px) caps prose width.
  assert.equal(clampDetailWidth(1600, 2400), MAX_DETAIL_WIDTH);

  assert.deepEqual(parseViewerLayout(null), {});
  assert.deepEqual(parseViewerLayout('not json'), {});
  assert.deepEqual(parseViewerLayout('[]'), {});
  assert.deepEqual(parseViewerLayout('{"detailWidth":-50,"noDetail":"yes","noTimeline":1}'), {
    detailWidth: MIN_DETAIL_WIDTH,
  });
  assert.deepEqual(parseViewerLayout('{"detailWidth":99999,"noDetail":true,"noTimeline":true}'), {
    detailWidth: MAX_DETAIL_WIDTH,
    noDetail: true,
    noTimeline: true,
  });
});

test('trace helpers parse tool calls, unwrap Codex exec chunks, and detect Markdown safely', () => {
  assert.deepEqual(toolParts('Bash ×3: npm test / npm run lint [1 failed]'), {
    name: 'Bash',
    calls: 3,
    input: 'npm test / npm run lint',
    failed: 1,
  });

  assert.equal(
    looksLikeMarkdown('## Summary\n- **Fixed** `viewer.ts`\n- Updated [doc](/a/b.md)'),
    true,
  );
  assert.equal(looksLikeMarkdown('{"status":"ok","items":["**not markdown**"]}'), false);
  assert.equal(
    looksLikeMarkdown('diff --git a/foo.ts b/foo.ts\n--- a/foo.ts\n+++ b/foo.ts\n@@ -1,3 +1,3 @@'),
    false,
  );

  const reportCall = describeToolCall({
    payload: {
      name: 'AgentReport',
      input: { who: 'explorer', text: '### Result\nFound **3** files.' },
      label: 'Subagent explorer report',
    },
  });
  assert.equal(reportCall.name, 'AgentReport');
  assert.equal(reportCall.badge, 'explorer');
  assert.equal(reportCall.markdown, '### Result\nFound **3** files.');

  const taskCall = describeToolCall({
    payload: {
      name: 'Task',
      input: {
        subagent_type: 'explore',
        description: 'Inspect web UI',
        prompt: 'Check **viewer**.',
      },
    },
  });
  assert.equal(taskCall.isSubagent, true);
  assert.equal(taskCall.badge, 'explore');
  assert.equal(taskCall.markdown, 'Check **viewer**.');

  const codexResult = formatToolResult({
    text: 'Script completed\nWall time 1.2 seconds\nOutput:\n\n{"chunk_id":"03739b","output":"\\n> test\\n✔ ok\\n"}',
    payload: { isError: false },
  });
  assert.equal(codexResult.unwrapped, true);
  assert.equal(codexResult.header, 'Script completed · Wall time 1.2 seconds');
  assert.equal(codexResult.text, '> test\n✔ ok\n');
  assert.equal(codexResult.renderMarkdown, false);

  const truncatedCodex = formatToolResult({
    text: 'Script completed\nWall time 0.5 seconds\nOutput:\n\nWarning: truncated output (original token count: 15539)\nTotal output lines: 1\n\n{"chunk_id":"4b5d36","output":"line 1\\nline 2"}',
  });
  assert.equal(truncatedCodex.unwrapped, true);
  assert.equal(truncatedCodex.text, 'line 1\nline 2');

  const subagentResult = formatToolResult(
    {
      text: '## Findings\n- **Timeline**: moved to bottom strip\n- **Trace**: rendered Markdown',
    },
    true,
  );
  assert.equal(subagentResult.renderMarkdown, true);
  assert.equal(subagentResult.canToggleMarkdown, true);
});

test('non-SP horizontal flow layout routes multi-column wires through clean corridors without overlap or piercing', () => {
  // 1. Minimal 5-node N-subgraph (`0->1->2`, `0->4`, `3->4`, `3->2`):
  //    `3` has `inDeg === 0` and targets `4` (col 1) and `2` (col 2), while `0->4` and `3->2`
  //    cross columns. No card may overlap, and no wire may pierce behind an intermediate card.
  const nGraphUnits = buildFlowUnits(
    5,
    [
      [0, 1],
      [1, 2],
      [0, 4],
      [3, 4],
      [3, 2],
    ],
    (i) => i,
  );
  assert.equal(nGraphUnits.length, 1);
  const nUnit = nGraphUnits[0]!;
  const nLayout = layoutFlowUnit(nUnit, () => ({ w: 320, h: 68, anchorY: 18 }));
  assert.ok(nLayout.width <= 1150, `expected compact 3-column width, got ${nLayout.width}`);

  // 2. Real-world 19-node non-SP DAG with a long parallel branch + multi-column skip edge (`5->6`):
  //    Previously pre-merged `8..18` into a 3,653px column alongside single cards `2` and `3`,
  //    routing `5->6` straight through `2` and `4` and floating `2->4` / `3->4` in mid-air.
  const batch10Edges: [number, number][] = [
    [0, 1],
    [1, 2],
    [1, 3],
    [2, 4],
    [3, 4],
    [4, 6],
    [5, 6],
    [6, 7],
    [1, 8],
    [8, 9],
    [9, 10],
    [10, 11],
    [11, 12],
    [12, 13],
    [13, 14],
    [14, 15],
    [15, 16],
    [16, 17],
    [17, 18],
  ];
  const batch10Units = buildFlowUnits(19, batch10Edges, (i) => i);
  assert.equal(batch10Units.length, 1);
  const b10Layout = layoutFlowUnit(batch10Units[0]!, () => ({ w: 332, h: 68, anchorY: 18 }));
  // Node 4 (`g5`) sits immediately in column 3 (`x < 1200`), not stranded past the 11-step chain!
  assert.ok(
    b10Layout.positions.get(4)!.x < 1200,
    `expected node 4 next to nodes 2 & 3, got x=${b10Layout.positions.get(4)!.x}`,
  );
  // Node 5 (`g6`, `inDeg === 0 -> 6`) is pulled right into node 4's column (`x === pos(4).x`)
  // instead of sitting stranded in column 0 (`x === 0`) 4,000px away!
  assert.equal(
    b10Layout.positions.get(5)!.x,
    b10Layout.positions.get(4)!.x,
    'inDeg=0 source 5 is pulled into the column immediately preceding target 6',
  );
  // Aligned peer `2 -> 4` enters straight (`dy === 0`) without a micro-jog.
  const r2to4 = b10Layout.routes.find((r) => r.u === 2 && r.v === 4)!;
  assert.equal(r2to4.y1, r2to4.y2, 'aligned peer 2->4 enters straight without a micro-jog');

  // 3. Seeded property fuzz across 300 random DAGs (mixed narrow/wide and short/tall cards):
  //    Verify zero card overlaps, zero wire-card piercings, and zero non-shared colinear overlaps.
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let trial = 0; trial < 300; trial++) {
    const n = 4 + Math.floor(rand() * 12);
    const edges: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (rand() < 0.28) edges.push([i, j]);
      }
    }
    const sizes = Array.from({ length: n }, () => ({
      w: rand() < 0.15 ? 680 : 320,
      h: [56, 68, 96, 180, 320][Math.floor(rand() * 5)]!,
      anchorY: 18,
    }));
    for (const u of buildFlowUnits(n, edges, (i) => i)) {
      if (!u.branched) continue;
      const lay = layoutFlowUnit(u, (s) => sizes[s]!);

      for (let i = 0; i < u.slots.length; i++) {
        for (let j = i + 1; j < u.slots.length; j++) {
          const a = u.slots[i]!;
          const b = u.slots[j]!;
          const pa = lay.positions.get(a)!;
          const pb = lay.positions.get(b)!;
          const sa = sizes[a]!;
          const sb = sizes[b]!;
          const ox = Math.min(pa.x + sa.w, pb.x + sb.w) - Math.max(pa.x, pb.x);
          const oy = Math.min(pa.y + sa.h, pb.y + sb.h) - Math.max(pa.y, pb.y);
          assert.ok(ox <= 0 || oy <= 0, `trial ${trial}: cards ${a} and ${b} overlap`);
        }
      }

      const hSegs: { u: number; v: number; x1: number; x2: number; y: number }[] = [];
      const vSegs: { u: number; v: number; x: number; y1: number; y2: number }[] = [];
      for (const r of lay.routes) {
        for (let k = 0; k < r.points.length - 1; k++) {
          const [x1, y1] = r.points[k]!;
          const [x2, y2] = r.points[k + 1]!;
          if (Math.abs(y1 - y2) < 0.5 && Math.abs(x2 - x1) > 0.5) {
            hSegs.push({ u: r.u, v: r.v, x1: Math.min(x1, x2), x2: Math.max(x1, x2), y: y1 });
          } else if (Math.abs(x1 - x2) < 0.5 && Math.abs(y2 - y1) > 0.5) {
            vSegs.push({ u: r.u, v: r.v, x: x1, y1: Math.min(y1, y2), y2: Math.max(y1, y2) });
          }
        }
      }

      for (const h of hSegs) {
        for (const s of u.slots) {
          if (s === h.u || s === h.v) continue;
          const p = lay.positions.get(s)!;
          const sz = sizes[s]!;
          const pierces =
            h.x2 > p.x + 1 && h.x1 < p.x + sz.w - 1 && h.y >= p.y && h.y <= p.y + sz.h;
          assert.equal(pierces, false, `trial ${trial}: edge ${h.u}->${h.v} pierces card ${s}`);
        }
      }
      for (const v of vSegs) {
        for (const s of u.slots) {
          if (s === v.u || s === v.v) continue;
          const p = lay.positions.get(s)!;
          const sz = sizes[s]!;
          const pierces =
            v.x > p.x + 1 && v.x < p.x + sz.w - 1 && v.y2 > p.y + 1 && v.y1 < p.y + sz.h - 1;
          assert.equal(pierces, false, `trial ${trial}: vertical ${v.u}->${v.v} pierces card ${s}`);
        }
      }
      for (let i = 0; i < hSegs.length; i++) {
        for (let j = i + 1; j < hSegs.length; j++) {
          const a = hSegs[i]!;
          const b = hSegs[j]!;
          if (a.u === b.u || (a.v === b.v && Math.abs(a.y - b.y) < 0.5)) continue;
          const overlap =
            Math.abs(a.y - b.y) < 2 && Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > 1;
          assert.equal(
            overlap,
            false,
            `trial ${trial}: horizontal wires ${a.u}->${a.v} and ${b.u}->${b.v} overlap on y=${a.y}`,
          );
        }
      }
      for (let i = 0; i < vSegs.length; i++) {
        for (let j = i + 1; j < vSegs.length; j++) {
          const a = vSegs[i]!;
          const b = vSegs[j]!;
          if (a.u === b.u || a.v === b.v) continue;
          const overlap =
            Math.abs(a.x - b.x) < 2 && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 1;
          assert.equal(
            overlap,
            false,
            `trial ${trial}: vertical rails ${a.u}->${a.v} and ${b.u}->${b.v} overlap on x=${a.x}`,
          );
        }
      }
    }
  }
});
