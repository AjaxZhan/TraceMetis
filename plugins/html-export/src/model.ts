import {
  checkGoals,
  parseGoalSnapshot,
  type Action,
  type ActionAssignment,
  type Constraint,
  type ExportInput,
  type Goal,
  type GoalRelation,
  type NodePresentation,
  type TraceEvent,
  type Uncertainty,
} from '@tracemetis/core';
import {
  defaultPresentation,
  parseActions,
  parseEvents,
  parsePresentation,
  presentationEvidence,
} from './validation.js';

export interface HtmlOptions {
  readonly title?: string;
  /** More than this fraction of main-track actions opens a branch. Default: one half. */
  readonly expandThreshold?: number;
}
export interface PageNode {
  readonly id: string;
  readonly goal?: Goal;
  readonly constraint?: Constraint;
  readonly presentation: NodePresentation;
  readonly children: readonly string[];
  readonly direct: readonly number[];
  readonly all: readonly number[];
  readonly expanded: boolean;
  readonly spread: boolean;
}
export interface PageAction {
  readonly index: number;
  readonly action: Action;
  readonly assignment: ActionAssignment;
  readonly events: readonly TraceEvent[];
}
export interface PageSession {
  readonly id: string;
  readonly revision: number;
  readonly nodes: readonly PageNode[];
  readonly roots: readonly string[];
  readonly side: readonly string[];
  readonly constraints: readonly string[];
  readonly actions: readonly PageAction[];
  readonly relations: readonly GoalRelation[];
  readonly uncertainties: readonly Uncertainty[];
  readonly locale: string;
}
export interface PageData {
  readonly title: string;
  readonly runId: string;
  readonly sessions: readonly PageSession[];
}

export function parseHtmlOptions(value: unknown): HtmlOptions {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid HTML exporter configuration');
  const v = value as Record<string, unknown>;
  if (
    Object.keys(v).some((k) => !['title', 'expandThreshold'].includes(k)) ||
    (v.title !== undefined && typeof v.title !== 'string') ||
    (v.expandThreshold !== undefined &&
      (typeof v.expandThreshold !== 'number' ||
        !Number.isFinite(v.expandThreshold) ||
        v.expandThreshold < 0 ||
        v.expandThreshold > 1))
  )
    throw new Error('Invalid HTML exporter configuration');
  return {
    ...(v.title !== undefined ? { title: v.title as string } : {}),
    ...(v.expandThreshold !== undefined ? { expandThreshold: v.expandThreshold as number } : {}),
  };
}

/** Pure projection. Ordering and expansion never rewrite the accepted goal tree. */
export function buildPage(input: ExportInput, options: HtmlOptions = {}): PageData {
  options = parseHtmlOptions(options);
  if (!Array.isArray(input.sessions) || !input.sessions.length)
    throw new Error('Export needs at least one session');
  const runId = input.sessions[0]!.snapshot.runId;
  const sessions = new Set<string>(),
    nodeIds = new Set<string>(),
    actionIds = new Set<string>(),
    eventIds = new Set<string>();
  const pages = input.sessions.map((s) => {
    const snapshot = parseGoalSnapshot(s.snapshot);
    if (
      snapshot.runId !== runId ||
      s.sessionId !== snapshot.sessionId ||
      sessions.has(s.sessionId) ||
      snapshot.revision < 1
    )
      throw new Error('Inconsistent or duplicate session in HTML export');
    sessions.add(s.sessionId);
    const actions = parseActions(s.actions),
      events = parseEvents(s.events);
    const presentation = parsePresentation(s.presentation, snapshot);
    for (const a of actions) {
      if (a.sessionId !== s.sessionId || actionIds.has(a.id))
        throw new Error('Invalid action session/identity');
      actionIds.add(a.id);
    }
    for (const e of events) {
      if (e.sessionId !== s.sessionId || eventIds.has(e.id))
        throw new Error('Invalid event session/identity');
      eventIds.add(e.id);
    }
    const issues = checkGoals(snapshot, actions, {
      runId,
      sessionId: s.sessionId,
      revision: snapshot.revision,
      locale: presentation.locale,
      signal: new AbortController().signal,
      budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
    });
    if (issues.some((i) => i.severity === 'error'))
      throw new Error('Invalid goal snapshot: ' + issues.map((i) => i.message).join('; '));
    const visibleEvents = new Map(
      events.filter((e) => e.kind !== 'reasoning').map((e) => [e.id, e]),
    );
    const owners = new Map<string, number>();
    actions.forEach((a, i) =>
      a.eventIds.forEach((id) => {
        if (owners.has(id)) throw new Error('An event belongs to multiple actions');
        owners.set(id, i + 1);
      }),
    );
    for (const e of presentationEvidence(presentation)) {
      if (e.eventId && !owners.has(e.eventId))
        throw new Error('Presentation evidence does not resolve to an action');
    }
    const assignments = new Map(snapshot.assignments.map((a) => [a.actionId, a]));
    const pageActions = actions.map((action, i) => ({
      index: i + 1,
      action,
      assignment: assignments.get(action.id)!,
      events: action.eventIds.flatMap((id) =>
        visibleEvents.has(id) ? [visibleEvents.get(id)!] : [],
      ),
    }));
    const shown = new Map(defaultPresentation(snapshot).nodes.map((n) => [n.target.id, n]));
    presentation.nodes.forEach((n) => shown.set(n.target.id, n));
    const direct = new Map<string, number[]>();
    for (const a of pageActions) {
      const id = a.assignment.target?.id;
      if (id) direct.set(id, [...(direct.get(id) ?? []), a.index]);
    }
    const children = new Map<string | null, string[]>();
    snapshot.goals.forEach((g) =>
      children.set(g.parentId, [...(children.get(g.parentId) ?? []), g.id]),
    );
    const byId = new Map(snapshot.goals.map((g) => [g.id, g]));
    const all = new Map<string, number[]>(),
      unusual = new Map<string, boolean>();
    const collect = (id: string): number[] => {
      if (all.has(id)) return all.get(id)!;
      const g = byId.get(id)!;
      const kids = children.get(id) ?? [];
      const indexes = [...new Set([...(direct.get(id) ?? []), ...kids.flatMap(collect)])].sort(
        (a, b) => a - b,
      );
      all.set(id, indexes);
      unusual.set(
        id,
        g.incidents.length > 0 ||
          ['failed', 'partially-achieved', 'abandoned', 'not-attempted'].includes(g.status) ||
          kids.some((k) => unusual.get(k)),
      );
      return indexes;
    };
    snapshot.goals.forEach((g) => collect(g.id));
    const edges = snapshot.relations.map((r) =>
      r.kind === 'precedes' ? ([r.from, r.to] as const) : ([r.to, r.from] as const),
    );
    const ordered = (ids: readonly string[]) => {
      const remaining = new Set(ids),
        result: string[] = [];
      while (remaining.size) {
        const ready = [...remaining].filter(
          (id) => !edges.some(([a, b]) => b === id && remaining.has(a)),
        );
        if (!ready.length) throw new Error('Cyclic goal ordering');
        ready.sort((a, b) => (all.get(a)?.[0] ?? Infinity) - (all.get(b)?.[0] ?? Infinity));
        const id = ready[0]!;
        remaining.delete(id);
        result.push(id);
      }
      return result;
    };
    const tops = ordered(children.get(null) ?? []);
    const roots = tops.filter((id) => byId.get(id)!.track === 'main');
    const side = tops.filter((id) => byId.get(id)!.track === 'side');
    const mainTotal = roots.reduce((n, id) => n + all.get(id)!.length, 0);
    const nodes: PageNode[] = snapshot.goals.map((goal) => {
      const kids = ordered(children.get(goal.id) ?? []);
      const majority = all.get(goal.id)!.length > mainTotal * (options.expandThreshold ?? 0.5);
      return {
        id: goal.id,
        goal,
        presentation: shown.get(goal.id)!,
        children: kids,
        direct: direct.get(goal.id) ?? [],
        all: all.get(goal.id)!,
        expanded: goal.parentId === null || majority || !!unusual.get(goal.id),
        spread: majority && kids.length > 1,
      };
    });
    for (const constraint of snapshot.constraints)
      nodes.push({
        id: constraint.id,
        constraint,
        presentation: shown.get(constraint.id)!,
        children: [],
        direct: direct.get(constraint.id) ?? [],
        all: direct.get(constraint.id) ?? [],
        expanded: false,
        spread: false,
      });
    for (const n of nodes) {
      if (nodeIds.has(n.id)) throw new Error('Duplicate node ID across sessions');
      nodeIds.add(n.id);
    }
    return {
      id: s.sessionId,
      revision: snapshot.revision,
      nodes,
      roots,
      side,
      constraints: snapshot.constraints.map((c) => c.id),
      actions: pageActions,
      relations: snapshot.relations,
      uncertainties: snapshot.uncertainties,
      locale: presentation.locale,
    };
  });
  return { title: options.title ?? '目标树与动作归属', runId, sessions: pages };
}
