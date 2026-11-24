import type { SessionStageContext } from './context.js';
import type { ModelProvider } from './ports.js';
import type { Row, WorkingLabels, WorkingState } from './goal-ops.js';
import { jsonAnswer } from './incremental-goals.js';
import { languageOf, languageRule, punct, widthLimit } from './language.js';
import { modelCaller } from './model-calls.js';
import { t, type MessageKey, type MessageLanguage } from './locales.gen.js';

/** display.json: the text shown in each box, by local id. */
export interface DisplayBox {
  readonly short?: string;
  readonly result?: string;
}
export interface Display {
  readonly goals: Readonly<Record<string, DisplayBox>>;
  readonly constraints: Readonly<Record<string, DisplayBox>>;
}
export const emptyDisplay = (): Display => ({ goals: {}, constraints: {} });

export interface NamerOptions {
  readonly provider: ModelProvider;
  readonly model?: string | undefined;
  readonly maxOutputTokens: number;
  /** NAMES.md */
  readonly spec: string;
  readonly attempts?: number;
  readonly retryDelayMs?: number;
  readonly timeoutMs?: number;
}

export interface NamingResult {
  readonly display: Display;
  readonly todo: {
    readonly names: Record<string, string>;
    readonly results: Record<string, string>;
  };
  readonly fixRound: boolean;
  readonly issues: readonly string[];
  readonly tree?: string;
}

const NUM = /(?<![A-Za-z0-9_.\-/])\d+(?:\.\d+)?(?![A-Za-z0-9_\-/]|\.\d)/gu;
// Python's \b is Unicode-aware: a digit followed by a CJK character is not a word boundary.
const THOUSANDS = /(?<=\d),(?=\d{3}(?![\p{L}\p{N}_]))/gu;
const RATIO = /(?<=\d)\/(?=\d)/gu;
const PATH =
  /[\\]|(?<!\d)\/(?!\d)|\.(?:md|json|py|txt|sh|c|h|s|sql|yaml|yml|toml|js|ts|tsx)(?![\p{L}\p{N}_])/iu;
const numbers = (s: string) => s.replace(THOUSANDS, '').replace(RATIO, ' ');
/** At most this many goals are shown whole; larger trees show the neighborhood of the targets. */
const ZOOM_ABOVE = 22;
const width = (s: string) =>
  Array.from(s).reduce((w, c) => w + (c.codePointAt(0)! < 128 ? 0.5 : 1), 0);
/** Width limits in 字 for Chinese; English states them as ASCII characters. */
const overLimit = (limit: number, locale: string) => {
  const language = languageOf(locale);
  return language === 'zh'
    ? t('names.overLimit.2', { limit }, language)
    : t('names.overLimit.1', { p: widthLimit(limit, locale) * 2 }, language);
};
const oneLine = (s: unknown) =>
  typeof s === 'string' ? s.split(/\s+/u).filter(Boolean).join(' ') : '';

function* texts(x: unknown): Generator<string> {
  if (typeof x === 'string') yield x;
  else if (Array.isArray(x)) for (const v of x) yield* texts(v);
  else if (x && typeof x === 'object')
    for (const [k, v] of Object.entries(x))
      if (!['id', 'parent', 'before', 'after', 'goal', 'action', 'about'].includes(k))
        yield* texts(v);
}

interface NodeInfo {
  parent: unknown;
  name: string;
  /** The goal's summary, or its progress until it has one. */
  summary: string;
  ownSummary: boolean;
  state: string;
  raw: Row;
}
function nodes(L: WorkingLabels | undefined, S: WorkingState = {}): Map<string, NodeInfo> {
  const out = new Map<string, NodeInfo>();
  for (const g of L?.goals ?? []) {
    const own = typeof g.summary === 'string' ? g.summary : '';
    const progress = S[g.id as string]?.progress;
    out.set(g.id as string, {
      parent: g.parent ?? null,
      name: typeof g.name === 'string' ? g.name : '',
      summary: own || (typeof progress === 'string' ? progress : ''),
      ownSummary: !!own.trim(),
      state: JSON.stringify([g.status ?? null, g.unrealized ?? null]),
      raw: g,
    });
  }
  for (const c of L?.constraints ?? [])
    out.set(c.id as string, {
      parent: '#c',
      name: typeof c.name === 'string' ? c.name : '',
      summary: '',
      ownSummary: true,
      state: JSON.stringify([c.incidents ?? null, c.evidence ?? null]),
      raw: c,
    });
  return out;
}
const boxes = (D: Display): Record<string, DisplayBox> => ({ ...D.goals, ...D.constraints });

/** What this batch must write, with the reason: names and conclusions. */
export function namingTodo(
  prev: WorkingLabels | undefined,
  L: WorkingLabels,
  D: Display,
  options: {
    previousState?: WorkingState;
    state?: WorkingState;
    last?: boolean;
    language?: MessageLanguage;
  } = {},
) {
  const language = options.language ?? 'zh';
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = nodes(prev, options.previousState),
    c = nodes(L, options.state),
    shown = boxes(D);
  const names: Record<string, string> = {},
    results: Record<string, string> = {};
  for (const [gid, n] of c) {
    const o = p.get(gid),
      s = shown[gid] ?? {};
    if (!o) names[gid] = msg('names.namingTodo.7');
    else if (n.name !== o.name) names[gid] = msg('names.namingTodo.10');
    else if (n.parent !== o.parent) names[gid] = msg('names.namingTodo.9');
    else if (!s.short) names[gid] = msg('names.namingTodo.8');
    if (!o) results[gid] = msg('names.namingTodo.7');
    else if (s.result === undefined) results[gid] = msg('names.namingTodo.6');
    else if (n.ownSummary && n.summary !== o.summary) results[gid] = msg('names.namingTodo.5');
    else if (!n.ownSummary && n.parent === null && n.summary !== o.summary && !s.result)
      results[gid] = msg('names.namingTodo.4');
    else if (n.state !== o.state)
      results[gid] = n.parent === '#c' ? msg('names.namingTodo.3') : msg('names.namingTodo.2');
    else if (options.last && s.result === '' && n.ownSummary && n.summary.trim().length >= 10)
      results[gid] = msg('names.namingTodo.1');
  }
  return { names, results };
}

/**
 * tree.md for the namer. Above 22 goals it shows only the neighborhood of the boxes to write:
 * the roots, their ancestors, all siblings (for parallel, distinct names) and direct children.
 */
export function namingTree(
  L: WorkingLabels,
  D: Display,
  why: ReturnType<typeof namingTodo>,
  options: { state?: WorkingState; zoom?: boolean; language?: MessageLanguage } = {},
): string {
  const language = options.language ?? 'zh';
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const N = nodes(L, options.state),
    shown = boxes(D);
  const count = new Map<unknown, number>();
  for (const l of L.labels) count.set(l.goal, (count.get(l.goal) ?? 0) + 1);
  const kids = new Map<unknown, string[]>();
  for (const [gid, n] of N) {
    const p = N.has(n.parent as string) || n.parent === '#c' ? n.parent : null;
    kids.set(p, [...(kids.get(p) ?? []), gid]);
  }
  const targets = [...new Set([...Object.keys(why.names), ...Object.keys(why.results)])];
  const isGoal = (g: string) => N.has(g) && N.get(g)!.parent !== '#c';
  const zoom =
    (options.zoom ?? true) &&
    [...N.keys()].filter(isGoal).length > ZOOM_ABOVE &&
    targets.length > 0;
  const focus = new Set<string>(),
    expand = new Set<string>();
  const parentOf = (g: string) => {
    const p = N.get(g)!.parent;
    return typeof p === 'string' && N.has(p) ? p : null;
  };
  if (zoom) {
    for (const r of kids.get(null) ?? []) focus.add(r);
    for (const gid of targets.filter(isGoal)) {
      focus.add(gid);
      const par = parentOf(gid);
      for (const sib of kids.get(par) ?? []) focus.add(sib);
      for (const ch of kids.get(gid) ?? []) focus.add(ch);
      const seen = new Set<string>();
      for (let cur = par; cur !== null && !seen.has(cur); cur = parentOf(cur)) {
        seen.add(cur);
        focus.add(cur);
        expand.add(cur);
      }
      if (kids.get(gid)?.length) expand.add(gid);
    }
  }
  const out = [msg('names.out.2') + (zoom ? msg('names.out.1') : ''), ''];
  const walk = (p: unknown, depth: number) => {
    const pad = '  '.repeat(depth);
    let omitted = 0;
    for (const gid of kids.get(p) ?? []) {
      if (zoom && !focus.has(gid)) {
        omitted++;
        continue;
      }
      const n = N.get(gid)!,
        s = shown[gid] ?? {};
      const marks =
        (gid in why.names ? msg('names.marks.2', { p: why.names[gid] }) : '') +
        (gid in why.results ? msg('names.marks.1', { p: why.results[gid] }) : '');
      const sub = kids.get(gid) ?? [];
      const folded =
        zoom && sub.length && !expand.has(gid) ? msg('names.folded.1', { length: sub.length }) : '';
      out.push(
        msg('names.walk.5', { pad, gid, p: s.short || '—', p2: s.result || '—', folded, marks }),
      );
      let line = msg('names.line.1', { pad, name: n.name, p: count.get(gid) ?? 0 });
      const summary = oneLine(n.summary);
      if (summary)
        line += msg('names.walk.4', {
          p: gid in why.results ? summary : Array.from(summary).slice(0, 100).join(''),
        });
      out.push(line);
      if (n.parent === '#c' && gid in why.results) {
        let evs = (Array.isArray(n.raw.evidence) ? (n.raw.evidence as unknown[]) : []).filter(
          (e): e is Row => !!e && typeof e === 'object' && !!(e as Row).quote,
        );
        if (evs.length > 8) evs = [...evs.slice(0, 2), ...evs.slice(-6)];
        for (const e of evs)
          out.push(
            msg('names.walk.3', {
              pad,
              p: String(e.action ?? '?'),
              p2: Array.from(oneLine(e.quote)).slice(0, 180).join(''),
            }),
          );
        for (const i of Array.isArray(n.raw.incidents) ? (n.raw.incidents as unknown[]) : []) {
          const incident = typeof i === 'string' ? i : oneLine((i as Row).text);
          out.push(
            msg('names.walk.2', { pad, p: Array.from(oneLine(incident)).slice(0, 180).join('') }),
          );
        }
      }
      if (!zoom || expand.has(gid) || n.parent === '#c') walk(gid, depth + 1);
    }
    if (omitted) out.push(msg('names.walk.1', { pad, omitted }));
  };
  if (!zoom || targets.some(isGoal)) walk(null, 0);
  if (kids.get('#c') && (!zoom || targets.some((g) => N.get(g)?.parent === '#c'))) {
    out.push('', msg('names.namingTree.1'), '');
    walk('#c', 0);
  }
  return out.join('\n') + '\n';
}

/** Check an answer and merge it into the display. */
export function checkNames(
  R: Row | undefined,
  L: WorkingLabels,
  D: Display,
  why: ReturnType<typeof namingTodo>,
  S?: WorkingState,
  locale = 'zh-CN',
): { issues: string[]; display: Display } {
  const language = languageOf(locale);
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  if (!R) return { issues: [msg('names.issues.1')], display: D };
  const N = nodes(L, S);
  const source = [
    ...texts({ goals: L.goals, constraints: L.constraints }),
    ...(S ? texts(S) : []),
  ].join('\n');
  const have = new Set([...(source.match(NUM) ?? []), ...(numbers(source).match(NUM) ?? [])]);
  const issues: string[] = [];
  const tooWide = (s: string, limit: number) => width(s) > widthLimit(limit, locale);
  const plain = (s: string, what: string, limit: number) => {
    if (tooWide(s, limit)) issues.push(`${what}${overLimit(limit, locale)}${p.colon}${s}`);
    if (/[。.]$/u.test(s.trimEnd())) issues.push(msg('names.plain.3', { what, s }));
    if (PATH.test(s)) issues.push(msg('names.plain.2', { what, s }));
    for (const x of numbers(s).match(NUM) ?? [])
      if (!have.has(x)) issues.push(msg('names.plain.1', { what, x, s }));
  };
  const record = (v: unknown): Row =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
  const got: Record<string, string> = {};
  for (const [gid, v] of Object.entries(record(R.names))) got[gid] = typeof v === 'string' ? v : '';
  for (const [gid, v] of Object.entries(record(R.also))) {
    const name = typeof v === 'string' ? v : record(v).name;
    got[gid] = typeof name === 'string' ? name : '';
  }
  for (const [gid, w] of Object.entries(why.names))
    if (!(got[gid] ?? '').trim()) issues.push(msg('names.checkNames.8', { gid, w }));
  for (const [gid, s] of Object.entries(got)) {
    if (!N.has(gid)) issues.push(msg('names.checkNames.7', { gid }));
    else if (tooWide(s, 8))
      issues.push(msg('names.checkNames.6', { gid, p: overLimit(8, locale), s }));
    else if (/[。.]$/u.test(s.trimEnd())) issues.push(msg('names.checkNames.5', { gid, s }));
  }
  const names: Record<string, string> = {};
  for (const [g, b] of Object.entries(boxes(D))) if (b.short) names[g] = b.short;
  for (const [g, s] of Object.entries(got)) if (N.has(g) && s) names[g] = s;
  const byParent = new Map<unknown, Map<string, string[]>>();
  for (const [gid, n] of N) {
    const name = names[gid];
    if (!name) continue;
    const m = byParent.get(n.parent) ?? new Map<string, string[]>();
    m.set(name, [...(m.get(name) ?? []), gid]);
    byParent.set(n.parent, m);
  }
  for (const m of byParent.values())
    for (const [s, ids] of m)
      if (ids.length > 1) issues.push(msg('names.checkNames.4', { p: ids.join(p.enum), s }));
  const res: Record<string, string> = {};
  for (const [g, s] of Object.entries(record(R.results)))
    if (typeof s === 'string' || s === null) res[g] = (s ?? '').trim();
  for (const [gid, w] of Object.entries(why.results))
    if (!(gid in res)) issues.push(msg('names.checkNames.3', { gid, w }));
  for (const [gid, s] of Object.entries(res)) {
    if (!N.has(gid)) issues.push(msg('names.checkNames.2', { gid }));
    else if (s) plain(s, msg('names.checkNames.1', { gid }), N.get(gid)!.parent === '#c' ? 16 : 12);
  }
  const old = boxes(D);
  const goals: Record<string, DisplayBox> = {},
    constraints: Record<string, DisplayBox> = {};
  for (const [gid, n] of N) {
    const r = gid in res ? res[gid] : old[gid]?.result;
    const box: DisplayBox = {
      ...(names[gid] ? { short: names[gid] } : {}),
      ...(r !== undefined ? { result: r } : {}),
    };
    (n.parent === '#c' ? constraints : goals)[gid] = box;
  }
  return { issues, display: { goals, constraints } };
}

/**
 * Box text for the new or changed nodes of one batch (NAMES.md). The first answer uses low
 * effort; its problems go back once at medium effort.
 */
export async function nameBatch(
  previous: WorkingLabels | undefined,
  labels: WorkingLabels,
  previousDisplay: Display,
  options: NamerOptions,
  context: SessionStageContext,
  batch: { previousState?: WorkingState; state?: WorkingState; last?: boolean } = {},
): Promise<NamingResult> {
  const language = languageOf(context.locale);
  const N = nodes(labels, batch.state);
  const D: Display = {
    goals: Object.fromEntries(Object.entries(previousDisplay.goals).filter(([g]) => N.has(g))),
    constraints: Object.fromEntries(
      Object.entries(previousDisplay.constraints).filter(([g]) => N.has(g)),
    ),
  };
  let todo = namingTodo(previous, labels, D, { ...batch, language });
  // Routine new evidence on a constraint that already has a conclusion waits for a later change.
  const only = Object.keys(todo.results);
  if (!batch.last && !Object.keys(todo.names).length && only.length === 1) {
    const cid = only[0]!;
    const before = (previous?.constraints ?? []).find((c) => c.id === cid);
    if (
      N.get(cid)?.parent === '#c' &&
      D.constraints[cid]?.result &&
      JSON.stringify(N.get(cid)!.raw.incidents) === JSON.stringify(before?.incidents)
    )
      todo = { names: {}, results: {} };
  }
  if (!Object.keys(todo.names).length && !Object.keys(todo.results).length)
    return { display: D, todo, fixRound: false, issues: [] };
  const tree = namingTree(labels, D, todo, {
    ...(batch.state ? { state: batch.state } : {}),
    language,
  });
  const calls = modelCaller(
    options.provider,
    context,
    options.attempts ?? 3,
    options.retryDelayMs ?? 10_000,
    options.timeoutMs,
  );
  const conversation = await calls.conversation({
    ...(options.model === undefined ? {} : { model: options.model }),
    maxOutputTokens: options.maxOutputTokens,
    effort: 'low',
    messages: [
      {
        role: 'system',
        content:
          t('names/system', {}, language).replace('{spec}', () => options.spec.trimEnd()) +
          languageRule(context.locale),
      },
      {
        role: 'user',
        content:
          t('names/prompt', {}, language).replace('{tree}', () => tree.trimEnd()) +
          t('names.limits', {}, language),
      },
    ],
  });
  try {
    let answer = jsonAnswer(conversation.answer);
    let { issues, display } = checkNames(answer, labels, D, todo, batch.state, context.locale);
    let fixRound = false;
    if (issues.length) {
      fixRound = true;
      const next = await conversation.follow(
        t('names/fix', {}, language).replace('{issues}', () =>
          issues.map((x) => '- ' + x).join('\n'),
        ),
        'medium',
      );
      if (next !== undefined) answer = jsonAnswer(next) ?? answer;
      ({ issues, display } = checkNames(answer, labels, D, todo, batch.state, context.locale));
    }
    return { display, todo, fixRound, issues, tree };
  } finally {
    await conversation.close();
  }
}
