import type { Action } from '@tracemetis/contracts';
import type { SessionStageContext } from './context.js';
import {
  GoalTree,
  Item,
  isRow,
  oneLine,
  parseOps,
  ranges,
  trimMiddle,
  type Row,
} from './goal-ops.js';
import { newHardIssues, type ReorgRecord, type ReorganizerOptions } from './goal-reorg.js';
import { languageRule } from './language.js';
import { modelCaller } from './model-calls.js';
import type { ActionRow } from './working-brief.js';

const ROOTS_SYSTEM = `你是会话目标树的「顶层根目标复查员」。增量标注在只看到前文时，有时会把原本从属于某个根目标的前置问询、中途插步、验证排障或收尾交付误判成独立根目标；在收尾时，也可能发现某个根目标把本该平级独立的后续新目标吞成了子目标。请通盘审视全程用户输入时间线与当前各顶层根目标，做必要的顶层对齐。

判断唯一准则（手段-目的完备性检验，参见 <file name="GOAL_DEFINITION.md"> 第 3 节）：
1. **应当下挂或合并（把根 A 归到根 B 下面）**：
   - **前置问询或摸底**：A 只是开启 B 之前了解现状、核实条件、讨论方案或列计划，紧接着用户就发起了 B，A 本身不追求独立于 B 的交付结果 → 用 \`set\` 把 A 的 \`parent\` 设为 **在它之后的根 B**。
   - **中途插步、调整、验证或排障**：B 尚未真正收尾（例如 B 在 A 之后还继续推进，或 B 正处在待验证/遇到阻塞的阶段），A 是为了让 B 走通、补齐 B 所需的前置条件或运行支撑、调整 B 的做法/边界、验证 B 的效果，或针对 B 暴露出的问题做排障与解法设计 → 用 \`set\` 把 A 的 \`parent\` 设为 **根 B**。
   - **收尾与交付落地**：A 只是把紧邻根 B 刚做出的成果做保存、归档、同步或交付收尾，没有开启另一项独立目标 → 用 \`set\` 把 A 的 \`parent\` 设为 **根 B**（若 A 与 B 表达的是同一件事，可用 \`merge\` 并入 B）。
2. **必须保留为平级根（不要合并）**：
   - **先后独立目标（「拿 B 的产出做 C」）**：B 本身已经达成并具备独立完成标准（不靠 C 也算做完），C 是在 B 完成后开启的另一项有独立完成标准的新目标——哪怕 C 与 B 围绕同一个大项目、同一份材料，或者直接拿 B 的产出物作为输入去生成新结果，B 和 C 也是先后平级的两个根目标，**不要因为共享背景或上下游衔接就把 C 并进 B，也不要把 B 并进 C**。
   - **转向无关事项**：两件事追求互不从属的不同结果状态。
3. **收尾时的上提拆根（仅当输入列出「可上提的直接子目标」时可用）**：
   - 如果某个根 B 下面的直接子目标 K 由明确的用户新指令触发，且在 K 开始前 B 本身已经成立，K 并不是达成/验证/收尾 B 的手段，而是在追求另一项有独立完成标准的新结果（例如拿 B 的产出继续做下一件独立交付物） → 用 \`set\` 把 K 的 \`parent\` 设为 \`null\`，上提为顶层根目标。若原父根 B 下还有紧邻的前置问询或收尾交付直接子目标本就属于 K，一并用 \`set\` 把它们的 \`parent\` 改为 K。
   - 如果 K 只是达成、调整、验证、排障或收尾 B 的一个阶段，即使动作很多，也必须留在 B 下面，不要拆根。
4. **硬性边界**：
   - **不看动作多少**：根目标可以只有寥寥几步，子目标也可以有上百步；只看手段-目的关系与完成标准是否独立。
   - **只动顶层**：只允许对顶层根目标做 \`set\`（改 \`parent\` 为另一个根目标 id，必要时顺带微调 \`name\`）、\`merge\`（根并入根）、\`order\` / \`unorder\`（平级根之间），以及在收尾复查时把列出的直接子目标 \`set\` 为 \`parent: null\`（或把错挂在某根下的直接子目标改挂到实际归属的相邻顶层根下面）。不要增删或改动各子树内部更深层的节点、动作标注、要求或约束。
   - 如果当前顶层根目标划分已经合理，输出空的 \`\`\`ops 代码块即可。

只输出一个 \`\`\`ops 代码块，每行一条 JSON 操作，不要在代码块外写解释。`;

interface PriorTurn {
  readonly action: number;
  readonly decision: 'new_root' | 'existing';
  readonly root?: string;
  readonly closest?: string;
  readonly continue?: boolean;
}

function mainRoots(tree: GoalTree): string[] {
  return tree.sortedIds().filter((id) => {
    const g = tree.goals.get(id)!;
    return g.parent == null && !g.side;
  });
}

/** Lock every current main root so incremental labeling ops cannot bury or delete it. */
export function syncLockedRoots(tree: GoalTree): void {
  tree.lockedRoots.clear();
  for (const id of mainRoots(tree)) tree.lockedRoots.add(id);
}

function kidsOf(tree: GoalTree, pid: string): string[] {
  return tree.sortedIds().filter((id) => tree.goals.get(id)!.parent === pid);
}

function rootAncestor(tree: GoalTree, gid: string): string | undefined {
  let cur: string | undefined = gid;
  const seen = new Set<string>();
  while (cur && tree.goals.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const parent: unknown = tree.goals.get(cur)!.parent;
    if (typeof parent !== 'string' || !tree.goals.has(parent)) return cur;
    cur = parent;
  }
  return undefined;
}

function subtreeIds(tree: GoalTree, root: string): string[] {
  const out = [root];
  for (let i = 0; i < out.length; i++) out.push(...kidsOf(tree, out[i]!));
  return out;
}

function subtreeActions(tree: GoalTree, root: string): number[] {
  const sub = new Set(subtreeIds(tree, root));
  const acts: number[] = [];
  for (const [a, l] of tree.labels) if (typeof l.goal === 'string' && sub.has(l.goal)) acts.push(a);
  return acts.sort((x, y) => x - y);
}

function evidenceActions(row: Row): number[] {
  const out: number[] = [];
  const collect = (ev: unknown) => {
    for (const x of Array.isArray(ev) ? ev : []) {
      const v = x instanceof Item ? x.v : x;
      if (isRow(v) && typeof v.action === 'number') out.push(v.action);
    }
  };
  collect(row.evidence);
  for (const r of (row.requires as Item[] | undefined) ?? []) if (isRow(r.v)) collect(r.v.evidence);
  return [...new Set(out)].sort((a, b) => a - b);
}

function originAction(tree: GoalTree, gid: string): number | undefined {
  const g = tree.goals.get(gid);
  if (!g) return undefined;
  const ev = evidenceActions(g);
  if (ev.length) return ev[0];
  return subtreeActions(tree, gid)[0];
}

function priorTurnsOf(tree: GoalTree): PriorTurn[] {
  return Array.isArray(tree.extra.user_turns)
    ? (tree.extra.user_turns as PriorTurn[]).filter(
        (t) => t && typeof t.action === 'number' && typeof t.decision === 'string',
      )
    : [];
}

/** Map each user action index to the current root that owns it, if determinable. */
function userOwners(
  tree: GoalTree,
  rows: readonly ActionRow[],
): Map<number, { root: string; origin: boolean; cont: boolean }> {
  const out = new Map<number, { root: string; origin: boolean; cont: boolean }>();
  const roots = mainRoots(tree);
  const origins = new Map<number, string>();
  for (const r of roots) {
    const o = originAction(tree, r);
    if (o !== undefined && !origins.has(o)) origins.set(o, r);
  }
  const turnsByAct = new Map(priorTurnsOf(tree).map((t) => [t.action, t]));
  const evidenceOwner = new Map<number, string>();
  for (const gid of tree.sortedIds()) {
    const anc = rootAncestor(tree, gid);
    if (!anc) continue;
    for (const a of evidenceActions(tree.goals.get(gid)!))
      if (!evidenceOwner.has(a)) evidenceOwner.set(a, anc);
  }
  for (const r of rows) {
    if (r.kind !== 'user') continue;
    const t = turnsByAct.get(r.n);
    const cont = !!t?.continue;
    if (origins.has(r.n)) {
      out.set(r.n, { root: origins.get(r.n)!, origin: true, cont: false });
      continue;
    }
    const viaLabel = (() => {
      const g = tree.labels.get(r.n)?.goal;
      return typeof g === 'string' ? rootAncestor(tree, g) : undefined;
    })();
    const viaTurn = (() => {
      const ref = t?.root ?? t?.closest;
      return typeof ref === 'string' ? rootAncestor(tree, ref) : undefined;
    })();
    const owner = evidenceOwner.get(r.n) ?? viaLabel ?? viaTurn;
    if (owner) out.set(r.n, { root: owner, origin: false, cont });
  }
  return out;
}

function userRequestsIn(tree: GoalTree, root: string, rows?: readonly ActionRow[]): number[] {
  const sub = new Set(subtreeIds(tree, root));
  const acts = new Set<number>();
  for (const id of sub) for (const a of evidenceActions(tree.goals.get(id)!)) acts.add(a);
  for (const t of priorTurnsOf(tree)) {
    if (t.continue) continue;
    const ref = t.root ?? t.closest;
    if (typeof ref === 'string' && rootAncestor(tree, ref) === root) acts.add(t.action);
  }
  if (rows) {
    const users = new Set(rows.filter((r) => r.kind === 'user').map((r) => r.n));
    return [...acts].filter((a) => users.has(a)).sort((x, y) => x - y);
  }
  return [...acts].sort((a, b) => a - b);
}

/** Render the compact overview of user turns and top-level roots for alignment review. */
export function renderRootsView(tree: GoalTree, rows: readonly ActionRow[], last: boolean): string {
  const byIndex = new Map(rows.map((r) => [r.n, r]));
  const roots = mainRoots(tree);
  const owners = userOwners(tree, rows);
  const userRows = rows.filter((r) => r.kind === 'user');
  const lines = [
    `# 顶层根目标复查（${last ? '全会话收尾复查' : '阶段性复查'}）`,
    '',
    `当前共有 ${roots.length} 个主线顶层根目标。请结合全程用户输入时间线与各根目标内容，检查顶层根目标之间是否存在误拆（应下挂/合并）${last ? '或漏拆（应把列出的直接子目标上提为独立根）' : ''}。`,
    '',
    '## 全程用户输入时间线',
    '',
  ];
  for (const u of userRows) {
    const info = owners.get(u.n);
    const tag = info
      ? info.origin
        ? `［立根 **${info.root}**］`
        : `［归属 **${info.root}**${info.cont ? ' · 确认推进' : ''}］`
      : '';
    lines.push(`- 动作 ${u.n}${tag}：${trimMiddle(oneLine(u.description), 200)}`);
  }
  lines.push('', '## 当前顶层根目标', '');
  roots.forEach((id, idx) => {
    const g = tree.goals.get(id)!;
    const acts = subtreeActions(tree, id);
    const origin = originAction(tree, id);
    const userRow = origin !== undefined ? byIndex.get(origin) : undefined;
    const prog = tree.state.get(id)?.progress;
    const kids = kidsOf(tree, id);
    const followUps = userRows.filter((u) => {
      const info = owners.get(u.n);
      return info && info.root === id && !info.origin && !info.cont;
    });
    lines.push(
      `### ${idx + 1}. **${id}** ${oneLine(g.name)}（动作 ${acts.length ? ranges(acts) : '无'}，共 ${acts.length} 个动作）`,
    );
    if (userRow?.kind === 'user')
      lines.push(
        `- 起始用户输入（动作 ${origin}）：${trimMiddle(oneLine(userRow.description), 300)}`,
      );
    if (followUps.length)
      lines.push(
        `- 后续并入的用户要求：${followUps
          .slice(-4)
          .map((u) => `动作 ${u.n}「${trimMiddle(oneLine(u.description), 120)}」`)
          .join('；')}`,
      );
    if (g.summary) lines.push(`- 当前结论：${trimMiddle(oneLine(g.summary), 220)}`);
    else if (prog) lines.push(`- 当前进展：${trimMiddle(oneLine(prog), 160)}`);
    if (kids.length) {
      lines.push('- 直接子目标：');
      for (const k of kids) {
        const kg = tree.goals.get(k)!;
        const ka = subtreeActions(tree, k);
        const ko = originAction(tree, k);
        const ku = ko !== undefined ? byIndex.get(ko) : undefined;
        const summary = kg.summary ? ` — ${trimMiddle(oneLine(kg.summary), 120)}` : '';
        lines.push(
          `  - **${k}** ${oneLine(kg.name)}（动作 ${ka.length ? ranges(ka) : '无'}）${summary}`,
        );
        if (last && ku?.kind === 'user' && ko !== origin)
          lines.push(
            `    触发该子目标的用户输入（动作 ${ko}）：${trimMiddle(oneLine(ku.description), 220)}`,
          );
      }
    }
    lines.push('');
  });
  if (last) {
    const promotable = promotableChildren(tree, rows);
    if (promotable.length) {
      lines.push('## 收尾复查可上提的直接子目标', '');
      lines.push(
        `以下直接子目标由后续用户输入触发：${promotable.map((id) => `**${id}**`).join('、')}。只有当它在父根目标自身已经成立后开启了另一项有独立完成标准的新目标时，才用 \`{"op":"set","id":"...","parent":null}\` 上提为根目标；若只是父根目标的推进、调整、验证、排障或收尾阶段，保持原样。`,
        '',
      );
    }
  }
  return lines.join('\n');
}

function promotableChildren(tree: GoalTree, rows?: readonly ActionRow[]): string[] {
  const userSet = rows ? new Set(rows.filter((r) => r.kind === 'user').map((r) => r.n)) : undefined;
  const out: string[] = [];
  for (const r of mainRoots(tree)) {
    const ro = originAction(tree, r);
    for (const k of kidsOf(tree, r)) {
      const ko = originAction(tree, k);
      if (ko !== undefined && ko !== ro && (!userSet || userSet.has(ko))) out.push(k);
    }
  }
  return out;
}

function checkedPairs(reorgState: Record<string, unknown>): Set<string> {
  const raw = reorgState.root_pairs;
  return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
}

/** Decide whether top-level root alignment needs to run at this batch boundary. */
export function planRootAlignment(
  tree: GoalTree,
  reorgState: Record<string, unknown>,
  last: boolean,
  rows?: readonly ActionRow[],
): {
  readonly roots: readonly string[];
  readonly pairs: readonly string[];
  readonly finalPass: boolean;
} | null {
  if (last && reorgState.roots_final_checked) return null;
  const roots = mainRoots(tree);
  const seen = checkedPairs(reorgState);
  const pairs: string[] = [];
  for (let i = 0; i < roots.length; i++)
    for (let j = i + 1; j < roots.length; j++) pairs.push(`${roots[i]}|${roots[j]}`);
  const unchecked = pairs.filter((p) => !seen.has(p));
  const splitCandidates = last
    ? roots.filter((r) => kidsOf(tree, r).length >= 2 && userRequestsIn(tree, r, rows).length >= 2)
    : [];
  const finalEligible =
    last && !reorgState.roots_final_checked && (roots.length >= 2 || splitCandidates.length >= 1);
  if (!unchecked.length && !splitCandidates.length && !finalEligible) return null;
  return { roots, pairs: [...new Set([...seen, ...pairs])], finalPass: last };
}

function freshGoalId(tree: GoalTree): string {
  let i = 1;
  while (tree.used.has('g' + i) || tree.goals.has('g' + i) || tree.cons.has('g' + i)) i++;
  return 'g' + i;
}

/**
 * Restore structural invariants after moving nodes into or out of the top-level root set:
 * 1. Drop stale `order` edges whose endpoints no longer share the same `parent`.
 * 2. Re-attach constraints whose `parent` was demoted below a root to their new root ancestor.
 * 3. Wrap direct non-user labels on newly promoted roots into a child subgoal so roots never own
 *    raw execution actions directly.
 */
function repairRootInvariants(
  tree: GoalTree,
  actions: readonly Action[],
  promoted: ReadonlySet<string>,
  reparented: ReadonlySet<string>,
): void {
  tree.order = tree.order.filter((o) => {
    const a = typeof o.before === 'string' ? tree.goals.get(o.before) : undefined;
    const b = typeof o.after === 'string' ? tree.goals.get(o.after) : undefined;
    return !!a && !!b && (a.parent ?? null) === (b.parent ?? null);
  });
  for (const [, c] of tree.cons) {
    if (typeof c.parent === 'string' && tree.goals.has(c.parent)) {
      if (tree.goals.get(c.parent)!.parent != null) {
        c.parent = rootAncestor(tree, c.parent) ?? null;
      }
    }
  }
  const byAct = new Map(actions.map((a, idx) => [idx + 1, a]));
  const valid = new Set(actions.map((_, idx) => idx + 1));
  for (const gid of promoted) {
    const g = tree.goals.get(gid);
    if (!g || g.parent != null) continue;
    const directNonUser = [...tree.labels.entries()]
      .filter(([a, l]) => l.goal === gid && byAct.get(a)?.kind !== 'user')
      .map(([a]) => a)
      .sort((x, y) => x - y);
    if (!directNonUser.length) continue;
    const ownKids = kidsOf(tree, gid).filter((kid) => !reparented.has(kid));
    if (ownKids.length) {
      const kidSpans = ownKids
        .map((kid) => ({ kid, acts: subtreeActions(tree, kid) }))
        .filter((x) => x.acts.length > 0);
      if (kidSpans.length) {
        tree.apply(
          directNonUser.map((a) => {
            const before = kidSpans.filter((x) => x.acts[0]! <= a);
            const target = before.length
              ? before.reduce((best, cur) => (cur.acts.at(-1)! >= best.acts.at(-1)! ? cur : best))
                  .kid
              : kidSpans[0]!.kid;
            return {
              op: 'label',
              action: a,
              goal: target,
              why: tree.labels.get(a)?.why ?? '推进该目标',
            };
          }),
          valid,
        );
        continue;
      }
    }
    const childId = freshGoalId(tree);
    const prog = tree.state.get(gid)?.progress;
    tree.apply(
      [
        {
          op: 'add',
          id: childId,
          parent: gid,
          name: g.name,
          summary: g.summary ?? '',
          ...(prog !== undefined ? { progress: prog } : {}),
          evidence: [{ action: directNonUser[0]! }],
        },
        ...directNonUser.map((a) => ({
          op: 'label',
          action: a,
          goal: childId,
          why: tree.labels.get(a)?.why ?? '执行该目标',
        })),
      ],
      valid,
    );
  }
}

function validateRootOps(
  ops: readonly Row[],
  roots: ReadonlySet<string>,
  promotable: ReadonlySet<string>,
  directChildParent: ReadonlyMap<string, string>,
): { errors: string[]; promoted: Set<string>; reparented: Set<string> } {
  const errors: string[] = [];
  const promoted = new Set<string>();
  const reparented = new Set<string>();
  const demoted = new Map<string, string>();
  for (const op of ops) {
    if (op.op === 'set' && typeof op.id === 'string' && promotable.has(op.id) && op.parent === null)
      promoted.add(op.id);
  }
  for (const op of ops) {
    if (op.op === 'set') {
      const id = typeof op.id === 'string' ? op.id : '';
      const keys = Object.keys(op).filter((k) => !['op', 'id', 'parent', 'name'].includes(k));
      if (keys.length) {
        errors.push(`根目标复查的 set 只允许改 parent 或 name，不允许改 ${keys.join('、')}`);
        continue;
      }
      if (roots.has(id)) {
        const p = op.parent;
        if (
          p !== undefined &&
          p !== null &&
          (typeof p !== 'string' || (!roots.has(p) && !promoted.has(p)) || p === id)
        )
          errors.push(`根目标 ${id} 的 parent 只能设为另一个顶层根目标`);
        else if (typeof p === 'string') {
          demoted.set(id, p);
          reparented.add(id);
        }
        continue;
      }
      if (promotable.has(id) && op.parent === null) continue;
      const oldParent = directChildParent.get(id);
      if (
        oldParent &&
        typeof op.parent === 'string' &&
        (roots.has(op.parent) || promoted.has(op.parent)) &&
        op.parent !== id &&
        op.parent !== oldParent
      ) {
        reparented.add(id);
        continue;
      }
      errors.push(`根目标复查不能修改非顶层节点 ${id || '(空)'}`);
      continue;
    }
    if (op.op === 'merge') {
      const from = typeof op.from === 'string' ? op.from : '';
      const into = typeof op.into === 'string' ? op.into : '';
      if (!roots.has(from) || !roots.has(into) || from === into)
        errors.push(`根目标复查的 merge 只能在两个不同顶层根目标之间进行`);
      else demoted.set(from, into);
      continue;
    }
    if (op.op === 'order' || op.op === 'unorder') {
      const b = typeof op.before === 'string' ? op.before : '';
      const a = typeof op.after === 'string' ? op.after : '';
      const top = (x: string) => (roots.has(x) && !demoted.has(x)) || promoted.has(x);
      if (op.op === 'order' && (!top(b) || !top(a) || b === a))
        errors.push(`根目标复查的 order 只能连在保留为顶层的两个不同根目标之间`);
      continue;
    }
    errors.push(`根目标复查只允许 set、merge、order、unorder，不允许 ${String(op.op)}`);
  }
  return { errors, promoted, reparented };
}

function systemText(definition: string, locale?: string): string {
  return (
    ROOTS_SYSTEM +
    (locale ? languageRule(locale) : '') +
    `\n\n<file name="GOAL_DEFINITION.md">\n${definition.trimEnd()}\n</file>\n`
  );
}

/** Review top-level roots and demote/merge non-independent roots (or promote swallowed ones at end). */
export async function checkRootAlignment(
  tree: GoalTree,
  actions: readonly Action[],
  rows: readonly ActionRow[],
  reorgState: Record<string, unknown>,
  last: boolean,
  options: ReorganizerOptions,
  context: SessionStageContext,
): Promise<ReorgRecord | null> {
  const plan = planRootAlignment(tree, reorgState, last, rows);
  if (!plan) return null;
  const view = renderRootsView(tree, rows, last);
  const calls = modelCaller(
    options.provider,
    context,
    options.attempts ?? 3,
    options.retryDelayMs ?? 10_000,
    options.timeoutMs,
  );
  const system = systemText(options.definition, context.locale);
  const rootSet = new Set(plan.roots);
  const promotable = last ? new Set(promotableChildren(tree, rows)) : new Set<string>();
  const directChildParent = new Map<string, string>();
  if (last) {
    for (const r of plan.roots) for (const k of kidsOf(tree, r)) directChildParent.set(k, r);
  }
  const valid = new Set(actions.map((_, i) => i + 1));
  const beforeDump = tree.dump();
  const before = beforeDump.labels;
  const beforeState = beforeDump.state;
  const beforeUsed = [...tree.used];

  const markChecked = () => {
    reorgState.root_pairs = [...plan.pairs];
    if (plan.finalPass) reorgState.roots_final_checked = true;
  };

  const attempt = (raw: string) => {
    const parsed = parseOps(raw);
    if (parsed.errors.length)
      return { ok: false as const, errors: parsed.errors, violations: [] as string[], ops: 0 };
    if (!parsed.ops.length) return { ok: true as const, after: null, ops: 0 };
    const {
      errors: scopeErrors,
      promoted,
      reparented,
    } = validateRootOps(parsed.ops.filter(isRow), rootSet, promotable, directChildParent);
    if (scopeErrors.length)
      return {
        ok: false as const,
        errors: scopeErrors,
        violations: [] as string[],
        ops: parsed.ops.length,
      };
    const after = new GoalTree(structuredClone(before), structuredClone(beforeState), beforeUsed);
    const opErrors = after.apply(parsed.ops, valid);
    if (opErrors.length)
      return {
        ok: false as const,
        errors: opErrors,
        violations: [] as string[],
        ops: parsed.ops.length,
      };
    repairRootInvariants(after, actions, promoted, reparented);
    const afterDump = after.dump();
    const violations = newHardIssues(actions, before, afterDump.labels);
    if (violations.length)
      return {
        ok: false as const,
        errors: [] as string[],
        violations,
        ops: parsed.ops.length,
      };
    return { ok: true as const, after, ops: parsed.ops.length };
  };

  const request = {
    ...(options.model === undefined ? {} : { model: options.model }),
    maxOutputTokens: options.maxOutputTokens,
    ...(options.effort ? { effort: options.effort } : {}),
    messages: [
      { role: 'system' as const, content: system },
      { role: 'user' as const, content: view },
    ],
  };

  let conversation: Awaited<ReturnType<typeof calls.conversation>>;
  try {
    conversation = await calls.conversation(request);
  } catch (err) {
    if (context.signal.aborted) throw err;
    return {
      goal: 'roots',
      mode: 'roots',
      reason: `顶层根目标复查（${plan.roots.join(', ')}）`,
      rolledBack: true,
      error: (err as Error).message || String(err),
      system,
      prompt: view,
      answers: [],
    };
  }

  const answers = [conversation.answer];
  let res = attempt(conversation.answer);
  let fixRound = false;
  try {
    if (!res.ok) {
      fixRound = true;
      const feedback = [
        '上一次操作有以下问题，请修正后只输出一个完整的 ```ops 代码块（若无需调整可输出空代码块）：',
        ...res.errors.map((e) => `- 操作错误：${e}`),
        ...res.violations.map((v) => `- 结构硬规则违规：${v}`),
      ].join('\n');
      const fixed = await conversation.follow(feedback);
      if (fixed !== undefined) {
        answers.push(fixed);
        res = attempt(fixed);
      }
    }
  } finally {
    await conversation.close();
  }

  if (!res.ok) {
    return {
      goal: 'roots',
      mode: 'roots',
      reason: `顶层根目标复查（${plan.roots.join(', ')}）`,
      rolledBack: true,
      fixRound,
      ops: res.ops,
      opErrors: res.errors,
      violations: res.violations,
      system,
      prompt: view,
      answers,
    };
  }

  markChecked();
  if (!res.after) {
    return {
      goal: 'roots',
      mode: 'roots',
      reason: `顶层根目标复查（${plan.roots.join(', ')}）：保持不变`,
      rolledBack: false,
      fixRound,
      ops: 0,
      changedGoals: [],
      system,
      prompt: view,
      answers,
    };
  }

  const changedGoals = [...new Set([...tree.goals.keys(), ...res.after.goals.keys()])].filter(
    (id) => JSON.stringify(tree.goals.get(id)) !== JSON.stringify(res.after!.goals.get(id)),
  );
  tree.replaceFrom(res.after);
  syncLockedRoots(tree);
  const nowRoots = mainRoots(tree);
  const newPairs: string[] = [];
  for (let i = 0; i < nowRoots.length; i++)
    for (let j = i + 1; j < nowRoots.length; j++) newPairs.push(`${nowRoots[i]}|${nowRoots[j]}`);
  reorgState.root_pairs = [...new Set([...plan.pairs, ...newPairs])];

  return {
    goal: 'roots',
    mode: 'roots',
    reason: `顶层根目标复查（${plan.roots.join(', ')} → ${nowRoots.join(', ')}）`,
    rolledBack: false,
    fixRound,
    ops: res.ops,
    changedGoals,
    system,
    prompt: view,
    answers,
  };
}
