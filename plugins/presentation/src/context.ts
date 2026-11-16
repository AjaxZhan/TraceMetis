import type { Action, Evidence, GoalSnapshot, Presentation, TraceEvent } from '@tracemetis/core';

declare module '@tracemetis/core' {
  interface SessionArtifactTypes {
    'presentation.display': Presentation;
    'presentation.materials': Readonly<Record<string, string>>;
  }
}

export interface Inputs {
  readonly 'analysis.snapshot': GoalSnapshot;
  readonly 'trace.actions': readonly Action[];
  readonly 'trace.events': readonly TraceEvent[];
  readonly 'presentation.materials': Readonly<Record<string, string>>;
}

export function makeContext(inputs: Inputs) {
  const snapshot = inputs['analysis.snapshot'],
    actions = inputs['trace.actions'];
  const entities = [...snapshot.goals, ...snapshot.constraints];
  const aliases = new Map(entities.map((n, i) => [n.id, 'n' + (i + 1)]));
  const actionRefs = new Map(actions.map((a, i) => [a.id, 'a' + (i + 1)]));
  const eventRefs = new Map(
    actions.flatMap((a, i) => a.eventIds.map((id) => [id, 'a' + (i + 1)] as const)),
  );
  const sources = new Map<string, Evidence>();
  const eventSources = new Map(inputs['trace.events'].map((e) => [e.id, e.source]));
  function gather(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(gather);
      return;
    }
    const v = value as Record<string, unknown>;
    if (v.source && typeof v.eventId === 'string') {
      const ref = eventRefs.get(v.eventId);
      if (ref && !sources.has(ref))
        sources.set(ref, { source: (v as unknown as Evidence).source, eventId: v.eventId });
    } else Object.values(v).forEach(gather);
  }
  gather(snapshot);
  actions.forEach((a) => {
    const eventId = a.eventIds[0]!;
    if (eventSources.has(eventId))
      sources.set(actionRefs.get(a.id)!, { eventId, source: eventSources.get(eventId)! });
    if (!sources.has(actionRefs.get(a.id)!))
      sources.set(actionRefs.get(a.id)!, {
        eventId,
        source: { uri: 'artifact:trace.actions', locator: 'action:' + a.id },
      });
  });
  const materials = Object.entries(inputs['presentation.materials']).map(([name, text], i) => {
    const id = 'm' + (i + 1);
    sources.set(id, {
      source: { uri: 'material:' + encodeURIComponent(name), locator: 'document' },
    });
    return { id, name, text };
  });
  function compact(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(compact);
    if (!value || typeof value !== 'object')
      return typeof value === 'string' ? (aliases.get(value) ?? value) : value;
    const v = value as Record<string, unknown>,
      result: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(v)) {
      if (k === 'evidence') {
        result.refs = [
          ...new Set(
            (item as Evidence[]).flatMap((e) =>
              e.eventId && eventRefs.has(e.eventId) ? [eventRefs.get(e.eventId)!] : [],
            ),
          ),
        ];
      } else if (k === 'actionId' && typeof item === 'string') result.action = actionRefs.get(item);
      else result[k] = compact(item);
    }
    return result;
  }
  const nodes = entities.map(compact);
  const actionRows = actions.map((a) => ({
    id: actionRefs.get(a.id)!,
    kind: a.kind,
    text: a.description,
    target:
      aliases.get(snapshot.assignments.find((x) => x.actionId === a.id)?.target?.id ?? '') ?? null,
  }));
  const sourceText = [
    ...actions.map((a) => a.description),
    ...entities.map((n) => JSON.stringify(compact(n))),
    ...materials.map((m) => m.text),
  ].join('\n');
  function forNode(id: string) {
    const selected = new Set([id]);
    for (let size = -1; size !== selected.size;) {
      size = selected.size;
      snapshot.goals.forEach((g) => {
        if (g.parentId && selected.has(g.parentId)) selected.add(g.id);
      });
    }
    const indexes = new Set(
      snapshot.assignments
        .filter((a) => a.target && selected.has(a.target.id))
        .map((a) => actionRefs.get(a.actionId)!),
    );
    const target = entities.find((n) => n.id === id)!;
    const targetText = JSON.stringify(compact(target));
    for (const ref of targetText.matchAll(/"(a\d+)"/g)) indexes.add(ref[1]!);
    const relevant = actionRows.filter((a) => indexes.has(a.id));
    const ids = new Set(relevant.flatMap((a) => actions[Number(a.id.slice(1)) - 1]!.eventIds));
    // Bound tool output without hiding that an excerpt is incomplete. Never include reasoning.
    let remaining = 48_000;
    const observations = inputs['trace.events']
      .filter((e) => ids.has(e.id) && e.kind !== 'reasoning')
      .flatMap((e) => {
        const raw = e.text ?? (e.payload ? JSON.stringify(e.payload) : '');
        if (!raw || remaining <= 0) return [];
        const text = raw.slice(0, Math.min(remaining, 4000));
        remaining -= text.length;
        return [
          { action: eventRefs.get(e.id), kind: e.kind, text, truncated: text.length < raw.length },
        ];
      });
    const parentId = 'parentId' in target ? target.parentId : target.goalId;
    return {
      node: compact(target),
      parent: parentId ? compact(entities.find((n) => n.id === parentId)) : null,
      descendants: entities.filter((n) => n.id !== id && selected.has(n.id)).map(compact),
      actions: relevant,
      observations,
      observationLimit: 48_000,
      materials,
      instruction: '仅使用给出的事实；截断的片段不能支持片段之外的结论。无法确认时明确说明。',
    };
  }
  return {
    snapshot,
    entities,
    aliases,
    sources,
    nodes,
    actionRows,
    materials,
    sourceText,
    forNode,
  };
}
export type PresentationContext = ReturnType<typeof makeContext>;
