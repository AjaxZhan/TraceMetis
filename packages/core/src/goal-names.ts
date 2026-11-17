import type { SessionStageContext } from './context.js';
import type { ModelProvider } from './ports.js';
import type { Row, WorkingLabels } from './goal-ops.js';
import { jsonAnswer } from './incremental-goals.js';
import { modelCaller } from './model-calls.js';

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

const SYSTEM = `你给一棵正在生长的目标树写框里显示的字，要求见下面的 NAMES.md。这是无人值守运行，没有人能回答问题。

<file name="NAMES.md">
{spec}
</file>
`;
const PROMPT = `<file name="tree.md">
{tree}
</file>

按 NAMES.md 写 names.json。不用写文件：把 names.json 的内容放在一个 \`\`\`json 代码块里输出，不要别的文字。`;
const FIX = `程序检查发现下面这些问题，请输出改好的完整 names.json，同样放在一个 \`\`\`json 代码块里（改完不用解释）：

{issues}`;

const NUM = /(?<![A-Za-z0-9_.\-/])\d+(?:\.\d+)?(?![A-Za-z0-9_\-/]|\.\d)/gu;
const width = (s: string) =>
  Array.from(s).reduce((w, c) => w + (c.codePointAt(0)! < 128 ? 0.5 : 1), 0);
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
  summary: string;
  state: string;
  raw: Row;
}
function nodes(L: WorkingLabels | undefined): Map<string, NodeInfo> {
  const out = new Map<string, NodeInfo>();
  for (const g of L?.goals ?? [])
    out.set(g.id as string, {
      parent: g.parent ?? null,
      name: typeof g.name === 'string' ? g.name : '',
      summary: typeof g.summary === 'string' ? g.summary : '',
      state: JSON.stringify([g.status ?? null, g.unrealized ?? null]),
      raw: g,
    });
  for (const c of L?.constraints ?? [])
    out.set(c.id as string, {
      parent: '#c',
      name: typeof c.name === 'string' ? c.name : '',
      summary: '',
      state: JSON.stringify([c.incidents ?? null, c.evidence ?? null]),
      raw: c,
    });
  return out;
}
const boxes = (D: Display): Record<string, DisplayBox> => ({ ...D.goals, ...D.constraints });

/** What this batch must write, with the reason: names and conclusions. */
export function namingTodo(prev: WorkingLabels | undefined, L: WorkingLabels, D: Display) {
  const p = nodes(prev),
    c = nodes(L),
    shown = boxes(D);
  const names: Record<string, string> = {},
    results: Record<string, string> = {};
  for (const [gid, n] of c) {
    const o = p.get(gid),
      s = shown[gid] ?? {};
    if (!o) names[gid] = '新建';
    else if (n.name !== o.name) names[gid] = '工作名改了';
    else if (n.parent !== o.parent) names[gid] = '换了父目标';
    else if (!s.short) names[gid] = '还没有名字';
    if (!o) results[gid] = '新建';
    else if (s.result === undefined) results[gid] = '还没有结论';
    else if (n.summary !== o.summary) results[gid] = '说明变了';
    else if (n.state !== o.state)
      results[gid] = n.parent === '#c' ? '有了新的依据或意外' : '状态变了';
  }
  return { names, results };
}

export function namingTree(
  L: WorkingLabels,
  D: Display,
  why: ReturnType<typeof namingTodo>,
): string {
  const N = nodes(L),
    shown = boxes(D);
  const count = new Map<unknown, number>();
  for (const l of L.labels) count.set(l.goal, (count.get(l.goal) ?? 0) + 1);
  const kids = new Map<unknown, string[]>();
  for (const [gid, n] of N) {
    const p = N.has(n.parent as string) || n.parent === '#c' ? n.parent : null;
    kids.set(p, [...(kids.get(p) ?? []), gid]);
  }
  const out = ['# 当前的目标树', ''];
  const walk = (p: unknown, depth: number) => {
    const pad = '  '.repeat(depth);
    for (const gid of kids.get(p) ?? []) {
      const n = N.get(gid)!,
        s = shown[gid] ?? {};
      const marks =
        (gid in why.names ? ` 【要起名：${why.names[gid]}】` : '') +
        (gid in why.results ? ` 【要写结论：${why.results[gid]}】` : '');
      out.push(`${pad}- **${gid}** 框里：${s.short || '—'}；结论：${s.result || '—'}${marks}`);
      let line = `${pad}  工作名：${n.name}；直接动作 ${count.get(gid) ?? 0} 个`;
      const summary = oneLine(n.summary);
      if (summary)
        line += `；说明：${gid in why.results ? summary : Array.from(summary).slice(0, 120).join('')}`;
      out.push(line);
      if (n.parent === '#c' && gid in why.results) {
        for (const e of Array.isArray(n.raw.evidence) ? (n.raw.evidence as Row[]) : [])
          if (e.quote)
            out.push(
              `${pad}  依据（动作 ${String(e.action ?? '?')}）：${Array.from(oneLine(e.quote)).slice(0, 200).join('')}`,
            );
        for (const i of Array.isArray(n.raw.incidents) ? (n.raw.incidents as unknown[]) : []) {
          const t = typeof i === 'string' ? i : oneLine((i as Row).text);
          out.push(`${pad}  意外：${Array.from(oneLine(t)).slice(0, 200).join('')}`);
        }
      }
      walk(gid, depth + 1);
    }
  };
  walk(null, 0);
  if (kids.get('#c')) {
    out.push('', '## 约束', '');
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
): { issues: string[]; display: Display } {
  if (!R) return { issues: ['names.json 不存在或不是合法 JSON'], display: D };
  const N = nodes(L);
  const have = new Set(
    [...texts({ goals: L.goals, constraints: L.constraints })].flatMap((t) => t.match(NUM) ?? []),
  );
  const issues: string[] = [];
  const plain = (s: string, what: string, limit: number) => {
    if (width(s) > limit) issues.push(`${what}超过 ${limit} 个字：${s}`);
    if (/[。.]$/u.test(s.trimEnd())) issues.push(`${what}不加句号：${s}`);
    if (/[/\\]|\.(md|json|py|txt)\b/u.test(s)) issues.push(`${what}里有路径或文件名：${s}`);
    for (const x of s.match(NUM) ?? [])
      if (!have.has(x)) issues.push(`${what}里的数字 ${x} 在树里找不到：${s}`);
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
    if (!(got[gid] ?? '').trim()) issues.push(`${gid}（${w}）没有名字`);
  for (const [gid, s] of Object.entries(got)) {
    if (!N.has(gid)) issues.push(`树里没有 ${gid}`);
    else if (width(s) > 8) issues.push(`${gid} 的名字超过 8 个字：${s}`);
    else if (/[。.]$/u.test(s.trimEnd())) issues.push(`${gid} 的名字不加句号：${s}`);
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
      if (ids.length > 1) issues.push(`同一层的 ${ids.join('、')} 重名：${s}`);
  const res: Record<string, string> = {};
  for (const [g, s] of Object.entries(record(R.results)))
    if (typeof s === 'string' || s === null) res[g] = (s ?? '').trim();
  for (const [gid, w] of Object.entries(why.results))
    if (!(gid in res)) issues.push(`${gid}（${w}）没有写结论`);
  for (const [gid, s] of Object.entries(res)) {
    if (!N.has(gid)) issues.push(`results 里的 ${gid} 树里没有`);
    else if (s) plain(s, `${gid} 的结论`, N.get(gid)!.parent === '#c' ? 16 : 12);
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

/** Box text for the new or changed nodes of one batch (NAMES.md), with one fix round. */
export async function nameBatch(
  previous: WorkingLabels | undefined,
  labels: WorkingLabels,
  previousDisplay: Display,
  options: NamerOptions,
  context: SessionStageContext,
): Promise<NamingResult> {
  const N = nodes(labels);
  const D: Display = {
    goals: Object.fromEntries(Object.entries(previousDisplay.goals).filter(([g]) => N.has(g))),
    constraints: Object.fromEntries(
      Object.entries(previousDisplay.constraints).filter(([g]) => N.has(g)),
    ),
  };
  const todo = namingTodo(previous, labels, D);
  if (!Object.keys(todo.names).length && !Object.keys(todo.results).length)
    return { display: D, todo, fixRound: false, issues: [] };
  const tree = namingTree(labels, D, todo);
  const calls = modelCaller(
    options.provider,
    context,
    options.attempts ?? 3,
    options.retryDelayMs ?? 10_000,
  );
  const conversation = await calls.conversation({
    ...(options.model === undefined ? {} : { model: options.model }),
    maxOutputTokens: options.maxOutputTokens,
    messages: [
      { role: 'system', content: SYSTEM.replace('{spec}', options.spec.trimEnd()) },
      { role: 'user', content: PROMPT.replace('{tree}', tree.trimEnd()) },
    ],
  });
  try {
    let answer = jsonAnswer(conversation.answer);
    let { issues, display } = checkNames(answer, labels, D, todo);
    let fixRound = false;
    if (issues.length) {
      fixRound = true;
      const next = await conversation.follow(
        FIX.replace('{issues}', issues.map((x) => '- ' + x).join('\n')),
      );
      if (next !== undefined) answer = jsonAnswer(next) ?? answer;
      ({ issues, display } = checkNames(answer, labels, D, todo));
    }
    return { display, todo, fixRound, issues, tree };
  } finally {
    await conversation.close();
  }
}
