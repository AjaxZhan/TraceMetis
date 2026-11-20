import type { Claim, NodePresentation, Presentation } from '@tracemetis/core';
import { widthLimit } from '@tracemetis/core';
import type { PresentationContext } from './context.js';

export function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Expected object');
  return v as Record<string, unknown>;
}
export function array(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error('Expected array');
  return v;
}
export function string(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error('Expected nonempty text');
  return v;
}
export const width = (s: string) =>
  [...s].reduce((n, c) => n + (c.codePointAt(0)! < 128 ? 0.5 : 1), 0);
function short(v: unknown, max: number): string {
  const text = string(v);
  if (width(text) > max || /[\r\n。]/u.test(text))
    throw new Error(
      `Text exceeds ${max} full-width characters or contains a period/newline: ${text}`,
    );
  return text;
}
function unique(ids: string[], expected?: string[]): void {
  if (
    new Set(ids).size !== ids.length ||
    (expected && (ids.length !== expected.length || expected.some((id) => !ids.includes(id))))
  )
    throw new Error(
      'IDs must cover the expected items exactly once: ' + (expected?.join(',') ?? ids.join(',')),
    );
}
export interface Fact {
  id: string;
  label: string;
  text: string;
  basis: Claim['basis'];
  refs: string[];
}
function claim(
  v: unknown,
  ctx: PresentationContext,
  allowed?: ReadonlySet<string>,
): Omit<Fact, 'id' | 'label'> {
  const o = record(v),
    text = string(o.text),
    basis = o.basis;
  if (basis !== 'observed' && basis !== 'reported' && basis !== 'inferred')
    throw new Error('Expected observed/reported/inferred basis');
  const refs = array(o.refs).map(string);
  if (!refs.length || refs.some((r) => !ctx.sources.has(r) || (allowed && !allowed.has(r))))
    throw new Error('Every fact needs valid evidence refs from its input: ' + refs.join(','));
  unique(refs);
  return { text, basis, refs };
}
function materialize(f: Omit<Fact, 'id' | 'label'>, ctx: PresentationContext): Claim {
  return { text: f.text, basis: f.basis, evidence: f.refs.map((r) => ctx.sources.get(r)!) };
}
export function display(value: unknown, ctx: PresentationContext, locale: string): Presentation {
  const rows = array(record(value).nodes).map(record);
  unique(
    rows.map((r) => string(r.id)),
    [...ctx.aliases.values()],
  );
  const limit = (max: number) => widthLimit(max, locale);
  const nodes: NodePresentation[] = ctx.entities.map((entity) => {
    const r = rows.find((n) => n.id === ctx.aliases.get(entity.id))!;
    const isGoal = 'parentId' in entity;
    const result = claim(r.result, ctx);
    short(result.text, limit(isGoal ? 12 : 16));
    // Numerical provenance is a syntactic guard, not a semantic fact review.
    for (const number of result.text.match(/\d+(?:\.\d+)?/g) ?? [])
      if (!Array.from(ctx.sourceText.matchAll(/\d+(?:\.\d+)?/g), (m) => m[0]).includes(number))
        throw new Error('Unsupported result number: ' + number);
    const versions = array(r.versions).map(record),
      expected = isGoal ? entity.versions : [];
    unique(
      versions.map((v) => String(v.version)),
      expected.map((v) => String(v.version)),
    );
    return {
      target: { kind: isGoal ? 'goal' : 'constraint', id: entity.id },
      title: short(r.title, limit(8)),
      summary: materialize(result, ctx),
      versions: expected.map((v) => {
        const row = versions.find((r) => r.version === v.version);
        if (!row) throw new Error('Expected numeric version ' + v.version);
        const line = claim(row.line, ctx);
        short(line.text, limit(20));
        return {
          version: v.version,
          title: short(row.title, limit(8)),
          line: materialize(line, ctx),
        };
      }),
      sections: [],
    };
  });
  return {
    schemaVersion: '0.1',
    runId: ctx.snapshot.runId,
    sessionId: ctx.snapshot.sessionId,
    snapshotRevision: ctx.snapshot.revision,
    locale,
    nodes,
  };
}
