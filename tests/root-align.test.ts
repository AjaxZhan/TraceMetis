import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GoalTree,
  TURN_SYSTEM_PROMPT,
  actionRows,
  analyzeGoalBatch,
  checkRootAlignment,
  labelingSystem,
  planRootAlignment,
  renderRootsView,
  type Action,
  type ModelProvider,
  type ModelRequest,
  type SessionStageContext,
  type TraceEvent,
} from '@tracemetis/core';

const context: SessionStageContext = {
  sessionId: 's',
  runId: 'r',
  locale: 'zh-CN',
  revision: 2,
  signal: new AbortController().signal,
  budget: { maxModelCalls: 30, maxInputTokens: 1e7, maxOutputTokens: 1e7, maxRepairRounds: 2 },
};
const source = { uri: 'mock:trace', locator: '1' };

function action(n: number, kind: Action['kind'], description: string): Action {
  return {
    id: 's/' + n,
    eventIds: ['s/' + n],
    kind,
    sessionId: 's',
    agentId: 'main',
    turnId: 't',
    startedAt: new Date(Date.UTC(2026, 0, 1, 10) + n * 60_000).toISOString(),
    description,
  };
}

const eventsOf = (actions: readonly Action[]): TraceEvent[] =>
  actions.map((a) => ({
    schemaVersion: '0.1',
    id: a.id,
    sessionId: 's',
    agentId: 'main',
    turnId: 't',
    kind:
      a.kind === 'user'
        ? 'user-message'
        : a.kind === 'assistant'
          ? 'assistant-message'
          : 'tool-call',
    source,
  }));

const ops = (...rows: object[]) =>
  '```ops\n' + rows.map((r) => JSON.stringify(r)).join('\n') + '\n```';

function fake(replies: string[]) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    async generate(request) {
      requests.push(request);
      const next = replies.shift();
      assert.ok(next !== undefined, 'unexpected call');
      return { model: 'fixture', content: next, inputTokens: 1, outputTokens: 1 };
    },
  };
  return { provider, requests };
}

const system = labelingSystem({
  'GOAL_DEFINITION.md': '# 定义',
  'REQUIREMENTS.md': '# 要求',
  'INCREMENTAL.md': '# 增量',
  'OPS.md': '# 操作',
});

test('user-turn decision sees dialogue backbone, enriched roots, non-quiet tail, effort, and repairs invalid closest/relation', async () => {
  // Domain-agnostic prompt check: no coding-specific terms in TURN_SYSTEM_PROMPT.
  assert.doesNotMatch(TURN_SYSTEM_PROMPT, /git|commit|push|插件|仓库|分支/iu);

  const actions = [
    action(1, 'user', '核查本月家庭账单异常扣费的原因并给出申诉依据'),
    action(2, 'tool', 'Read: bill-jan.pdf'),
    action(3, 'assistant', '初步发现两条设备分期未抵扣月度返现。'),
    action(4, 'user', '顺便核对一下套餐条款里的返现生效条件'),
    ...Array.from({ length: 8 }, (_, i) => action(5 + i, 'tool', `Bash: parse-clause-${i + 1}`)),
    action(13, 'assistant', '条款写明激活次月起连续24个月自动抵扣，账单确实漏算。'),
    action(14, 'tool', 'Wait: 5s'),
    action(15, 'tool', 'Clock: now'),
    action(16, 'user', '把核查结论整理成客服沟通要点发给我'),
    action(17, 'assistant', '已整理好沟通要点。'),
  ];

  const prevTree = new GoalTree(
    {
      goals: [
        { id: 'g1', parent: null, name: '核查账单异常扣费', evidence: [{ action: 1 }] },
        {
          id: 'g2',
          parent: 'g1',
          name: '读取账单明细',
          summary: '发现两笔分期未抵扣',
          evidence: [{ action: 2 }],
        },
        {
          id: 'g3',
          parent: 'g1',
          name: '核对返现条款',
          summary: '确认次月起应抵扣',
          evidence: [{ action: 4 }],
        },
      ],
      order: [{ before: 'g2', after: 'g3', why: '先看账单再查条款' }],
      labels: [
        { action: 1, goal: 'g1', why: '初始请求' },
        { action: 2, goal: 'g2', why: '读账单' },
        { action: 3, goal: 'g2', why: '汇报发现' },
        { action: 4, goal: 'g3', why: '补充核对条款' },
        ...Array.from({ length: 9 }, (_, i) => ({ action: 5 + i, goal: 'g3', why: '解析条款' })),
        { action: 14, goal: 'g3', why: '等待' },
        { action: 15, goal: 'g3', why: '看时间' },
      ],
      uncertain: [],
      user_turns: [
        { action: 1, decision: 'new_root', root: 'g1', why: '初始请求' },
        {
          action: 4,
          decision: 'existing',
          closest: 'g1',
          relation: 'advance_closest',
          continue: false,
          why: '补充核查依据',
        },
      ],
    },
    { g1: { progress: '已查清漏算原因与条款依据' } },
    ['g1', 'g2', 'g3'],
  );
  const dumped = prevTree.dump();

  const model = fake([
    // First answer uses a non-root id for closest and mismatches relation vs decision -> triggers retry!
    JSON.stringify({
      closest: 'g3',
      relation: 'advance_closest',
      decision: 'new_root',
      name: '整理要点',
      why: '矛盾测试',
    }),
    // Repaired answer: valid root id g1 + consistent relation & decision.
    JSON.stringify({
      closest: 'g1',
      relation: 'advance_closest',
      decision: 'existing',
      continue: false,
      why: '把 g1 查出的结论整理交付，属于收尾 g1',
    }),
    ops(
      {
        op: 'add',
        id: 'g4',
        parent: 'g1',
        name: '整理申诉沟通要点',
        summary: '已交付客服沟通要点',
        evidence: [{ action: 16 }],
      },
      { op: 'label', action: 16, goal: 'g4', why: '要求整理结论' },
      { op: 'label', action: 17, goal: 'g4', why: '交付沟通要点' },
      { op: 'set', id: 'g1', summary: '查明漏算依据并交付沟通要点', progress: '完成' },
    ),
  ]);

  const res = await analyzeGoalBatch(actions, eventsOf(actions), context, {
    k: 2,
    from: 16,
    last: true,
    previous: {
      state: { labels: dumped.labels, progress: dumped.state, used: ['g1', 'g2', 'g3'] },
    },
    labeler: {
      provider: model.provider,
      system,
      maxOutputTokens: 200,
      effort: 'high',
      retryDelayMs: 0,
    },
  });

  assert.equal(res.accepted, true, res.issues.join('\n'));
  // Effort propagates from labeler.effort (not hardcoded 'low').
  assert.equal(model.requests[0]!.effort, 'high');
  const turnPrompt = model.requests[0]!.messages.at(-1)!.content;
  assert.match(turnPrompt, /起始请求（动作 1）：核查本月家庭账单异常扣费的原因/);
  assert.match(turnPrompt, /后续并入的用户要求：动作 4「顺便核对一下套餐条款里的返现生效条件」/);
  assert.match(turnPrompt, /已有的直接子目标：读取账单明细（已完成）、核对返现条款（已完成）/);
  assert.match(
    turnPrompt,
    /## 近期对话脉络[\s\S]*动作 4［用户］[\s\S]*动作 13［Agent 回复］：条款写明激活次月起/,
  );
  // Quiet Wait/Clock actions 14 & 15 are filtered out of immediate non-quiet actions.
  const recentSection = turnPrompt.split('## 紧邻的前置动作')[1]!.split('## 新出现的用户输入')[0]!;
  assert.doesNotMatch(recentSection, /Wait: 5s|Clock: now/);
  assert.match(recentSection, /parse-clause-8/);
  assert.equal(res.userTurns[0]!.closest, 'g1');
  assert.equal(res.userTurns[0]!.relation, 'advance_closest');
  assert.equal(res.userTurns[0]!.decision, 'existing');
  assert.match(res.view, /属于已有根目标 \*\*g1\*\* 内的指令/);
});

test('mid-run root alignment demotes a mid-flight detour root, cleans cross-level order and constraints, and unlocks it', async () => {
  const actions = [
    action(1, 'user', '撰写季度市场调研报告并附上三家竞品数据对比'),
    action(2, 'tool', 'Read: market-data.csv'),
    action(3, 'assistant', '已读取第一家竞品数据，发现导出脚本缺少汇率换算配置。'),
    action(4, 'user', '先补一份默认汇率配置文件，让后面的数据换算都能直接读取'),
    action(5, 'tool', 'Write: rates.json'),
    action(6, 'assistant', '默认汇率配置已写好。'),
    action(7, 'user', '继续主线报告撰写，把剩下两家竞品对比补完'),
    action(8, 'tool', 'Write: report.md'),
  ];
  const rows = actionRows(actions);
  const tree = new GoalTree(
    {
      goals: [
        { id: 'g1', parent: null, name: '撰写季度市场调研报告', evidence: [{ action: 1 }] },
        {
          id: 'g2',
          parent: 'g1',
          name: '读取竞品基础数据',
          summary: '读完首家数据',
          evidence: [{ action: 2 }],
        },
        {
          id: 'g3',
          parent: null,
          name: '补充默认汇率配置',
          summary: '写好 rates.json',
          evidence: [{ action: 4 }],
        },
        {
          id: 'g4',
          parent: 'g3',
          name: '写入汇率配置文件',
          summary: '完成配置',
          evidence: [{ action: 5 }],
        },
        { id: 'g5', parent: 'g1', name: '完成剩余竞品对比与报告', evidence: [{ action: 7 }] },
      ],
      constraints: [
        { id: 'c1', parent: 'g3', name: '汇率保留四位小数', evidence: [{ action: 4 }] },
      ],
      order: [{ before: 'g1', after: 'g3', why: '误建的顶层先后关系' }],
      labels: [
        { action: 1, goal: 'g1', why: '初始请求' },
        { action: 2, goal: 'g2', why: '读数据' },
        { action: 3, goal: 'g2', why: '汇报缺配置' },
        { action: 4, goal: 'g3', why: '要求补配置' },
        { action: 5, goal: 'g4', why: '写配置' },
        { action: 6, goal: 'g4', why: '汇报完成' },
        { action: 7, goal: 'g5', why: '回到报告主线' },
        { action: 8, goal: 'g5', why: '写报告' },
      ],
      uncertain: [],
      user_turns: [
        { action: 1, decision: 'new_root', root: 'g1', why: '首条请求' },
        {
          action: 4,
          decision: 'new_root',
          root: 'g3',
          closest: 'g1',
          relation: 'independent_goal',
          why: '误判为新根',
        },
        {
          action: 7,
          decision: 'existing',
          closest: 'g1',
          relation: 'advance_closest',
          continue: false,
          why: '继续报告主线',
        },
      ],
    },
    { g1: { progress: '推进中' }, g3: { progress: '完成' } },
    ['g1', 'g2', 'g3', 'g4', 'g5', 'c1'],
    'zh',
  );
  tree.lockedRoots.add('g1');
  tree.lockedRoots.add('g3');

  const reorgState: Record<string, unknown> = {};
  const view = renderRootsView(tree, rows, false);
  assert.match(
    view,
    /## 全程用户输入时间线[\s\S]*动作 4［立根 \*\*g3\*\*］[\s\S]*动作 7［归属 \*\*g1\*\*］/,
  );

  const reorgModel = fake([ops({ op: 'set', id: 'g3', parent: 'g1' })]);
  const record = await checkRootAlignment(
    tree,
    actions,
    rows,
    reorgState,
    false,
    {
      provider: reorgModel.provider,
      maxOutputTokens: 200,
      definition: '# GOAL_DEFINITION',
      ops: '# OPS',
      retryDelayMs: 0,
    },
    context,
  );

  assert.ok(record);
  assert.equal(record.rolledBack, false);
  assert.equal(tree.goals.get('g3')!.parent, 'g1');
  // Stale root-level order g1 -> g3 was automatically pruned when g3 moved under g1.
  assert.deepEqual(tree.order, []);
  // Constraint c1 moved from demoted g3 up to root g1.
  assert.equal(tree.cons.get('c1')!.parent, 'g1');
  // g3 is no longer a locked top-level root.
  assert.deepEqual([...tree.lockedRoots], ['g1']);
  // Mid-run will not re-check the same state, but final pass (`last = true`) remains eligible if needed.
  assert.equal(planRootAlignment(tree, reorgState, false, rows), null);
});

test('final root alignment promotes a swallowed sequential deliverable, carries accompanying siblings, and wraps direct non-user actions', async () => {
  const actions = [
    action(1, 'user', '整理出今年客户访谈的结构化摘要表'),
    action(2, 'tool', 'Write: summary.csv'),
    action(3, 'assistant', '结构化摘要表已生成并核对完毕。'),
    action(4, 'user', '基于这份摘要表制作一份对外宣讲幻灯片'),
    action(5, 'tool', 'Write: slides.pptx'),
    action(6, 'assistant', '对外宣讲幻灯片已制作完成。'),
    action(7, 'user', '把这份宣讲幻灯片导出归档'),
    action(8, 'tool', 'Write: archive/slides.pdf'),
  ];
  const rows = actionRows(actions);
  const tree = new GoalTree(
    {
      goals: [
        {
          id: 'g1',
          parent: null,
          name: '整理访谈摘要表',
          summary: '已完成摘要表与幻灯片',
          evidence: [{ action: 1 }],
        },
        {
          id: 'g2',
          parent: 'g1',
          name: '生成结构化摘要表',
          summary: '产出 summary.csv',
          evidence: [{ action: 2 }],
        },
        {
          id: 'g3',
          parent: 'g1',
          name: '制作对外宣讲幻灯片',
          summary: '产出 slides.pptx',
          evidence: [{ action: 4 }],
        },
        {
          id: 'g4',
          parent: 'g1',
          name: '导出归档宣讲幻灯片',
          summary: '已归档 slides.pdf',
          evidence: [{ action: 7 }],
        },
      ],
      order: [{ before: 'g2', after: 'g3', why: '先做表再做幻灯片' }],
      labels: [
        { action: 1, goal: 'g1', why: '初始请求' },
        { action: 2, goal: 'g2', why: '写摘要表' },
        { action: 3, goal: 'g2', why: '汇报完成' },
        { action: 4, goal: 'g3', why: '要求做幻灯片' },
        { action: 5, goal: 'g3', why: '生成幻灯片' },
        { action: 6, goal: 'g3', why: '汇报完成' },
        { action: 7, goal: 'g4', why: '要求归档幻灯片' },
        { action: 8, goal: 'g4', why: '导出归档' },
      ],
      uncertain: [],
      user_turns: [
        { action: 1, decision: 'new_root', root: 'g1', why: '首条请求' },
        { action: 4, decision: 'existing', closest: 'g1', continue: false, why: '误归入 g1' },
        { action: 7, decision: 'existing', closest: 'g1', continue: false, why: '收尾归档' },
      ],
    },
    {},
    ['g1', 'g2', 'g3', 'g4'],
  );

  const reorgState: Record<string, unknown> = {};
  const plan = planRootAlignment(tree, reorgState, true, rows);
  assert.ok(plan);

  const reorgModel = fake([
    // First try attempts to delete an internal child g2 -> rejected by validateRootOps -> fix round!
    ops({ op: 'delete', id: 'g2' }),
    // Fix round promotes g3 to a root, carries its wrap-up sibling g4 under g3, and orders g1 -> g3.
    ops(
      { op: 'set', id: 'g3', parent: null },
      { op: 'set', id: 'g4', parent: 'g3' },
      { op: 'order', before: 'g1', after: 'g3', why: '幻灯片使用了摘要表产出' },
    ),
  ]);

  const record = await checkRootAlignment(
    tree,
    actions,
    rows,
    reorgState,
    true,
    {
      provider: reorgModel.provider,
      maxOutputTokens: 200,
      definition: '# GOAL_DEFINITION',
      ops: '# OPS',
      retryDelayMs: 0,
    },
    context,
  );

  assert.ok(record);
  assert.equal(record.rolledBack, false);
  assert.equal(record.fixRound, true);
  assert.equal(tree.goals.get('g3')!.parent, null);
  assert.equal(tree.goals.get('g4')!.parent, 'g3');
  assert.deepEqual([...tree.lockedRoots], ['g1', 'g3']);
  // Direct non-user actions 5 & 6 on newly promoted root g3 were wrapped into a new child g5!
  assert.ok(tree.goals.has('g5'));
  assert.equal(tree.goals.get('g5')!.parent, 'g3');
  assert.equal(tree.labels.get(5)!.goal, 'g5');
  assert.equal(tree.labels.get(6)!.goal, 'g5');
  // Old sibling order g2 -> g3 was pruned; new root order g1 -> g3 is kept.
  assert.deepEqual(
    tree.order.map((o) => [o.before, o.after]),
    [['g1', 'g3']],
  );
  // Final pass does not re-trigger once completed.
  assert.equal(planRootAlignment(tree, reorgState, true, rows), null);
});

test('promoting a compound subgoal folds stray direct non-user actions into its own children without creating a duplicate wrapper', async () => {
  const actions: Action[] = [
    action(1, 'user', '开发基础导出功能'),
    action(2, 'tool', 'Write: plugins/export/index.ts'),
    action(3, 'user', '继续开发展示生成插件并跑通完整样例'),
    action(4, 'tool', 'Write: plugins/presentation/index.ts'),
    action(5, 'tool', 'Bash: npm test'),
    action(6, 'assistant', '展示生成插件已完成并通过全部测试。'),
  ];
  const rows = actionRows(actions);
  const tree = new GoalTree(
    {
      goals: [
        {
          id: 'g1',
          parent: null,
          name: '开发基础导出功能',
          summary: '已完成',
          evidence: [{ action: 1 }],
        },
        {
          id: 'g2',
          parent: 'g1',
          name: '实现基础导出',
          summary: '已实现',
          evidence: [{ action: 2 }],
        },
        {
          id: 'g3',
          parent: 'g1',
          name: '开发展示生成插件',
          summary: '已完成插件与测试',
          evidence: [{ action: 3 }],
        },
        {
          id: 'g4',
          parent: 'g3',
          name: '实现展示插件',
          summary: '已写出代码',
          evidence: [{ action: 4 }],
        },
        {
          id: 'g5',
          parent: 'g3',
          name: '运行测试验证',
          summary: '测试通过',
          evidence: [{ action: 5 }],
        },
      ],
      order: [],
      labels: [
        { action: 1, goal: 'g1', why: '首条请求' },
        { action: 2, goal: 'g2', why: '实现导出' },
        { action: 3, goal: 'g3', why: '用户新指令' },
        { action: 4, goal: 'g4', why: '写插件' },
        { action: 5, goal: 'g5', why: '跑测试' },
        { action: 6, goal: 'g3', why: '汇总汇报结果' },
      ],
      uncertain: [],
      user_turns: [
        { action: 1, decision: 'new_root', root: 'g1', why: '首条请求' },
        { action: 3, decision: 'existing', closest: 'g1', continue: false, why: '误归入 g1' },
      ],
    },
    {},
    ['g1', 'g2', 'g3', 'g4', 'g5'],
  );

  const reorgModel = fake([ops({ op: 'set', id: 'g3', parent: null })]);
  const record = await checkRootAlignment(
    tree,
    actions,
    rows,
    {},
    true,
    {
      provider: reorgModel.provider,
      maxOutputTokens: 200,
      definition: '# GOAL_DEFINITION',
      ops: '# OPS',
      retryDelayMs: 0,
    },
    context,
  );

  assert.ok(record);
  assert.equal(record.rolledBack, false);
  assert.equal(tree.goals.get('g3')!.parent, null);
  assert.equal(tree.goals.has('g6'), false);
  assert.equal(tree.labels.get(6)!.goal, 'g5');
});
