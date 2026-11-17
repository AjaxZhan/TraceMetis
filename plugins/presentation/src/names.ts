import type { Claim, GoalSnapshot, NodePresentation, Presentation } from '@tracemetis/core';

/** display.json from the naming step: box text by local node id (`g3`, `c1`). */
export interface NamedDisplay {
  readonly goals: Readonly<Record<string, { readonly short?: string; readonly result?: string }>>;
  readonly constraints: Readonly<
    Record<string, { readonly short?: string; readonly result?: string }>
  >;
}

/**
 * The display layer without a model call: names and conclusions were written and checked
 * batch by batch (NAMES.md). A conclusion borrows the evidence of the node it describes.
 */
export function presentationFromNames(
  snapshot: GoalSnapshot,
  display: NamedDisplay,
  locale: string,
): Presentation {
  const local = (id: string) =>
    id.startsWith(snapshot.sessionId + '/') ? id.slice(snapshot.sessionId.length + 1) : id;
  const evidenceOf = new Map<string, Claim['evidence']>();
  for (const a of snapshot.assignments)
    if (a.target && !evidenceOf.has(a.target.id)) evidenceOf.set(a.target.id, a.rationale.evidence);
  const node = (
    kind: 'goal' | 'constraint',
    id: string,
    name: string,
    box: { short?: string; result?: string } | undefined,
    outcome: Claim | undefined,
    evidence: Claim['evidence'],
  ): NodePresentation => {
    const support = outcome?.evidence.length
      ? outcome.evidence
      : evidence.length
        ? evidence
        : (evidenceOf.get(id) ?? []);
    const text = box?.result?.trim();
    return {
      target: { kind, id },
      title: box?.short?.trim() || name,
      ...(text && support.length
        ? { summary: { text, basis: outcome?.basis ?? 'inferred', evidence: support } }
        : {}),
      versions: [],
      sections: [],
    };
  };
  return {
    schemaVersion: '0.1',
    runId: snapshot.runId,
    sessionId: snapshot.sessionId,
    snapshotRevision: snapshot.revision,
    locale,
    nodes: [
      ...snapshot.goals.map((g) =>
        node('goal', g.id, g.title, display.goals[local(g.id)], g.outcome, g.evidence),
      ),
      ...snapshot.constraints.map((c) =>
        node(
          'constraint',
          c.id,
          c.description,
          display.constraints[local(c.id)],
          c.outcome,
          c.evidence,
        ),
      ),
    ],
  };
}
