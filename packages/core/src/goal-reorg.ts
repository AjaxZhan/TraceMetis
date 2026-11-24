import type { Action } from '@tracemetis/contracts';
import type { SessionStageContext } from './context.js';
import type { Effort, ModelProvider } from './ports.js';
import {
  GoalTree,
  REORG_HARD_CODES,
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
import { languageOf, languageRule, punct } from './language.js';
import { modelCaller } from './model-calls.js';
import { buildConsolidationPack, type ActionRow, type DocumentSnapshot } from './working-brief.js';
import { t, type MessageKey, type MessageLanguage } from './locales.gen.js';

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
  language: MessageLanguage = 'zh',
): PlannedReorg[] {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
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
      if (ch.length >= 6) reason = msg('reorg.planReorgs.6', { length: ch.length });
      else if (ownDirect >= 7 && ch.length >= 2) reason = msg('reorg.planReorgs.5', { ownDirect });
      else if (hasTrueAsymmetry(gid, kids, descCount) && (deltaKids >= 2 || prevActs === 0 || last))
        reason = msg('reorg.planReorgs.4', { dc });
      else if ((uCount >= 3 || settledCount >= 4) && dc >= 4)
        reason = msg('reorg.planReorgs.3', { uCount, settledCount });
    }
    if (
      !reason &&
      ch.length >= 8 &&
      quietKids >= 6 &&
      (deltaKids >= 4 || prevActs === 0) &&
      (!isRoot || last || qGap >= quietWindow)
    )
      reason = msg('reorg.planReorgs.2', { length: ch.length, quietKids });
    if (!reason && last && (ch.length >= 6 || hasTrueAsymmetry(gid, kids, descCount)))
      reason = msg('reorg.planReorgs.1', { deltaActs });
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
          msg('reorg.promoted.1', { gid, length: quietSibs.length }),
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

function parentContext(top: string, m: Metrics, language: MessageLanguage = 'zh'): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  const par = m.goals.get(top)!.parent;
  if (typeof par !== 'string' || !m.goals.has(par)) return msg('reorg.parentContext.3', { top });
  const sibs = (m.kids.get(par) ?? []).map((s) => {
    const sa = m.subActs.get(s) ?? [];
    const rng = sa.length ? msg('reorg.rng.1', { p: sa[0], p2: sa.at(-1) }) : msg('reorg.totS.1');
    return `  - **${s}** ${oneLine(m.goals.get(s)!.name)}${p.parens(rng)}${s === top ? msg('reorg.sibs.1') : ''}`;
  });
  return (
    msg('reorg.parentContext.2', { top }) +
    msg('reorg.parentContext.1', { p: par, name: oneLine(m.goals.get(par)!.name) }) +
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
  language: MessageLanguage = 'zh',
): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  const m = treeMetrics(L);
  const sub = new Set(m.subtree.get(top) ?? []);
  const out = [
    msg('reorg.out.3', { top, size: sub.size, mode }),
    '',
    parentContext(top, m, language),
    '',
    msg('reorg.out.2'),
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
      ...(boxes[gid] ? [msg('reorg.tags.4', { p: boxes[gid] })] : []),
      ...(g.status === 'failed' ? [msg('reorg.tags.3')] : []),
      ...(g.unrealized ? [msg('reorg.tags.2')] : []),
      ...(!last && gid !== top && tot.length && curEnd && curEnd - tot.at(-1)! <= 12
        ? [msg('reorg.tags.1')]
        : []),
    ];
    const tag = tags.length ? p.parens(tags.join(p.comma)) : '';
    const ownS = own.length
      ? msg('reorg.ownS.2', { length: own.length, own: ranges(own) })
      : msg('reorg.ownS.1');
    const totS = tot.length
      ? msg('reorg.totS.2', { length: tot.length, p: tot[0], p2: tot.at(-1) })
      : msg('reorg.totS.1');
    out.push(`${pad}- **${gid}** ${oneLine(g.name)}${tag}${p.bar}${ownS}${p.semi}${totS}`);
    if (g.summary) out.push(msg('reorg.walk.5', { pad, summary: oneLine(g.summary) }));
    const prog = S[gid]?.progress;
    if (prog && oneLine(prog) !== oneLine(g.summary))
      out.push(msg('reorg.walk.4', { pad, prog: oneLine(prog) }));
    const fs = files(m.kids.get(gid)?.length ? own : tot);
    if (fs.length) out.push(msg('reorg.walk.3', { pad, p: fs.slice(0, 5).join(', ') }));
    for (const [field, title] of [
      ['requires', msg('reorg.walk.2')],
      ['incidents', msg('reorg.walk.1')],
    ] as const)
      (Array.isArray(g[field]) ? (g[field] as unknown[]) : []).forEach((x, i) =>
        out.push(
          `${pad}  ${title} ${i + 1}${p.colon}${oneLine(x && typeof x === 'object' ? (x as Row).text : str(x))}`,
        ),
      );
    for (const c of m.kids.get(gid) ?? []) walk(c, d + 1);
  };
  walk(top, 0);
  const orders = (L.order ?? []).filter(
    (o) => sub.has(o.before as string) && sub.has(o.after as string),
  );
  if (orders.length) {
    out.push('', msg('reorg.subtreeMarkdown.3'), '');
    for (const o of orders)
      out.push(`- ${str(o.before)} → ${str(o.after)}${p.colon}${oneLine(o.why)}`);
  }
  const acts = new Set((m.subActs.get(top) ?? []).map((i) => `action ${i}`));
  const related = (L.uncertain ?? [])
    .map((u, j) => [j + 1, u] as const)
    .filter(([, u]) => [...aboutOf(u)].some((x) => sub.has(x) || acts.has(x)));
  if (related.length) {
    out.push('', msg('reorg.subtreeMarkdown.2'), '');
    for (const [j, u] of related)
      out.push(
        msg('reorg.subtreeMarkdown.1', {
          j,
          p: [...(Array.isArray(u.about) ? u.about : [])].map(String).join(p.enum),
          chosen: oneLine(u.chosen),
          alternative: oneLine(u.alternative),
          why: oneLine(u.why),
        }),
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
  language: MessageLanguage = 'zh',
): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const picked = [...new Set(ids)].sort((a, b) => a - b).filter((i) => rows.has(i));
  if (!picked.length) return msg('reorg/actions-markdown', { title });
  const out = [msg('reorg.out.1', { title, length: picked.length }), ''];
  for (const i of picked) {
    const l = labels.get(i) ?? {};
    const gid = typeof l.goal === 'string' ? l.goal : null;
    const base = head(line(i), 280);
    if (settled.has(i) || !!l.pending || (gid !== null && containers.has(gid))) {
      const flag = settled.has(i) || l.pending ? msg('reorg.flag.1') : '';
      out.push(msg('reorg.actionsMarkdown.4', { base, gid: String(gid), flag }));
      for (const ol of rows.get(i)!.outlines.slice(0, 1))
        out.push(msg('reorg.actionsMarkdown.3', { ol: head(ol, 140) }));
      const intent = intents.get(i);
      if (intent?.length) out.push(head(msg('reorg.actionsMarkdown.2') + intent.join(' | '), 160));
      if (l.why) out.push(msg('reorg.actionsMarkdown.1', { p: head(oneLine(l.why), 140) }));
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
  language: MessageLanguage = 'zh',
): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const modeText =
    mode === 'action'
      ? msg('reorg.modeText.2', { top, lo, hi })
      : msg('reorg.modeText.1', { top, lo, hi });
  const rootRule = root ? msg('reorg.rootRule.2', { top }) : msg('reorg.rootRule.1', { top });
  return msg('reorg/reorg-system', {
    top,
    modeText,
    rootRule,
    nextGoal,
    lo,
    p: definition.trimEnd(),
    p2: ops.trimEnd(),
  });
}

interface HardItem {
  readonly key: string;
  readonly issue: LabelIssue;
  readonly action?: number;
}

function hardItems(
  actions: readonly Action[],
  L: WorkingLabels,
  language: MessageLanguage = 'zh',
): HardItem[] {
  const out: HardItem[] = [];
  for (const x of checkLabels(actions, L, language)) {
    if (!x.code || !REORG_HARD_CODES.has(x.code)) continue;
    if (x.list)
      for (const a of x.actions ?? [])
        out.push({ key: `${x.req}|${x.list}|${a}`, issue: x, action: a });
    else
      out.push({
        key: `${x.req}|${x.code}|${x.target}|${(x.goals ?? []).join(',')}|${(x.actions ?? []).join(',')}`,
        issue: x,
      });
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
  language: MessageLanguage = 'zh',
): string[] {
  const subOf = (L: WorkingLabels) => new Set(treeMetrics(L).subtree.get(top) ?? [top]);
  const labOf = (L: WorkingLabels) =>
    new Map((L.labels ?? []).map((l) => [Number(l.action), l.goal as string]));
  const [subA, subB, labA, labB] = [subOf(before), subOf(after), labOf(before), labOf(after)];
  const goalIn = (g: string) => subA.has(g) || subB.has(g);
  const actIn = (a: number) => subA.has(labA.get(a)!) || subB.has(labB.get(a)!);
  const known = new Set(hardItems(actions, before, language).map((i) => i.key));
  return renderItems(
    hardItems(actions, after, language).filter(
      (i) =>
        !known.has(i.key) ||
        (i.action !== undefined
          ? actIn(i.action)
          : (i.issue.goals ?? []).some(goalIn) || (i.issue.actions ?? []).some(actIn)),
    ),
    language,
  );
}

function renderItems(kept: readonly HardItem[], language: MessageLanguage = 'zh'): string[] {
  const out: string[] = [];
  const lists = new Map<LabelIssue, number[]>();
  for (const i of kept) {
    if (i.action === undefined)
      out.push(
        t(
          'reorg.renderItems.1',
          {
            req: i.issue.req,
            target: i.issue.target,
            problem: i.issue.problem,
          },
          language,
        ),
      );
    else lists.set(i.issue, [...(lists.get(i.issue) ?? []), i.action]);
  }
  for (const [x, acts] of lists) {
    const n = narrowIssue(x, acts, language);
    out.push(
      t('reorg.renderItems.1', { req: n.req, target: n.target, problem: n.problem }, language),
    );
  }
  return out;
}

/** Hard rule issues newly introduced between `before` and `after`. */
export function newHardIssues(
  actions: readonly Action[],
  before: WorkingLabels,
  after: WorkingLabels,
  language: MessageLanguage = 'zh',
): string[] {
  const known = new Set(hardItems(actions, before, language).map((i) => i.key));
  return renderItems(
    hardItems(actions, after, language).filter((i) => !known.has(i.key)),
    language,
  );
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
  language: MessageLanguage = 'zh',
): { labels: WorkingLabels; state: WorkingState; violations: string[] } {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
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
  const dumped = new GoalTree(L2, S2, [], language).dump();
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
      state[gid] = {
        progress: head(str(g.summary) || str(g.name) || msg('reorg.progress.1'), 160),
      };
  }

  const violations: string[] = [];
  const orig = before.goals;
  if (!m.goals.has(top)) violations.push(msg('reorg.sanitizeSubtree.6', { top }));
  else if ((m.goals.get(top)!.parent ?? null) !== (orig.get(top)!.parent ?? null))
    violations.push(
      msg('reorg.sanitizeSubtree.5', {
        top,
        p: str(m.goals.get(top)!.parent ?? 'None'),
        p2: str(orig.get(top)!.parent ?? 'None'),
      }),
    );
  for (const [gid, og] of orig) {
    if (origSub.has(gid)) continue;
    const ng = m.goals.get(gid);
    if (!ng) violations.push(msg('reorg.sanitizeSubtree.4', { gid }));
    else if ((ng.parent ?? null) !== (og.parent ?? null) || ng.name !== og.name)
      violations.push(msg('reorg.sanitizeSubtree.3', { gid }));
  }
  const origLab = new Map(original.labels.map((l) => [Number(l.action), l.goal ?? null]));
  const newLab = new Map(labels.labels.map((l) => [Number(l.action), l.goal ?? null]));
  const outside = [...origLab]
    .filter(([i, g]) => !origSub.has(g as string) && (newLab.get(i) ?? null) !== g)
    .map(([i]) => i);
  if (outside.length)
    violations.push(msg('reorg.sanitizeSubtree.2', { p: JSON.stringify(outside.slice(0, 10)) }));
  const leaked = origActs.filter(
    (i) => !sub.has(newLab.get(i) as string) && origSub.has(origLab.get(i) as string),
  );
  if (leaked.length)
    violations.push(
      msg('reorg.sanitizeSubtree.1', { top, p: JSON.stringify(leaked.slice(0, 10)) }),
    );
  violations.push(...blockingIssues(top, original, labels, actions, language));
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

/** One consolidation in a single tool-free call; one fix round, then roll back on violations. */
export async function runReorg(
  plan: PlannedReorg,
  input: ReorgInput,
  options: ReorganizerOptions,
  context: SessionStageContext,
): Promise<ReorgOutcome> {
  const language = languageOf(context.locale);
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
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
    language,
  );
  const known = blockingIssues(top, L, L, input.actions, language);
  const subtree =
    subtreeMarkdown(top, L, S, input.boxes, byN, mode, upto, last, language) +
    (known.length ? msg('reorg/subtree', { p: known.map((x) => '- ' + x).join('\n') }) : '');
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
    mode === 'action' ? msg('reorg.table.2', { top, lo, hi }) : msg('reorg.table.1', { top }),
    language,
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
      language,
    ) + languageRule(context.locale);
  const prompt =
    msg('reorg/prompt', { reason: plan.reason }) +
    `<file name="top_down_context.md">\n${pack.text.trimEnd()}\n</file>\n\n` +
    `<file name="subtree.md">\n${subtree.trimEnd()}\n</file>\n\n` +
    `<file name="actions.md">\n${table.trimEnd()}\n</file>\n\n` +
    msg('reorg.prompt.1', { top });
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
    let tree = new GoalTree(structuredClone(L), structuredClone(S), input.used, language);
    const check = (answer: string) => {
      const parsed = parseOps(answer, language);
      const errors = [...parsed.errors, ...tree.apply(parsed.ops, valid)];
      const dump = tree.dump();
      const done = sanitizeSubtree(
        top,
        L,
        dump.labels,
        dump.state,
        input.actions,
        input.line,
        language,
      );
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
      tree = new GoalTree(
        structuredClone(got.labels),
        structuredClone(got.state),
        tree.used,
        language,
      );
      const answer = await conversation.follow(msg('reorg/fix').replace('{issues}', () => issues));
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
