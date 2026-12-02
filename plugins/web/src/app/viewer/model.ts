import type {
  Action,
  Constraint,
  ConstraintStatus,
  Goal,
  GoalStatus,
  TimelineFrame,
} from '@tracemetis/core';
import { reduceSiblingDag } from '../../shared/flow.js';
import type { SubagentSummary } from '../../shared/protocol.js';
import { localized, t } from '../i18n.js';

export interface GoalNode {
  readonly key: string;
  readonly id: string;
  readonly goal: Goal;
  readonly title: string;
  readonly result?: string;
  readonly parent: string | null;
  /** Ordered by explicit precedence units, then by first execution action. */
  readonly children: readonly string[];
  readonly depth: number;
  /** 1-based indexes of the actions assigned to this goal itself. */
  readonly direct: readonly number[];
  /** The user messages among `direct`. */
  readonly users: readonly number[];
  /** Delegated subagent invocations among `direct`. */
  readonly subagents: readonly SubagentSummary[];
  /** Delegated subagent invocations in this goal and its descendants. */
  readonly totalSubagents: number;
  /** Actions of the goal and its descendants. */
  readonly total: number;
  readonly descendants: number;
  /** Earliest action in the subtree; Infinity without actions. */
  readonly first: number;
  /** Earliest non-user action in the subtree (falling back to `first`). */
  readonly orderFirst: number;
  readonly latest: number;
  /** The goal or a descendant failed, fell short or recorded an incident. */
  readonly trouble: boolean;
  readonly constraints: readonly string[];
}

export interface ConstraintNode {
  readonly key: string;
  readonly id: string;
  readonly constraint: Constraint;
  readonly title: string;
  readonly result?: string;
  readonly direct: readonly number[];
  readonly subagents: readonly SubagentSummary[];
}

export interface TreeModel {
  readonly frame: TimelineFrame;
  readonly index: number;
  readonly goals: ReadonlyMap<string, GoalNode>;
  readonly constraints: ReadonlyMap<string, ConstraintNode>;
  readonly roots: readonly string[];
  readonly side: readonly string[];
  /** Constraints on the whole run. */
  readonly global: readonly string[];
  /** Owner key by 1-based action index, for actions the frame covers. */
  readonly owner: ReadonlyMap<number, string | null>;
  readonly actions: number;
  /** Subagents invoked within `frame.actions.to`. */
  readonly subagents: readonly SubagentSummary[];
  /** `a>b` when a transitively-reduced relation orders sibling a before sibling b. */
  readonly ordered: ReadonlySet<string>;
  /** Grouping tag per goal key so collapsed list stubs never mix ordered chains with unrelated items. */
  readonly unitGroup: ReadonlyMap<string, string>;
  /** Goal keys belonging to a non-linear branched flow component (fork / merge) of size <= 8. */
  readonly branchedUnitMembers: ReadonlySet<string>;
}

export const goalKey = (id: string) => `g:${id}`;
export const constraintKey = (id: string) => `c:${id}`;

/** The labeling only marks failures, so a finished run leaves every other goal `unknown`. */
export const STATUS_LABEL: Readonly<Record<GoalStatus | ConstraintStatus, string>> = localized(
  () => ({
    unknown: t('viewer.status.unknown'),
    active: t('viewer.status.active'),
    achieved: t('viewer.status.achieved'),
    'partially-achieved': t('viewer.status.partially-achieved'),
    failed: t('viewer.status.failed'),
    abandoned: t('viewer.status.abandoned'),
    'not-attempted': t('viewer.status.not-attempted'),
    held: t('viewer.status.held'),
    violated: t('viewer.status.violated'),
  }),
);

const troubled = new Set<GoalStatus>(['failed', 'abandoned', 'partially-achieved']);

export function buildModel(
  frame: TimelineFrame,
  index: number,
  actions: readonly Action[],
  allSubagents: readonly SubagentSummary[] = [],
): TreeModel {
  const { snapshot, labels } = frame;
  const actionIndex = new Map(actions.map((action, i) => [action.id, i + 1]));
  const goals = new Map(snapshot.goals.map((goal) => [goal.id, goal]));
  const direct = new Map<string, number[]>();
  const owner = new Map<number, string | null>();
  for (const assignment of snapshot.assignments) {
    const at = actionIndex.get(assignment.actionId);
    if (at === undefined || at > frame.actions.to) continue;
    const target = assignment.target;
    const key = !target
      ? null
      : target.kind === 'goal'
        ? goalKey(target.id)
        : constraintKey(target.id);
    owner.set(at, key);
    if (target) direct.set(key!, [...(direct.get(key!) ?? []), at]);
  }
  for (const list of direct.values()) list.sort((a, b) => a - b);

  const visibleSubagents = allSubagents.filter((sa) => sa.actionIndex <= frame.actions.to);
  const directSubagents = new Map<string, SubagentSummary[]>();
  for (const sa of visibleSubagents) {
    const key = owner.get(sa.actionIndex);
    if (key) directSubagents.set(key, [...(directSubagents.get(key) ?? []), sa]);
  }

  const children = new Map<string | null, string[]>();
  for (const goal of snapshot.goals) {
    const parent = goal.parentId && goals.has(goal.parentId) ? goal.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), goal.id]);
  }
  const scoped = new Map<string | null, string[]>();
  for (const constraint of snapshot.constraints) {
    const scope = constraint.goalId && goals.has(constraint.goalId) ? constraint.goalId : null;
    scoped.set(scope, [...(scoped.get(scope) ?? []), constraint.id]);
  }

  const edges = snapshot.relations.map((relation) =>
    relation.kind === 'precedes'
      ? ([relation.from, relation.to] as const)
      : ([relation.to, relation.from] as const),
  );

  // Subtree statistics, bottom-up.
  const stats = new Map<
    string,
    {
      total: number;
      descendants: number;
      totalSubagents: number;
      first: number;
      execFirst: number;
      latest: number;
      trouble: boolean;
    }
  >();
  const visit = (id: string, seen: Set<string>): void => {
    if (stats.has(id) || seen.has(id)) return;
    seen.add(id);
    const goal = goals.get(id)!;
    const own = direct.get(goalKey(id)) ?? [];
    const ownSubs = directSubagents.get(goalKey(id)) ?? [];
    const ownExec = own.find((i) => actions[i - 1]?.kind !== 'user') ?? Infinity;
    let total = own.length;
    let descendants = 0;
    let totalSubagents = ownSubs.length;
    let first = own[0] ?? Infinity;
    let execFirst = ownExec;
    let latest = own.at(-1) ?? 0;
    let trouble = troubled.has(goal.status) || goal.incidents.length > 0;
    for (const child of children.get(id) ?? []) {
      visit(child, seen);
      const s = stats.get(child);
      if (!s) continue;
      total += s.total;
      descendants += s.descendants + 1;
      totalSubagents += s.totalSubagents;
      first = Math.min(first, s.first);
      execFirst = Math.min(execFirst, s.execFirst);
      latest = Math.max(latest, s.latest);
      trouble ||= s.trouble;
    }
    stats.set(id, { total, descendants, totalSubagents, first, execFirst, latest, trouble });
  };
  for (const id of goals.keys()) visit(id, new Set());

  const firstOf = (id: string) => {
    const s = stats.get(id);
    if (!s) return Infinity;
    return Number.isFinite(s.execFirst) ? s.execFirst : s.first;
  };
  const ordered = new Set<string>();
  const unitGroup = new Map<string, string>();
  const branchedUnitMembers = new Set<string>();
  const assignUnits = (parentTag: string, ids: readonly string[]) => {
    const reduced = reduceSiblingDag(ids, firstOf, edges);
    const outDeg = new Map<string, number>();
    const inDeg = new Map<string, number>();
    for (const [a, b] of reduced.edges) {
      ordered.add(`${a}>${b}`);
      outDeg.set(a, (outDeg.get(a) ?? 0) + 1);
      inDeg.set(b, (inDeg.get(b) ?? 0) + 1);
    }
    const counts = new Map<number, number>();
    const branchedComps = new Set<number>();
    for (const [id, comp] of reduced.componentOf) {
      counts.set(comp, (counts.get(comp) ?? 0) + 1);
      if ((outDeg.get(id) ?? 0) > 1 || (inDeg.get(id) ?? 0) > 1) {
        branchedComps.add(comp);
      }
    }
    for (const [id, comp] of reduced.componentOf) {
      const len = counts.get(comp) ?? 0;
      const gk = goalKey(id);
      unitGroup.set(gk, len > 1 ? `${parentTag}:c${comp}` : `${parentTag}:standalone`);
      if (branchedComps.has(comp) && len <= 8) {
        branchedUnitMembers.add(gk);
      }
    }
    return reduced.orderedIds;
  };
  const nodes = new Map<string, GoalNode>();
  const build = (id: string, depth: number): void => {
    if (nodes.has(goalKey(id))) return;
    const goal = goals.get(id)!;
    const kids = assignUnits(id, children.get(id) ?? []);
    const label = labels[id];
    const s = stats.get(id)!;
    const own = direct.get(goalKey(id)) ?? [];
    nodes.set(goalKey(id), {
      key: goalKey(id),
      id,
      goal,
      title: label?.title || goal.title,
      ...(label?.result ? { result: label.result } : {}),
      parent: goal.parentId && goals.has(goal.parentId) ? goalKey(goal.parentId) : null,
      children: kids.map(goalKey),
      depth,
      direct: own,
      users: own.filter((i) => actions[i - 1]?.kind === 'user'),
      subagents: directSubagents.get(goalKey(id)) ?? [],
      totalSubagents: s.totalSubagents,
      total: s.total,
      descendants: s.descendants,
      first: s.first,
      orderFirst: Number.isFinite(s.execFirst) ? s.execFirst : s.first,
      latest: s.latest,
      trouble: s.trouble,
      constraints: (scoped.get(id) ?? []).map(constraintKey),
    });
    for (const kid of kids) build(kid, depth + 1);
  };
  const tops = assignUnits('root', children.get(null) ?? []);
  for (const id of tops) build(id, 0);
  // Goals in a parent cycle are unreachable from a root; show them as roots.
  for (const id of goals.keys()) if (!nodes.has(goalKey(id))) build(id, 0);

  const constraints = new Map<string, ConstraintNode>();
  for (const constraint of snapshot.constraints) {
    const label = labels[constraint.id];
    constraints.set(constraintKey(constraint.id), {
      key: constraintKey(constraint.id),
      id: constraint.id,
      constraint,
      title: label?.title || constraint.description,
      ...(label?.result ? { result: label.result } : {}),
      direct: direct.get(constraintKey(constraint.id)) ?? [],
      subagents: directSubagents.get(constraintKey(constraint.id)) ?? [],
    });
  }

  const roots = [...nodes.values()].filter((n) => n.depth === 0);
  return {
    frame,
    index,
    goals: nodes,
    constraints,
    roots: roots.filter((n) => n.goal.track !== 'side').map((n) => n.key),
    side: roots.filter((n) => n.goal.track === 'side').map((n) => n.key),
    global: (scoped.get(null) ?? []).map(constraintKey),
    owner,
    actions: frame.actions.to,
    subagents: visibleSubagents,
    ordered,
    unitGroup,
    branchedUnitMembers,
  };
}

export function ancestors(model: TreeModel, key: string): string[] {
  const path: string[] = [];
  let current = model.goals.get(key)?.parent ?? null;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    path.unshift(current);
    current = model.goals.get(current)?.parent ?? null;
  }
  return path;
}

/** Nearest goal that shows a constraint or goal key; constraints live with their scope. */
export function anchor(model: TreeModel, key: string): string | undefined {
  if (model.goals.has(key)) return key;
  const constraint = model.constraints.get(key)?.constraint;
  return constraint?.goalId ? goalKey(constraint.goalId) : undefined;
}

/** All action indexes in a goal's subtree, ascending. */
export function subtreeActions(model: TreeModel, key: string): number[] {
  const result: number[] = [];
  const walk = (k: string) => {
    const node = model.goals.get(k);
    if (!node) return;
    result.push(...node.direct);
    node.children.forEach(walk);
  };
  walk(key);
  return result.sort((a, b) => a - b);
}
