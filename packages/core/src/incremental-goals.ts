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
import { languageRule } from './language.js';
import { modelCaller, type ModelCaller } from './model-calls.js';
import {
  actionRows,
  quietAction,
  renderWorkingBrief,
  type ActionFacts,
  type ActionRow,
  type DocumentSnapshot,
} from './working-brief.js';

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

const SYSTEM = `你是一次 Agent 运行的目标标注者。这次运行还在进行，动作一批一批地来，每批由一个新的标注者处理；你负责用户消息里的那一批。

下面依次是 INCREMENTAL.md（边跑边标时的处境、要做的事和输出方式）、GOAL_DEFINITION.md 和 REQUIREMENTS.md{materials}。先读 INCREMENTAL.md，再读 GOAL_DEFINITION.md 和 REQUIREMENTS.md，然后读用户消息里的 batch.md。

这是无人值守运行，没有人能回答问题；拿不准的地方按要求记下来继续做。`;

const USER = `你是这次运行第 {k} 批动作（动作 {s}–{e}）的目标标注者。{last}

<file name="batch.md">
{view}
</file>

按 INCREMENTAL.md 处理这一批：只输出一个 \`\`\`ops 代码块。`;

const FIX_OPS = `程序执行了你的操作，检查发现下面这些问题，结果这样没法交给下一批。请再输出一个 \`\`\`ops 代码块，只写改这些问题要的操作（已经执行过的不要重复，改完不用解释）：

{issues}`;

const LAST = '这是最后一批，运行已经结束。';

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
): string {
  const docs: [string, string][] = [
    ['INCREMENTAL.md', swapSections(documents['INCREMENTAL.md'], documents['OPS.md'])],
    ['GOAL_DEFINITION.md', documents['GOAL_DEFINITION.md']],
    ['REQUIREMENTS.md', documents['REQUIREMENTS.md']],
    ...Object.entries(materials).map(([name, t]): [string, string] => ['materials/' + name, t]),
  ];
  const note = Object.keys(materials).length
    ? '，最后是运行时用到的任务说明和流程文档（materials/ 下面的文件）'
    : '';
  const body = docs.map(([n, t]) => `<file name="${n}">\n${t.trimEnd()}\n</file>`).join('\n\n');
  return fill(SYSTEM, { materials: note }) + '\n\n' + body + '\n';
}

/** One line per action, as in actions_view.md: number, time, kind and content. */
export function actionLine(
  a: Action,
  n: number,
  writes: readonly string[] = actionWrites(a.description),
): string {
  const clock = a.startedAt ? /T(\d\d:\d\d:\d\d)/u.exec(a.startedAt)?.[1] : undefined;
  let tag: string, body: string;
  if (a.kind === 'user') [tag, body] = ['用户', a.description];
  else if (a.kind === 'assistant') [tag, body] = ['说明', a.description];
  else {
    const i = a.description.indexOf(': ');
    [tag, body] =
      i > 0 ? [a.description.slice(0, i), a.description.slice(i + 2)] : [a.kind, a.description];
  }
  return (
    `${n}. ${clock ? `\`${clock}\` ` : ''}**${tag}**：${Array.from(body).slice(0, 600).join('')}` +
    (writes.length ? `（写出 ${writes.join(', ')}）` : '')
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
  const { k, from: s, to: e, last, actions, rows, context, compactWindow, whyWindow } = input;
  const line = (n: number) => actionLine(actions[n - 1]!, n, rows[n - 1]?.writes);
  const names = new Map(tree.nodes().map(([id, n]) => [id, oneLine(n.name)]));
  const shown = actions.slice(0, e).map((a, i) => ({ a, n: i + 1 }));
  const writes = new Map(rows.slice(0, e).map((r) => [r.n, r.writes]));
  let rendered: string, intro: string, rest: string[];
  const archived = new Set<string>();
  if (compactWindow > 0) {
    const compact = renderCompactTree(tree, writes, s, compactWindow);
    const kids = tree.kids();
    const collect = (id: string) => {
      archived.add(id);
      for (const c of kids.get(id) ?? []) collect(c);
    };
    for (const r of compact.coldRoots) collect(r);
    rendered = compact.text;
    intro =
      '近期活跃分支完整展开（列表编号供 drop、move 用）；标有 `[已折叠 …]` 或 `[已归档 …]` 的子树已收起内部细节，平时不动其内部，若新动作回到该块可标给它并用 reopen 展开。';
    rest = renderRest(tree, s - context, Math.max(1, s - context - (whyWindow || 18)), {
      visible: compact.visible,
      uncertain: false,
    });
  } else {
    rendered = renderTree(tree, writes);
    intro =
      '上一批留下的 labels.json 和 state.json：每个目标的说明、进展、要求、意外、依据，和程序算的直接动作。列表里的编号供 drop、move 用。';
    rest = renderRest(tree, s - context, whyWindow ? s - context - whyWindow : 0);
  }
  const head = [
    `# 第 ${k} 批：动作 ${s}–${e}`,
    '',
    last ? LAST : '运行还在进行，后面还会有动作。',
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
    '## 用户的话',
    '',
    ...(hidden ? [`（更早归档根目标的 ${hidden} 条早期用户输入已略去）`] : []),
    ...users.map(({ a, n }) => `动作 ${n}：${a.description}`),
    '',
  );
  const plan = shown.findLast(({ a }) => isPlan(a));
  if (plan)
    head.push(
      `## 最新的计划（动作 ${plan.n}）`,
      '',
      ...plan.a.description
        .replace(/^Plan: ?/u, '')
        .split(' / ')
        .map((x) => `- ${x}`),
      '',
    );
  if (compactWindow > 0) head.push(...renderWorkingBrief(tree, rows, input.documents, s, e));
  if (userNotes.length) head.push('## 这一批用户输入的处理说明', '', ...userNotes, '');
  const mid = ['## 当前的目标树', '', intro, '', rendered, '', ...rest];
  const tail: string[] = [];
  const pending = [...tree.labels.keys()]
    .sort((a, b) => a - b)
    .map((i) => tree.labels.get(i)!)
    .filter((l) => l.pending);
  if (pending.length) {
    tail.push('## 还没定下来的动作', '');
    for (const l of pending) {
      const n = l.action as number;
      const expired =
        s - n > 24 ? '【已到期，本批次必须定下归属（重发一条不带 pending 的 label）】' : '';
      tail.push(
        `- 动作 ${n} 暂标 ${String(l.goal ?? 'None')}，在等：${oneLine(l.pending)}${expired}\n  ${actions[n - 1] ? line(n) : ''}`,
      );
    }
    tail.push('');
  }
  const before = shown.filter(({ n }) => n >= s - context && n < s);
  if (before.length) {
    tail.push(`## 这一批之前的 ${before.length} 个动作（已经标过）`, '');
    for (const { n } of before) {
      const l = tree.labels.get(n);
      const goal = l ? String(l.goal ?? 'None') : '';
      tail.push(
        line(n) + (l ? `\n   → ${goal}（${names.get(goal) ?? ''}）：${oneLine(l.why)}` : ''),
      );
    }
    tail.push('');
  }
  if (input.updated.length) {
    tail.push(
      '## 证据有更新的已标动作',
      '',
      '这些动作的内容在上一批之后有了新的记录（比如迟到的工具结果）；按新的内容重新看它们和相关目标。',
      '',
    );
    for (const n of input.updated) tail.push(line(n));
    tail.push('');
  }
  tail.push(`## 这一批的新动作（${s}–${e}）`, '');
  if (s > e) tail.push('（这一批没有新动作）');
  for (let n = s; n <= e; n++) {
    tail.push(line(n));
    for (const outline of rows[n - 1]?.outlines ?? []) tail.push(`   摘要：${outline}`);
    const intent = input.intents.get(n);
    if (intent?.length) tail.push('   意图：' + intent.join(' | '));
  }
  return [...head, ...mid, ...tail, '', '## 新建时的 id', '', nextIds(tree)].join('\n') + '\n';
}

// ---------- user turns (user_turn.py) ----------

const TURN_SYSTEM = `你判断一次 Agent 运行中新出现的一条用户输入，在目标树上应该归入已有根目标还是另起新的顶层根目标。

请按下面三步判断：
1. **先定 \`closest\`（最相关的已有根目标）**：
   - 在「当前已有的根目标」中选出与这句话关系最直接的一个根目标 id：若用户点名承接或回到某个根目标，选那个根目标；否则**先看这句话是不是服务于紧邻对话正在推进、尚未收尾的那个根目标**——若是，即使字面上提到了更早某个已完成根目标涉及的概念，\`closest\` 也必须选当前正在推进的根目标；只有确认与当前根目标无关时，再去比对更早的根目标。
2. **用「手段-目的完备性」判断 \`relation\`（三选一）**：
   - \`"confirm_or_inquire"\`（对应 \`"existing"\`）：单纯放行确认或催促（如“继续”“好”“按计划做”）、叫停或撤回当前尝试，或者围绕已有工作追问解释、了解现状、盘点进度、商议方案或列计划，尚未开启另一项独立结果的交付执行。
   - \`"advance_closest"\`（对应 \`"existing"\`）：做这件事是为了让 \`closest\` 追求的结果得以达成、改换做法、补充要求或约束、补齐 \`closest\` 推进或验证所需的前置条件、验证 \`closest\` 的效果、处理 \`closest\` 暴露出的问题，或把 \`closest\` 已做出的成果收尾交付（缺少它，\`closest\` 这件事本身还没做完、没修好或没收尾）。
   - \`"independent_goal"\`（对应 \`"new_root"\`）：\`closest\` 自身不需要靠这件事就已经成立（通常 \`closest\` 已经达成，或这件事与 \`closest\` 无关），用户是在开启另一件有独立完成标准的新目标——**包括在 \`closest\` 完成后，拿 \`closest\` 的产出物当输入或基础去追求下一项独立结果（「A 已成立，再用 A 的产出做 B」，A 与 B 是先后平级，不是父子手段）**。即便这句话顺带提了一句上一件事的收尾，只要主体是在开启独立新目标，仍判 \`"new_root"\`。
3. **硬性防偏准则**：
   - **不看工作量大小**：哪怕要花很多步，只要是达成、验证、修复或收尾 \`closest\` 的手段，就是 \`"existing"\`；哪怕只有几步，只要追求独立于 \`closest\` 的另一项结果，就是 \`"new_root"\`。
   - **不模仿已有根的粗细**：只看当前这句话与 \`closest\` 的手段-目的关系，不要参照树上其他根目标画得粗或细。
   - **共享背景不等于同一目标**：前后两件事围绕同一个大项目或同一份对象，不代表后者从属于前者；关键看「没有后者，\`closest\` 本身算不算达成」。
   - 判为 \`"existing"\` 时，仅当这句话只是单纯放行确认、没有任何新要求、新问题或方向调整时设 \`"continue": true\`，否则设 \`"continue": false\`。
   - 判为 \`"new_root"\` 时，按「动词 + 对象」给新根目标起一个不超过 20 字的工作名（\`"name"\`），不写路径和客套话。

只输出一个 JSON 对象，不要别的文字：
{"closest": "g1", "relation": "advance_closest | confirm_or_inquire | independent_goal", "decision": "existing | new_root", "name": "new_root 时的工作名", "continue": false, "why": "不超过60字，点明与 closest 的手段-目的或先后独立关系"}`;

const TURN_PROMPT = `## 当前已有的根目标
{roots}

## 近期对话脉络
{dialogue}

## 紧邻的前置动作
{recent}

## 新出现的用户输入（动作 {action}）
{text}

请输出判断 JSON。`;

const NAME_SYSTEM = `你给一次 Agent 运行的根目标起一个工作名。根目标代表用户这条消息交代的整件任务。

按动词加对象起名，写 Agent 要做成的事，不超过 20 个字；不写路径、文件名和用户的客套话。

只输出一个 JSON 对象，不要别的文字：
{"name": "工作名"}`;

const NAME_PROMPT = `## 用户的第一条消息（动作 {action}）
{text}

请输出 JSON。`;

const PLACEHOLDER_NAME = '完成用户交代的任务';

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
): string {
  const ordered = tree.sortedIds();
  const kidsMap = new Map<string, string[]>();
  for (const gid of ordered) {
    const p = tree.goals.get(gid)!.parent;
    if (typeof p === 'string' && tree.goals.has(p))
      kidsMap.set(p, [...(kidsMap.get(p) ?? []), gid]);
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
        return `${oneLine(kg.name)}${oneLine(kg.summary) ? '（已完成）' : ''}`;
      };
      const kidSummary =
        kids.length <= 8
          ? kids.map(kidLabel).join('、')
          : [
              ...kids.slice(0, 2).map(kidLabel),
              `…（共 ${kids.length} 个）`,
              ...kids.slice(-6).map(kidLabel),
            ].join('、');
      const prog = oneLine(g.summary) || oneLine(tree.state.get(id)?.progress);
      const lines = [
        `- **${id}**：${oneLine(g.name)}${acts.length ? `（已推进动作 ${ranges(acts)}）` : ''}`,
      ];
      if (prog) lines.push(`  - 进展：${trimMiddle(prog, 180)}`);
      if (originAct?.kind === 'user')
        lines.push(
          `  - 起始请求（动作 ${origin}）：${trimMiddle(oneLine(originAct.description), 240)}`,
        );
      if (followUps.length)
        lines.push(
          `  - 后续并入的用户要求：${followUps
            .slice(-3)
            .map((u) => `动作 ${u}「${trimMiddle(oneLine(actions[u - 1]!.description), 130)}」`)
            .join('；')}`,
        );
      if (kids.length) lines.push(`  - 已有的直接子目标：${kidSummary}`);
      return lines.join('\n');
    })
    .join('\n');
}

function renderRecentDialogue(actions: readonly Action[], n: number): string {
  const users: number[] = [];
  for (let i = 1; i < n; i++) if (actions[i - 1]!.kind === 'user') users.push(i);
  const picked = users.slice(-3);
  if (!picked.length) return '（无）';
  const lines: string[] = [];
  for (let idx = 0; idx < picked.length; idx++) {
    const u = picked[idx]!;
    const nextPos = users.indexOf(u) + 1;
    const end = nextPos < users.length ? users[nextPos]! : n;
    lines.push(`- 动作 ${u}［用户］：${trimMiddle(oneLine(actions[u - 1]!.description), 220)}`);
    let reply: number | undefined;
    for (let j = end - 1; j > u; j--) {
      if (actions[j - 1]!.kind === 'assistant') {
        reply = j;
        break;
      }
    }
    if (reply !== undefined)
      lines.push(
        `  → 动作 ${reply}［Agent 回复］：${trimMiddle(oneLine(actions[reply - 1]!.description), 260)}`,
      );
    else lines.push(`  → （尚未回复，期间执行了 ${Math.max(0, end - u - 1)} 个动作）`);
  }
  return lines.join('\n');
}

function renderRecentNonQuiet(input: ViewInput, n: number): string {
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
  if (!indices.length) return '（无紧邻非用户动作）';
  return indices
    .map((i) => actionLine(input.actions[i - 1]!, i, input.rows[i - 1]?.writes))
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
): string {
  const roots = [...tree.goals].filter(([, g]) => g.parent == null && !g.side);
  return fill(TURN_PROMPT, {
    roots: renderExistingRoots(tree, roots, turns, input.actions, n),
    dialogue: renderRecentDialogue(input.actions, n),
    recent: renderRecentNonQuiet(input, n),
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
        NAME_SYSTEM,
        fill(NAME_PROMPT, { action: n, text: a.description }),
        'user-turn-' + n,
        { ok: okName, retryHint: '请只输出一个 JSON 对象：{"name": "不超过20字的工作名"}' },
      );
      const got = jsonAnswer(answer, okName);
      const name = typeof got?.name === 'string' ? got.name.trim() : PLACEHOLDER_NAME;
      tree.apply(
        [
          {
            op: 'add',
            id: gid,
            parent: null,
            name,
            summary: '',
            progress: '刚开始',
            evidence: [{ action: n }],
          },
          { op: 'label', action: n, goal: gid, why: '用户布置任务的原话' },
        ],
        valid,
      );
      const record: UserTurn = {
        action: n,
        decision: 'new_root',
        root: gid,
        why: '首条用户指令，建立初始根目标',
      };
      turns.push(record);
      records.push(record);
      notes.push(
        `- 动作 ${n}（用户输入）已建立根目标 **${gid}**（工作名暂定「${name}」，可根据完整理解用 \`set\` 改名）；弄清整个任务的动作请单独建 \`${gid}\` 下的子目标归属，不要直接挂在 \`${gid}\` 上。`,
      );
      continue;
    }
    const rootIds = new Set(roots.map(([id]) => id));
    const okTurn = (o: Row) => validTurnDecision(o, rootIds);
    const answer = await ask(
      TURN_SYSTEM,
      buildUserTurnPrompt(input, tree, turns, n),
      'user-turn-' + n,
      {
        ok: okTurn,
        retryHint: `请修正 JSON：closest 必须是当前已有的根目标 id 之一（${[...rootIds].join('、')}），relation 只能是 advance_closest、confirm_or_inquire 或 independent_goal，且 independent_goal 对应 decision="new_root"，其余对应 decision="existing"。只输出一个 JSON 对象。`,
      },
    );
    const got = jsonAnswer(answer, okTurn) ?? {
      decision: 'existing',
      continue: false,
      why: '未能解析判断，按已有目标内处理',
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
      const name = (typeof got.name === 'string' && got.name.trim()) || PLACEHOLDER_NAME;
      tree.apply(
        [
          {
            op: 'add',
            id: gid,
            parent: null,
            name,
            summary: '',
            progress: '刚开始',
            evidence: [{ action: n }],
          },
          { op: 'label', action: n, goal: gid, why: why || '用户提出新的顶层目标' },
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
      notes.push(
        `- 动作 ${n}（用户输入）提出了新的顶层目标，已建根目标 **${gid}**（${name}）。之前的根目标仍保留在树上：若后续动作还在收尾旧目标或用户顺带指导了旧目标，照常归到旧目标下的节点；推进新目标的动作和子目标归到 **${gid}** 下面。`,
      );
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
      const targetHint = closest ? `已有根目标 **${closest}** ` : '已有根目标';
      notes.push(
        `- 动作 ${n}（用户输入）属于${targetHint}内的指令（${why || '指导具体目标'}），不新建根目标；请用 \`label\` 把动作 ${n} 标到${closest ? ` **${closest}** 下` : ''}它所指导或推进的那个具体目标上，有新要求时 \`push\` 到该目标的 \`requires\`。`,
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
  const compactWindow = labeler.compactWindow ?? 36;
  const rows = actionRows(actions, options.facts);
  const documents = options.documents ?? [];
  const tree = new GoalTree(
    structuredClone(prevLabels),
    structuredClone(previous?.state.progress ?? {}),
    previous?.state.used ?? [],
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
    const { hard, soft } = validateLabels(actions, L, S, changes, last, previousIds);
    if (last)
      for (const g of L.goals)
        if (!oneLine(g.summary)) soft.push(`最后一批 ${String(g.id)} 没有写结果（summary）`);
    const { snapshot, warnings } = labelsToSnapshot(L, actions, scope);
    const snapshotIssues = [...checkGoals(snapshot, actions, context)];
    const checks = snapshotIssues.map(
      (i) =>
        `快照检查：${i.message}${i.subject ? `（${i.subject.id.replace(context.sessionId + '/', '')}）` : ''}`,
    );
    return { snapshot, snapshotIssues, issues: hard, warnings: [...soft, ...warnings, ...checks] };
  };
  const step = async (answer: string, round: number) => {
    const { ops, errors } = parseOps(answer);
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
  const prompt = fill(USER, { k: options.k, s: from, e: end, last: last ? LAST : '', view });
  const conversation = await calls.conversation(
    request(labeler.system, [{ role: 'user', content: prompt }]),
  );
  try {
    let issues = await step(conversation.answer, 0);
    for (let round = 1; issues.length && round <= (labeler.fixRounds ?? 2); round++) {
      const answer = await conversation.follow(
        fill(FIX_OPS, { issues: issues.map((x) => '- ' + x).join('\n') }),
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
    for (const plan of planReorgs(labels, rows, end, from - 1, last)) {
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
          line: (n) => actionLine(actions[n - 1]!, n, rows[n - 1]?.writes),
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
    const rootTree = new GoalTree(structuredClone(labels), structuredClone(progress), used);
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
