import type { Action, Evidence, GoalSnapshot, Presentation, TraceEvent } from '@tracemetis/core';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected an object in HTML export input');
  return value as Record<string, unknown>;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected an array in HTML export input');
  return value;
}
function text(value: unknown): asserts value is string {
  if (typeof value !== 'string') throw new Error('Expected text in HTML export input');
}
function evidence(value: unknown): void {
  const e = object(value),
    source = object(e.source);
  text(source.uri);
  text(source.locator);
  if (source.contentHash !== undefined) text(source.contentHash);
  if (e.eventId !== undefined) text(e.eventId);
  if (e.quote !== undefined) text(e.quote);
}
function claim(value: unknown): void {
  const c = object(value);
  text(c.text);
  if (!['observed', 'reported', 'inferred'].includes(String(c.basis)))
    throw new Error('Invalid claim basis');
  list(c.evidence).forEach(evidence);
}

export function parseActions(value: unknown): readonly Action[] {
  const ids = new Set<string>();
  for (const item of list(value)) {
    const a = object(item);
    for (const k of ['id', 'sessionId', 'agentId', 'description']) text(a[k]);
    for (const k of ['startedAt', 'turnId']) if (a[k] !== undefined) text(a[k]);
    if (!a.id || ids.has(String(a.id))) throw new Error('Duplicate or empty action ID');
    ids.add(String(a.id));
    if (!['user', 'assistant', 'tool', 'agent'].includes(String(a.kind)))
      throw new Error('Invalid action kind');
    const eventIds = list(a.eventIds);
    eventIds.forEach(text);
    if (!eventIds.length) throw new Error('An action needs event IDs');
  }
  return value as readonly Action[];
}

export function parseEvents(value: unknown): readonly TraceEvent[] {
  const ids = new Set<string>();
  for (const item of list(value)) {
    const e = object(item);
    for (const k of ['id', 'sessionId', 'agentId']) text(e[k]);
    if (e.schemaVersion !== '0.1' || !e.id || ids.has(String(e.id)))
      throw new Error('Invalid or duplicate event');
    ids.add(String(e.id));
    if (
      ![
        'user-message',
        'assistant-message',
        'reasoning',
        'tool-call',
        'tool-result',
        'agent-spawned',
        'agent-finished',
        'unknown',
      ].includes(String(e.kind))
    )
      throw new Error('Invalid event kind');
    evidence({ source: e.source });
    for (const k of ['text', 'timestamp', 'turnId', 'parentEventId', 'toolCallId'])
      if (e[k] !== undefined) text(e[k]);
  }
  return value as readonly TraceEvent[];
}

/** Validate the reader-facing document separately from the semantic snapshot. */
export function parsePresentation(value: unknown, snapshot: GoalSnapshot): Presentation {
  const p = object(value);
  if (
    p.schemaVersion !== '0.1' ||
    p.runId !== snapshot.runId ||
    p.sessionId !== snapshot.sessionId ||
    p.snapshotRevision !== snapshot.revision
  )
    throw new Error('Presentation does not match the snapshot identity/revision');
  text(p.locale);
  const targets = new Map([
    ...snapshot.goals.map((g) => [g.id, 'goal'] as const),
    ...snapshot.constraints.map((c) => [c.id, 'constraint'] as const),
  ]);
  const seen = new Set<string>();
  for (const node of list(p.nodes)) {
    const n = object(node),
      target = object(n.target);
    text(target.id);
    text(n.title);
    if (targets.get(target.id) !== target.kind || seen.has(target.id))
      throw new Error('Unknown, wrong-kind or duplicate presentation target');
    seen.add(target.id);
    if (n.summary !== undefined) claim(n.summary);
    const versions = snapshot.goals.find((g) => g.id === target.id)?.versions ?? [];
    const presented = list(n.versions);
    if (presented.length !== versions.length) throw new Error('Presentation versions do not match');
    presented.forEach((v, i) => {
      const ver = object(v);
      if (ver.version !== versions[i]!.version)
        throw new Error('Presentation versions do not match');
      text(ver.title);
      claim(ver.line);
    });
    for (const section of list(n.sections)) {
      const s = object(section);
      text(s.heading);
      if (s.note !== undefined) text(s.note);
      for (const block of list(s.blocks)) {
        const b = object(block);
        switch (b.kind) {
          case 'text':
            claim(b.claim);
            break;
          case 'list':
            if (typeof b.ordered !== 'boolean') throw new Error('Invalid detail list');
            list(b.items).forEach(claim);
            break;
          case 'fields':
            list(b.fields).forEach((f) => {
              const field = object(f);
              text(field.label);
              claim(field.value);
            });
            break;
          case 'table':
            list(b.columns).forEach(text);
            list(b.rows).forEach((row) => {
              const cells = list(row);
              cells.forEach(text);
              if (cells.length !== (b.columns as unknown[]).length)
                throw new Error('Invalid detail table width');
            });
            list(b.evidence).forEach(evidence);
            break;
          case 'quote':
            evidence(b.evidence);
            if (b.translation !== undefined) text(b.translation);
            break;
          default:
            throw new Error('Unknown presentation detail block');
        }
      }
    }
  }
  return value as Presentation;
}

/** No model call or rewriting: preserve supplied titles, outcomes and version requirements. */
export function defaultPresentation(snapshot: GoalSnapshot): Presentation {
  return {
    schemaVersion: '0.1',
    runId: snapshot.runId,
    sessionId: snapshot.sessionId,
    snapshotRevision: snapshot.revision,
    locale: 'zh-CN',
    nodes: [
      ...snapshot.goals.map((g) => ({
        target: { kind: 'goal' as const, id: g.id },
        title: g.title,
        ...(g.outcome ? { summary: g.outcome } : {}),
        versions: g.versions.map((v) => ({
          version: v.version,
          title: v.description,
          line: {
            text: v.requirements.map((r) => r.text).join(' · '),
            basis: v.requirements.some((r) => r.basis === 'inferred')
              ? ('inferred' as const)
              : v.requirements.some((r) => r.basis === 'reported')
                ? ('reported' as const)
                : ('observed' as const),
            evidence: v.requirements.flatMap((r) => r.evidence),
          },
        })),
        sections: [],
      })),
      ...snapshot.constraints.map((c) => ({
        target: { kind: 'constraint' as const, id: c.id },
        title: c.description,
        ...(c.outcome ? { summary: c.outcome } : {}),
        versions: [],
        sections: [],
      })),
    ],
  };
}

/** Read all presentation evidence without assuming a particular block type. */
export function presentationEvidence(p: Presentation): Evidence[] {
  const result: Evidence[] = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const v = value as Record<string, unknown>;
    if (v.source) result.push(v as unknown as Evidence);
    else Object.values(v).forEach(visit);
  };
  visit(p.nodes);
  return result;
}
