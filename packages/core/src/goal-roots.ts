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
import { languageOf, languageRule, punct } from './language.js';
import { modelCaller } from './model-calls.js';
import type { ActionRow } from './working-brief.js';
import { t, type MessageKey, type MessageLanguage } from './locales.gen.js';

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
export function renderRootsView(
  tree: GoalTree,
  rows: readonly ActionRow[],
  last: boolean,
  language: MessageLanguage = tree.language,
): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  const byIndex = new Map(rows.map((r) => [r.n, r]));
  const roots = mainRoots(tree);
  const owners = userOwners(tree, rows);
  const userRows = rows.filter((r) => r.kind === 'user');
  const lines = [
    msg('roots.lines.6', { p: last ? msg('roots.lines.4') : msg('roots.lines.3') }),
    '',
    msg('roots.lines.5', { length: roots.length, p: last ? msg('roots.lines.2') : '' }),
    '',
    msg('roots.lines.1'),
    '',
  ];
  for (const u of userRows) {
    const info = owners.get(u.n);
    const tag = info
      ? info.origin
        ? msg('roots.tag.2', { root: info.root })
        : msg('roots.tag.3', { root: info.root, p: info.cont ? msg('roots.tag.1') : '' })
      : '';
    lines.push(
      msg('roots.renderRootsView.11', { n: u.n, tag, p: trimMiddle(oneLine(u.description), 200) }),
    );
  }
  lines.push('', msg('roots.renderRootsView.10'), '');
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
      msg('roots.renderRootsView.14', {
        p: idx + 1,
        id,
        name: oneLine(g.name),
        p2: acts.length ? ranges(acts) : msg('roots.renderRootsView.4'),
        length: acts.length,
      }),
    );
    if (userRow?.kind === 'user')
      lines.push(
        msg('roots.renderRootsView.9', {
          origin,
          p: trimMiddle(oneLine(userRow.description), 300),
        }),
      );
    if (followUps.length)
      lines.push(
        msg('roots.renderRootsView.13', {
          p: followUps
            .slice(-4)
            .map((u) =>
              msg('roots.renderRootsView.8', {
                n: u.n,
                p: trimMiddle(oneLine(u.description), 120),
              }),
            )
            .join(p.semi),
        }),
      );
    if (g.summary)
      lines.push(msg('roots.renderRootsView.7', { p: trimMiddle(oneLine(g.summary), 220) }));
    else if (prog)
      lines.push(msg('roots.renderRootsView.6', { p: trimMiddle(oneLine(prog), 160) }));
    if (kids.length) {
      lines.push(msg('roots.renderRootsView.5'));
      for (const k of kids) {
        const kg = tree.goals.get(k)!;
        const ka = subtreeActions(tree, k);
        const ko = originAction(tree, k);
        const ku = ko !== undefined ? byIndex.get(ko) : undefined;
        const summary = kg.summary ? ` — ${trimMiddle(oneLine(kg.summary), 120)}` : '';
        lines.push(
          msg('roots.renderRootsView.12', {
            k,
            name: oneLine(kg.name),
            p: ka.length ? ranges(ka) : msg('roots.renderRootsView.4'),
            summary,
          }),
        );
        if (last && ku?.kind === 'user' && ko !== origin)
          lines.push(
            msg('roots.renderRootsView.3', { ko, p: trimMiddle(oneLine(ku.description), 220) }),
          );
      }
    }
    lines.push('');
  });
  if (last) {
    const promotable = promotableChildren(tree, rows);
    if (promotable.length) {
      lines.push(msg('roots.renderRootsView.2'), '');
      lines.push(
        msg('roots.renderRootsView.1', { p: promotable.map((id) => `**${id}**`).join(p.enum) }),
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
              why: tree.labels.get(a)?.why ?? t('roots.why.2', {}, tree.language),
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
          why: tree.labels.get(a)?.why ?? t('roots.why.1', {}, tree.language),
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
  language: MessageLanguage = 'zh',
): { errors: string[]; promoted: Set<string>; reparented: Set<string> } {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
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
        errors.push(msg('roots.validateRootOps.6', { p: keys.join(p.enum) }));
        continue;
      }
      if (roots.has(id)) {
        const par = op.parent;
        if (
          par !== undefined &&
          par !== null &&
          (typeof par !== 'string' || (!roots.has(par) && !promoted.has(par)) || par === id)
        )
          errors.push(msg('roots.validateRootOps.5', { id }));
        else if (typeof par === 'string') {
          demoted.set(id, par);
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
      errors.push(msg('roots.validateRootOps.7', { p: id || msg('roots.validateRootOps.4') }));
      continue;
    }
    if (op.op === 'merge') {
      const from = typeof op.from === 'string' ? op.from : '';
      const into = typeof op.into === 'string' ? op.into : '';
      if (!roots.has(from) || !roots.has(into) || from === into)
        errors.push(msg('roots.validateRootOps.3'));
      else demoted.set(from, into);
      continue;
    }
    if (op.op === 'order' || op.op === 'unorder') {
      const b = typeof op.before === 'string' ? op.before : '';
      const a = typeof op.after === 'string' ? op.after : '';
      const top = (x: string) => (roots.has(x) && !demoted.has(x)) || promoted.has(x);
      if (op.op === 'order' && (!top(b) || !top(a) || b === a))
        errors.push(msg('roots.validateRootOps.2'));
      continue;
    }
    errors.push(msg('roots.validateRootOps.1', { op: String(op.op) }));
  }
  return { errors, promoted, reparented };
}

function systemText(definition: string, locale?: string): string {
  const language: MessageLanguage = locale ? languageOf(locale) : 'zh';
  return (
    t('roots/roots-system', {}, language) +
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
  const language = languageOf(context.locale);
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const plan = planRootAlignment(tree, reorgState, last, rows);
  if (!plan) return null;
  const view = renderRootsView(tree, rows, last, language);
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
    const parsed = parseOps(raw, language);
    if (parsed.errors.length)
      return { ok: false as const, errors: parsed.errors, violations: [] as string[], ops: 0 };
    if (!parsed.ops.length) return { ok: true as const, after: null, ops: 0 };
    const {
      errors: scopeErrors,
      promoted,
      reparented,
    } = validateRootOps(parsed.ops.filter(isRow), rootSet, promotable, directChildParent, language);
    if (scopeErrors.length)
      return {
        ok: false as const,
        errors: scopeErrors,
        violations: [] as string[],
        ops: parsed.ops.length,
      };
    const after = new GoalTree(
      structuredClone(before),
      structuredClone(beforeState),
      beforeUsed,
      language,
    );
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
    const violations = newHardIssues(actions, before, afterDump.labels, language);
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
      reason: msg('roots.reason.3', { p: plan.roots.join(', ') }),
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
        msg('roots.feedback.3'),
        ...res.errors.map((e) => msg('roots.feedback.2', { e })),
        ...res.violations.map((v) => msg('roots.feedback.1', { v })),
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
      reason: msg('roots.reason.3', { p: plan.roots.join(', ') }),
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
      reason: msg('roots.reason.2', { p: plan.roots.join(', ') }),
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
    reason: msg('roots.reason.1', { p: plan.roots.join(', '), p2: nowRoots.join(', ') }),
    rolledBack: false,
    fixRound,
    ops: res.ops,
    changedGoals,
    system,
    prompt: view,
    answers,
  };
}
