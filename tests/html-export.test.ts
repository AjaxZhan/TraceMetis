import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { fileURLToPath } from 'node:url';
import type { Action, Goal, GoalSnapshot, SessionView } from '@tracemetis/core';
import { PluginRegistry } from '@tracemetis/runtime';
import { LocalArtifactStore } from '@tracemetis/local-store';
import plugin, {
  buildPage,
  defaultPresentation,
  parsePresentation,
  renderGoalHtml,
} from '@tracemetis/html-export';
import { runCli } from 'tracemetis';

function fixture(): SessionView {
  const actions: Action[] = Array.from({ length: 10 }, (_, i) => ({
    id: `a${i + 1}`,
    eventIds: [`a${i + 1}`],
    kind: i ? 'tool' : 'user',
    sessionId: 's',
    agentId: 'main',
    description: `动作 ${i + 1}`,
  }));
  const evidence = [{ source: { uri: 'trace.jsonl', locator: 'bytes:0-20' }, eventId: 'a2' }];
  const reason = { text: '记录中的工作', basis: 'observed' as const, evidence };
  const goal = (id: string, parentId: string | null): Goal => ({
    id,
    parentId,
    kind: 'goal',
    track: 'main',
    title: id,
    status: 'achieved',
    evidence,
    versions: [],
    requirements: [],
    incidents: [],
    skippedSteps: [],
    outcome: reason,
  });
  const targets = [null, 'prepare', 'one', 'one', 'two', 'two', 'work', 'finish', 'side', 'quota'];
  const snapshot: GoalSnapshot = {
    schemaVersion: '0.1',
    runId: 'r',
    sessionId: 's',
    revision: 1,
    goals: [
      {
        ...goal('root', null),
        versions: [
          { version: 0, description: '用户任务', requirements: [], evidence },
          {
            version: 1,
            description: '确认后的任务',
            producedBy: 'prepare',
            requirements: [reason],
            evidence,
          },
        ],
      },
      goal('prepare', 'root'),
      goal('work', 'root'),
      goal('one', 'work'),
      {
        ...goal('two', 'work'),
        kind: 'attempt',
        status: 'failed',
        incidents: [{ actionId: 'a5', description: reason }],
      },
      goal('finish', 'root'),
      { ...goal('side', null), track: 'side' },
    ],
    constraints: [{ id: 'quota', goalId: 'root', description: '额度', status: 'held', evidence }],
    assignments: actions.map((a, i) => ({
      actionId: a.id,
      target: targets[i]
        ? { kind: targets[i] === 'quota' ? 'constraint' : 'goal', id: targets[i]! }
        : null,
      rationale: reason,
    })),
    relations: [{ kind: 'depends-on', from: 'work', to: 'finish', rationale: reason }],
    uncertainties: [],
  };
  return {
    sessionId: 's',
    snapshot,
    actions,
    events: [
      {
        schemaVersion: '0.1',
        id: 'a2',
        sessionId: 's',
        agentId: 'main',
        kind: 'tool-call',
        source: evidence[0]!.source,
        text: '原始工具记录',
      },
    ],
    presentation: defaultPresentation(snapshot),
  };
}

test('HTML projection keeps identity, separate constraints and direct/subtree attribution, with ordered siblings and rule-based expansion', () => {
  const s = fixture(),
    before = JSON.stringify(s);
  const page = buildPage({ sessions: [s] }).sessions[0]!;
  const byId = new Map(page.nodes.map((n) => [n.id, n]));
  assert.deepEqual(page.roots, ['root']);
  assert.deepEqual(page.side, ['side']);
  assert.deepEqual(page.constraints, ['quota']);
  assert.deepEqual(byId.get('root')!.children, ['prepare', 'finish', 'work']);
  assert.deepEqual(byId.get('root')!.all, [2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(byId.get('work')!.direct, [7]);
  assert.deepEqual(byId.get('work')!.all, [3, 4, 5, 6, 7]);
  assert.equal(byId.get('work')!.spread, true);
  assert.equal(byId.get('prepare')!.expanded, false);
  assert.equal(page.actions[0]!.assignment.target, null);
  const strict = buildPage({ sessions: [s] }, { expandThreshold: 1 }).sessions[0]!;
  assert.equal(
    strict.nodes.find((n) => n.id === 'work')!.expanded,
    true,
    'failure/incident opens ancestors even without a majority',
  );
  assert.equal(strict.nodes.find((n) => n.id === 'work')!.spread, false);
  assert.equal(JSON.stringify(s), before);
});

test('HTML export rejects inconsistent views and malformed presentation before producing output', async () => {
  const s = fixture();
  for (const changed of [
    { ...s, sessionId: 'other' },
    { ...s, presentation: { ...s.presentation, snapshotRevision: 2 } },
    { ...s, snapshot: { ...s.snapshot, assignments: [] } },
    {
      ...s,
      snapshot: {
        ...s.snapshot,
        goals: s.snapshot.goals.map((g) => (g.id === 'root' ? { ...g, parentId: 'work' } : g)),
      },
    },
    { ...s, events: s.events.map((e) => ({ ...e, sessionId: 'other' })) },
  ])
    await assert.rejects(renderGoalHtml({ sessions: [changed] }));
  assert.throws(() => buildPage({ sessions: [s, s] }), /duplicate session/);
  assert.throws(
    () =>
      parsePresentation(
        {
          ...s.presentation,
          nodes: [{ ...s.presentation.nodes[0], target: { kind: 'constraint', id: 'root' } }],
        },
        s.snapshot,
      ),
    /target/,
  );
  assert.throws(
    () =>
      parsePresentation(
        { ...s.presentation, nodes: [{ ...s.presentation.nodes[0], versions: [] }] },
        s.snapshot,
      ),
    /versions/,
  );
  for (const input of [
    { expandThreshold: -1 },
    { expandThreshold: NaN },
    { title: 1 },
    { unknown: true },
  ])
    assert.throws(() => plugin.parseConfig(input));
});

test('multiple sessions retain distinct identities and exports are deterministic', async () => {
  const first = fixture();
  const replacements = new Map([
    ['s', 's2'],
    ...first.actions.map((a) => [a.id, 's2/' + a.id] as const),
    ...[...first.snapshot.goals, ...first.snapshot.constraints].map(
      (n) => [n.id, 's2/' + n.id] as const,
    ),
  ]);
  const second = JSON.parse(
    JSON.stringify(first, (key, value: unknown) =>
      key !== 'track' && typeof value === 'string' ? (replacements.get(value) ?? value) : value,
    ),
  ) as SessionView;
  const input = { sessions: [first, second] };
  const page = buildPage(input);
  assert.deepEqual(
    page.sessions.map((s) => s.id),
    ['s', 's2'],
  );
  assert.equal(page.sessions[1]!.actions[1]!.assignment.target?.id, 's2/prepare');
  assert.equal(await renderGoalHtml(input), await renderGoalHtml(input));
  assert.throws(
    () =>
      buildPage({
        sessions: [first, { ...second, snapshot: { ...second.snapshot, runId: 'other' } }],
      }),
    /Inconsistent/,
  );
});

test('HTML embeds inert log text, all presentation block types and executable offline code', async () => {
  const s = fixture(),
    hostile = '</ScRiPt><img src=x onerror="alert(1)">\u2028';
  const c = { text: hostile, basis: 'reported' as const, evidence: s.snapshot.goals[0]!.evidence };
  const p = {
    ...s.presentation,
    nodes: s.presentation.nodes.map((n, i) =>
      i
        ? n
        : {
            ...n,
            title: hostile,
            sections: [
              {
                heading: '详情',
                blocks: [
                  { kind: 'text' as const, claim: c },
                  { kind: 'list' as const, ordered: true, items: [c] },
                  { kind: 'fields' as const, fields: [{ label: '内容', value: c }] },
                  {
                    kind: 'table' as const,
                    columns: ['列'],
                    rows: [[hostile]],
                    evidence: c.evidence,
                  },
                  { kind: 'quote' as const, evidence: c.evidence[0]!, translation: hostile },
                ],
              },
            ],
          },
    ),
  };
  const html = await renderGoalHtml({ sessions: [{ ...s, presentation: p }] }, { title: hostile });
  assert.ok(!html.includes(hostile));
  assert.ok(!html.includes('<img src=x'));
  assert.match(html, /Content-Security-Policy/);
  const data = JSON.parse(
    /<script id="goal-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)![1]!,
  );
  assert.equal(data.title, hostile);
  assert.equal(data.sessions[0].nodes[0].presentation.sections[0].blocks.length, 5);
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
  assert.doesNotThrow(() => new Script(script));
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=/);
});

test('exporter uses the registered capability and injected store, honors cancellation and disposal', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'html-export-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new LocalArtifactStore(directory),
    controller = new AbortController();
  t.after(() => store.close());
  const context = {
    runId: 'r',
    signal: controller.signal,
    budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
  };
  const instance = await plugin.create(
    plugin.parseConfig({ title: '验证' }),
    { store },
    { signal: controller.signal, logger: { debug() {}, info() {}, warn() {}, error() {} } },
  );
  const registry = new PluginRegistry('exporter');
  const unregister = registry.register(plugin.manifest, instance.service);
  const exporter = registry.resolve(plugin.manifest.id);
  const input = { sessions: [fixture()] };
  const [ref] = await exporter.export(input, context);
  assert.equal(ref!.mediaType, 'text/html');
  assert.match(new TextDecoder().decode(await store.read(ref!, context)), /验证/);
  await assert.rejects(exporter.export(input, { ...context, runId: 'wrong' }), /run ID/);
  const aborted = AbortSignal.abort();
  await assert.rejects(exporter.export(input, { ...context, signal: aborted }));
  await instance.dispose();
  await instance.dispose();
  await assert.rejects(exporter.export(input, context));
  unregister();
});

test('CLI exports G5-C without analysis, and failed validation preserves an existing HTML file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'html-cli-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = new URL('../examples/g5c/anyagent/', import.meta.url);
  const goals = fileURLToPath(new URL('session.goals.json', root)),
    actions = fileURLToPath(new URL('session.actions.jsonl', root));
  const out = join(directory, 'report.html');
  let stdout = '',
    stderr = '';
  const output = {
    stdout(s: string) {
      stdout += s;
    },
    stderr(s: string) {
      stderr += s;
    },
  };
  assert.equal(
    await runCli(['export-html', goals, '--actions', actions, '--out', out], 'test', output),
    0,
    stderr,
  );
  assert.equal(JSON.parse(stdout).goals, 32);
  assert.equal(JSON.parse(stdout).actions, 128);
  const html = await readFile(out, 'utf8');
  assert.ok(html.includes('goal-data'));
  const broken = join(directory, 'bad.json');
  await writeFile(
    broken,
    JSON.stringify({ ...JSON.parse(await readFile(goals, 'utf8')), assignments: [] }),
  );
  assert.equal(
    await runCli(['export-html', broken, '--actions', actions, '--out', out], 'test', output),
    1,
  );
  assert.equal(await readFile(out, 'utf8'), html);
  assert.equal(
    await runCli(['export-html', goals, '--actions', actions, '--out', goals], 'test', output),
    1,
  );
});
