import type { Action } from '@tracemetis/contracts';
import type { SessionStageContext } from './context.js';
import type { Effort, ModelProvider } from './ports.js';
import {
  GoalTree,
  checkLabels,
  narrowIssue,
  oneLine,
  parseOps,
  ranges,
  type LabelIssue,
  type Row,
  type WorkingLabels,
  type WorkingState,
} from './goal-ops.js';
import { languageRule } from './language.js';
import { modelCaller } from './model-calls.js';
import { buildConsolidationPack, type ActionRow, type DocumentSnapshot } from './working-brief.js';

/** Single-call consolidation of a chapter subtree, without tools (reorg.py). */
export interface ReorganizerOptions {
  readonly provider: ModelProvider;
  readonly model?: string | undefined;
  readonly maxOutputTokens: number;
  readonly effort?: Effort;
  /** GOAL_DEFINITION.md */
  readonly definition: string;
  /** OPS.md */
  readonly ops: string;
  readonly attempts?: number;
  readonly retryDelayMs?: number;
  readonly timeoutMs?: number;
}

export type ReorgMode = 'action' | 'skeleton' | 'roots';
export interface PlannedReorg {
  readonly goal: string;
  readonly mode: ReorgMode;
  readonly reason: string;
}

export interface ReorgRecord extends PlannedReorg {
  readonly rolledBack: boolean;
  readonly skipped?: boolean;
  readonly error?: string;
  readonly ops?: number;
  readonly opErrors?: readonly string[];
  readonly fixRound?: boolean;
  readonly violations?: readonly string[];
  readonly changedGoals?: readonly string[];
  readonly documents?: number;
  readonly system?: string;
  readonly prompt?: string;
  readonly answers?: readonly string[];
}

const MAX_ACTION_SCOPE = 145;
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const head = (s: string, n: number) => Array.from(s).slice(0, n).join('');
const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

interface Metrics {
  goals: Map<string, Row>;
  kids: Map<string | null, string[]>;
  direct: Map<string, number[]>;
  subActs: Map<string, number[]>;
  descCount: Map<string, number>;
  subtree: Map<string, string[]>;
}

export function treeMetrics(L: WorkingLabels): Metrics {
  const goals = new Map<string, Row>();
  for (const g of L.goals ?? []) if (typeof g.id === 'string' && g.id) goals.set(g.id, g);
  const kids = new Map<string | null, string[]>();
  for (const [gid, g] of goals) {
    const p = g.parent;
    const key = typeof p === 'string' && goals.has(p) && p !== gid ? p : null;
    kids.set(key, [...(kids.get(key) ?? []), gid]);
  }
  const direct = new Map<string, number[]>();
  for (const l of L.labels ?? [])
    if (typeof l.goal === 'string' && goals.has(l.goal))
      direct.set(l.goal, [...(direct.get(l.goal) ?? []), Number(l.action)]);
  const subActs = new Map<string, number[]>(),
    descCount = new Map<string, number>(),
    subtree = new Map<string, string[]>();
  const walk = (gid: string): void => {
    const acts = [...(direct.get(gid) ?? [])];
    const nodes = [gid];
    let cnt = 0;
    for (const c of kids.get(gid) ?? []) {
      walk(c);
      acts.push(...subActs.get(c)!);
      nodes.push(...subtree.get(c)!);
      cnt += 1 + descCount.get(c)!;
    }
    subActs.set(
      gid,
      acts.sort((a, b) => a - b),
    );
    subtree.set(gid, nodes);
    descCount.set(gid, cnt);
  };
  for (const r of kids.get(null) ?? []) walk(r);
  return { goals, kids, direct, subActs, descCount, subtree };
}

/** Already a tidy list of parallel leaves: four or more children with at most one descendant each. */
export function isCleanLeafLoop(
  gid: string,
  kids: ReadonlyMap<string | null, readonly string[]>,
  descCount: ReadonlyMap<string, number>,
): boolean {
  const ch = kids.get(gid) ?? [];
  return ch.length >= 4 && ch.every((c) => (descCount.get(c) ?? 0) <= 1);
}

/** Two or more compound children of very different size, or mixed with three or more leaves. */
function hasTrueAsymmetry(
  gid: string,
  kids: ReadonlyMap<string | null, readonly string[]>,
  descCount: ReadonlyMap<string, number>,
) {
  const ch = kids.get(gid) ?? [];
  const compound = ch.map((c) => descCount.get(c) ?? 0).filter((n) => n >= 2);
  const flat = ch.filter((c) => (descCount.get(c) ?? 0) === 0).length;
  if (compound.length < 2) return false;
  if (Math.max(...compound) - Math.min(...compound) >= 3) return true;
  return flat >= 3 || compound.length >= 3;
}

const reorgState = (L: WorkingLabels) =>
  L.reorg_state && typeof L.reorg_state === 'object' ? (L.reorg_state as Row) : {};
const autoSettled = (L: WorkingLabels) => {
  const v = reorgState(L).auto_settled;
  return new Set(Array.isArray(v) ? (v as number[]) : []);
};
const aboutOf = (u: Row) => new Set((Array.isArray(u.about) ? u.about : []).map(String));

/**
 * The consolidations to run after this batch. A subtree qualifies once it has gone quiet (or
 * one level is badly overcrowded) and shows structural debt; large containers have a cooldown.
 */
export function planReorgs(
  L: WorkingLabels,
  rows: readonly ActionRow[],
  curEnd: number,
  prevEnd: number,
  last = false,
  quietWindow = 32,
): PlannedReorg[] {
  const { goals, kids, direct, subActs, descCount, subtree } = treeMetrics(L);
  if (!goals.size) return [];
  const byN = new Map(rows.map((a) => [a.n, a]));
  let longGap = false;
  for (const a of rows) {
    if (a.n <= prevEnd || a.n > curEnd) continue;
    const prev = byN.get(a.n - 1);
    if (prev && a.t - prev.t >= 1800) longGap = true;
    if (a.kind === 'user' && a.n > 1) longGap = true;
  }
  const state = reorgState(L);
  const nodes = (state.nodes && typeof state.nodes === 'object' ? state.nodes : {}) as Record<
    string,
    Row
  >;
  const settled = autoSettled(L);
  const uncertain = (L.uncertain ?? []).filter((u) => u && typeof u === 'object');
  const uncertainFor = (gid: string) => {
    const s = new Set(subtree.get(gid) ?? []);
    const acts = new Set((subActs.get(gid) ?? []).map((i) => `action ${i}`));
    return uncertain.filter((u) => [...aboutOf(u)].some((x) => s.has(x) || acts.has(x))).length;
  };
  const depth = new Map<string, number>();
  const setDepth = (gid: string, d: number) => {
    depth.set(gid, d);
    for (const c of kids.get(gid) ?? []) setDepth(c, d + 1);
  };
  for (const r of kids.get(null) ?? []) setDepth(r, 0);
  const quietChild = (c: string) => {
    const sa = subActs.get(c);
    return !!sa?.length && (curEnd - sa.at(-1)! >= Math.floor(quietWindow / 2) || last);
  };
  const isUser = (i: number) => byN.get(i)?.kind === 'user';

  type Candidate = [number, string, ReorgMode, string];
  const candidates: Candidate[] = [];
  for (const gid of [...goals.keys()].sort(
    (a, b) => (depth.get(b) ?? 0) - (depth.get(a) ?? 0) || byId(a, b),
  )) {
    const isRoot = goals.get(gid)!.parent == null;
    const sa = (subActs.get(gid) ?? []).filter((i) => !(isRoot && isUser(i)));
    const nActs = sa.length;
    if (nActs < 22) continue;
    const qGap = curEnd - sa.at(-1)!;
    const ch = kids.get(gid) ?? [];
    const dc = descCount.get(gid) ?? 0;
    const uCount = uncertainFor(gid);
    const settledCount = sa.filter((i) => settled.has(i)).length;
    const ownDirect = (direct.get(gid) ?? []).filter((i) => !(isRoot && isUser(i))).length;
    if (
      dc < 4 ||
      (!isRoot &&
        uCount < 2 &&
        settledCount < 4 &&
        ownDirect < 7 &&
        isCleanLeafLoop(gid, kids, descCount))
    )
      continue;
    const rootQuiet = qGap >= quietWindow || last;
    const isQuiet = qGap >= quietWindow || (longGap && qGap >= 10) || last;
    const mode: ReorgMode =
      nActs <= MAX_ACTION_SCOPE && dc <= 28 && (!isRoot || rootQuiet) ? 'action' : 'skeleton';
    const st = nodes[gid] ?? {};
    const prevActs = Number(st.act_count ?? 0),
      prevKids = Number(st.n_kids ?? 0);
    const deltaActs = nActs - prevActs,
      deltaKids = ch.length - prevKids;
    if (deltaActs < (mode === 'skeleton' ? (last ? 50 : 95) : 24)) continue;
    const quietKids = ch.filter(quietChild).length;
    let reason: string | undefined;
    if ((!isRoot && isQuiet) || (isRoot && rootQuiet)) {
      if (ch.length >= 6) reason = `子树已静默且同层平铺 ${ch.length} 个子目标`;
      else if (ownDirect >= 7 && ch.length >= 2)
        reason = `子树已静默且父容器积压 ${ownDirect} 个直接动作需细分归位`;
      else if (hasTrueAsymmetry(gid, kids, descCount) && (deltaKids >= 2 || prevActs === 0 || last))
        reason = `子树已静默且包含失衡复合子块（共 ${dc} 个后代节点）`;
      else if ((uCount >= 3 || settledCount >= 4) && dc >= 4)
        reason = `子树已静默且积压 ${uCount} 条待裁决项 / ${settledCount} 个延期动作`;
    }
    if (
      !reason &&
      ch.length >= 8 &&
      quietKids >= 6 &&
      (deltaKids >= 4 || prevActs === 0) &&
      (!isRoot || last || qGap >= quietWindow)
    )
      reason = `同层严重平铺 ${ch.length} 个子目标（其中 ${quietKids} 个已静默）`;
    if (!reason && last && (ch.length >= 6 || hasTrueAsymmetry(gid, kids, descCount)))
      reason = `收尾阶段章节骨架对齐（新增 ${deltaActs} 步动作）`;
    if (reason) candidates.push([depth.get(gid)!, gid, mode, reason]);
  }
  if (!candidates.length) return [];

  // A quiet skeleton container whose parent also has quiet siblings is aligned from the parent.
  const promoted: Candidate[] = candidates.map(([d, gid, mode, reason]) => {
    const p = goals.get(gid)!.parent;
    if (mode === 'skeleton' && typeof p === 'string' && goals.get(p)?.parent != null) {
      const quietSibs = (kids.get(p) ?? []).filter((s) => s !== gid && quietChild(s));
      const pActs = (subActs.get(p) ?? []).length;
      if (quietSibs.length >= 2 && pActs - Number(nodes[p]?.act_count ?? 0) >= (last ? 50 : 95))
        return [
          depth.get(p)!,
          p,
          'skeleton',
          `子容器 ${gid} 静默，上提至父目标与 ${quietSibs.length} 个静默兄弟统一对齐骨架`,
        ];
    }
    return [d, gid, mode, reason];
  });
  const first = new Map<string, Candidate>();
  for (const c of promoted) if (!first.has(c[1])) first.set(c[1], c);
  const out: PlannedReorg[] = [];
  for (const [, gid, mode, reason] of [...first.values()].sort(
    (a, b) => b[0] - a[0] || byId(a[1], b[1]),
  )) {
    const ancestors: string[] = [];
    let cur = goals.get(gid)!.parent;
    while (typeof cur === 'string' && goals.has(cur) && !ancestors.includes(cur)) {
      ancestors.push(cur);
      cur = goals.get(cur)!.parent;
    }
    // An ancestor consolidated in this round covers its inside.
    if (ancestors.some((a) => first.has(a))) continue;
    out.push({ goal: gid, mode, reason });
  }
  return out.slice(0, last ? 3 : 2);
}

function parentContext(top: string, m: Metrics): string {
  const p = m.goals.get(top)!.parent;
  if (typeof p !== 'string' || !m.goals.has(p))
    return `要整理的目标 **${top}** 是顶层根目标（只允许调整它下面的子目标层级，不要给 **${top}** 直接挂非用户输入动作）。`;
  const sibs = (m.kids.get(p) ?? []).map((s) => {
    const sa = m.subActs.get(s) ?? [];
    const rng = sa.length ? `动作 ${sa[0]}–${sa.at(-1)}` : '无动作';
    return `  - **${s}** ${oneLine(m.goals.get(s)!.name)}（${rng}）${s === top ? ' ◀ 当前整理对象' : ''}`;
  });
  return (
    `外层位置（只读参考，严禁修改 **${top}** 以外的兄弟或上级）：\n` +
    `- 父目标 **${p}** ${oneLine(m.goals.get(p)!.name)}\n` +
    sibs.join('\n')
  );
}

function subtreeMarkdown(
  top: string,
  L: WorkingLabels,
  S: WorkingState,
  boxes: Readonly<Record<string, string>>,
  rows: ReadonlyMap<number, ActionRow>,
  mode: ReorgMode,
  curEnd: number,
  last: boolean,
): string {
  const m = treeMetrics(L);
  const sub = new Set(m.subtree.get(top) ?? []);
  const out = [
    `# 要整理的子树：${top}（共 ${sub.size} 个节点，模式：${mode}）`,
    '',
    parentContext(top, m),
    '',
    '## 当前子树结构',
    '',
  ];
  const files = (acts: readonly number[]) => [
    ...new Set(acts.flatMap((i) => rows.get(i)?.writes ?? [])),
  ];
  const walk = (gid: string, d: number) => {
    const g = m.goals.get(gid)!;
    const pad = '  '.repeat(d);
    const own = [...(m.direct.get(gid) ?? [])].sort((a, b) => a - b);
    const tot = m.subActs.get(gid) ?? [];
    const tags = [
      ...(boxes[gid] ? [`框名：${boxes[gid]}`] : []),
      ...(g.status === 'failed' ? ['失败'] : []),
      ...(g.unrealized ? ['未实现'] : []),
      ...(!last && gid !== top && tot.length && curEnd && curEnd - tot.at(-1)! <= 12
        ? ['正在进行中']
        : []),
    ];
    const tag = tags.length ? `（${tags.join('，')}）` : '';
    const ownS = own.length ? `直接动作 ${own.length} 个（${ranges(own)}）` : '直接动作 0 个';
    const totS = tot.length ? `子树总动作 ${tot.length} 个（${tot[0]}–${tot.at(-1)}）` : '无动作';
    out.push(`${pad}- **${gid}** ${oneLine(g.name)}${tag}｜${ownS}；${totS}`);
    if (g.summary) out.push(`${pad}  说明：${oneLine(g.summary)}`);
    const prog = S[gid]?.progress;
    if (prog && oneLine(prog) !== oneLine(g.summary)) out.push(`${pad}  进展：${oneLine(prog)}`);
    const fs = files(m.kids.get(gid)?.length ? own : tot);
    if (fs.length) out.push(`${pad}  写出文件：${fs.slice(0, 5).join(', ')}`);
    for (const [field, title] of [
      ['requires', '要求'],
      ['incidents', '意外'],
    ] as const)
      (Array.isArray(g[field]) ? (g[field] as unknown[]) : []).forEach((x, i) =>
        out.push(
          `${pad}  ${title} ${i + 1}：${oneLine(x && typeof x === 'object' ? (x as Row).text : str(x))}`,
        ),
      );
    for (const c of m.kids.get(gid) ?? []) walk(c, d + 1);
  };
  walk(top, 0);
  const orders = (L.order ?? []).filter(
    (o) => sub.has(o.before as string) && sub.has(o.after as string),
  );
  if (orders.length) {
    out.push('', '## 当前子树内的先后关系', '');
    for (const o of orders) out.push(`- ${str(o.before)} → ${str(o.after)}：${oneLine(o.why)}`);
  }
  const acts = new Set((m.subActs.get(top) ?? []).map((i) => `action ${i}`));
  const related = (L.uncertain ?? [])
    .map((u, j) => [j + 1, u] as const)
    .filter(([, u]) => [...aboutOf(u)].some((x) => sub.has(x) || acts.has(x)));
  if (related.length) {
    out.push('', '## 这一段之前留下的拿不准记录（定案后请用 resolve 清理）', '');
    for (const [j, u] of related)
      out.push(
        `- u${j}（关于 ${[...(Array.isArray(u.about) ? u.about : [])].map(String).join('、')}）：当时选了「${oneLine(u.chosen)}」；备选「${oneLine(u.alternative)}」；理由：${oneLine(u.why)}`,
      );
  }
  return out.join('\n') + '\n';
}

/** Compact action table: settled leaf actions on one line; container, pending and settled ones in detail. */
function actionsMarkdown(
  ids: Iterable<number>,
  rows: ReadonlyMap<number, ActionRow>,
  line: (n: number) => string,
  intents: ReadonlyMap<number, readonly string[]>,
  labels: ReadonlyMap<number, Row>,
  settled: ReadonlySet<number>,
  containers: ReadonlySet<string>,
  title: string,
): string {
  const picked = [...new Set(ids)].sort((a, b) => a - b).filter((i) => rows.has(i));
  if (!picked.length) return `# ${title}\n\n（无）\n`;
  const out = [`# ${title}（共 ${picked.length} 个动作）`, ''];
  for (const i of picked) {
    const l = labels.get(i) ?? {};
    const gid = typeof l.goal === 'string' ? l.goal : null;
    const base = head(line(i), 280);
    if (settled.has(i) || !!l.pending || (gid !== null && containers.has(gid))) {
      const flag = settled.has(i) || l.pending ? '【曾待定，请核实】' : '';
      out.push(`${base}  → 现标 **${String(gid)}**${flag}`);
      for (const ol of rows.get(i)!.outlines.slice(0, 1)) out.push(`   摘要：${head(ol, 140)}`);
      const intent = intents.get(i);
      if (intent?.length) out.push(head('   意图：' + intent.join(' | '), 160));
      if (l.why) out.push(`   理由：${head(oneLine(l.why), 140)}`);
    } else out.push(`${base}  → [${String(gid)}]`);
  }
  return out.join('\n') + '\n';
}

function reorgSystem(
  top: string,
  root: boolean,
  mode: ReorgMode,
  nextGoal: number,
  lo: number,
  hi: number,
  definition: string,
  ops: string,
): string {
  const modeText =
    mode === 'action'
      ? `当前是**局部动作级复盘（action 模式）**：\`actions.md\` 列出了 \`${top}\` 子树的全部动作（${lo}–${hi}）。请结合 \`top_down_context.md\` 与实际动作，理清阶段划分、平铺收拢、循环/尝试关系与动作归属。`
      : `当前是**上层骨架级复盘（skeleton 模式）**：\`${top}\` 子树规模较大（动作跨度 ${lo}–${hi}），底层叶模块已成型。\`subtree.md\` 展示了完整多级目标树结构，\`actions.md\` 仅列出直接挂在容器节点或零散小叶上的动作。请对照 \`top_down_context.md\` 从高层视角审视并重排 \`${top}\` 下的中间层级与平行兄弟之间的结构对齐，无需重标已归入正确叶模块的底层动作。`;
  const rootRule = root
    ? `- \`${top}\` 是顶层根目标：严禁删除 \`${top}\`，严禁把其他目标 \`merge\` 进 \`${top}\`，严禁把非用户输入的动作 \`label\` 到 \`${top}\` 上。`
    : `- \`${top}\` 自身的 id 和 \`parent\` 保持不变；严禁把 \`${top}\` 删除或合并进别的目标。`;
  return `你在对增量构建的目标树中的章节子树 **${top}** 做一次整体复盘整理。
边跑边标时每批视野有限，容易留下结构缺陷：同一层平铺过多缺少中间层、把为多个兄弟目标共用的前置工作塞进了其中第一个兄弟的内部、事后补做的工作按时间顺序挂在了不相干的位置、平行兄弟的内部结构不一致。
本次对话已把所有材料内联提供给你（无需调用工具），请按 \`GOAL_DEFINITION.md\` 把 **${top}** 整理清晰，直接输出一个 \`\`\`ops 代码块。

${modeText}

严格要求：
1. **边界隔离**：只允许修改 \`${top}\` 及其子树内部的节点和属于这棵子树的动作。严禁修改、删除或引用 \`${top}\` 子树以外的任何节点与动作。
${rootRule}
2. **新建与编号**：已有的目标 id 保持不变；新增中间目标时，id 从 \`g${nextGoal}\` 往上顺延，\`add\` 必须填 \`parent\`（在 \`${top}\` 子树内）、\`name\`、\`summary\`、\`progress\` 和至少一条真实的动作 \`evidence\`（如 \`[{"action": ${lo}}]\`）。
3. **通用结构准则**：
   - **共用前置工作上提**：按 \`GOAL_DEFINITION.md\` 第 3 节，若某几步是为后面多个兄弟目标共同做的准备，应挂到这些兄弟最近的共同父目标下（与它们平级），不要塞进其中某一个兄弟的内部；
   - **同层平铺按逻辑角色收拢（保留真实循环轮次）**：同层（尤其顶层根目标下）若平铺了多个承担不同职责的步骤，把合起来服务于同一个中间结果（满足 \`GOAL_DEFINITION.md\` 第 1、3 节）的几个兄弟收拢进新建的中间目标；分组依据是它们在任务里的逻辑角色，不是按数量切块。反之，按 \`GOAL_DEFINITION.md\` 第 4 节属于“按设计重复同一种做法”的循环轮次或对同一批对象的逐项同质处理，各轮在同一循环目标下保持平级，不要把轮次硬拆成“前几轮/后几轮”（若循环轮次与前置准备、收尾工作混排在同一层，则把这组轮次整体收进一个循环子目标）。**严禁为了凑对称建只有 1 个子目标且无直接动作的空壳层，也严禁把当前父目标下的全部子目标原封不动塞进唯一一个新建容器里套壳**；
   - **平行兄弟结构一致与补做归位**：做同一种事的平行兄弟，内部尽量按一致的维度组织；事后补做的工作，按它实际服务的目标归位，不要因为发生得晚就挂到后面不相干的目标下；
   - **上层说明自包含**：上层目标的 \`summary\` 要写清它下面按什么划分子目标、各部分分别是什么以及整体结论，让没看过原始日志的读者直接看懂。
4. **清理欠账与输出**：定案后用 \`resolve\` 清理 \`subtree.md\` 中的 \`uK\` 记录；若当前结构已清晰合理无需改动，输出空的 \`\`\`\` \`\`\`ops
\`\`\` \`\`\`\` 即可。每处结构调整写一条 \`change\`。不要输出 \`\`\`ops 代码块以外的解释文字。

<file name="GOAL_DEFINITION.md">
${definition.trimEnd()}
</file>

<file name="OPS.md">
${ops.trimEnd()}
</file>
`;
}

const HARD_RULES = [
  'id 重复',
  '用了同一个 id',
  '不存在',
  '父子关系成环',
  '没有标注',
  '标了不止一次',
  '没有任何动作在推进',
  '不在同一个父目标下',
  '上下级之间',
  '根目标上直接挂了',
];

interface HardItem {
  readonly key: string;
  readonly issue: LabelIssue;
  readonly action?: number;
}

function hardItems(actions: readonly Action[], L: WorkingLabels): HardItem[] {
  const out: HardItem[] = [];
  for (const x of checkLabels(actions, L)) {
    if (!HARD_RULES.some((k) => x.problem.includes(k))) continue;
    if (x.list)
      for (const a of x.actions ?? [])
        out.push({ key: `${x.req}|${x.list}|${a}`, issue: x, action: a });
    else out.push({ key: `${x.req}|${x.target}|${x.problem}`, issue: x });
  }
  return out;
}

/**
 * Hard rule issues a consolidation of `top` must leave fixed: those about the subtree before or
 * after it, and any that are new since `before`. Old issues elsewhere are not its to fix.
 */
function blockingIssues(
  top: string,
  before: WorkingLabels,
  after: WorkingLabels,
  actions: readonly Action[],
): string[] {
  const subOf = (L: WorkingLabels) => new Set(treeMetrics(L).subtree.get(top) ?? [top]);
  const labOf = (L: WorkingLabels) =>
    new Map((L.labels ?? []).map((l) => [Number(l.action), l.goal as string]));
  const [subA, subB, labA, labB] = [subOf(before), subOf(after), labOf(before), labOf(after)];
  const goalIn = (g: string) => subA.has(g) || subB.has(g);
  const actIn = (a: number) => subA.has(labA.get(a)!) || subB.has(labB.get(a)!);
  const known = new Set(hardItems(actions, before).map((i) => i.key));
  return renderItems(
    hardItems(actions, after).filter(
      (i) =>
        !known.has(i.key) ||
        (i.action !== undefined
          ? actIn(i.action)
          : (i.issue.goals ?? []).some(goalIn) || (i.issue.actions ?? []).some(actIn)),
    ),
  );
}

function renderItems(kept: readonly HardItem[]): string[] {
  const out: string[] = [];
  const lists = new Map<LabelIssue, number[]>();
  for (const i of kept) {
    if (i.action === undefined)
      out.push(`[要求 ${i.issue.req}] ${i.issue.target}：${i.issue.problem}`);
    else lists.set(i.issue, [...(lists.get(i.issue) ?? []), i.action]);
  }
  for (const [x, acts] of lists) {
    const n = narrowIssue(x, acts);
    out.push(`[要求 ${n.req}] ${n.target}：${n.problem}`);
  }
  return out;
}

/** Hard rule issues newly introduced between `before` and `after`. */
export function newHardIssues(
  actions: readonly Action[],
  before: WorkingLabels,
  after: WorkingLabels,
): string[] {
  const known = new Set(hardItems(actions, before).map((i) => i.key));
  return renderItems(hardItems(actions, after).filter((i) => !known.has(i.key)));
}

/**
 * Program guards after a consolidation: flatten new single-child wrappers without actions, repair
 * evidence, and verify that nothing outside the subtree changed.
 */
export function sanitizeSubtree(
  top: string,
  original: WorkingLabels,
  candidate: WorkingLabels,
  candidateState: WorkingState,
  actions: readonly Action[],
  /** The line an action is shown with; a quote may come from it as well as the description. */
  line: (n: number) => string,
): { labels: WorkingLabels; state: WorkingState; violations: string[] } {
  const L2 = structuredClone(candidate),
    S2 = structuredClone(candidateState);
  const before = treeMetrics(original);
  const origSub = new Set(before.subtree.get(top) ?? [top]);
  const origActs = before.subActs.get(top) ?? [];
  for (let changed = true; changed;) {
    changed = false;
    const m = treeMetrics(L2);
    for (const gid of m.subtree.get(top) ?? []) {
      if (gid === top || before.goals.has(gid)) continue;
      const g = m.goals.get(gid);
      if (!g || g.status === 'failed') continue;
      const ch = m.kids.get(gid) ?? [];
      if ((m.direct.get(gid) ?? []).length || !ch.length) continue;
      const par = typeof g.parent === 'string' && m.goals.has(g.parent) ? g.parent : null;
      const parDirect =
        par == null
          ? 0
          : (m.direct.get(par) ?? []).filter(
              (i) => !(m.goals.get(par)!.parent == null && actions[i - 1]?.kind === 'user'),
            ).length;
      const singleShell = ch.length === 1;
      const redundantFullWrap =
        ch.length >= 2 && par != null && (m.kids.get(par) ?? []).length === 1 && parDirect === 0;
      if (!singleShell && !redundantFullWrap) continue;
      for (const c of ch) m.goals.get(c)!.parent = g.parent;
      const repl = singleShell ? ch[0]! : par!;
      L2.order = (L2.order ?? []).flatMap((o) => {
        const b = o.before === gid ? repl : o.before,
          a = o.after === gid ? repl : o.after;
        return b === a ? [] : [{ ...o, before: b, after: a }];
      });
      L2.goals = L2.goals.filter((x) => x.id !== gid);
      delete S2[gid];
      changed = true;
      break;
    }
  }
  {
    const m = treeMetrics(L2);
    const subSet = new Set(m.subtree.get(top) ?? [top]);
    const chain = (gid: string): string[] => {
      const path = [gid];
      const visited = new Set([gid]);
      let cur = m.goals.get(gid)?.parent;
      while (typeof cur === 'string' && m.goals.has(cur) && !visited.has(cur)) {
        visited.add(cur);
        path.unshift(cur);
        cur = m.goals.get(cur)?.parent;
      }
      return path;
    };
    const adj = new Map<string, Set<string>>();
    const reaches = (src: string, dst: string): boolean => {
      const q = [src];
      const visited = new Set([src]);
      while (q.length) {
        const x = q.shift()!;
        for (const y of adj.get(x) ?? []) {
          if (y === dst) return true;
          if (!visited.has(y)) {
            visited.add(y);
            q.push(y);
          }
        }
      }
      return false;
    };
    const seen = new Set<string>();
    const kept: Row[] = [];
    const lifted: { row: Row; before: string; after: string }[] = [];
    for (const o of L2.order ?? []) {
      const b = o.before as string;
      const a = o.after as string;
      if (!m.goals.has(b) || !m.goals.has(a) || b === a) continue;
      if ((m.goals.get(b)!.parent ?? null) === (m.goals.get(a)!.parent ?? null)) {
        const key = JSON.stringify([b, a]);
        if (seen.has(key)) continue;
        seen.add(key);
        adj.set(b, new Set([...(adj.get(b) ?? []), a]));
        kept.push(o);
        continue;
      }
      const cb = chain(b);
      const ca = chain(a);
      if (cb[0] !== ca[0]) continue;
      let k = 0;
      while (k + 1 < cb.length && k + 1 < ca.length && cb[k + 1] === ca[k + 1]) k++;
      const lca = cb[k]!;
      if (!subSet.has(lca) || k + 1 >= cb.length || k + 1 >= ca.length) continue;
      lifted.push({ row: o, before: cb[k + 1]!, after: ca[k + 1]! });
    }
    for (const { row, before: b, after: a } of lifted) {
      const key = JSON.stringify([b, a]);
      if (seen.has(key) || reaches(a, b) || reaches(b, a)) continue;
      seen.add(key);
      adj.set(b, new Set([...(adj.get(b) ?? []), a]));
      kept.push({ ...row, before: b, after: a });
    }
    L2.order = kept;
  }
  const dumped = new GoalTree(L2, S2).dump();
  const labels = dumped.labels,
    state = dumped.state;
  const m = treeMetrics(labels);
  const sub = new Set(m.subtree.get(top) ?? []);
  const known = new Map(
    actions.map((a, i) => [i + 1, [a.description.replace(/\s+/gu, ' '), line(i + 1)]]),
  );
  const clean = (evs: unknown, fallback: number | undefined): Row[] => {
    const out: Row[] = [];
    for (const e of Array.isArray(evs) ? evs : []) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      const row = e as Row;
      if ('material' in row) out.push(row);
      else if (known.has(row.action as number)) {
        const q = oneLine(row.quote);
        const quoted = q && known.get(row.action as number)!.some((text) => text.includes(q));
        out.push(quoted ? row : { action: row.action });
      }
    }
    if (!out.length && fallback !== undefined) out.push({ action: fallback });
    return out;
  };
  for (const g of labels.goals) {
    const gid = g.id as string;
    if (!sub.has(gid)) continue;
    const fallback = m.subActs.get(gid)?.[0];
    g.evidence = clean(g.evidence, fallback);
    for (const r of Array.isArray(g.requires) ? g.requires : [])
      if (r && typeof r === 'object' && !Array.isArray(r))
        (r as Row).evidence = clean((r as Row).evidence, fallback);
    if (!str(state[gid]?.progress).trim())
      state[gid] = { progress: head(str(g.summary) || str(g.name) || '已整理', 160) };
  }

  const violations: string[] = [];
  const orig = before.goals;
  if (!m.goals.has(top)) violations.push(`要整理的子树根节点 ${top} 被删掉了`);
  else if ((m.goals.get(top)!.parent ?? null) !== (orig.get(top)!.parent ?? null))
    violations.push(
      `${top} 自身的 parent 被改成了 ${str(m.goals.get(top)!.parent ?? 'None')}，要求保持 ${str(orig.get(top)!.parent ?? 'None')}`,
    );
  for (const [gid, og] of orig) {
    if (origSub.has(gid)) continue;
    const ng = m.goals.get(gid);
    if (!ng) violations.push(`子树外的节点 ${gid} 被删除`);
    else if ((ng.parent ?? null) !== (og.parent ?? null) || ng.name !== og.name)
      violations.push(`子树外的节点 ${gid} 被修改了 parent 或 name`);
  }
  const origLab = new Map(original.labels.map((l) => [Number(l.action), l.goal ?? null]));
  const newLab = new Map(labels.labels.map((l) => [Number(l.action), l.goal ?? null]));
  const outside = [...origLab]
    .filter(([i, g]) => !origSub.has(g as string) && (newLab.get(i) ?? null) !== g)
    .map(([i]) => i);
  if (outside.length)
    violations.push(`子树外的动作被改了归属：${JSON.stringify(outside.slice(0, 10))}`);
  const leaked = origActs.filter(
    (i) => !sub.has(newLab.get(i) as string) && origSub.has(origLab.get(i) as string),
  );
  if (leaked.length)
    violations.push(`属于子树 ${top} 的动作被标到了子树外：${JSON.stringify(leaked.slice(0, 10))}`);
  violations.push(...blockingIssues(top, original, labels, actions));
  return { labels, state, violations };
}

export interface ReorgInput {
  readonly labels: WorkingLabels;
  readonly state: WorkingState;
  readonly used: readonly string[];
  /** Box names shown so far, by goal id. */
  readonly boxes: Readonly<Record<string, string>>;
  readonly actions: readonly Action[];
  readonly rows: readonly ActionRow[];
  readonly line: (n: number) => string;
  readonly intents: ReadonlyMap<number, readonly string[]>;
  readonly documents: readonly DocumentSnapshot[];
  readonly last: boolean;
}

export interface ReorgOutcome {
  readonly labels: WorkingLabels;
  readonly state: WorkingState;
  readonly changes: readonly Row[];
  readonly used: readonly string[];
  readonly record: ReorgRecord;
}

const FIX = `程序执行并检查你的操作后发现以下问题（子树外不可改动、不可出现无推进动作的目标或断链）：
{issues}

请基于你刚才的操作，只输出补救这些问题的 \`\`\`ops 代码块（不用解释）：`;

/** One consolidation in a single tool-free call; one fix round, then roll back on violations. */
export async function runReorg(
  plan: PlannedReorg,
  input: ReorgInput,
  options: ReorganizerOptions,
  context: SessionStageContext,
): Promise<ReorgOutcome> {
  const { goal: top, mode } = plan;
  const { labels: L, state: S, rows, last } = input;
  const keep = (record: Omit<ReorgRecord, keyof PlannedReorg>): ReorgOutcome => ({
    labels: L,
    state: S,
    changes: [],
    used: input.used,
    record: { ...plan, ...record },
  });
  const m = treeMetrics(L);
  const sub = new Set(m.subtree.get(top) ?? [top]);
  const all = m.subActs.get(top) ?? [];
  if (!all.length) return keep({ rolledBack: false, skipped: true });
  const lo = all[0]!,
    hi = all.at(-1)!;
  const upto = rows.at(-1)?.n ?? hi;
  const byN = new Map(rows.map((a) => [a.n, a]));
  const labels = new Map(L.labels.map((l) => [Number(l.action), l]));
  const settled = autoSettled(L);
  const pack = buildConsolidationPack(
    rows,
    input.documents,
    lo,
    hi,
    upto,
    mode === 'skeleton' ? 5 : 4,
    mode === 'skeleton' ? 8500 : 6500,
  );
  const known = blockingIssues(top, L, L, input.actions);
  const subtree =
    subtreeMarkdown(top, L, S, input.boxes, byN, mode, upto, last) +
    (known.length
      ? `\n## 程序检查在这棵子树里已发现的问题（这次整理要一并修好）\n\n${known.map((x) => '- ' + x).join('\n')}\n`
      : '');
  const containers = new Set(
    [...sub].filter((g) => m.kids.get(g)?.length || (m.direct.get(g) ?? []).length <= 2),
  );
  let ids: number[];
  if (mode === 'action') ids = all;
  else {
    ids = [];
    for (const g of sub) {
      const own = m.direct.get(g) ?? [];
      if (m.kids.get(g)?.length || own.length <= 3) ids.push(...own);
      ids.push(...own.filter((i) => settled.has(i)));
    }
  }
  const table = actionsMarkdown(
    ids,
    byN,
    input.line,
    input.intents,
    labels,
    settled,
    containers,
    mode === 'action'
      ? `子树 ${top} 的全部动作（${lo}–${hi}）`
      : `子树 ${top} 容器层与零散节点的直接动作（已成型叶模块明细已省略）`,
  );
  let maxGoal = 0;
  for (const id of [...input.used, ...m.goals.keys()]) {
    const x = /^g(\d+)$/u.exec(id);
    if (x) maxGoal = Math.max(maxGoal, Number(x[1]));
  }
  const system =
    reorgSystem(
      top,
      m.goals.get(top)!.parent == null,
      mode,
      maxGoal + 1,
      lo,
      hi,
      options.definition,
      options.ops,
    ) + languageRule(context.locale);
  const prompt =
    `触发原因：${plan.reason}。\n\n` +
    `<file name="top_down_context.md">\n${pack.text.trimEnd()}\n</file>\n\n` +
    `<file name="subtree.md">\n${subtree.trimEnd()}\n</file>\n\n` +
    `<file name="actions.md">\n${table.trimEnd()}\n</file>\n\n` +
    `请直接输出整理 \`${top}\` 的 \`\`\`ops 代码块（不要其它解释文字）。`;
  const base = { documents: pack.documents, system, prompt };
  const calls = modelCaller(
    options.provider,
    context,
    options.attempts ?? 3,
    options.retryDelayMs ?? 10_000,
    options.timeoutMs,
  );
  const request = {
    ...(options.model === undefined ? {} : { model: options.model }),
    maxOutputTokens: options.maxOutputTokens,
    ...(options.effort ? { effort: options.effort } : {}),
    messages: [
      { role: 'system' as const, content: system },
      { role: 'user' as const, content: prompt },
    ],
  };
  let conversation: Awaited<ReturnType<typeof calls.conversation>>;
  try {
    conversation = await calls.conversation(request);
  } catch (error) {
    if (context.signal.aborted) throw error;
    return keep({ rolledBack: true, error: 'agent_call_failed', ...base });
  }
  const valid = new Set(Array.from({ length: upto }, (_, i) => i + 1));
  const answers = [conversation.answer];
  try {
    let tree = new GoalTree(structuredClone(L), structuredClone(S), input.used);
    const check = (answer: string) => {
      const parsed = parseOps(answer);
      const errors = [...parsed.errors, ...tree.apply(parsed.ops, valid)];
      const dump = tree.dump();
      const done = sanitizeSubtree(top, L, dump.labels, dump.state, input.actions, input.line);
      return { ...done, ops: parsed.ops, errors, changes: dump.changes };
    };
    let got = check(conversation.answer);
    let ops = got.ops.length,
      opErrors = got.errors,
      fixRound = false;
    if (got.violations.length) {
      fixRound = true;
      const issues = [...opErrors, ...got.violations]
        .slice(0, 15)
        .map((x) => '- ' + x)
        .join('\n');
      const previous = got;
      tree = new GoalTree(structuredClone(got.labels), structuredClone(got.state), tree.used);
      const answer = await conversation.follow(FIX.replace('{issues}', () => issues));
      if (answer !== undefined) {
        answers.push(answer);
        got = check(answer);
        got = { ...got, changes: [...previous.changes, ...got.changes] };
        ops += got.ops.length;
        opErrors = [...opErrors, ...got.errors];
      }
    }
    if (got.violations.length)
      return keep({
        rolledBack: true,
        ops,
        opErrors,
        fixRound,
        violations: got.violations,
        ...base,
        answers,
      });
    const after = treeMetrics(got.labels);
    const state = structuredClone(reorgState(got.labels));
    const nodes = { ...((state.nodes ?? {}) as Record<string, Row>) };
    const stamped =
      mode === 'action'
        ? (after.subtree.get(top) ?? [top])
        : [
            top,
            ...(after.kids.get(top) ?? []).filter((c) => {
              const sa = after.subActs.get(c);
              return !!sa?.length && (upto - sa.at(-1)! >= 16 || last);
            }),
          ];
    for (const nid of stamped) {
      const isNodeRoot = after.goals.get(nid)?.parent == null;
      const sa = (after.subActs.get(nid) ?? []).filter(
        (i) => !(isNodeRoot && byN.get(i)?.kind === 'user'),
      );
      nodes[nid] = {
        act_count: sa.length,
        hi: sa.at(-1) ?? 0,
        n_kids: (after.kids.get(nid) ?? []).length,
        mode,
        reorg_count: Number(nodes[nid]?.reorg_count ?? 0) + (nid === top ? 1 : 0),
      };
    }
    state.nodes = nodes;
    if (mode === 'action') {
      const inside = new Set(after.subActs.get(top) ?? []);
      state.auto_settled = [...autoSettled(got.labels)]
        .filter((i) => !inside.has(i))
        .sort((a, b) => a - b);
    }
    const labelsOut: WorkingLabels = { ...got.labels, reorg_state: state };
    const old = new Map(L.goals.map((g) => [g.id as string, g]));
    const changedGoals = labelsOut.goals
      .filter((g) => {
        const o = old.get(g.id as string);
        return (
          !o ||
          (g.parent ?? null) !== (o.parent ?? null) ||
          g.name !== o.name ||
          g.summary !== o.summary
        );
      })
      .map((g) => g.id as string);
    return {
      labels: labelsOut,
      state: got.state,
      changes: got.changes,
      used: [...new Set([...tree.used, ...labelsOut.goals.map((g) => g.id as string)])].sort(),
      record: {
        ...plan,
        rolledBack: false,
        ops,
        opErrors,
        fixRound,
        changedGoals,
        ...base,
        answers,
      },
    };
  } finally {
    await conversation.close();
  }
}
