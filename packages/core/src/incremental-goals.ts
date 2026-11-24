import type {
  Action,
  GoalSnapshot,
  SourceRef,
  TraceEvent,
  ValidationIssue,
} from '@tracemetis/contracts';
import type { SessionStageContext } from './context.js';
import type { Effort, ModelProvider, ModelRequest } from './ports.js';
import { reviewInputs } from './action-intent-check.js';
import { checkGoals } from './goal-analysis.js';
import {
  GoalTree,
  Item,
  actionWrites,
  isRow,
  labelsDiff,
  labelsToSnapshot,
  nextIds,
  oneLine,
  parseOps,
  ranges,
  renderCompactTree,
  renderRest,
  renderTree,
  trimMiddle,
  validateLabels,
  type LabelsDiff,
  type Row,
  type WorkingLabels,
  type WorkingState,
} from './goal-ops.js';
import { planReorgs, runReorg, type ReorgRecord, type ReorganizerOptions } from './goal-reorg.js';
import { checkRootAlignment, syncLockedRoots } from './goal-roots.js';
import { languageOf, languageRule, punct } from './language.js';
import { modelCaller, type ModelCaller } from './model-calls.js';
import {
  actionRows,
  quietAction,
  renderWorkingBrief,
  type ActionFacts,
  type ActionRow,
  type DocumentSnapshot,
} from './working-brief.js';
import { t, type MessageKey, type MessageLanguage } from './locales.gen.js';

const isPlan = (a: Action) => a.kind === 'tool' && /^Plan(?:$|: )/u.test(a.description);

/**
 * Natural batches of at least `min` actions, cut before a user message, an announcement or a plan
 * update, and at `max`. An error-free waiting or probing action counts a quarter; a batch never
 * holds more than twice `max` actions.
 */
export function goalBatches(actions: readonly Action[], min = 22, max = 34, finished = true) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min)
    throw new Error('Invalid goal batch limits');
  const ranges: { from: number; to: number }[] = [];
  let from = 1,
    size = 0;
  for (let to = 1; to <= actions.length; to++) {
    size += quietAction(actions[to - 1]!) ? 0.25 : 1;
    const next = actions[to];
    if (
      (!next && finished) ||
      (next &&
        (size >= max ||
          to - from + 1 >= max * 2 ||
          (size >= min && (['assistant', 'user'].includes(next.kind) || isPlan(next)))))
    ) {
      ranges.push({ from, to });
      from = to + 1;
      size = 0;
    }
  }
  return ranges;
}

/** The labeler's documents. INCREMENTAL.md gets OPS.md's same-named sections swapped in. */
export interface LabelingDocuments {
  readonly 'GOAL_DEFINITION.md': string;
  readonly 'REQUIREMENTS.md': string;
  readonly 'INCREMENTAL.md': string;
  readonly 'OPS.md': string;
}

export interface LabelerOptions {
  readonly provider: ModelProvider;
  readonly model?: string | undefined;
  readonly maxOutputTokens: number;
  /** Host-supplied source locations for the displayed actions, without reasoning. */
  readonly actionSources?: Readonly<Record<string, SourceRef>>;
  /** labelingSystem(documents, materials); identical across batches. */
  readonly system: string;
  /** Structural problems go back to the same conversation at most this many times. */
  readonly fixRounds?: number;
  /** Fresh conversations tried when a call fails or returns no answer. */
  readonly attempts?: number;
  /** Wait before retry n is n times this; defaults to ten seconds. */
  readonly retryDelayMs?: number;
  /** A call that takes longer fails and is retried like other failed calls. */
  readonly timeoutMs?: number;
  /** Reasoning effort of the labeling call. User-turn decisions always use low effort. */
  readonly effort?: Effort;
  /** Already labeled actions shown before the new ones; defaults to 6. */
  readonly context?: number;
  /**
   * The folded tree expands goals advanced within this many actions (default 36) and adds the
   * working brief; 0 shows the whole tree as in the earlier workflow.
   */
  readonly compactWindow?: number;
  /** Reasons listed for this many actions before the shown context; 0 means 18 when folded, all otherwise. */
  readonly whyWindow?: number;
}

/** What the next batch inherits: labels.json, state.json and every id ever used. */
export interface BatchState {
  readonly labels: WorkingLabels;
  readonly progress: WorkingState;
  readonly used: readonly string[];
}

export interface GoalBatchRound {
  readonly round: number;
  readonly ops: readonly unknown[];
  readonly opErrors: readonly string[];
  /** Operation errors, hard label issues and snapshot errors: sent back for a fix. */
  readonly issues: readonly string[];
  readonly warnings: readonly string[];
  readonly snapshotIssues: readonly ValidationIssue[];
}

export type TurnRelation = 'advance_closest' | 'confirm_or_inquire' | 'independent_goal';

export interface UserTurn {
  readonly action: number;
  readonly decision: 'new_root' | 'existing';
  readonly root?: string;
  readonly name?: string;
  readonly closest?: string;
  readonly relation?: TurnRelation;
  readonly continue?: boolean;
  readonly why: string;
}

export interface GoalBatchResult {
  readonly snapshot: GoalSnapshot;
  readonly state: BatchState;
  readonly changes: readonly Row[];
  readonly diff: LabelsDiff;
  readonly rounds: readonly GoalBatchRound[];
  /** No structural issue is left. Issues left behind are passed on, as in the reference workflow. */
  readonly accepted: boolean;
  readonly issues: readonly string[];
  readonly warnings: readonly string[];
  readonly userTurns: readonly UserTurn[];
  /** batch.md as sent to the labeler. */
  readonly view: string;
  /** Pending labels settled on their current goal because they expired or the run ended. */
  readonly settled: readonly number[];
  /** Consolidations after labeling, in order; rolled-back ones changed nothing. */
  readonly reorgs: readonly ReorgRecord[];
}

function fill(template: string, values: Record<string, string | number>) {
  return template.replace(/\{(\w+)\}/gu, (m, k: string) =>
    Object.hasOwn(values, k) ? String(values[k]) : m,
  );
}

/** Replace sections of `text` named like those in `replacement`; extra sections are appended. */
export function swapSections(text: string, replacement: string): string {
  const split = (t: string) => {
    const head: string[] = [],
      sections: string[][] = [];
    let current: string[] | undefined,
      fence = false;
    for (const line of t.split('\n')) {
      if (line.startsWith('```')) fence = !fence;
      if (line.startsWith('## ') && !fence) {
        current = [line];
        sections.push(current);
      } else if (!current) head.push(line);
      else current.push(line);
    }
    return { head, sections };
  };
  const { head, sections } = split(text);
  const replaced = new Map(split(replacement).sections.map((s) => [s[0]!.trim(), s]));
  const out = [...head],
    used = new Set<string>();
  for (const s of sections) {
    const h = s[0]!.trim();
    out.push(...(replaced.get(h) ?? s));
    used.add(h);
  }
  for (const [h, s] of replaced) if (!used.has(h)) out.push('', ...s);
  return out.join('\n').trimEnd() + '\n';
}

/** The system prompt shared by every batch, so providers can cache it. */
export function labelingSystem(
  documents: LabelingDocuments,
  materials: Readonly<Record<string, string>> = {},
  language: MessageLanguage = 'zh',
): string {
  const docs: [string, string][] = [
    ['INCREMENTAL.md', swapSections(documents['INCREMENTAL.md'], documents['OPS.md'])],
    ['GOAL_DEFINITION.md', documents['GOAL_DEFINITION.md']],
    ['REQUIREMENTS.md', documents['REQUIREMENTS.md']],
    ...Object.entries(materials).map(([name, text]): [string, string] => [
      'materials/' + name,
      text,
    ]),
  ];
  const note = Object.keys(materials).length ? t('incremental.note.1', {}, language) : '';
  const body = docs
    .map(([n, text]) => `<file name="${n}">\n${text.trimEnd()}\n</file>`)
    .join('\n\n');
  return fill(t('incremental/system', {}, language), { materials: note }) + '\n\n' + body + '\n';
}

/** One line per action, as in actions_view.md: number, time, kind and content. */
export function actionLine(
  a: Action,
  n: number,
  writes: readonly string[] = actionWrites(a.description),
  language: MessageLanguage = 'zh',
): string {
  const clock = a.startedAt ? /T(\d\d:\d\d:\d\d)/u.exec(a.startedAt)?.[1] : undefined;
  let tag: string, body: string;
  if (a.kind === 'user') [tag, body] = [t('incremental.actionLine.3', {}, language), a.description];
  else if (a.kind === 'assistant')
    [tag, body] = [t('incremental.actionLine.2', {}, language), a.description];
  else {
    const i = a.description.indexOf(': ');
    [tag, body] =
      i > 0 ? [a.description.slice(0, i), a.description.slice(i + 2)] : [a.kind, a.description];
  }
  return (
    `${n}. ${clock ? `\`${clock}\` ` : ''}**${tag}**${punct(language).colon}${Array.from(body).slice(0, 600).join('')}` +
    (writes.length ? t('incremental.actionLine.1', { p: writes.join(', ') }, language) : '')
  );
}

interface ViewInput {
  readonly k: number;
  readonly from: number;
  readonly to: number;
  readonly last: boolean;
  readonly actions: readonly Action[];
  readonly rows: readonly ActionRow[];
  readonly documents: readonly DocumentSnapshot[];
  readonly intents: ReadonlyMap<number, readonly string[]>;
  readonly updated: readonly number[];
  readonly context: number;
  readonly compactWindow: number;
  readonly whyWindow: number;
}

/**
 * batch.md: the tree so far and the new actions. Folded (compactWindow > 0), it also carries the
 * working brief, keeps quiet and archived subtrees to one line, and drops old uncertainty and
 * precedence between hidden goals, so its size does not grow with the run.
 */
export function batchView(input: ViewInput, tree: GoalTree, userNotes: readonly string[] = []) {
  const language = tree.language;
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  const { k, from: s, to: e, last, actions, rows, context, compactWindow, whyWindow } = input;
  const line = (n: number) => actionLine(actions[n - 1]!, n, rows[n - 1]?.writes, language);
  const names = new Map(tree.nodes().map(([id, n]) => [id, oneLine(n.name)]));
  const shown = actions.slice(0, e).map((a, i) => ({ a, n: i + 1 }));
  const writes = new Map(rows.slice(0, e).map((r) => [r.n, r.writes]));
  let rendered: string, intro: string, rest: string[];
  const archived = new Set<string>();
  if (compactWindow > 0) {
    const compact = renderCompactTree(tree, writes, s, compactWindow, language);
    const kids = tree.kids();
    const collect = (id: string) => {
      archived.add(id);
      for (const c of kids.get(id) ?? []) collect(c);
    };
    for (const r of compact.coldRoots) collect(r);
    rendered = compact.text;
    intro = msg('incremental.batchView.17');
    rest = renderRest(tree, s - context, Math.max(1, s - context - (whyWindow || 18)), {
      visible: compact.visible,
      uncertain: false,
      language,
    });
  } else {
    rendered = renderTree(tree, writes, language);
    intro = msg('incremental.batchView.16');
    rest = renderRest(tree, s - context, whyWindow ? s - context - whyWindow : 0, { language });
  }
  const head = [
    msg('incremental.head.2', { k, s, e }),
    '',
    last ? msg('incremental.last') : msg('incremental.head.1'),
    '',
  ];
  // Early user messages of archived roots are counted, not repeated.
  let hidden = 0;
  const users = shown.filter(({ a, n }) => {
    if (a.kind !== 'user') return false;
    const goal = tree.labels.get(n)?.goal;
    if (typeof goal === 'string' && archived.has(goal) && n < s - 60) {
      hidden++;
      return false;
    }
    return true;
  });
  head.push(
    msg('incremental.batchView.15'),
    '',
    ...(hidden ? [msg('incremental.batchView.14', { hidden })] : []),
    ...users.map(({ a, n }) => msg('incremental.batchView.13', { n, description: a.description })),
    '',
  );
  const plan = shown.findLast(({ a }) => isPlan(a));
  if (plan)
    head.push(
      msg('incremental.batchView.12', { n: plan.n }),
      '',
      ...plan.a.description
        .replace(/^Plan: ?/u, '')
        .split(' / ')
        .map((x) => `- ${x}`),
      '',
    );
  if (compactWindow > 0)
    head.push(...renderWorkingBrief(tree, rows, input.documents, s, e, language));
  if (userNotes.length) head.push(msg('incremental.batchView.11'), '', ...userNotes, '');
  const mid = [msg('incremental.mid.1'), '', intro, '', rendered, '', ...rest];
  const tail: string[] = [];
  const pending = [...tree.labels.keys()]
    .sort((a, b) => a - b)
    .map((i) => tree.labels.get(i)!)
    .filter((l) => l.pending);
  if (pending.length) {
    tail.push(msg('incremental.batchView.10'), '');
    for (const l of pending) {
      const n = l.action as number;
      const expired = s - n > 24 ? msg('incremental.expired.1') : '';
      tail.push(
        msg('incremental.batchView.9', {
          n,
          p: String(l.goal ?? 'None'),
          pending: oneLine(l.pending),
          expired,
          p2: actions[n - 1] ? line(n) : '',
        }),
      );
    }
    tail.push('');
  }
  const before = shown.filter(({ n }) => n >= s - context && n < s);
  if (before.length) {
    tail.push(msg('incremental.batchView.8', { length: before.length }), '');
    for (const { n } of before) {
      const l = tree.labels.get(n);
      const goal = l ? String(l.goal ?? 'None') : '';
      tail.push(
        line(n) +
          (l ? `\n   → ${goal}${p.parens(names.get(goal) ?? '')}${p.colon}${oneLine(l.why)}` : ''),
      );
    }
    tail.push('');
  }
  if (input.updated.length) {
    tail.push(msg('incremental.batchView.7'), '', msg('incremental.batchView.6'), '');
    for (const n of input.updated) tail.push(line(n));
    tail.push('');
  }
  tail.push(msg('incremental.batchView.5', { s, e }), '');
  if (s > e) tail.push(msg('incremental.batchView.4'));
  for (let n = s; n <= e; n++) {
    tail.push(line(n));
    for (const outline of rows[n - 1]?.outlines ?? [])
      tail.push(msg('incremental.batchView.3', { outline }));
    const intent = input.intents.get(n);
    if (intent?.length) tail.push(msg('incremental.batchView.2') + intent.join(' | '));
  }
  return (
    [
      ...head,
      ...mid,
      ...tail,
      '',
      msg('incremental.batchView.1'),
      '',
      nextIds(tree, language),
    ].join('\n') + '\n'
  );
}

// ---------- user turns (user_turn.py) ----------

const TURN_SYSTEM = t('incremental/turn-system');

/** The last JSON object in an answer that satisfies `ok`: fenced blocks first, then the outermost braces. */
export function jsonAnswer(answer: string, ok: (o: Row) => boolean = () => true): Row | undefined {
  const candidates = [...answer.matchAll(/```[ \t]*(?:json)?[ \t]*\n([\s\S]*?)```/gu)]
    .map((m) => m[1]!)
    .reverse();
  const braces = /\{[\s\S]*\}/u.exec(answer);
  if (braces) candidates.push(braces[0]);
  for (const block of candidates) {
    try {
      const o = JSON.parse(block) as unknown;
      if (o && typeof o === 'object' && !Array.isArray(o) && ok(o as Row)) return o as Row;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

function nextGoalId(used: Iterable<string>) {
  let top = 0;
  for (const id of used) {
    const m = /^g(\d+)$/u.exec(id);
    if (m) top = Math.max(top, Number(m[1]));
  }
  return 'g' + (top + 1);
}

function rootAncestorOf(tree: GoalTree, gid: string): string | undefined {
  let cur: string | undefined = gid;
  const seen = new Set<string>();
  while (cur && tree.goals.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const p: unknown = tree.goals.get(cur)!.parent;
    if (typeof p !== 'string' || !tree.goals.has(p)) return cur;
    cur = p;
  }
  return undefined;
}

function evidenceActsOf(row: Row): number[] {
  const out: number[] = [];
  const collect = (ev: unknown) => {
    for (const x of Array.isArray(ev) ? ev : []) {
      const v = x instanceof Item ? x.v : x;
      if (isRow(v) && typeof v.action === 'number') out.push(v.action);
    }
  };
  collect(row.evidence);
  for (const r of (row.requires as Item[] | undefined) ?? []) if (isRow(r.v)) collect(r.v.evidence);
  return [...new Set(out)].sort((a, b) => a - b);
}

function renderExistingRoots(
  tree: GoalTree,
  roots: readonly [string, Row][],
  turns: readonly UserTurn[],
  actions: readonly Action[],
  n: number,
  language: MessageLanguage = tree.language,
): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  const ordered = tree.sortedIds();
  const kidsMap = new Map<string, string[]>();
  for (const gid of ordered) {
    const par = tree.goals.get(gid)!.parent;
    if (typeof par === 'string' && tree.goals.has(par))
      kidsMap.set(par, [...(kidsMap.get(par) ?? []), gid]);
  }
  return roots
    .map(([id, g]) => {
      const sub = [id];
      for (let i = 0; i < sub.length; i++) sub.push(...(kidsMap.get(sub[i]!) ?? []));
      const subSet = new Set(sub);
      const acts: number[] = [];
      for (const [act, l] of tree.labels)
        if (act < n && typeof l.goal === 'string' && subSet.has(l.goal)) acts.push(act);
      acts.sort((x, y) => x - y);
      const evActs = evidenceActsOf(g).filter((x) => x < n);
      const origin =
        evActs[0] ?? turns.find((t) => t.root === id && t.action < n)?.action ?? acts[0];
      const originAct = origin !== undefined ? actions[origin - 1] : undefined;
      const followSet = new Set<number>();
      for (const sid of sub)
        for (const x of evidenceActsOf(tree.goals.get(sid)!))
          if (x < n && x !== origin && actions[x - 1]?.kind === 'user') followSet.add(x);
      for (const t of turns) {
        if (t.action >= n || t.action === origin || t.continue) continue;
        if (actions[t.action - 1]?.kind !== 'user') continue;
        const ref = t.root ?? t.closest;
        if (typeof ref === 'string' && rootAncestorOf(tree, ref) === id) followSet.add(t.action);
      }
      const followUps = [...followSet].sort((x, y) => x - y);
      const kids = kidsMap.get(id) ?? [];
      const kidLabel = (kid: string) => {
        const kg = tree.goals.get(kid)!;
        return `${oneLine(kg.name)}${oneLine(kg.summary) ? msg('incremental.kidLabel.1') : ''}`;
      };
      const kidSummary =
        kids.length <= 8
          ? kids.map(kidLabel).join(p.enum)
          : [
              ...kids.slice(0, 2).map(kidLabel),
              msg('incremental.kidSummary.1', { length: kids.length }),
              ...kids.slice(-6).map(kidLabel),
            ].join(p.enum);
      const prog = oneLine(g.summary) || oneLine(tree.state.get(id)?.progress);
      const lines = [
        `- **${id}**${p.colon}${oneLine(g.name)}${acts.length ? msg('incremental.lines.1', { acts: ranges(acts) }) : ''}`,
      ];
      if (prog)
        lines.push(msg('incremental.renderExistingRoots.4', { prog: trimMiddle(prog, 180) }));
      if (originAct?.kind === 'user')
        lines.push(
          msg('incremental.renderExistingRoots.3', {
            origin,
            p: trimMiddle(oneLine(originAct.description), 240),
          }),
        );
      if (followUps.length)
        lines.push(
          msg('incremental.renderExistingRoots.5', {
            p: followUps
              .slice(-3)
              .map((u) =>
                msg('incremental.renderExistingRoots.2', {
                  u,
                  p: trimMiddle(oneLine(actions[u - 1]!.description), 130),
                }),
              )
              .join(p.semi),
          }),
        );
      if (kids.length) lines.push(msg('incremental.renderExistingRoots.1', { kidSummary }));
      return lines.join('\n');
    })
    .join('\n');
}

function renderRecentDialogue(
  actions: readonly Action[],
  n: number,
  language: MessageLanguage = 'zh',
): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const users: number[] = [];
  for (let i = 1; i < n; i++) if (actions[i - 1]!.kind === 'user') users.push(i);
  const picked = users.slice(-3);
  if (!picked.length) return msg('incremental.renderRecentDialogue.4');
  const lines: string[] = [];
  for (let idx = 0; idx < picked.length; idx++) {
    const u = picked[idx]!;
    const nextPos = users.indexOf(u) + 1;
    const end = nextPos < users.length ? users[nextPos]! : n;
    lines.push(
      msg('incremental.renderRecentDialogue.3', {
        u,
        p: trimMiddle(oneLine(actions[u - 1]!.description), 220),
      }),
    );
    let reply: number | undefined;
    for (let j = end - 1; j > u; j--) {
      if (actions[j - 1]!.kind === 'assistant') {
        reply = j;
        break;
      }
    }
    if (reply !== undefined)
      lines.push(
        msg('incremental.renderRecentDialogue.2', {
          reply,
          p: trimMiddle(oneLine(actions[reply - 1]!.description), 260),
        }),
      );
    else lines.push(msg('incremental.renderRecentDialogue.1', { p: Math.max(0, end - u - 1) }));
  }
  return lines.join('\n');
}

function renderRecentNonQuiet(
  input: ViewInput,
  n: number,
  language: MessageLanguage = 'zh',
): string {
  let lastUser = 0;
  for (let i = n - 1; i >= 1; i--) {
    if (input.actions[i - 1]!.kind === 'user') {
      lastUser = i;
      break;
    }
  }
  const start = Math.max(1, lastUser + 1);
  const candidates: number[] = [];
  for (let i = start; i < n; i++) {
    const row = input.rows[i - 1];
    if (row && quietAction(row)) continue;
    candidates.push(i);
  }
  const indices = candidates.length
    ? candidates.slice(-4)
    : Array.from({ length: Math.min(2, Math.max(0, n - start)) }, (_, k) => n - 1 - k).reverse();
  if (!indices.length) return t('incremental.renderRecentNonQuiet.1', {}, language);
  return indices
    .map((i) => actionLine(input.actions[i - 1]!, i, input.rows[i - 1]?.writes, language))
    .join('\n');
}

function validTurnDecision(o: Row, rootIds: ReadonlySet<string>): boolean {
  if (o.decision !== 'new_root' && o.decision !== 'existing') return false;
  if (o.relation !== undefined) {
    if (
      o.relation !== 'advance_closest' &&
      o.relation !== 'confirm_or_inquire' &&
      o.relation !== 'independent_goal'
    )
      return false;
    const expected = o.relation === 'independent_goal' ? 'new_root' : 'existing';
    if (o.decision !== expected) return false;
  }
  if (o.closest !== undefined && o.closest !== null && o.closest !== '') {
    if (typeof o.closest !== 'string' || (rootIds.size > 0 && !rootIds.has(o.closest)))
      return false;
  }
  return true;
}

export function buildUserTurnPrompt(
  input: ViewInput,
  tree: GoalTree,
  turns: readonly UserTurn[],
  n: number,
  language: MessageLanguage = tree.language,
): string {
  const roots = [...tree.goals].filter(([, g]) => g.parent == null && !g.side);
  return fill(t('incremental/turn-prompt', {}, language), {
    roots: renderExistingRoots(tree, roots, turns, input.actions, n, language),
    dialogue: renderRecentDialogue(input.actions, n, language),
    recent: renderRecentNonQuiet(input, n, language),
    action: n,
    text: input.actions[n - 1]!.description,
  });
}

export const TURN_SYSTEM_PROMPT = TURN_SYSTEM;

async function decideUserTurns(
  input: ViewInput,
  tree: GoalTree,
  ask: (
    system: string,
    prompt: string,
    label: string,
    check?: { ok: (o: Row) => boolean; retryHint: string },
  ) => Promise<string>,
): Promise<{ notes: string[]; records: UserTurn[] }> {
  const language = tree.language;
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  const { from: s, to: e, actions } = input;
  const turns = Array.isArray(tree.extra.user_turns)
    ? [...(tree.extra.user_turns as UserTurn[])]
    : [];
  const seen = new Set(turns.map((t) => t.action));
  const valid = new Set(Array.from({ length: e }, (_, i) => i + 1));
  const notes: string[] = [],
    records: UserTurn[] = [];
  for (let n = s; n <= e; n++) {
    const a = actions[n - 1]!;
    if (a.kind !== 'user' || seen.has(n)) continue;
    const roots = [...tree.goals].filter(([, g]) => g.parent == null && !g.side);
    if (!roots.length) {
      const gid = nextGoalId(tree.used);
      const okName = (o: Row) => typeof o.name === 'string' && !!o.name.trim();
      const answer = await ask(
        msg('incremental/name-system'),
        fill(msg('incremental/name-prompt'), { action: n, text: a.description }),
        'user-turn-' + n,
        { ok: okName, retryHint: msg('incremental.retryHint.2') },
      );
      const got = jsonAnswer(answer, okName);
      const name =
        typeof got?.name === 'string' ? got.name.trim() : msg('incremental.placeholderName');
      tree.apply(
        [
          {
            op: 'add',
            id: gid,
            parent: null,
            name,
            summary: '',
            progress: msg('incremental.progress.1'),
            evidence: [{ action: n }],
          },
          { op: 'label', action: n, goal: gid, why: msg('incremental.why.4') },
        ],
        valid,
      );
      const record: UserTurn = {
        action: n,
        decision: 'new_root',
        root: gid,
        why: msg('incremental.why.3'),
      };
      turns.push(record);
      records.push(record);
      notes.push(msg('incremental.decideUserTurns.4', { n, gid, name }));
      continue;
    }
    const rootIds = new Set(roots.map(([id]) => id));
    const okTurn = (o: Row) => validTurnDecision(o, rootIds);
    const answer = await ask(
      msg('incremental/turn-system'),
      buildUserTurnPrompt(input, tree, turns, n, language),
      'user-turn-' + n,
      {
        ok: okTurn,
        retryHint: msg('incremental.retryHint.1', { p: [...rootIds].join(p.enum) }),
      },
    );
    const got = jsonAnswer(answer, okTurn) ?? {
      decision: 'existing',
      continue: false,
      why: msg('incremental.why.2'),
    };
    const why = typeof got.why === 'string' ? got.why : '';
    const closest =
      typeof got.closest === 'string' && rootIds.has(got.closest)
        ? got.closest
        : roots.length === 1
          ? roots[0]![0]
          : undefined;
    const relation =
      got.relation === 'advance_closest' ||
      got.relation === 'confirm_or_inquire' ||
      got.relation === 'independent_goal'
        ? got.relation
        : undefined;
    if (got.decision === 'new_root') {
      const gid = nextGoalId(tree.used);
      const name =
        (typeof got.name === 'string' && got.name.trim()) || msg('incremental.placeholderName');
      tree.apply(
        [
          {
            op: 'add',
            id: gid,
            parent: null,
            name,
            summary: '',
            progress: msg('incremental.progress.1'),
            evidence: [{ action: n }],
          },
          { op: 'label', action: n, goal: gid, why: why || msg('incremental.why.1') },
        ],
        valid,
      );
      const record: UserTurn = {
        action: n,
        decision: 'new_root',
        root: gid,
        name,
        ...(closest ? { closest } : {}),
        ...(relation ? { relation } : {}),
        why,
      };
      turns.push(record);
      records.push(record);
      notes.push(msg('incremental.decideUserTurns.3', { n, gid, name }));
    } else {
      const record: UserTurn = {
        action: n,
        decision: 'existing',
        ...(closest ? { closest } : {}),
        ...(relation ? { relation } : {}),
        continue: !!got.continue,
        why,
      };
      turns.push(record);
      records.push(record);
      const targetHint = closest
        ? msg('incremental.targetHint.2', { closest })
        : msg('incremental.targetHint.1');
      notes.push(
        msg('incremental.decideUserTurns.5', {
          n,
          targetHint,
          p: why || msg('incremental.decideUserTurns.2'),
          p2: closest ? msg('incremental.decideUserTurns.1', { closest }) : '',
        }),
      );
    }
  }
  tree.extra.user_turns = turns;
  return { notes, records };
}

// ---------- one batch ----------

export async function analyzeGoalBatch(
  actions: readonly Action[],
  events: readonly TraceEvent[],
  context: SessionStageContext,
  options: {
    /** One-based batch number. */
    k: number;
    from: number;
    last: boolean;
    /** One-based indices of previously assigned actions with new observed evidence. */
    updatedActions?: readonly number[];
    previous?: { readonly state: BatchState };
    labeler: LabelerOptions;
    /** Files and document outlines per action, in action order, from the log reader. */
    facts?: readonly (ActionFacts | undefined)[];
    /** Document contents rebuilt from the log, for the working brief and consolidation. */
    documents?: readonly DocumentSnapshot[];
    /** Consolidate quiet subtrees after labeling. Without it no consolidation runs. */
    reorganizer?: ReorganizerOptions;
    /** Box names shown so far, by goal id; consolidation shows them next to working names. */
    boxes?: Readonly<Record<string, string>>;
    onRound?: (round: GoalBatchRound, dump: ReturnType<GoalTree['dump']>) => Promise<void>;
    onView?: (view: string) => Promise<void>;
    /** Every consolidation with its prompt and answers, including rolled-back ones. */
    onReorg?: (
      record: ReorgRecord,
      transcript: { system?: string; prompt?: string; answers?: readonly string[] },
    ) => Promise<void>;
  },
): Promise<GoalBatchResult> {
  const { previous, from, last, labeler } = options;
  const end = actions.length;
  const updated = [...new Set(options.updatedActions ?? [])].sort((a, b) => a - b);
  const prevLabels = previous?.state.labels ?? { goals: [], order: [], labels: [], uncertain: [] };
  if (
    !Number.isSafeInteger(from) ||
    from < 1 ||
    !end ||
    end < from - 1 ||
    (end === from - 1 && !last && !updated.length) ||
    updated.some((n) => !Number.isSafeInteger(n) || n < 1 || n >= from) ||
    prevLabels.labels.some((l) => typeof l.action !== 'number' || l.action >= from)
  )
    throw new Error('Batch prefix does not match its predecessor');
  const calls = modelCaller(
    labeler.provider,
    context,
    labeler.attempts ?? 3,
    labeler.retryDelayMs ?? 10_000,
    labeler.timeoutMs,
  );
  const language = languageOf(context.locale);
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  const compactWindow = labeler.compactWindow ?? 36;
  const rows = actionRows(actions, options.facts);
  const documents = options.documents ?? [];
  const tree = new GoalTree(
    structuredClone(prevLabels),
    structuredClone(previous?.state.progress ?? {}),
    previous?.state.used ?? [],
    language,
  );
  const previousIds = new Set(
    [...prevLabels.goals, ...(prevLabels.constraints ?? [])].map((g) => g.id as string),
  );
  const intents = new Map<number, string[]>();
  const position = new Map(actions.map((a, i) => [a.id, i + 1]));
  for (const intent of reviewInputs(events, actions, context.sessionId).intents) {
    const n = position.get(intent.actionId)!;
    intents.set(n, [...(intents.get(n) ?? []), intent.text]);
  }
  // A Codex action folds many reasoning summaries; only the latest few are shown.
  for (const [n, list] of intents)
    if (actions[n - 1]!.sessionId.startsWith('codex:')) intents.set(n, list.slice(-3));
  const viewInput: ViewInput = {
    k: options.k,
    from,
    to: end,
    last,
    actions,
    rows,
    documents,
    intents,
    updated,
    context: labeler.context ?? 6,
    compactWindow,
    whyWindow: labeler.whyWindow ?? 0,
  };
  const request = (
    system: string,
    messages: ModelRequest['messages'],
    effort = labeler.effort,
  ): ModelRequest => ({
    ...(labeler.model === undefined ? {} : { model: labeler.model }),
    maxOutputTokens: labeler.maxOutputTokens,
    ...(effort ? { effort } : {}),
    messages: [{ role: 'system', content: system }, ...messages],
  });
  // A failed question gets an empty answer, so the user turn takes its default decision.
  const { notes, records } = await decideUserTurns(
    viewInput,
    tree,
    async (system, prompt, _label, check) => {
      try {
        const conv = await calls.conversation(
          request(system + languageRule(context.locale), [{ role: 'user', content: prompt }]),
        );
        try {
          if (!check || jsonAnswer(conv.answer, check.ok)) return conv.answer;
          const fixed = await conv.follow(check.retryHint);
          return fixed ?? conv.answer;
        } finally {
          await conv.close();
        }
      } catch (error) {
        if (context.signal.aborted) throw error;
        return '';
      }
    },
  );
  syncLockedRoots(tree);
  const view = batchView(viewInput, tree, notes);
  await options.onView?.(view);
  const valid = new Set(Array.from({ length: end }, (_, i) => i + 1));
  const scope = {
    runId: context.runId,
    sessionId: context.sessionId,
    revision: context.revision,
    last,
    sources: labeler.actionSources ?? {},
  };
  const rounds: GoalBatchRound[] = [];
  let result:
    Omit<GoalBatchResult, 'rounds' | 'view' | 'userTurns' | 'settled' | 'reorgs'> | undefined;
  /** Hard label issues, and the soft warnings of a candidate tree, snapshot checks included. */
  const evaluate = (L: WorkingLabels, S: WorkingState, changes: readonly Row[]) => {
    const { hard, soft } = validateLabels(actions, L, S, changes, last, previousIds, language);
    if (last)
      for (const g of L.goals)
        if (!oneLine(g.summary)) soft.push(msg('incremental.evaluate.1', { id: String(g.id) }));
    const { snapshot, warnings } = labelsToSnapshot(L, actions, scope, language);
    const snapshotIssues = [...checkGoals(snapshot, actions, context)];
    const checks = snapshotIssues.map((i) =>
      msg('incremental.checks.1', {
        message: i.message,
        p: i.subject ? p.parens(i.subject.id.replace(context.sessionId + '/', '')) : '',
      }),
    );
    return { snapshot, snapshotIssues, issues: hard, warnings: [...soft, ...warnings, ...checks] };
  };
  const step = async (answer: string, round: number) => {
    const { ops, errors } = parseOps(answer, language);
    const opErrors = [...errors, ...tree.apply(ops, valid)];
    const dump = tree.dump();
    const checked = evaluate(dump.labels, dump.state, dump.changes);
    const issues = [...opErrors, ...checked.issues];
    const record: GoalBatchRound = {
      round,
      ops,
      opErrors,
      issues,
      warnings: checked.warnings,
      snapshotIssues: checked.snapshotIssues,
    };
    rounds.push(record);
    await options.onRound?.(record, dump);
    result = {
      snapshot: checked.snapshot,
      state: { labels: dump.labels, progress: dump.state, used: [...tree.used].sort() },
      changes: dump.changes,
      diff: labelsDiff(prevLabels, dump.labels, from - 1),
      accepted: !issues.length,
      issues,
      warnings: record.warnings,
    };
    return issues;
  };
  const prompt = fill(msg('incremental/user'), {
    k: options.k,
    s: from,
    e: end,
    last: last ? msg('incremental.last') : '',
    view,
  });
  const conversation = await calls.conversation(
    request(labeler.system, [{ role: 'user', content: prompt }]),
  );
  try {
    let issues = await step(conversation.answer, 0);
    for (let round = 1; issues.length && round <= (labeler.fixRounds ?? 2); round++) {
      const answer = await conversation.follow(
        fill(msg('incremental/fix-ops'), { issues: issues.map((x) => '- ' + x).join('\n') }),
      );
      if (answer === undefined) break;
      issues = await step(answer, round);
    }
  } finally {
    await conversation.close();
  }
  const labeled = result!;
  let labels = labeled.state.labels,
    progress = labeled.state.progress,
    used = labeled.state.used;
  const changes = [...labeled.changes];

  // A pending label waits for the next batches only: after about three batches, or at the end,
  // it stays on its current goal and consolidation re-checks it.
  const settled: number[] = [];
  if (compactWindow > 0 || last) {
    labels = structuredClone(labels);
    for (const l of labels.labels)
      if (l.pending && l.goal != null && (last || end - (l.action as number) >= 40)) {
        delete l.pending;
        settled.push(l.action as number);
      }
    if (settled.length) {
      const state = (labels.reorg_state ?? {}) as Row;
      const before = Array.isArray(state.auto_settled) ? (state.auto_settled as number[]) : [];
      labels.reorg_state = {
        ...state,
        auto_settled: [...new Set([...before, ...settled])].sort((a, b) => a - b),
      };
    } else labels = labeled.state.labels;
  }

  const reorgs: ReorgRecord[] = [];
  if (options.reorganizer) {
    for (const plan of planReorgs(labels, rows, end, from - 1, last, 32, language)) {
      if (!labels.goals.some((g) => g.id === plan.goal)) continue;
      const outcome = await runReorg(
        plan,
        {
          labels,
          state: progress,
          used,
          boxes: options.boxes ?? {},
          actions,
          rows,
          line: (n) => actionLine(actions[n - 1]!, n, rows[n - 1]?.writes, language),
          intents,
          documents,
          last,
        },
        options.reorganizer,
        context,
      );
      const { system, prompt, answers, ...record } = outcome.record;
      reorgs.push(record);
      await options.onReorg?.(record, {
        ...(system ? { system } : {}),
        ...(prompt ? { prompt } : {}),
        ...(answers ? { answers } : {}),
      });
      labels = outcome.labels;
      progress = outcome.state;
      used = outcome.used;
      changes.push(...outcome.changes);
    }
    const rootTree = new GoalTree(
      structuredClone(labels),
      structuredClone(progress),
      used,
      language,
    );
    const reorgState: Record<string, unknown> = isRow(labels.reorg_state)
      ? structuredClone(labels.reorg_state as Record<string, unknown>)
      : {};
    const rootOutcome = await checkRootAlignment(
      rootTree,
      actions,
      rows,
      reorgState,
      last,
      options.reorganizer,
      context,
    );
    if (rootOutcome) {
      const { system, prompt, answers, ...record } = rootOutcome;
      reorgs.push(record);
      await options.onReorg?.(record, {
        ...(system ? { system } : {}),
        ...(prompt ? { prompt } : {}),
        ...(answers ? { answers } : {}),
      });
      if (!record.rolledBack) {
        rootTree.extra.reorg_state = reorgState;
        const dumped = rootTree.dump();
        labels = dumped.labels;
        progress = dumped.state;
        used = [...rootTree.used].sort();
        changes.push(...dumped.changes);
      }
    }
  }
  if (labels === labeled.state.labels)
    return { ...labeled, rounds, view, userTurns: records, settled, reorgs };
  // Issues stay those of the last labeling round; the published tree is the final one.
  const final = evaluate(labels, progress, changes);
  return {
    ...labeled,
    snapshot: final.snapshot,
    state: { labels, progress, used },
    changes,
    diff: labelsDiff(prevLabels, labels, from - 1),
    warnings: final.warnings,
    rounds,
    view,
    userTurns: records,
    settled,
    reorgs,
  };
}

export type { ModelCaller };
