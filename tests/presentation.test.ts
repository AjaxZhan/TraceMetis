import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type {
  Action,
  GoalSnapshot,
  ModelProvider,
  ModelRequest,
  SessionStageContext,
  StageProgress,
} from '@tracemetis/core';
import {
  displayPlugin,
  detailsPlugin,
  generateDisplay,
  generateDetails,
  parseConfig,
  presentationFromNames,
  type Inputs,
  type DisplayStage,
} from '@tracemetis/presentation';
import { PluginRegistry, parsePresentation } from '@tracemetis/runtime';
import { renderExport } from '@tracemetis/web';
import { runCli } from 'tracemetis';

function fixture() {
  const actions: Action[] = [
    {
      id: 'a',
      eventIds: ['e'],
      kind: 'tool',
      sessionId: 's',
      agentId: 'main',
      description: '阅读材料，写出方案',
    },
  ];
  const evidence = [{ source: { uri: 'trace', locator: 'line:1' }, eventId: 'e' }];
  const snapshot: GoalSnapshot = {
    schemaVersion: '0.1',
    runId: 'r',
    sessionId: 's',
    revision: 1,
    goals: [
      {
        id: 'g',
        parentId: null,
        kind: 'goal',
        track: 'main',
        title: '编写方案',
        status: 'achieved',
        evidence,
        versions: [],
        requirements: [],
        incidents: [],
        skippedSteps: [],
      },
    ],
    constraints: [],
    assignments: [
      {
        actionId: 'a',
        target: { kind: 'goal', id: 'g' },
        rationale: { text: '属于目标', basis: 'observed', evidence },
      },
    ],
    relations: [],
    uncertainties: [],
  };
  const inputs: Inputs = {
    'analysis.snapshot': snapshot,
    'trace.actions': actions,
    'trace.events': [],
    'presentation.materials': {},
  };
  const context: SessionStageContext = {
    runId: 'r',
    sessionId: 's',
    revision: 1,
    locale: 'zh-CN',
    signal: new AbortController().signal,
    budget: {
      maxModelCalls: 20,
      maxInputTokens: 10000,
      maxOutputTokens: 10000,
      maxRepairRounds: 1,
    },
  };
  return { inputs, context };
}
const claim = { text: '方案已写成', basis: 'reported', refs: ['a1'] };
const display = { nodes: [{ id: 'n1', title: '写方案', result: claim, versions: [] }] };
const qs = { questions: [{ id: 'q1', heading: '方案内容', question: '写了什么？' }] };
const card = {
  summary: { ...claim, id: 'summary', label: '结论' },
  sections: [
    {
      id: 'q1',
      heading: '方案内容',
      facts: [
        { ...claim, id: 'f1', label: '产物' },
        { ...claim, text: '含研究要求', id: 'f2', label: '要求' },
      ],
    },
  ],
};
const plan = { lead: 'summary', sections: [{ id: 'q1', layout: 'table', facts: ['f2', 'f1'] }] };
function fake(replies: unknown[]) {
  const calls: { id: number; request: ModelRequest }[] = [],
    closed: number[] = [];
  let count = 0;
  const provider: ModelProvider = {
    generate: async () => {
      throw new Error('Must use conversations');
    },
    async openConversation() {
      const id = ++count;
      return {
        async generate(request) {
          calls.push({ id, request });
          const value = replies.shift();
          if (value instanceof Error) throw value;
          if (!value) throw new Error('No scripted reply');
          return {
            model: 'test',
            content: JSON.stringify(value),
            inputTokens: 1,
            outputTokens: 1,
            conversationId: String(id),
          };
        },
        async close() {
          closed.push(id);
        },
      };
    },
  };
  return { provider, calls, closed };
}
test('stage plugins use isolated three-turn conversations, preserve every fact and export complete cards', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([display, qs, card, plan]),
    config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const registry = new PluginRegistry('stage');
  const instance = await displayPlugin.create(
    config,
    { model: model.provider },
    { signal: context.signal, logger: { info() {}, debug() {}, error() {}, warn() {} } },
  );
  registry.register(displayPlugin.manifest, instance.service);
  assert.equal(detailsPlugin.manifest.dependencies.model, 'model');
  const base = await (registry.resolve(displayPlugin.manifest.id) as DisplayStage).run(
    { inputs },
    context,
  );
  const progress: StageProgress[] = [];
  const p = await generateDetails(
    { ...config, directory: join(dir, 'nodes') },
    model.provider,
    { ...inputs, 'presentation.display': base },
    { ...context, onProgress: (step) => progress.push(step) },
  );
  const total = base.nodes.length;
  assert.deepEqual(progress[0], { done: 0, total, failed: 0 });
  assert.deepEqual(progress.at(-1), { done: total, total, failed: 0 });
  assert.equal(progress.length, total + 1, 'one report before the cards and one per card');
  assert.deepEqual(
    model.calls.map((c) => c.id),
    [1, 2, 2, 2],
  );
  assert.deepEqual(model.closed, [1, 2]);
  assert.equal(model.calls[3]!.request.messages.length, 6);
  assert.deepEqual(p.nodes[0]!.sections[1]!.blocks[0], {
    kind: 'table',
    columns: ['项目', '说明', '依据性质'],
    rows: [
      ['要求', '含研究要求', 'Agent 自述'],
      ['产物', '方案已写成', 'Agent 自述'],
    ],
    evidence: [{ source: { uri: 'trace', locator: 'line:1' }, eventId: 'e' }],
  });
  parsePresentation(p, inputs['analysis.snapshot']);
  const html = await renderExport({
    sessions: [
      {
        sessionId: 's',
        snapshot: inputs['analysis.snapshot'],
        actions: inputs['trace.actions'],
        events: [],
        presentation: p,
      },
    ],
  });
  assert.ok(html.includes('方案内容'));
  assert.ok(html.includes('写方案'));
  // Accepted results are revalidated and reused without opening another agent.
  assert.deepEqual(
    await generateDetails(
      { ...config, directory: join(dir, 'nodes') },
      model.provider,
      { ...inputs, 'presentation.display': base },
      context,
    ),
    p,
  );
  assert.equal(model.calls.length, 4);
  await instance.dispose();
  const changed = {
    ...inputs,
    'presentation.display': { ...base, nodes: base.nodes.map((n) => ({ ...n, title: '新标题' })) },
  };
  await assert.rejects(
    generateDetails({ ...config, directory: join(dir, 'nodes') }, model.provider, changed, context),
    /failed/,
  );
});
test('only the nodes asked for get detail cards; the others keep their display text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture();
  const snapshot = inputs['analysis.snapshot'];
  const second = {
    ...snapshot.goals[0]!,
    id: 's/k',
    title: '核对方案',
    evidence: [{ source: { uri: 'trace', locator: 'line:2' }, eventId: 'f' }],
  };
  const data: Inputs = {
    ...inputs,
    'analysis.snapshot': {
      ...snapshot,
      goals: [...snapshot.goals, second],
      assignments: [
        ...snapshot.assignments,
        {
          actionId: 'b',
          target: { kind: 'goal', id: 's/k' },
          rationale: { text: '属于目标', basis: 'observed', evidence: second.evidence },
        },
      ],
    },
    'trace.actions': [
      ...inputs['trace.actions'],
      { ...inputs['trace.actions'][0]!, id: 'b', eventIds: ['f'], description: '核对方案' },
    ],
  };
  const base = presentationFromNames(
    data['analysis.snapshot'],
    { goals: { g: { short: '写方案' }, k: { short: '核对' } }, constraints: {} },
    'zh-CN',
  );
  const options = { ...parseConfig({ model: 'test', directory: dir }), directory: join(dir, 'n') };
  const none = fake([]);
  const empty = await generateDetails(
    { ...options, targets: [] },
    none.provider,
    { ...data, 'presentation.display': base },
    context,
  );
  assert.deepEqual(empty, base);
  assert.equal(none.calls.length, 0);

  const ref = (c: typeof claim) => ({ ...c, refs: ['a2'] });
  const model = fake([
    qs,
    {
      summary: { ...ref(claim), id: 'summary', label: '结论' },
      sections: [{ ...card.sections[0]!, facts: card.sections[0]!.facts.map(ref) }],
    },
    plan,
  ]);
  const progress: StageProgress[] = [];
  // A node is named with or without the session prefix.
  const p = await generateDetails(
    { ...options, targets: ['k'] },
    model.provider,
    { ...data, 'presentation.display': base },
    { ...context, onProgress: (step) => progress.push(step) },
  );
  assert.equal(model.calls.length, 3);
  assert.deepEqual(progress.at(-1), { done: 1, total: 1, failed: 0 });
  assert.deepEqual(
    p.nodes.map((n) => [n.target.id, n.sections.length > 0]),
    [
      ['g', false],
      ['s/k', true],
    ],
  );
  assert.deepEqual(p.nodes[0], base.nodes[0]);
  parsePresentation(p, data['analysis.snapshot']);
  assert.throws(() => parseConfig({ directory: dir, targets: [''] }), /targets/);
});
test('invalid display and lossy third-round layout receive bounded repairs in the same conversation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([
      { nodes: [] },
      display,
      qs,
      card,
      { lead: 'summary', sections: [{ id: 'q1', layout: 'table', facts: ['f1'] }] },
      plan,
    ]);
  const config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const base = await generateDisplay(config, model.provider, inputs, context);
  await generateDetails(
    { ...config, directory: join(dir, 'nodes') },
    model.provider,
    { ...inputs, 'presentation.display': base },
    context,
  );
  assert.deepEqual(
    model.calls.map((c) => c.id),
    [1, 1, 2, 2, 2, 2],
  );
  assert.equal(
    JSON.parse(await readFile(join(dir, 'nodes/n1/attempt-001/03-restructure.check.json'), 'utf8'))
      .passed,
    false,
  );
});
test('interrupted nodes preserve the attempt and restart all three turns in a new conversation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([display, qs, new Error('temporary failure'), qs, card, plan]);
  const config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const base = await generateDisplay(config, model.provider, inputs, context);
  const detail = { ...config, directory: join(dir, 'nodes') },
    data = { ...inputs, 'presentation.display': base };
  await assert.rejects(generateDetails(detail, model.provider, data, context), /failed/);
  await generateDetails({ ...detail, retryOutputTokens: 16000 }, model.provider, data, context);
  assert.deepEqual(
    model.calls.map((c) => c.id),
    [1, 2, 2, 3, 3, 3],
  );
  assert.equal(model.calls[2]!.request.maxOutputTokens, 8000);
  assert.equal(model.calls[3]!.request.maxOutputTokens, context.budget.maxOutputTokens);
  assert.deepEqual((await readdir(join(dir, 'nodes/n1'))).sort(), [
    'accepted.json',
    'attempt-001',
    'attempt-002',
  ]);
});
test('node contexts exclude reasoning and explicitly mark truncated observations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([display, qs, card, plan]);
  const data: Inputs = {
    ...inputs,
    'trace.events': [
      {
        schemaVersion: '0.1',
        id: 'e',
        kind: 'tool-result',
        sessionId: 's',
        agentId: 'main',
        source: { uri: 'trace', locator: '1' },
        text: 'x'.repeat(5000),
      },
      {
        schemaVersion: '0.1',
        id: 'reasoning',
        kind: 'reasoning',
        sessionId: 's',
        agentId: 'main',
        source: { uri: 'trace', locator: '2' },
        text: 'PRIVATE_REASONING_SENTINEL',
      },
    ],
    'trace.actions': inputs['trace.actions'].map((a) => ({ ...a, eventIds: ['e', 'reasoning'] })),
  };
  const config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const base = await generateDisplay(config, model.provider, data, context);
  await generateDetails(
    { ...config, directory: join(dir, 'nodes') },
    model.provider,
    { ...data, 'presentation.display': base },
    context,
  );
  const prompt = model.calls[1]!.request.messages.at(-1)!.content;
  assert.ok(!prompt.includes('PRIVATE_REASONING_SENTINEL'));
  assert.ok(prompt.includes('"truncated":true'));
  assert.ok(!prompt.includes('x'.repeat(4001)));
});
test('unsupported providers, exhausted budgets and CLI input/output collisions fail before model calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    config = parseConfig({ model: 'test', directory: dir }),
    model = fake([]);
  await assert.rejects(
    generateDisplay(config, { generate: model.provider.generate }, inputs, context),
    /isolated conversations/,
  );
  await assert.rejects(
    generateDisplay(config, model.provider, inputs, {
      ...context,
      budget: { ...context.budget, maxModelCalls: 0 },
    }),
    /budget/,
  );
  assert.equal(model.calls.length, 0);
  let error = '';
  const code = await runCli(
    [
      'generate-presentation',
      'same.json',
      '--actions',
      'a.jsonl',
      '--out',
      'same.json',
      '--html',
      'out.html',
      '--run_dir',
      dir,
      '--model',
      'x',
    ],
    'test',
    {
      stdout() {},
      stderr: (s) => {
        error += s;
      },
    },
  );
  assert.equal(code, 1);
  assert.match(error, /overwrite/);
});
