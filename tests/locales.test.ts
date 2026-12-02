import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  GoalTree,
  actionLine,
  actionRows,
  buildConsolidationPack,
  checkNames,
  namingTodo,
  namingTree,
  renderRootsView,
  type Action,
  type SessionStageContext,
  type WorkingLabels,
} from '@tracemetis/core';
import { batchView, swapSections } from '../packages/core/dist/incremental-goals.js';
import { checkLabels, validateLabels } from '../packages/core/dist/goal-ops.js';
import { presentationFromNames } from '@tracemetis/presentation';
import { makePack } from '../plugins/presentation/dist/pack.js';
import { claudeCodeSource, codexSource, documentFacts, outlineOf } from '@tracemetis/trajectory';
import { execCall } from '../plugins/trajectory/dist/documents.js';
import { goalReport, incrementalReport } from '../packages/cli/dist/goal-report.js';
import { goalStandards, readStandards, standardFiles } from '../packages/cli/dist/standards.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const HAN = /\p{Script=Han}/u;
/** Keys whose English text names a language in its own script, as 中文 does. */
const LANGUAGE_NAME = /\.lang\.(en|zh)$/u;

test('every src/locales.gen.ts matches its locales/ directory', () => {
  execFileSync(process.execPath, [join(root, 'tooling', 'locales.mjs'), '--check'], {
    stdio: 'pipe',
  });
});

test('locale Markdown has no trailing whitespace an editor would strip', () => {
  const bad = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((p) => /(^|\/)locales\/.*\.md$/u.test(p) && !/node_modules|dist\//u.test(p))
    .filter((p) => /[ \t]$/mu.test(readFileSync(join(root, p), 'utf8')));
  assert.deepEqual(bad, []);
});

test('every workspace catalog covers all en keys in zh with matching placeholders and no unintended Han', () => {
  for (const pkg of [
    'packages/core',
    'packages/cli',
    'plugins/presentation',
    'plugins/trajectory',
    'plugins/web',
  ]) {
    const src = readFileSync(join(root, pkg, 'src/locales.gen.ts'), 'utf8');
    const enBlock = src.split('const en = {')[1]!.split('\n};')[0]!;
    const zhBlock = src.split('  zh: {')[1]!.split('\n  },')[0]!;
    const parse = (b: string) =>
      Object.fromEntries(
        [...b.matchAll(/^\s+"([^"]+)":\s*("(?:\\.|[^"\\])*")/gm)].map((m) => [
          m[1]!,
          JSON.parse(m[2]!) as string,
        ]),
      );
    const en = parse(enBlock),
      zh = parse(zhBlock);
    for (const [k, v] of Object.entries(en)) {
      assert.ok(Object.hasOwn(zh, k), `${pkg}: missing zh key ${k}`);
      if (k !== 'language-rule' && !LANGUAGE_NAME.test(k)) {
        assert.ok(!HAN.test(v), `${pkg}: unexpected Han characters in en[${k}]`);
      }
      if (k !== 'names.limits' && k !== 'stages.displayLimits' && k !== 'language-rule') {
        const ph = (s: string) =>
          [...new Set([...s.matchAll(/\{(\w+)\}/gu)].map((x) => x[1]!))].sort();
        assert.deepEqual(ph(v), ph(zh[k]!), `${pkg}: placeholder mismatch on ${k}`);
      }
    }
  }
});

test('bundled English standards cover all 5 files, swap OPS sections cleanly, and contain no Han characters', async () => {
  const en = await readStandards(undefined, 'en');
  for (const name of standardFiles) {
    assert.ok(en[name] && en[name].length > 200, `missing or empty en/${name}`);
    assert.ok(!HAN.test(en[name]), `unexpected Han characters in en/${name}`);
  }
  const swapped = swapSections(en['incremental/INCREMENTAL.md']!, en['incremental/OPS.md']!);
  assert.ok(swapped.includes('Output **only a single ```` ```ops ```` code block**'));
  const headings = swapped.split('\n').filter((l) => l.startsWith('## '));
  assert.equal(
    new Set(headings).size,
    headings.length,
    'OPS sections replace INCREMENTAL sections without duplicating headings',
  );

  const built = goalStandards(en, { 'SPEC.md': '# Spec' }, 'en');
  assert.ok(!HAN.test(built.system), 'English labelingSystem prompt has no Han characters');
  for (const rel of [
    'locales/en/incremental/turn-system.md',
    'locales/en/roots/roots-system.md',
    'locales/en/reorg/reorg-system.md',
  ]) {
    const promptText = readFileSync(join(root, 'packages/core', rel), 'utf8');
    assert.doesNotMatch(
      promptText,
      /\b(git|commit|push|plugin|repo|repository|Space|widget|preview)\b/iu,
      `${rel} must remain domain-agnostic`,
    );
  }
});

test('standards come from the language directory, else en, else a flat directory', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'standards-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  for (const name of standardFiles) put(join('en', name), 'en ' + name);
  put(join('zh', 'GOAL_DEFINITION.md'), 'zh definition');
  const zh = await readStandards(dir, 'zh');
  assert.equal(zh['GOAL_DEFINITION.md'], 'zh definition');
  assert.equal(zh['incremental/OPS.md'], 'en incremental/OPS.md');
  assert.equal((await readStandards(dir))['GOAL_DEFINITION.md'], 'en GOAL_DEFINITION.md');

  const flat = join(dir, 'flat');
  for (const name of standardFiles) put(join('flat', name), 'flat ' + name);
  assert.equal(
    (await readStandards(flat, 'en'))['incremental/NAMES.md'],
    'flat incremental/NAMES.md',
  );
});

test('core views, checks, trajectory facts, presentation packs, and reports emit pure English when language is en', async (t) => {
  const actions: Action[] = [
    {
      id: 'a1',
      eventIds: ['e1'],
      kind: 'user',
      sessionId: 's',
      agentId: 'main',
      description: 'Build exporter',
    },
    {
      id: 'a2',
      eventIds: ['e2'],
      kind: 'assistant',
      sessionId: 's',
      agentId: 'main',
      description: 'I will write src/out.ts.',
    },
    {
      id: 'a3',
      eventIds: ['e3'],
      kind: 'tool',
      sessionId: 's',
      agentId: 'main',
      description: 'Write: src/out.ts',
    },
  ];
  const labels: WorkingLabels = {
    goals: [
      {
        id: 'g1',
        parent: null,
        name: 'Build exporter',
        summary: 'Exporter built',
        evidence: [{ action: 1 }],
      },
      {
        id: 'g2',
        parent: 'g1',
        name: 'Write module',
        summary: 'Module written',
        requires: [{ text: 'Strict types', evidence: [{ action: 1, quote: 'Build exporter' }] }],
        incidents: [{ text: 'First build failed', action: 3 }],
        evidence: [{ action: 3, quote: 'src/out.ts' }],
      },
    ],
    constraints: [{ id: 'c1', parent: 'g1', name: 'Zero runtime deps', evidence: [{ action: 1 }] }],
    order: [],
    labels: [
      { action: 1, goal: 'g1', why: 'User request' },
      { action: 2, goal: 'g2', why: 'Plan step' },
      { action: 3, goal: 'g2', why: 'Write file', pending: 'Wait for test' },
    ],
    uncertain: [
      {
        about: ['g2', 'action 3'],
        chosen: 'Under g1',
        alternative: 'Separate root',
        why: 'Means to g1',
      },
    ],
    brief: 'Stage 1: exporter module',
  };
  const state = {
    g1: { progress: 'In progress' },
    g2: { progress: 'Written' },
    c1: { progress: 'Held' },
  };
  const tree = new GoalTree(
    structuredClone(labels),
    structuredClone(state),
    ['g1', 'g2', 'c1', 'g9'],
    'en',
  );
  const rows = actionRows(actions);
  const view = batchView(
    {
      k: 1,
      from: 2,
      to: 3,
      last: false,
      actions,
      rows,
      documents: [
        {
          action: 3,
          op: 'write',
          path: 'src/out.ts',
          paths: ['src/out.ts'],
          outline: 'symbols: exportHtml',
          content: 'export function exportHtml() {}\n',
        },
      ],
      intents: new Map([[3, ['Write src/out.ts']]]),
      updated: [2],
      context: 2,
      compactWindow: 36,
      whyWindow: 18,
    },
    tree,
    ['- Action 1 created root **g1**.'],
  );
  assert.ok(!HAN.test(view), 'English batchView contains no Han characters');
  assert.match(view, /^# Batch 1: actions 2–3/m);
  assert.ok(view.includes('**User**:') || view.includes('**Assistant**:'));

  const rootsView = renderRootsView(tree, rows, true, 'en');
  assert.ok(!HAN.test(rootsView), 'English renderRootsView contains no Han characters');

  const cpack = buildConsolidationPack(rows, [], 1, 3, 3, 5, 8500, 'en');
  assert.ok(!HAN.test(cpack.text), 'English consolidation pack contains no Han characters');

  // Hard issue classification works identically across zh and en via LabelIssueCode
  const broken: WorkingLabels = {
    goals: [
      { id: 'g1', parent: 'g99', name: 'Broken', evidence: [{ action: 1 }] },
      { id: 'g2', parent: null, name: 'Empty goal', evidence: [{ action: 1 }] },
    ],
    order: [{ before: 'g1', after: 'g2', why: 'Cross level' }],
    labels: [{ action: 2, goal: 'g404', why: 'Missing' }],
    uncertain: [],
  };
  const vZh = validateLabels(actions, broken, {}, [], false, new Set(), 'zh');
  const vEn = validateLabels(actions, broken, {}, [], false, new Set(), 'en');
  assert.equal(vEn.hard.length, vZh.hard.length, 'en and zh classify the exact same hard issues');
  assert.ok(vEn.hard.length >= 5);
  assert.ok(vZh.hard.some((s) => s.includes('g99') && s.includes('null') && s.includes('unorder')));
  assert.ok(vEn.hard.some((s) => s.includes('g99') && s.includes('null') && s.includes('unorder')));
  assert.ok(
    vEn.hard.every((s) => !HAN.test(s)),
    'English hard issues contain no Han characters',
  );
  assert.equal(
    checkLabels(actions, broken, 'en').length,
    checkLabels(actions, broken, 'zh').length,
  );

  // Naming tree & checks in English
  const todo = namingTodo(
    undefined,
    labels,
    { goals: {}, constraints: {} },
    { state, last: true, language: 'en' },
  );
  const ntree = namingTree(labels, { goals: {}, constraints: {} }, todo, { state, language: 'en' });
  assert.ok(!HAN.test(ntree), 'English namingTree contains no Han characters');
  assert.ok(ntree.includes('[NEEDS NAME: new]'));
  const checked = checkNames(
    { names: { g1: 'Too long title exceeding twenty four chars.' }, results: {} },
    labels,
    { goals: {}, constraints: {} },
    todo,
    state,
    'en',
  );
  assert.ok(checked.issues.length > 0 && checked.issues.every((s) => !HAN.test(s)));

  // Trajectory outlines, execCall, and source labels in English
  assert.ok(!HAN.test(outlineOf('cfg.json', '{"port":8080,"host":"localhost"}', 110, 'en')));
  assert.equal(execCall('tools.clock__curr_time()', undefined, 'en').label, 'Check time');

  const dir = mkdtempSync(join(tmpdir(), 'traj-en-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ccPath = join(dir, 'cc.jsonl');
  writeFileSync(
    ccPath,
    JSON.stringify({
      sessionId: 's1',
      uuid: 'u1',
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 't1', name: 'mcp__terminal__read_terminal', input: {} }],
      },
    }) + '\n',
  );
  const enContext: SessionStageContext = {
    runId: 'r',
    sessionId: 's',
    revision: 1,
    locale: 'en',
    signal: new AbortController().signal,
    budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
  };
  const batches = [];
  for await (const b of claudeCodeSource.read({ uri: ccPath, locator: 'file' }, enContext))
    batches.push(...b.events);
  assert.equal((batches[0]!.payload as { label?: string }).label, 'Read terminal output');

  const codexPath = join(dir, 'codex.jsonl');
  writeFileSync(
    codexPath,
    [
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx1' } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'c1',
          name: 'spawn_agent',
          arguments: '{"nickname":"worker","prompt":"audit module"}',
        },
      }),
    ].join('\n') + '\n',
  );
  const cxEvents = [];
  for await (const b of codexSource.read({ uri: codexPath, locator: 'file' }, enContext))
    cxEvents.push(...b.events);
  assert.equal(
    (cxEvents[0]!.payload as { label?: string }).label,
    'Spawn subagent worker: audit module',
  );

  // Presentation pack & goal report in English
  const snap = {
    schemaVersion: '0.1' as const,
    runId: 'r',
    sessionId: 's',
    revision: 1,
    goals: [
      {
        id: 's/g1',
        parentId: null,
        kind: 'goal' as const,
        track: 'main' as const,
        title: 'Build exporter',
        status: 'achieved' as const,
        evidence: [
          { source: { uri: 'trace', locator: '1' }, eventId: 'e1', quote: 'Build exporter' },
        ],
        versions: [],
        requirements: [],
        incidents: [],
        skippedSteps: [],
      },
    ],
    constraints: [],
    assignments: [
      {
        actionId: 'a1',
        target: { kind: 'goal' as const, id: 's/g1' },
        rationale: {
          text: 'Initial request',
          basis: 'observed' as const,
          evidence: [{ source: { uri: 'trace', locator: '1' }, eventId: 'e1' }],
        },
      },
    ],
    relations: [],
    uncertainties: [],
  };
  const disp = presentationFromNames(
    snap,
    { goals: { g1: { short: 'Build exporter', result: 'Done' } }, constraints: {} },
    'en',
  );
  const events = [
    {
      schemaVersion: '0.1' as const,
      id: 'e1',
      sessionId: 's',
      agentId: 'main',
      kind: 'user-message' as const,
      text: 'Build exporter',
      source: { uri: 'trace', locator: '1' },
    },
  ];
  const files = documentFacts(events, [actions[0]!], undefined, 'en');
  const pack = makePack({
    snapshot: snap,
    actions: [actions[0]!],
    events,
    display: disp,
    files,
    locale: 'en',
  }).pack('s/g1');
  assert.ok(!HAN.test(pack), 'English presentation pack contains no Han characters');
  assert.ok(pack.includes('1. **User**: Build exporter'));

  const rep =
    goalReport(
      snap,
      [actions[0]!],
      {
        snapshot: snap,
        state: { labels, progress: state, used: ['g1'] },
        changes: [],
        diff: {
          added: ['g1'],
          removed: [],
          reparented: [],
          renamed: [],
          relabeled: [],
          pending: [],
        },
        accepted: true,
        issues: [],
        warnings: [],
        rounds: [],
        userTurns: [{ action: 1, decision: 'new_root', root: 'g1', why: 'First turn' }],
        view: '',
        settled: [],
        reorgs: [],
      },
      { goals: { g1: { short: 'Build exporter', result: 'Done' } }, constraints: {} },
      { runDirectory: '/tmp/run', inputHash: 'abc', labeler: 'test-model', engine: 'anyagent' },
      'en',
    ) +
    incrementalReport(
      [{ from: 1, to: 1, directory: 'batch-01', last: true }],
      [
        {
          snapshot: snap,
          state: { labels, progress: state, used: ['g1'] },
          changes: [{ change: 'Grouped steps', why: 'Shared goal' }],
          diff: {
            added: ['g1'],
            removed: [],
            reparented: [],
            renamed: [],
            relabeled: [],
            pending: [],
          },
          accepted: true,
          issues: [],
          warnings: [],
          rounds: [],
          userTurns: [{ action: 1, decision: 'new_root', root: 'g1', why: 'First turn' }],
          view: '',
          settled: [],
          reorgs: [],
        },
      ],
      '/tmp/run',
      '/tmp',
      'en',
    );
  assert.ok(!HAN.test(rep), 'English goal report contains no Han characters');
  assert.ok(!HAN.test(actionLine(actions[1]!, 2, ['src/out.ts'], 'en')));
});
