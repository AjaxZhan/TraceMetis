import type { ConstraintNode, GoalNode, TreeModel } from './model.js';

export type Field = 'title' | 'result' | 'status' | 'parent' | 'detail' | 'actions';

export interface Change {
  readonly kind: 'added' | 'removed' | 'updated';
  readonly fields: ReadonlySet<Field>;
}

/** Content other than the fields compared individually. */
function goalDetail(node: GoalNode): string {
  const goal = node.goal;
  return JSON.stringify([
    goal.kind,
    goal.track,
    goal.versions,
    goal.requirements,
    goal.parameters,
    goal.incidents,
    goal.skippedSteps,
    goal.outcome,
  ]);
}

function constraintDetail(node: ConstraintNode): string {
  return JSON.stringify(node.constraint.outcome ?? null);
}

/** Changes from one frame to another by node key. Assignment-only changes are `actions`. */
export function diffModels(before: TreeModel | undefined, after: TreeModel): Map<string, Change> {
  const changes = new Map<string, Change>();
  if (!before) return changes;
  for (const [key, node] of after.goals) {
    const old = before.goals.get(key);
    if (!old) {
      changes.set(key, { kind: 'added', fields: new Set() });
      continue;
    }
    const fields = new Set<Field>();
    if (old.title !== node.title) fields.add('title');
    if (old.result !== node.result) fields.add('result');
    if (old.goal.status !== node.goal.status) fields.add('status');
    if (old.parent !== node.parent) fields.add('parent');
    if (goalDetail(old) !== goalDetail(node)) fields.add('detail');
    if (old.direct.length !== node.direct.length) fields.add('actions');
    if (fields.size) changes.set(key, { kind: 'updated', fields });
  }
  for (const key of before.goals.keys())
    if (!after.goals.has(key)) changes.set(key, { kind: 'removed', fields: new Set() });
  for (const [key, node] of after.constraints) {
    const old = before.constraints.get(key);
    if (!old) {
      changes.set(key, { kind: 'added', fields: new Set() });
      continue;
    }
    const fields = new Set<Field>();
    if (old.title !== node.title) fields.add('title');
    if (old.result !== node.result) fields.add('result');
    if (old.constraint.status !== node.constraint.status) fields.add('status');
    if (old.constraint.goalId !== node.constraint.goalId) fields.add('parent');
    if (constraintDetail(old) !== constraintDetail(node)) fields.add('detail');
    if (fields.size) changes.set(key, { kind: 'updated', fields });
  }
  for (const key of before.constraints.keys())
    if (!after.constraints.has(key)) changes.set(key, { kind: 'removed', fields: new Set() });
  return changes;
}

/** Whether a change deserves a visible effect; action counts alone only tick the counter. */
export const notable = (change: Change) =>
  change.kind !== 'updated' || [...change.fields].some((f) => f !== 'actions');
