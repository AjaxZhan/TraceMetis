import type { Action, Evidence, GoalSnapshot, Presentation, TraceEvent } from '@tracemetis/core';
import type { PresentationFiles } from './pack.js';

declare module '@tracemetis/core' {
  interface SessionArtifactTypes {
    'presentation.display': Presentation;
    'presentation.materials': Readonly<Record<string, string>>;
    'presentation.files': PresentationFiles;
  }
}

export interface Inputs {
  readonly 'analysis.snapshot': GoalSnapshot;
  readonly 'trace.actions': readonly Action[];
  readonly 'trace.events': readonly TraceEvent[];
  readonly 'presentation.materials': Readonly<Record<string, string>>;
  /** Files the actions wrote and read; without it the detail material lists no files. */
  readonly 'presentation.files'?: PresentationFiles;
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
  return {
    snapshot,
    entities,
    aliases,
    sources,
    nodes,
    actionRows,
    materials,
    sourceText,
  };
}
export type PresentationContext = ReturnType<typeof makeContext>;
