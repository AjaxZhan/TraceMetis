import type {
  Action,
  Constraint,
  ConstraintStatus,
  Goal,
  GoalStatus,
  TimelineFrame,
} from '@tracemetis/core';

export interface GoalNode {
  readonly key: string;
  readonly id: string;
  readonly goal: Goal;
  readonly title: string;
  readonly result?: string;
  readonly parent: string | null;
  /** Ordered by explicit precedence, then by first action. */
  readonly children: readonly string[];
  readonly depth: number;
  /** 1-based indexes of the actions assigned to this goal itself. */
  readonly direct: readonly number[];
  /**
   * User messages among `direct` that steered the run midway: never on a top-level goal, and
   * never the first user message, which starts the task.
   */
  readonly users: readonly number[];
  /** Actions of the goal and its descendants. */
  readonly total: number;
  readonly descendants: number;
  /** Earliest action in the subtree; Infinity without actions. */
  readonly first: number;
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
  /** `a>b` when an explicit relation orders sibling a before sibling b. */
  readonly ordered: ReadonlySet<string>;
}

export const goalKey = (id: string) => `g:${id}`;
export const constraintKey = (id: string) => `c:${id}`;

/** The labeling only marks failures, so a finished run leaves every other goal `unknown`. */
export const STATUS_LABEL: Readonly<Record<GoalStatus | ConstraintStatus, string>> = {
  unknown: 'Ended',
  active: 'In progress',
  achieved: 'Achieved',
  'partially-achieved': 'Partly achieved',
  failed: 'Failed',
  abandoned: 'Abandoned',
  'not-attempted': 'Not attempted',
  held: 'Held',
  violated: 'Violated',
};

const troubled = new Set<GoalStatus>(['failed', 'abandoned', 'partially-achieved']);

/** Orders siblings by precedes/depends-on edges; ties and cycles fall back to first action. */
function order(
  ids: readonly string[],
  first: (id: string) => number,
  edges: readonly (readonly [string, string])[],
): string[] {
  const members = new Set(ids);
  const position = new Map(ids.map((id, i) => [id, i]));
  const rank = (a: string, b: string) => first(a) - first(b) || position.get(a)! - position.get(b)!;
  const indegree = new Map(ids.map((id) => [id, 0]));
  const next = new Map<string, string[]>();
  for (const [before, after] of edges) {
    if (!members.has(before) || !members.has(after) || before === after) continue;
    next.set(before, [...(next.get(before) ?? []), after]);
    indegree.set(after, indegree.get(after)! + 1);
  }
  const ready = ids.filter((id) => !indegree.get(id)).sort(rank);
  const result: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    result.push(id);
    for (const after of next.get(id) ?? []) {
      const left = indegree.get(after)! - 1;
      indegree.set(after, left);
      if (!left) {
        ready.push(after);
        ready.sort(rank);
      }
    }
  }
  if (result.length < ids.length)
    result.push(...ids.filter((id) => !result.includes(id)).sort(rank));
  return result;
}

export function buildModel(
  frame: TimelineFrame,
  index: number,
  actions: readonly Action[],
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
    { total: number; descendants: number; first: number; latest: number; trouble: boolean }
  >();
  const visit = (id: string, seen: Set<string>): void => {
    if (stats.has(id) || seen.has(id)) return;
    seen.add(id);
    const goal = goals.get(id)!;
    const own = direct.get(goalKey(id)) ?? [];
    let total = own.length;
    let descendants = 0;
    let first = own[0] ?? Infinity;
    let latest = own.at(-1) ?? 0;
    let trouble = troubled.has(goal.status) || goal.incidents.length > 0;
    for (const child of children.get(id) ?? []) {
      visit(child, seen);
      const s = stats.get(child);
      if (!s) continue;
      total += s.total;
      descendants += s.descendants + 1;
      first = Math.min(first, s.first);
      latest = Math.max(latest, s.latest);
      trouble ||= s.trouble;
    }
    stats.set(id, { total, descendants, first, latest, trouble });
  };
  for (const id of goals.keys()) visit(id, new Set());

  const firstUser = actions.findIndex((a) => a.kind === 'user') + 1;
  const steering = (own: readonly number[]) =>
    own.filter((i) => i !== firstUser && actions[i - 1]?.kind === 'user');

  const firstOf = (id: string) => stats.get(id)?.first ?? Infinity;
  const ordered = new Set<string>();
  const nodes = new Map<string, GoalNode>();
  const build = (id: string, depth: number): void => {
    if (nodes.has(goalKey(id))) return;
    const goal = goals.get(id)!;
    const kids = order(children.get(id) ?? [], firstOf, edges);
    for (let i = 1; i < kids.length; i++) {
      const [a, b] = [kids[i - 1]!, kids[i]!];
      if (edges.some(([x, y]) => x === a && y === b)) ordered.add(`${a}>${b}`);
    }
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
      users: depth > 0 || goal.track === 'side' ? steering(own) : [],
      ...s,
      constraints: (scoped.get(id) ?? []).map(constraintKey),
    });
    for (const kid of kids) build(kid, depth + 1);
  };
  const tops = order(children.get(null) ?? [], firstOf, edges);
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
    ordered,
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
