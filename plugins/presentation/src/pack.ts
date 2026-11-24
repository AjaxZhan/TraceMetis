import {
  actionLine,
  actionRows,
  languageOf,
  reviewInputs,
  type Action,
  type ActionFacts,
  type Claim,
  type Constraint,
  type DocumentSnapshot,
  type Evidence,
  type Goal,
  type GoalSnapshot,
  type Presentation,
  type TraceEvent,
} from '@tracemetis/core';
import { t as message, type MessageKey, type MessageLanguage } from './locales.gen.js';

/** Files the agent wrote and read, rebuilt from the log by the trajectory plugin. */
export interface PresentationFiles {
  readonly facts: readonly ActionFacts[];
  readonly documents: readonly DocumentSnapshot[];
}

const MAX_FILE = 30_000;
const MAX_INLINE = 60_000;
const MAX_COMMAND = 1_500;
const MAX_COMMANDS = 8_000;

/** The words of the pack in the reader’s language. */
const words = (language: MessageLanguage) => {
  const w = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    message(key, params, language);
  return {
    action: (n: number | string) => w('pack.action', { n }),
    material: (name: string) => w('pack.material', { name }),
    join: w('pack.join'),
    paren: (s: string) => w('pack.paren', { s }),
    span: (s: number[]) =>
      s.length
        ? w('pack.span', { first: s[0], last: s.at(-1), count: s.length })
        : w('pack.spanNone'),
    heading: (name: string) => w('pack.heading', { name }),
    intro: w('pack.intro'),
    node: w('pack.node'),
    name: w('pack.name'),
    side: w('pack.side'),
    box: w('pack.box'),
    path: w('pack.path'),
    summary: w('pack.summary'),
    requirement: w('pack.requirement'),
    basis: (q: string) => w('pack.basis', { q }),
    incident: w('pack.incident'),
    evidence: w('pack.evidence'),
    colon: w('pack.colon'),
    children: (n: number) => w('pack.children', { n }),
    childIncidents: w('pack.childIncidents'),
    direct: (n: number) => w('pack.direct', { n }),
    legend: w('pack.legend'),
    none: w('pack.none'),
    intent: w('pack.intent'),
    command: w('pack.command'),
    ellipsis: w('pack.ellipsis'),
    below: w('pack.below'),
    files: w('pack.files'),
    filesNote: w('pack.filesNote'),
    more: (n: number) => w('pack.more', { n }),
    writtenBy: (by: string) => w('pack.writtenBy', { by }),
    unknown: (by: string) => w('pack.unknown', { by }),
    same: (f: string) => w('pack.same', { f }),
    long: (n: number, by: string) => w('pack.long', { n, by }),
    others: w('pack.others'),
    reports: w('pack.reports'),
    touched: (by: string, first: number) => w('pack.touched', { by, first }),
    deeper: (by: string) => w('pack.deeper', { by }),
    read: (by: string) => w('pack.read', { by }),
    named: (by: string) => w('pack.named', { by }),
  };
};

const chars = (s: string) => Array.from(s).length;
const head = (s: string, n: number) => (s.length <= n ? s : Array.from(s).slice(0, n).join(''));
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** The command a tool call ran, from Claude Code, Codex and Cursor inputs. */
function commandOf(event: TraceEvent): string | undefined {
  const payload = event.payload as { name?: unknown; input?: unknown } | undefined;
  const input = payload?.input;
  if (typeof input === 'string') return payload?.name === 'exec' ? input : undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const c = (input as Record<string, unknown>).command ?? (input as Record<string, unknown>).cmd;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((x) => typeof x === 'string').join(' ');
  return undefined;
}

/**
 * Per-node material for the first detail turn, the same Markdown as the zoom panel's pack:
 * the node, its next level, its actions with intents and commands, and the files they wrote.
 */
export function makePack(input: {
  readonly snapshot: GoalSnapshot;
  readonly actions: readonly Action[];
  readonly events: readonly TraceEvent[];
  readonly display: Presentation;
  readonly files?: PresentationFiles | undefined;
  readonly locale: string;
}) {
  const { snapshot, actions, events, display } = input;
  const language = languageOf(input.locale);
  const t = words(language);
  const facts = input.files?.facts ?? [];
  const rows = actionRows(actions, facts);
  const number = new Map(actions.map((a, i) => [a.id, i + 1]));
  const eventAction = new Map(
    actions.flatMap((a, i) => a.eventIds.map((id) => [id, i + 1] as const)),
  );
  const byEvent = new Map(events.map((e) => [e.id, e]));

  const intents = new Map<number, string[]>();
  for (const intent of reviewInputs(events, actions, snapshot.sessionId).intents) {
    const n = number.get(intent.actionId)!;
    intents.set(n, [...(intents.get(n) ?? []), intent.text]);
  }
  for (const [n, list] of intents)
    if (actions[n - 1]!.sessionId.startsWith('codex:')) intents.set(n, list.slice(-3));
  const commands = (n: number) =>
    actions[n - 1]!.eventIds.flatMap((id) => {
      const e = byEvent.get(id);
      const c = e?.kind === 'tool-call' ? commandOf(e) : undefined;
      return c ? [c] : [];
    });

  const goals = new Map(snapshot.goals.map((g) => [g.id, g]));
  const constraints = new Map(snapshot.constraints.map((c) => [c.id, c]));
  const kids = new Map<string, string[]>();
  for (const g of snapshot.goals)
    if (g.parentId) kids.set(g.parentId, [...(kids.get(g.parentId) ?? []), g.id]);
  const direct = new Map<string, number[]>();
  for (const a of snapshot.assignments)
    if (a.target && number.has(a.actionId))
      direct.set(a.target.id, [...(direct.get(a.target.id) ?? []), number.get(a.actionId)!]);
  const boxes = new Map(display.nodes.map((n) => [n.target.id, n]));
  const name = (id: string) => goals.get(id)?.title ?? constraints.get(id)!.description;
  const title = (id: string) => boxes.get(id)?.title || name(id);
  const below = (id: string): string[] => (kids.get(id) ?? []).flatMap((k) => [k, ...below(k)]);
  const steps = (id: string, deep = false) =>
    [
      ...new Set([
        ...(direct.get(id) ?? []),
        ...(deep ? below(id).flatMap((k) => direct.get(k) ?? []) : []),
      ]),
    ].sort((a, b) => a - b);

  const quote = (evidence: readonly Evidence[]) =>
    evidence
      .flatMap((e) => {
        const n = e.eventId ? eventAction.get(e.eventId) : undefined;
        const where =
          n !== undefined
            ? t.action(n)
            : e.source.uri.startsWith('material:')
              ? t.material(decodeURIComponent(e.source.uri.slice('material:'.length)))
              : undefined;
        return where
          ? [where + (e.quote ? (language === 'zh' ? `「${e.quote}」` : ` "${e.quote}"`) : '')]
          : [];
      })
      .join(t.join);

  const files = (list: readonly number[], kind: 'writes' | 'reads') => {
    const out = new Map<string, number[]>();
    for (const s of list)
      for (const f of facts[s - 1]?.[kind] ?? []) {
        const by = out.get(f) ?? out.set(f, []).get(f)!;
        if (!by.includes(s)) by.push(s);
      }
    return out;
  };
  const firstWriter = new Map<string, number>();
  facts.forEach((f, i) => f.writes.forEach((p) => firstWriter.has(p) || firstWriter.set(p, i + 1)));
  const contents = new Map<string, string>();
  const agentReports = new Map<number, { who: string; content: string }[]>();
  for (const d of input.files?.documents ?? []) {
    if (d.op === 'agent_report' && d.content) {
      const who = d.path.replace(/^@subagent\//u, '').replace(/\.md$/u, '');
      agentReports.set(d.action, [
        ...(agentReports.get(d.action) ?? []),
        { who, content: d.content },
      ]);
    } else if (d.op !== 'agent_report' && d.paths.length === 1 && d.content) {
      contents.set(d.path, d.content);
    }
  }
  const known = new Map<string, string>();
  for (const p of [...contents.keys(), ...facts.flatMap((f) => [...f.writes, ...f.reads])])
    if (!known.has(basename(p))) known.set(basename(p), p);
  const mentioned = (list: readonly number[]) => {
    const out = new Map<string, number[]>();
    for (const s of list) {
      const text = commands(s).join('\n') + '\n' + actions[s - 1]!.description;
      for (const [b, f] of known)
        if (
          b.includes('.') &&
          !b.startsWith('.') &&
          new RegExp('(?<![\\w.-])' + escape(b) + '(?![\\w-])', 'u').test(text)
        )
          out.set(f, [...(out.get(f) ?? []), s]);
    }
    return out;
  };

  const lines = (list: readonly number[], detail: boolean) => {
    const out: string[] = [];
    let budget = MAX_COMMANDS;
    for (const s of list) {
      out.push(actionLine(actions[s - 1]!, s, rows[s - 1]!.writes, language));
      if (!detail) continue;
      const intent = intents.get(s);
      if (intent?.length) out.push(t.intent + intent.join(' | '));
      for (const raw of commands(s)) {
        if (budget <= 0) break;
        const c = raw.split(/\s+/u).filter(Boolean).join(' ');
        const cut = head(c, MAX_COMMAND) + (chars(c) > MAX_COMMAND ? t.ellipsis : '');
        budget -= chars(cut);
        out.push(t.command + cut);
      }
    }
    return out;
  };
  const by = (list: readonly number[]) => list.join(', ');

  function pack(id: string): string {
    const goal: Goal | undefined = goals.get(id);
    const constraint: Constraint | undefined = constraints.get(id);
    const box = boxes.get(id);
    const field = (label: string, text: string) => `- ${label}${t.colon}${text}`;
    const out = [t.heading(name(id)), '', t.intro, '', t.node, ''];
    out.push(field(t.name, name(id)) + (constraint ? t.side : ''));
    if (box) out.push(field(t.box, [box.title, box.summary?.text].filter(Boolean).join(t.join)));
    if (goal) {
      const chain: string[] = [];
      for (let p = goal.parentId; p; p = goals.get(p)?.parentId ?? null) chain.unshift(title(p));
      out.push(field(t.path, [...chain, title(id)].join(' › ')));
    }
    const outcome = (goal ?? constraint)!.outcome;
    if (outcome?.text) out.push(field(t.summary, outcome.text));
    if (goal) {
      const reqs: Claim[] = [...goal.requirements];
      for (const v of goal.versions)
        for (const r of v.requirements) if (!reqs.some((x) => x.text === r.text)) reqs.push(r);
      for (const r of reqs) {
        const q = quote(r.evidence);
        out.push(field(t.requirement, r.text) + (q ? t.basis(q) : ''));
      }
      for (const inc of goal.incidents) {
        const n = number.get(inc.actionId);
        out.push(
          field(t.incident, inc.description.text) + (n !== undefined ? t.paren(t.action(n)) : ''),
        );
      }
    }
    const evidence = quote((goal ?? constraint)!.evidence);
    if (evidence) out.push(field(t.evidence, evidence));

    const children = kids.get(id) ?? [];
    if (children.length) {
      out.push('', t.children(children.length), '');
      for (const k of children) {
        const result = boxes.get(k)?.summary?.text;
        const incidents = goals.get(k)!.incidents.map((i) => i.description.text);
        out.push(
          `- ${name(k)}${t.paren(t.span(steps(k, true)))}` +
            (result ? t.colon + result : '') +
            (incidents.length ? t.childIncidents + incidents.join(t.join) : ''),
        );
      }
    }

    const mine = steps(id);
    out.push('', t.direct(mine.length), '', t.legend, '');
    const own = lines(mine, true);
    out.push(...(own.length ? own : [t.none]));
    if (children.some((k) => steps(k, true).length)) {
      out.push('', t.below, '');
      for (const k of children) {
        const ks = steps(k, true);
        if (ks.length)
          out.push(`#### ${name(k)}${t.paren(t.span(ks))}`, '', ...lines(ks, false), '');
      }
    }

    const wrote = new Map<string, number[]>(),
      touched = new Map<string, number[]>();
    for (const [f, who] of files(mine, 'writes'))
      (who.includes(firstWriter.get(f)!) ? wrote : touched).set(f, who);
    const inline: string[] = [],
      listed: string[] = [],
      seen = new Map<string, string>();
    let used = 0;
    for (const [f, who] of wrote) {
      const text = contents.get(f);
      if (text === undefined) {
        listed.push(`- ${f}${t.unknown(by(who))}`);
        continue;
      }
      if (seen.has(text)) {
        listed.push(`- ${f}${t.same(seen.get(text)!)}`);
        continue;
      }
      seen.set(text, f);
      const size = chars(text);
      if (used + Math.min(size, MAX_FILE) > MAX_INLINE) {
        listed.push(`- ${f}${t.long(size, by(who))}`);
        continue;
      }
      const cut = head(text, MAX_FILE);
      used += chars(cut);
      inline.push(
        `<file path="${f}" written_by="${t.writtenBy(by(who))}">\n${cut.trimEnd()}\n` +
          (size > MAX_FILE ? t.more(size - MAX_FILE) + '\n' : '') +
          '</file>',
      );
    }
    if (inline.length) out.push('', t.files, '', t.filesNote, '', ...inline);
    const reportBlocks: string[] = [];
    for (const s of mine) {
      for (const r of agentReports.get(s) ?? []) {
        const size = chars(r.content);
        if (used + Math.min(size, 12_000) > MAX_INLINE) break;
        const cut = head(r.content, 12_000);
        used += chars(cut);
        reportBlocks.push(
          `<subagent_report who="${r.who}" action="${t.writtenBy(String(s))}">\n${cut.trimEnd()}\n` +
            (size > 12_000 ? t.more(size - 12_000) + '\n' : '') +
            '</subagent_report>',
        );
      }
    }
    if (reportBlocks.length) out.push('', t.reports, '', ...reportBlocks);
    const outside = (f: string) => !wrote.has(f) && !touched.has(f);
    const deeper = [...files(steps(id, true), 'writes')].filter(([f]) => outside(f));
    const read = [...files(mine, 'reads')].filter(([f]) => outside(f));
    const readSet = new Set(read.map(([f]) => f)),
      deeperSet = new Set(deeper.map(([f]) => f));
    const named = [...mentioned(mine)].filter(
      ([f]) => outside(f) && !readSet.has(f) && !deeperSet.has(f),
    );
    if (listed.length || touched.size || deeper.length || read.length || named.length) {
      const six = (who: readonly number[]) => by(who.slice(0, 6));
      out.push(
        '',
        t.others,
        '',
        ...listed,
        ...[...touched].map(([f, who]) => `- ${f}${t.touched(six(who), firstWriter.get(f)!)}`),
        ...deeper.map(([f, who]) => `- ${f}${t.deeper(six(who))}`),
        ...read.map(([f, who]) => `- ${f}${t.read(six(who))}`),
        ...named.map(([f, who]) => `- ${f}${t.named(six(who))}`),
      );
    }
    return out.join('\n').trimEnd() + '\n';
  }

  return { pack, name };
}
