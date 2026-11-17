import type {
  ActionAssignment,
  Constraint,
  FrameLabel,
  Goal,
  GoalRelation,
  GoalSnapshot,
  TimelineFrame,
  Uncertainty,
} from '@tracemetis/core';

/**
 * Timeline frames are complete snapshots, so consecutive frames repeat most of their content.
 * The wire form sends each frame as a delta from its predecessor; decoding restores the
 * complete frames exactly.
 */

export interface ListDelta<T> {
  /** Items added or changed, in their order in the new list. */
  readonly set?: readonly T[];
  readonly del?: readonly string[];
  /** Complete key order, present only when it is not the old order with additions appended. */
  readonly order?: readonly string[];
}

export interface FrameDelta {
  readonly revision: number;
  readonly actions: { readonly from: number; readonly to: number };
  readonly committedAt?: string;
  readonly accepted: boolean;
  /** Snapshot identity, present when it differs from the previous frame or there is none. */
  readonly base?: Pick<GoalSnapshot, 'schemaVersion' | 'runId' | 'sessionId'>;
  readonly goals?: ListDelta<Goal>;
  readonly constraints?: ListDelta<Constraint>;
  readonly assignments?: ListDelta<ActionAssignment>;
  /** Replaced in full when changed. */
  readonly relations?: readonly GoalRelation[];
  readonly uncertainties?: readonly Uncertainty[];
  readonly labels?: {
    readonly set?: Readonly<Record<string, FrameLabel>>;
    readonly del?: readonly string[];
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function listDelta<T>(
  previous: readonly T[],
  next: readonly T[],
  key: (item: T) => string,
): ListDelta<T> | undefined {
  const old = new Map(previous.map((item) => [key(item), item]));
  const keys = new Set(next.map(key));
  const set = next.filter((item) => {
    const before = old.get(key(item));
    return before === undefined || !same(before, item);
  });
  const del = [...old.keys()].filter((k) => !keys.has(k));
  const predicted = [
    ...[...old.keys()].filter((k) => keys.has(k)),
    ...next.map(key).filter((k) => !old.has(k)),
  ];
  const order = next.map(key);
  const reordered = predicted.some((k, i) => k !== order[i]);
  if (!set.length && !del.length && !reordered) return undefined;
  return {
    ...(set.length ? { set } : {}),
    ...(del.length ? { del } : {}),
    ...(reordered ? { order } : {}),
  };
}

function applyList<T>(
  previous: readonly T[],
  delta: ListDelta<T> | undefined,
  key: (item: T) => string,
): readonly T[] {
  if (!delta) return previous;
  const items = new Map(previous.map((item) => [key(item), item]));
  for (const k of delta.del ?? []) items.delete(k);
  for (const item of delta.set ?? []) items.set(key(item), item);
  if (!delta.order) return [...items.values()];
  return delta.order.map((k) => {
    const item = items.get(k);
    if (item === undefined) throw new Error(`Frame delta orders unknown item ${k}`);
    return item;
  });
}

const byId = (item: { readonly id: string }) => item.id;
const byAction = (item: ActionAssignment) => item.actionId;

const empty: GoalSnapshot = {
  schemaVersion: '0.1',
  runId: '',
  sessionId: '',
  revision: 0,
  goals: [],
  constraints: [],
  assignments: [],
  relations: [],
  uncertainties: [],
};

export function encodeFrame(frame: TimelineFrame, previous?: TimelineFrame): FrameDelta {
  const before = previous?.snapshot ?? empty;
  const after = frame.snapshot;
  const goals = listDelta(before.goals, after.goals, byId);
  const constraints = listDelta(before.constraints, after.constraints, byId);
  const assignments = listDelta(before.assignments, after.assignments, byAction);
  const oldLabels = previous?.labels ?? {};
  const labelSet = Object.fromEntries(
    Object.entries(frame.labels).filter(([id, label]) => !same(oldLabels[id], label)),
  );
  const labelDel = Object.keys(oldLabels).filter((id) => !(id in frame.labels));
  const identity = {
    schemaVersion: after.schemaVersion,
    runId: after.runId,
    sessionId: after.sessionId,
  };
  return {
    revision: frame.revision,
    actions: frame.actions,
    ...(frame.committedAt ? { committedAt: frame.committedAt } : {}),
    accepted: frame.accepted,
    ...(!previous ||
    before.schemaVersion !== after.schemaVersion ||
    before.runId !== after.runId ||
    before.sessionId !== after.sessionId
      ? { base: identity }
      : {}),
    ...(goals ? { goals } : {}),
    ...(constraints ? { constraints } : {}),
    ...(assignments ? { assignments } : {}),
    ...(!same(before.relations, after.relations) ? { relations: after.relations } : {}),
    ...(!same(before.uncertainties, after.uncertainties)
      ? { uncertainties: after.uncertainties }
      : {}),
    ...(Object.keys(labelSet).length || labelDel.length
      ? {
          labels: {
            ...(Object.keys(labelSet).length ? { set: labelSet } : {}),
            ...(labelDel.length ? { del: labelDel } : {}),
          },
        }
      : {}),
  };
}

export function decodeFrame(delta: FrameDelta, previous?: TimelineFrame): TimelineFrame {
  if (!previous && !delta.base)
    throw new Error('The first frame delta needs its snapshot identity');
  const before = previous?.snapshot ?? empty;
  const labels: Record<string, FrameLabel> = { ...previous?.labels };
  for (const id of delta.labels?.del ?? []) delete labels[id];
  Object.assign(labels, delta.labels?.set ?? {});
  return {
    revision: delta.revision,
    actions: delta.actions,
    ...(delta.committedAt ? { committedAt: delta.committedAt } : {}),
    accepted: delta.accepted,
    snapshot: {
      schemaVersion: delta.base?.schemaVersion ?? before.schemaVersion,
      runId: delta.base?.runId ?? before.runId,
      sessionId: delta.base?.sessionId ?? before.sessionId,
      revision: delta.revision,
      goals: applyList(before.goals, delta.goals, byId),
      constraints: applyList(before.constraints, delta.constraints, byId),
      assignments: applyList(before.assignments, delta.assignments, byAction),
      relations: delta.relations ?? before.relations,
      uncertainties: delta.uncertainties ?? before.uncertainties,
    },
    labels,
  };
}

/** Encode `frames`, the first relative to `previous` when given. */
export function encodeFrames(
  frames: readonly TimelineFrame[],
  previous?: TimelineFrame,
): FrameDelta[] {
  return frames.map((frame, i) => encodeFrame(frame, i ? frames[i - 1] : previous));
}

export function decodeFrames(
  deltas: readonly FrameDelta[],
  previous?: TimelineFrame,
): TimelineFrame[] {
  const frames: TimelineFrame[] = [];
  for (const delta of deltas) frames.push(decodeFrame(delta, frames.at(-1) ?? previous));
  return frames;
}

/** Identity of a committed frame; a replaced batch commits a different one. */
export function frameKey(frame: TimelineFrame): string {
  return `${frame.revision}@${frame.committedAt ?? ''}:${frame.actions.from}-${frame.actions.to}`;
}
