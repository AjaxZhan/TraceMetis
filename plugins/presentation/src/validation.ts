import type { Claim, DetailSection, NodePresentation, Presentation } from '@tracemetis/core';
import { languageOf, widthLimit } from '@tracemetis/core';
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
export interface Question {
  id: string;
  heading: string;
  question: string;
}
export function questions(value: unknown): Question[] {
  const rows = array(record(value).questions).map((v) => {
    const o = record(v);
    return { id: string(o.id), heading: string(o.heading), question: string(o.question) };
  });
  if (!rows.length || rows.length > 8) throw new Error('Expected 1–8 reader questions');
  unique(rows.map((q) => q.id));
  return rows;
}
export interface Card {
  summary: Fact;
  sections: { id: string; heading: string; facts: Fact[] }[];
}
export function card(
  value: unknown,
  qs: Question[],
  ctx: PresentationContext,
  allowed: ReadonlySet<string>,
): Card {
  function fact(value: unknown): Fact {
    const o = record(value);
    return { id: string(o.id), label: string(o.label), ...claim(o, ctx, allowed) };
  }
  const o = record(value),
    summary = fact(o.summary),
    sections = array(o.sections).map((v) => {
      const s = record(v),
        id = string(s.id),
        heading = string(s.heading),
        facts = array(s.facts).map(fact);
      if (!facts.length || qs.find((q) => q.id === id)?.heading !== heading)
        throw new Error('Preserve question headings and include facts in every section');
      return { id, heading, facts };
    });
  if (summary.id !== 'summary') throw new Error('Summary ID must be summary');
  unique(
    sections.map((s) => s.id),
    qs.map((q) => q.id),
  );
  if (sections.some((s, i) => s.id !== qs[i]!.id)) throw new Error('Keep question section order');
  unique([summary.id, ...sections.flatMap((s) => s.facts.map((f) => f.id))]);
  return { summary, sections };
}
export interface Layout {
  lead: 'summary';
  sections: { id: string; layout: 'paragraphs' | 'list' | 'fields' | 'table'; facts: string[] }[];
}
export function layout(value: unknown, draft: Card): Layout {
  const o = record(value);
  if (o.lead !== 'summary' || Object.keys(o).some((k) => !['lead', 'sections'].includes(k)))
    throw new Error('Return layout references only, with lead=summary');
  const sections = array(o.sections).map((v, i): Layout['sections'][number] => {
    const s = record(v),
      source = draft.sections[i];
    if (Object.keys(s).some((k) => !['id', 'layout', 'facts'].includes(k)))
      throw new Error('Layout may not rewrite fact content');
    if (!source || s.id !== source.id) throw new Error('Keep every section in its original order');
    const kind = s.layout;
    if (kind !== 'paragraphs' && kind !== 'list' && kind !== 'fields' && kind !== 'table')
      throw new Error('Unknown layout');
    const facts = array(s.facts).map(string);
    unique(
      facts,
      source.facts.map((f) => f.id),
    );
    return { id: source.id, layout: kind, facts };
  });
  if (sections.length !== draft.sections.length) throw new Error('Layout dropped a section');
  return { lead: 'summary', sections };
}
/** Fixed words of a detail card, in the language of its text. */
const CARD_WORDS = {
  zh: {
    summary: '结论',
    columns: ['项目', '说明', '依据性质'],
    basis: { observed: '日志可见', reported: 'Agent 自述', inferred: '推断' },
    colon: '：',
  },
  en: {
    summary: 'Conclusion',
    columns: ['Item', 'Details', 'Basis'],
    basis: { observed: 'Seen in the log', reported: 'Reported by the agent', inferred: 'Inferred' },
    colon: ': ',
  },
} as const;

export function sections(
  draft: Card,
  plan: Layout,
  ctx: PresentationContext,
  locale = 'zh-CN',
): DetailSection[] {
  const words = CARD_WORDS[languageOf(locale)];
  return [
    { heading: words.summary, blocks: [{ kind: 'text', claim: materialize(draft.summary, ctx) }] },
    ...plan.sections.map((p, i): DetailSection => {
      const original = draft.sections[i]!,
        facts = p.facts.map((id) => original.facts.find((f) => f.id === id)!);
      if (p.layout === 'table')
        return {
          heading: original.heading,
          blocks: [
            {
              kind: 'table',
              columns: [...words.columns],
              rows: facts.map((f) => [f.label, f.text, words.basis[f.basis]]),
              evidence: [...new Set(facts.flatMap((f) => f.refs))].map((r) => ctx.sources.get(r)!),
            },
          ],
        };
      if (p.layout === 'fields')
        return {
          heading: original.heading,
          blocks: [
            {
              kind: 'fields',
              fields: facts.map((f) => ({ label: f.label, value: materialize(f, ctx) })),
            },
          ],
        };
      if (p.layout === 'list')
        return {
          heading: original.heading,
          blocks: [
            {
              kind: 'list',
              ordered: false,
              items: facts.map((f) => ({
                ...materialize(f, ctx),
                text: f.label + words.colon + f.text,
              })),
            },
          ],
        };
      return {
        heading: original.heading,
        blocks: facts.map((f) => ({
          kind: 'text',
          claim: { ...materialize(f, ctx), text: f.label + words.colon + f.text },
        })),
      };
    }),
  ];
}
export function markdown(draft: Card, plan?: Layout): string {
  const cell = (s: string) => s.replaceAll('|', '\\|').replaceAll('\n', '<br>');
  return (
    '> ' +
    draft.summary.text +
    '\n\n' +
    draft.sections
      .map((s, i) => {
        const p = plan?.sections[i],
          facts = p ? p.facts.map((id) => s.facts.find((f) => f.id === id)!) : s.facts;
        const body =
          p?.layout === 'table'
            ? '| 项目 | 说明 |\n| --- | --- |\n' +
              facts.map((f) => `| ${cell(f.label)} | ${cell(f.text)} |`).join('\n')
            : facts.map((f) => `- **${f.label}**：${f.text}`).join('\n');
        return '## ' + s.heading + '\n\n' + body;
      })
      .join('\n\n') +
    '\n'
  );
}
