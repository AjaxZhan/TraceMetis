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

/** Files the agent wrote and read, rebuilt from the log by the trajectory plugin. */
export interface PresentationFiles {
  readonly facts: readonly ActionFacts[];
  readonly documents: readonly DocumentSnapshot[];
}

const MAX_FILE = 30_000;
const MAX_INLINE = 60_000;
const MAX_COMMAND = 1_500;
const MAX_COMMANDS = 8_000;

const zh = {
  action: (n: number | string) => `动作 ${n}`,
  material: (name: string) => `材料 ${name}`,
  join: '；',
  paren: (s: string) => `（${s}）`,
  span: (s: number[]) => (s.length ? `动作 ${s[0]}–${s.at(-1)}，${s.length} 个` : '没有动作'),
  heading: (name: string) => `## 「${name}」这个节点的资料`,
  intro:
    '程序已经从目标树、动作流（含命令）和这些动作写出的文件里整理好这个节点的资料。提问题和写卡片都以这份资料为准，资料里没有的细节，读者也不需要。',
  node: '### 节点',
  name: '名字',
  side: '（主线之外的目标或约束）',
  box: '框里的字',
  path: '位置',
  summary: '说明',
  requirement: '要求',
  basis: (q: string) => `（依据：${q}）`,
  incident: '意外',
  evidence: '依据',
  colon: '：',
  children: (n: number) => `### 下一层（${n} 个）`,
  childIncidents: '；意外：',
  direct: (n: number) => `### 动作（直接归到这个节点的 ${n} 个）`,
  legend:
    '每行是编号、时间、类型、内容：“用户”是用户的话，“说明”是 Agent 对外说的话，其余是工具调用；“意图”是 Agent 做这一步之前的打算，“命令”是工具调用实际执行的命令（太长的截断了）。',
  none: '（没有直接归到这里的动作，内容都在下一层。）',
  intent: '   意图：',
  command: '   命令：',
  ellipsis: '……',
  below: '### 下面各层的动作',
  files: '### 这些动作写出的文件',
  filesNote: '下面是日志里能还原出的最后内容，后面的步骤可能又改过。',
  more: (n: number) => `……（后面还有 ${n} 字没贴）`,
  writtenBy: (by: string) => `动作 ${by}`,
  unknown: (by: string) => `（动作 ${by} 写出，日志里还原不出内容）`,
  same: (f: string) => `（和 ${f} 内容相同）`,
  long: (n: number, by: string) => `（${n} 字，动作 ${by} 写出）`,
  others: '### 其他相关文件（只列名字）',
  reports: '### 子 Agent 汇报',
  touched: (by: string, first: number) => `（这个节点的动作 ${by} 改过，最早由动作 ${first} 写出）`,
  deeper: (by: string) => `（下面各层的动作 ${by} 写出）`,
  read: (by: string) => `（这个节点的动作 ${by} 读过）`,
  named: (by: string) => `（这个节点的动作 ${by} 的命令里提到）`,
};

const en: typeof zh = {
  action: (n) => `action ${n}`,
  material: (name) => `material ${name}`,
  join: '; ',
  paren: (s) => ` (${s})`,
  span: (s) => (s.length ? `actions ${s[0]}–${s.at(-1)}, ${s.length} in all` : 'no actions'),
  heading: (name) => `## Material for the node “${name}”`,
  intro:
    'The program has gathered this material for the node from the goal tree, the action stream (with commands) and the files those actions wrote. Base the questions and the card on it; a detail it lacks is one the reader does not need.',
  node: '### Node',
  name: 'Name',
  side: ' (a goal or constraint outside the main line)',
  box: 'Text in the box',
  path: 'Position',
  summary: 'Summary',
  requirement: 'Requirement',
  basis: (q) => ` (basis: ${q})`,
  incident: 'Incident',
  evidence: 'Evidence',
  colon: ': ',
  children: (n) => `### Next level (${n})`,
  childIncidents: '; incidents: ',
  direct: (n) => `### Actions (${n} assigned directly to this node)`,
  legend:
    'Each line is number, time, kind and content: “用户” is what the user said, “说明” is what the agent said, the rest are tool calls. “Intent” is what the agent planned before the step; “Command” is the command the tool call ran (long ones are cut).',
  none: '(No action is assigned here directly; the work is in the next level.)',
  intent: '   Intent: ',
  command: '   Command: ',
  ellipsis: '…',
  below: '### Actions of the levels below',
  files: '### Files these actions wrote',
  filesNote: 'The content below is the latest the log shows; later steps may have changed it.',
  more: (n) => `… (${n} more characters not shown)`,
  writtenBy: (by) => `action ${by}`,
  unknown: (by) => ` (written by action ${by}; the log does not show its content)`,
  same: (f) => ` (same content as ${f})`,
  long: (n, by) => ` (${n} characters, written by action ${by})`,
  others: '### Other related files (names only)',
  reports: '### Subagent reports',
  touched: (by, first) =>
    ` (changed by action ${by} of this node, first written by action ${first})`,
  deeper: (by) => ` (written by action ${by} of the levels below)`,
  read: (by) => ` (read by action ${by} of this node)`,
  named: (by) => ` (named in the commands of action ${by} of this node)`,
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
  const t = languageOf(input.locale) === 'zh' ? zh : en;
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
        return where ? [where + (e.quote ? `「${e.quote}」` : '')] : [];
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
      out.push(actionLine(actions[s - 1]!, s, rows[s - 1]!.writes));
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
