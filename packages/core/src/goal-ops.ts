import type {
  Action,
  Claim,
  Evidence,
  GoalSnapshot,
  SourceRef,
  SubjectRef,
} from '@tracemetis/contracts';
import { punct } from './language.js';
import { t, type MessageKey, type MessageLanguage } from './locales.gen.js';

/**
 * The goal tree edited by operations (OPS.md). The working format is the labels.json/state.json
 * pair of the reference workflow: local ids (g1, c1), one-based action numbers. The published
 * GoalSnapshot is derived from it after each batch.
 */
export type Row = Record<string, unknown>;
export interface WorkingLabels {
  goals: Row[];
  constraints?: Row[];
  order: Row[];
  labels: Row[];
  uncertain: Row[];
  [extra: string]: unknown;
}
export type WorkingState = Record<string, Row>;

const LIST_FIELDS = ['requires', 'incidents', 'skipped', 'evidence'] as const;
const KEY_ORDER = [
  'id',
  'name',
  'summary',
  'parent',
  'status',
  'side',
  'unrealized',
  ...LIST_FIELDS,
];
const isList = (k: string) => (LIST_FIELDS as readonly string[]).includes(k);

/** One entry of a list field. Identity survives moves and merges, so batch-start numbers stay valid. */
export class Item {
  constructor(public v: unknown) {}
}
class OpError extends Error {}

// The line boundaries of Python's str.splitlines(), which include the separators \x1c-\x1e.
// eslint-disable-next-line no-control-regex
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u;
/** str.splitlines(): every line boundary, no trailing empty line. */
export function splitLines(s: string): string[] {
  const out = s.split(LINE_BREAK);
  if (out.at(-1) === '') out.pop();
  return out;
}

export const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));
export const oneLine = (s: unknown) => text(s).split(/\s+/u).filter(Boolean).join(' ');
const norm = (s: unknown) => text(s).replace(/\s+/gu, ' ').trim();

export function trimMiddle(s: string, max: number): string {
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  const keep = Math.max(2, max - 1);
  const headLen = Math.ceil(keep * 0.65);
  const tailLen = keep - headLen;
  return (
    chars.slice(0, headLen).join('') + '…' + (tailLen > 0 ? chars.slice(-tailLen).join('') : '')
  );
}

function plain(o: unknown): unknown {
  if (o instanceof Item) return plain(o.v);
  if (Array.isArray(o)) return o.map(plain);
  if (isRow(o)) return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, plain(v)]));
  return o;
}
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    isRow(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x,
  );
}
function checkText(o: Row, language: MessageLanguage = 'en') {
  const bad = ['name', 'summary', 'why', 'progress'].filter(
    (k) => o[k] != null && typeof o[k] !== 'string',
  );
  if (bad.length)
    throw new OpError(t('ops.checkText.1', { p: bad.join(punct(language).enum) }, language));
}

/** 116 / [116, 117] / "88-91,96" → [88, 89, 90, 91, 96] */
export function parseActions(spec: unknown, language: MessageLanguage = 'en'): number[] {
  if (typeof spec === 'boolean' || spec == null) return [];
  if (typeof spec === 'number') return [spec];
  if (Array.isArray(spec)) return spec.flatMap((item) => parseActions(item, language));
  const out: number[] = [];
  for (const part of text(spec)
    .trim()
    .split(/[,，、\s]+/u)) {
    const m = /^(\d+)\s*[-–~]\s*(\d+)$/u.exec(part);
    if (m) {
      const a = Number(m[1]),
        b = Number(m[2]);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(i);
    } else if (/^\d+$/u.test(part)) out.push(Number(part));
    else if (part) throw new OpError(t('ops.parseActions.1', { part }, language));
  }
  return out;
}

export function ranges(nums: Iterable<number>): string {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    out.push(i === j ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`);
    i = j + 1;
  }
  return out.join(', ');
}

/** Operations from the answer: ```ops / ```jsonl / ```json blocks, else lines starting with {"op". */
export function parseOps(
  answer: string,
  language: MessageLanguage = 'en',
): { ops: unknown[]; errors: string[] } {
  let blocks = [...answer.matchAll(/```[ \t]*(?:ops|jsonl|json)?[ \t]*\n([\s\S]*?)```/gu)].map(
    (m) => m[1]!,
  );
  if (!blocks.length)
    blocks = [
      answer
        .split('\n')
        .filter((l) => l.trim().startsWith('{"op"'))
        .join('\n'),
    ];
  const ops: unknown[] = [],
    errors: string[] = [];
  for (const block of blocks) {
    const s = block.trim();
    if (s.startsWith('[')) {
      try {
        const arr = JSON.parse(s) as unknown;
        if (Array.isArray(arr)) {
          ops.push(...arr.filter(isRow));
          continue;
        }
      } catch {
        // Fall back to one operation per line.
      }
    }
    for (let line of s.split('\n')) {
      line = line.trim().replace(/,$/u, '');
      if (!line || line.startsWith('//') || line.startsWith('#')) continue;
      let o: unknown;
      try {
        o = JSON.parse(line);
      } catch (x) {
        errors.push(
          t(
            'ops.parseOps.2',
            {
              p: x instanceof Error ? x.message : String(x),
              p2: line.slice(0, 160),
            },
            language,
          ),
        );
        continue;
      }
      if (isRow(o)) ops.push(o);
      else errors.push(t('ops.parseOps.1', { p: line.slice(0, 160) }, language));
    }
  }
  return { ops, errors };
}

function short(o: unknown) {
  const s = JSON.stringify(o);
  return s.length <= 160 ? s : s.slice(0, 157) + '…';
}

const ROOT_LOCKED = (id: string, language: MessageLanguage = 'en') =>
  t('ops.rootLocked.1', { id }, language);

export class GoalTree {
  readonly goals = new Map<string, Row>();
  readonly cons = new Map<string, Row>();
  private readonly pos = new Map<string, number>();
  readonly labels = new Map<number, Row>();
  order: Row[];
  uncertain: Item[];
  readonly extra: Row;
  readonly state = new Map<string, Row>();
  readonly changes: Row[] = [];
  readonly used: Set<string>;
  readonly language: MessageLanguage;
  /** Roots the operations may not put under another goal, merge away or delete. */
  readonly lockedRoots = new Set<string>();
  // Operation numbers refer to the lists shown at batch start; earlier operations do not shift them.
  private readonly numbered = new Map<string, Item[]>();
  private readonly numberedU: Item[];

  constructor(
    L: Partial<WorkingLabels> = {},
    S: WorkingState = {},
    used: Iterable<string> = [],
    language: MessageLanguage = 'en',
  ) {
    this.language = language;
    for (const g of L.goals ?? []) this.load(g, this.goals);
    for (const c of L.constraints ?? []) this.load(c, this.cons);
    for (const l of L.labels ?? []) {
      const n = Number(l.action);
      if (Number.isSafeInteger(n)) this.labels.set(n, { ...l, action: n });
    }
    this.order = (L.order ?? []).filter(isRow).map((o) => ({ ...o }));
    this.uncertain = (L.uncertain ?? []).filter(isRow).map((u) => new Item({ ...u }));
    this.extra = Object.fromEntries(
      Object.entries(L).filter(
        ([k]) => !['goals', 'constraints', 'order', 'labels', 'uncertain'].includes(k),
      ),
    );
    for (const [k, v] of Object.entries(S))
      this.state.set(k, isRow(v) ? { ...v } : { progress: text(v) });
    this.used = new Set([...used, ...this.goals.keys(), ...this.cons.keys()]);
    for (const [nid, n] of this.nodes())
      for (const f of LIST_FIELDS) this.numbered.set(nid + '\0' + f, [...GoalTree.list(n, f)]);
    this.numberedU = [...this.uncertain];
  }

  /** n[k] as entries; a non-list value (such as one sentence) becomes one entry. */
  private static list(n: Row, k: string): Item[] {
    const v = n[k];
    if (v == null) return [];
    if (!Array.isArray(v)) n[k] = [new Item(v)];
    return n[k] as Item[];
  }

  private load(g: Row, into: Map<string, Row>) {
    const id = g.id;
    if (typeof id !== 'string' || !id || this.goals.has(id) || this.cons.has(id)) return;
    const n: Row = {};
    for (const [k, v] of Object.entries(g)) {
      if (k === 'versions' || k === 'clarifies') continue;
      n[k] = isList(k) && Array.isArray(v) ? v.map((x) => new Item(x)) : v;
    }
    into.set(id, n);
    this.pos.set(id, this.pos.size);
  }

  nodes(): [string, Row][] {
    return [...this.goals, ...this.cons];
  }

  private msg(key: MessageKey, params?: Readonly<Record<string, unknown>>) {
    return t(key, params, this.language);
  }

  private get p() {
    return punct(this.language);
  }

  node(nid: unknown): [Row, boolean] {
    if (typeof nid === 'string') {
      if (this.goals.has(nid)) return [this.goals.get(nid)!, false];
      if (this.cons.has(nid)) return [this.cons.get(nid)!, true];
    }
    throw new OpError(this.msg('ops.node.1', { nid: text(nid) }));
  }

  ancestors(gid: string): string[] {
    const out: string[] = [];
    let cur = this.goals.get(gid)?.parent;
    while (typeof cur === 'string' && this.goals.has(cur) && !out.includes(cur) && cur !== gid) {
      out.push(cur);
      cur = this.goals.get(cur)!.parent;
    }
    return out;
  }

  direct(): Map<unknown, number[]> {
    const d = new Map<unknown, number[]>();
    for (const [i, l] of this.labels) d.set(l.goal, [...(d.get(l.goal) ?? []), i]);
    return d;
  }

  kids(): Map<string | null, string[]> {
    const k = new Map<string | null, string[]>();
    for (const [gid, g] of this.goals) {
      const p = typeof g.parent === 'string' && this.goals.has(g.parent) && g.parent !== gid;
      const key = p ? (g.parent as string) : null;
      k.set(key, [...(k.get(key) ?? []), gid]);
    }
    return k;
  }

  /** Siblings follow precedence, then start (the earliest action of the goal or its children). */
  sortedIds(): string[] {
    const kids = this.kids(),
      direct = this.direct(),
      start = new Map<string, number>();
    const st = (gid: string): number => {
      if (!start.has(gid)) {
        start.set(gid, Infinity);
        start.set(gid, Math.min(...(direct.get(gid) ?? []), ...(kids.get(gid) ?? []).map(st)));
      }
      return start.get(gid)!;
    };
    for (const gid of this.goals.keys()) st(gid);
    const siblings = (ids: string[]) => {
      const group = new Set(ids),
        pre = new Map<string, Set<string>>(),
        undir = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]));
      for (const o of this.order) {
        const a = o.before,
          b = o.after;
        if (
          typeof a === 'string' &&
          typeof b === 'string' &&
          group.has(a) &&
          group.has(b) &&
          a !== b
        ) {
          pre.set(b, new Set([...(pre.get(b) ?? []), a]));
          undir.get(a)!.add(b);
          undir.get(b)!.add(a);
        }
      }
      const rank = (x: string, y: string) =>
        start.get(x)! - start.get(y)! ||
        (this.pos.get(x) ?? Infinity) - (this.pos.get(y) ?? Infinity);
      const topo = (comp: string[]) => {
        const left = [...comp].sort(rank);
        const out: string[] = [];
        while (left.length) {
          const rest = new Set(left);
          const ready = left.filter((g) => ![...(pre.get(g) ?? [])].some((p) => rest.has(p)));
          const g = ready[0] ?? left[0]!;
          out.push(g);
          left.splice(left.indexOf(g), 1);
        }
        return out;
      };
      const visited = new Set<string>();
      const units: { start: number; pos: number; items: string[] }[] = [];
      for (const id of ids) {
        if (visited.has(id)) continue;
        const comp: string[] = [];
        const q = [id];
        visited.add(id);
        while (q.length) {
          const cur = q.shift()!;
          comp.push(cur);
          for (const nb of undir.get(cur) ?? []) {
            if (!visited.has(nb)) {
              visited.add(nb);
              q.push(nb);
            }
          }
        }
        units.push({
          start: Math.min(...comp.map((g) => start.get(g)!)),
          pos: Math.min(...comp.map((g) => this.pos.get(g) ?? Infinity)),
          items: topo(comp),
        });
      }
      units.sort((x, y) => x.start - y.start || x.pos - y.pos);
      return units.flatMap((u) => u.items);
    };
    const out: string[] = [];
    const walk = (p: string | null) => {
      for (const g of siblings(kids.get(p) ?? [])) {
        out.push(g);
        walk(g);
      }
    };
    walk(null);
    const seen = new Set(out);
    return [...out, ...[...this.goals.keys()].filter((g) => !seen.has(g))];
  }

  private item(nid: string, field: string, num: unknown): Item {
    const got = this.numbered.get(nid + '\0' + field);
    if (!got) throw new OpError(this.msg('ops.item.2', { nid, field }));
    if (typeof num !== 'number' || !Number.isInteger(num) || num < 1 || num > got.length)
      throw new OpError(this.msg('ops.item.1', { nid, field, num: text(num) }));
    return got[num - 1]!;
  }

  /**
   * `valid` holds the action numbers up to the end of this batch. Returns the failed operations;
   * each failed operation changes nothing. Failures are retried once after the rest, e.g. a label
   * for a goal that a later operation adds.
   */
  apply(ops: readonly unknown[], valid: ReadonlySet<number>): string[] {
    const failed = ops.flatMap((o, i) =>
      this.applyOne(i + 1, o, valid) ? [[i + 1, o] as const] : [],
    );
    return failed.flatMap(([n, o]) => {
      const error = this.applyOne(n, o, valid);
      return error ? [error] : [];
    });
  }

  private applyOne(n: number, o: unknown, valid: ReadonlySet<number>): string | undefined {
    if (!isRow(o)) return this.msg('ops.applyOne.4', { n, o: short(o) }).slice(0, 200);
    const handlers: Record<string, (o: Row, valid: ReadonlySet<number>) => void> = {
      label: (o, v) => this.opLabel(o, v),
      add: (o) => this.opAdd(o),
      set: (o) => this.opSet(o),
      push: (o) => this.opPush(o),
      drop: (o) => this.opDrop(o),
      move: (o) => this.opMove(o),
      merge: (o) => this.opMerge(o),
      delete: (o) => this.opDelete(o),
      order: (o) => this.opOrder(o),
      unorder: (o) => this.opUnorder(o),
      uncertain: (o) => this.opUncertain(o),
      resolve: (o) => this.opResolve(o),
      change: (o) => this.opChange(o),
      reopen: (o, v) => this.opReopen(o, v),
      brief: (o) => this.opBrief(o),
    };
    const fn =
      typeof o.op === 'string' && Object.hasOwn(handlers, o.op) ? handlers[o.op] : undefined;
    if (!fn) return this.msg('ops.applyOne.3', { n, o: short(o), p: JSON.stringify(o.op ?? null) });
    // An operation either applies completely or not at all.
    const before = this.snapshot();
    try {
      fn(o, valid);
    } catch (x) {
      this.restore(before);
      if (x instanceof OpError)
        return this.msg('ops.applyOne.2', { n, o: short(o), message: x.message });
      return this.msg('ops.applyOne.1', {
        n,
        o: short(o),
        p: x instanceof Error ? x.message : String(x),
      });
    }
    return undefined;
  }

  private snapshot() {
    const copy = (m: Map<string, Row>) =>
      new Map(
        [...m].map(([k, v]) => [
          k,
          Object.fromEntries(
            Object.entries(v).map(([f, x]) => [f, Array.isArray(x) ? [...(x as unknown[])] : x]),
          ),
        ]),
      );
    return {
      goals: copy(this.goals),
      cons: copy(this.cons),
      pos: new Map(this.pos),
      labels: new Map([...this.labels].map(([k, v]) => [k, { ...v }])),
      order: this.order.map((o) => ({ ...o })),
      uncertain: this.uncertain.map((u) => [u, isRow(u.v) ? { ...u.v } : u.v] as const),
      state: new Map([...this.state].map(([k, v]) => [k, { ...v }])),
      changes: this.changes.length,
      used: new Set(this.used),
    };
  }

  private restore(s: ReturnType<GoalTree['snapshot']>) {
    const put = <K, V>(to: Map<K, V>, from: Map<K, V>) => {
      to.clear();
      for (const [k, v] of from) to.set(k, v);
    };
    put(this.goals, s.goals);
    put(this.cons, s.cons);
    put(this.pos, s.pos);
    put(this.labels, s.labels);
    put(this.state, s.state);
    this.order = s.order;
    this.uncertain = s.uncertain.map(([item, v]) => {
      item.v = v;
      return item;
    });
    this.changes.length = s.changes;
    this.used.clear();
    for (const id of s.used) this.used.add(id);
  }

  /** Replace all mutable state of this tree with `other`'s state. */
  replaceFrom(other: GoalTree) {
    this.restore(other.snapshot());
    this.changes.splice(0, this.changes.length, ...other.changes);
    for (const k of Object.keys(this.extra)) delete this.extra[k];
    Object.assign(this.extra, other.extra);
  }

  private opLabel(o: Row, valid: ReadonlySet<number>) {
    checkText(o, this.language);
    const acts = parseActions('action' in o ? o.action : o.actions, this.language);
    if (!acts.length) throw new OpError(this.msg('ops.opLabel.5'));
    if (!('goal' in o)) throw new OpError(this.msg('ops.opLabel.4'));
    const goal = o.goal ?? null;
    if (
      goal !== null &&
      (typeof goal !== 'string' || (!this.goals.has(goal) && !this.cons.has(goal)))
    )
      throw new OpError(this.msg('ops.opLabel.3', { goal: text(goal) }));
    const bad = acts.filter((i) => !valid.has(i));
    if (bad.length) throw new OpError(this.msg('ops.opLabel.2', { bad: ranges(bad) }));
    const why = text(o.why).trim();
    if (!why) {
      const miss = acts.filter((i) => !this.labels.get(i)?.why);
      if (miss.length) throw new OpError(this.msg('ops.opLabel.1', { miss: ranges(miss) }));
    }
    for (const i of acts) {
      const next: Row = { action: i, goal, why: why || this.labels.get(i)!.why };
      if (o.pending) next.pending = o.pending;
      this.labels.set(i, next);
    }
  }

  private opAdd(o: Row) {
    checkText(o, this.language);
    const nid = o.id;
    if (typeof nid !== 'string' || !nid.trim()) throw new OpError(this.msg('ops.opAdd.4'));
    if (this.goals.has(nid) || this.cons.has(nid))
      throw new OpError(this.msg('ops.opAdd.3', { nid }));
    if (this.used.has(nid)) throw new OpError(this.msg('ops.opAdd.2', { nid }));
    if (!text(o.name).trim()) throw new OpError(this.msg('ops.opAdd.1'));
    const isC = !!o.constraint;
    const p = o.parent ?? null;
    if (p !== null) {
      if (typeof p !== 'string' || !this.goals.has(p))
        throw new OpError(this.msg('ops.opSet.3', { p: text(p) }));
      if (isC && this.goals.get(p)!.parent != null)
        throw new OpError(this.msg('ops.opSet.2', { p }));
    }
    const n: Row = { id: nid };
    for (const [k, v] of Object.entries(o)) {
      if (['op', 'id', 'constraint', 'progress', 'versions', 'clarifies'].includes(k)) continue;
      if (k === 'parent' && isC && v == null) continue;
      n[k] = isList(k) ? (Array.isArray(v) ? v : [v]).map((x) => new Item(x)) : v;
    }
    if (!isC && !('parent' in n)) n.parent = null;
    (isC ? this.cons : this.goals).set(nid, n);
    this.used.add(nid);
    this.pos.set(nid, this.pos.size);
    if (o.progress) this.state.set(nid, { progress: o.progress });
  }

  private opSet(o: Row) {
    checkText(o, this.language);
    const nid = o.id as string;
    const [n, isC] = this.node(nid);
    const fields = Object.entries(o).filter(([k]) => k !== 'op' && k !== 'id');
    if (!fields.length) throw new OpError(this.msg('ops.opSet.5'));
    if ('name' in o && !text(o.name).trim()) throw new OpError(this.msg('ops.opSet.4'));
    if ('parent' in o && o.parent != null) {
      const p = o.parent;
      if (typeof p !== 'string' || !this.goals.has(p))
        throw new OpError(this.msg('ops.opSet.3', { p: text(p) }));
      if (this.lockedRoots.has(nid)) throw new OpError(ROOT_LOCKED(nid, this.language));
      if (isC) {
        if (this.goals.get(p)!.parent != null) throw new OpError(this.msg('ops.opSet.2', { p }));
      } else if (p === nid || this.ancestors(p).includes(nid))
        throw new OpError(this.msg('ops.opSet.1', { nid, p }));
    }
    for (const [k, v] of fields) {
      if (k === 'versions' || k === 'clarifies') continue;
      if (k === 'progress') {
        if (v == null) this.state.delete(nid);
        else this.state.set(nid, { progress: v });
      } else if (k === 'parent') {
        if (isC && v == null) delete n.parent;
        else n.parent = v ?? null;
      } else if (v == null) delete n[k];
      else if (isList(k)) n[k] = (Array.isArray(v) ? v : [v]).map((x) => new Item(x));
      else n[k] = v;
    }
  }

  private opPush(o: Row) {
    const [n] = this.node(o.id);
    const fields = Object.entries(o).filter(([k]) => k !== 'op' && k !== 'id');
    const bad = fields.map(([k]) => k).filter((k) => !isList(k));
    if (!fields.length || bad.length)
      throw new OpError(
        this.msg('ops.opPush.2', { p: LIST_FIELDS.join(this.p.enum) }) +
          (bad.length ? this.msg('ops.opPush.1', { p: bad.join(this.p.enum) }) : ''),
      );
    for (const [k, v] of fields) {
      const list = GoalTree.list(n, k);
      if (!(k in n)) n[k] = list;
      const have = new Set(list.map((x) => canon(x.v)));
      for (const x of Array.isArray(v) ? v : [v])
        if (!have.has(canon(x))) {
          list.push(new Item(x));
          have.add(canon(x));
        }
    }
  }

  private picked(nid: string, fields: [string, unknown][], where: Row): [string, Item][] {
    const bad = fields.map(([k]) => k).filter((k) => !isList(k));
    if (!fields.length || bad.length)
      throw new OpError(this.msg('ops.picked.2', { p: LIST_FIELDS.join(this.p.enum) }));
    const out: [string, Item][] = [];
    for (const [k, nums] of fields)
      for (const num of Array.isArray(nums) ? nums : [nums]) {
        const it = this.item(nid, k, num);
        if (!((where[k] as Item[] | undefined) ?? []).includes(it))
          throw new OpError(
            this.msg('ops.picked.1', { nid, k, num: text(num), id: text(where.id) }),
          );
        out.push([k, it]);
      }
    return out;
  }

  private static remove(n: Row, k: string, it: Item) {
    n[k] = ((n[k] as Item[] | undefined) ?? []).filter((x) => x !== it);
    if (!(n[k] as Item[]).length) delete n[k];
  }

  private opDrop(o: Row) {
    const nid = o.id as string;
    const [n] = this.node(nid);
    const fields = Object.entries(o).filter(([k]) => k !== 'op' && k !== 'id');
    for (const [k, it] of this.picked(nid, fields, n)) GoalTree.remove(n, k, it);
  }

  private opMove(o: Row) {
    const a = o.from as string,
      b = o.to as string;
    const [na] = this.node(a),
      [nb] = this.node(b);
    if (a === b) throw new OpError(this.msg('ops.opMove.1'));
    const fields = Object.entries(o).filter(([k]) => !['op', 'from', 'to'].includes(k));
    for (const [k, it] of this.picked(a, fields, na)) {
      GoalTree.remove(na, k, it);
      nb[k] = [...((nb[k] as Item[] | undefined) ?? []), it];
    }
  }

  private opMerge(o: Row) {
    const a = o.from as string,
      b = o.into as string;
    const [na, ca] = this.node(a),
      [nb, cb] = this.node(b);
    if (a === b) throw new OpError(this.msg('ops.opMerge.2'));
    if (ca !== cb) throw new OpError(this.msg('ops.opMerge.1'));
    if (this.lockedRoots.has(a)) throw new OpError(ROOT_LOCKED(a, this.language));
    if (!ca && this.ancestors(b).includes(a)) nb.parent = na.parent ?? null;
    for (const g of this.goals.values()) if (g.parent === a) g.parent = b;
    for (const l of this.labels.values()) if (l.goal === a) l.goal = b;
    for (const f of LIST_FIELDS) {
      const items = (na[f] as Item[] | undefined) ?? [];
      if (!items.length) continue;
      const list = GoalTree.list(nb, f);
      if (!(f in nb)) nb[f] = list;
      const have = new Set(list.map((x) => canon(x.v)));
      for (const x of items)
        if (!have.has(canon(x.v))) {
          list.push(x);
          have.add(canon(x.v));
        }
    }
    for (const c of this.cons.values()) if (c.parent === a) c.parent = b;
    this.renameRefs(a, b);
    if (this.state.has(a) && !this.state.get(b)?.progress) this.state.set(b, this.state.get(a)!);
    this.state.delete(a);
    (ca ? this.cons : this.goals).delete(a);
  }

  private renameRefs(a: string, b: string) {
    const seen = new Set<string>(),
      order: Row[] = [];
    for (const x of this.order) {
      const y = { ...x, before: x.before === a ? b : x.before, after: x.after === a ? b : x.after };
      const key = JSON.stringify([y.before, y.after]);
      if (y.before !== y.after && !seen.has(key)) {
        seen.add(key);
        order.push(y);
      }
    }
    this.order = order;
    for (const u of this.uncertain)
      if (isRow(u.v) && Array.isArray(u.v.about))
        u.v.about = [...new Set(u.v.about.map((s: unknown) => (s === a ? b : s)))];
  }

  private opDelete(o: Row) {
    const nid = o.id as string;
    const [, isC] = this.node(nid);
    if (this.lockedRoots.has(nid)) throw new OpError(ROOT_LOCKED(nid, this.language));
    const acts = [...this.labels].filter(([, l]) => l.goal === nid).map(([i]) => i);
    const kids = [...this.goals].filter(([, x]) => x.parent === nid).map(([g]) => g);
    if (acts.length || kids.length)
      throw new OpError(
        this.msg('ops.opDelete.4', { nid }) +
          [
            ...(acts.length ? [this.msg('ops.opDelete.3', { acts: ranges(acts) })] : []),
            ...(kids.length ? [this.msg('ops.opDelete.2', { p: kids.join(' ') })] : []),
          ].join(this.p.enum) +
          this.msg('ops.opDelete.1'),
      );
    this.order = this.order.filter((x) => x.before !== nid && x.after !== nid);
    this.uncertain = this.uncertain.filter((u) => {
      if (!isRow(u.v) || !Array.isArray(u.v.about) || !u.v.about.includes(nid)) return true;
      u.v.about = u.v.about.filter((s: unknown) => s !== nid);
      return (u.v.about as unknown[]).length > 0;
    });
    this.state.delete(nid);
    (isC ? this.cons : this.goals).delete(nid);
  }

  private opOrder(o: Row) {
    const a = o.before,
      b = o.after;
    for (const x of [a, b])
      if (typeof x !== 'string' || !this.goals.has(x))
        throw new OpError(this.msg('ops.opOrder.2', { x: text(x) }));
    if (a === b) throw new OpError(this.msg('ops.opOrder.1'));
    const existing = this.order.find((x) => x.before === a && x.after === b);
    if (existing) {
      if (o.why) existing.why = o.why;
      return;
    }
    this.order.push({ before: a, after: b, why: o.why ?? '' });
  }

  private opUnorder(o: Row) {
    const keep = this.order.filter((x) => !(x.before === o.before && x.after === o.after));
    if (keep.length === this.order.length)
      throw new OpError(
        this.msg('ops.opUnorder.1', { before: text(o.before), after: text(o.after) }),
      );
    this.order = keep;
  }

  private opUncertain(o: Row) {
    const u = Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'op'));
    if (!u.chosen && !u.why) throw new OpError(this.msg('ops.opUncertain.1'));
    this.uncertain.push(new Item(u));
  }

  private opResolve(o: Row) {
    const nums = 'uncertain' in o ? o.uncertain : o.id;
    const picked: Item[] = [];
    for (let num of Array.isArray(nums) ? nums : [nums]) {
      if (typeof num === 'string') {
        const s = num.replace(/^[uU]+/u, '');
        num = /^\d+$/u.test(s) ? Number(s) : null;
      }
      if (
        typeof num !== 'number' ||
        !Number.isInteger(num) ||
        num < 1 ||
        num > this.numberedU.length
      )
        throw new OpError(this.msg('ops.opResolve.2', { num: text(num) }));
      const it = this.numberedU[num - 1]!;
      if (!this.uncertain.includes(it)) throw new OpError(this.msg('ops.opResolve.1', { num }));
      picked.push(it);
    }
    this.uncertain = this.uncertain.filter((x) => !picked.includes(x));
  }

  private opChange(o: Row) {
    const c = Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'op'));
    if (!c.change) throw new OpError(this.msg('ops.opChange.1'));
    this.changes.push(c);
  }

  /** Unfold a folded subtree for the next batches: records the batch end it was reopened at. */
  private opReopen(o: Row, valid: ReadonlySet<number>) {
    this.node(o.id);
    const reopened = isRow(this.extra.reopened) ? { ...this.extra.reopened } : {};
    reopened[o.id as string] = Math.max(0, ...valid);
    this.extra.reopened = reopened;
  }

  /** Overwrite the run-wide memo that later batches see in the working brief. */
  private opBrief(o: Row) {
    const memo = o.text;
    if (memo == null) {
      delete this.extra.brief;
      return;
    }
    if (typeof memo !== 'string') throw new OpError(this.msg('ops.opBrief.1'));
    const clean = Array.from(
      splitLines(memo.trim())
        .filter((l) => l.trim())
        .map((l) => l.trimEnd())
        .join('\n'),
    )
      .slice(0, 700)
      .join('');
    if (clean) this.extra.brief = clean;
    else delete this.extra.brief;
  }

  private static out(n: Row): Row {
    const d: Row = {};
    for (const k of KEY_ORDER) if (k in n) d[k] = n[k];
    for (const [k, v] of Object.entries(n)) if (!(k in d)) d[k] = v;
    return plain(d) as Row;
  }

  /** labels.json, state.json and changes.json contents. */
  dump(): { labels: WorkingLabels; state: WorkingState; changes: Row[] } {
    const order = this.sortedIds();
    const L: WorkingLabels = {
      goals: order.map((g) => GoalTree.out(this.goals.get(g)!)),
      ...(this.cons.size
        ? { constraints: [...this.cons.values()].map((c) => GoalTree.out(c)) }
        : {}),
      order: this.order,
      labels: [...this.labels.keys()].sort((a, b) => a - b).map((i) => this.labels.get(i)!),
      uncertain: this.uncertain.map((u) => u.v as Row),
      ...this.extra,
    };
    const S: WorkingState = {};
    for (const nid of [...order, ...this.cons.keys()])
      if (this.state.has(nid)) S[nid] = this.state.get(nid)!;
    return {
      labels: plain(L) as WorkingLabels,
      state: plain(S) as WorkingState,
      changes: plain(this.changes) as Row[],
    };
  }
}

// ---------- compact view for the labeler ----------

function evOne(e: unknown, language: MessageLanguage = 'en'): string {
  if (!isRow(e)) return oneLine(e);
  const src = e.material
    ? t('ops.src.2', { material: text(e.material) }, language)
    : t('ops.src.1', { action: text(e.action) }, language);
  const q = oneLine(e.quote);
  return q ? `${src}${punct(language).quote(q)}` : src;
}
const evText = (ev: unknown, language: MessageLanguage = 'en') =>
  Array.isArray(ev) ? ev.map((e) => evOne(e, language)).join(punct(language).semi) : '';

/** Files written by a grouped Write/Edit action, from its description. */
export function actionWrites(description: string): string[] {
  const m = /^(?:Write|Edit|MultiEdit|NotebookEdit)(?: ×\d+)?: (.+)$/u.exec(description);
  return m ? m[1]!.split(' / ').map((s) => s.trim()) : [];
}

/** The tree from labels.json and progress from state.json, as an indented list. */
export function renderTree(
  tree: GoalTree,
  writes: ReadonlyMap<number, readonly string[]>,
  language: MessageLanguage = tree.language,
): string {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  if (!tree.goals.size && !tree.cons.size) return msg('ops.text.1');
  const direct = tree.direct(),
    out: string[] = [];
  const files = (nid: string) => [
    ...new Set((direct.get(nid) ?? []).flatMap((i) => writes.get(i) ?? [])),
  ];
  const body = (n: Row, pad: string) => {
    const nid = n.id as string,
      rows: string[] = [];
    if (n.summary) rows.push(msg('ops.hotBody.8', { summary: oneLine(n.summary) }));
    const prog = tree.state.get(nid)?.progress;
    if (prog) rows.push(msg('ops.hotBody.7', { prog: oneLine(prog) }));
    for (const [f, title] of [
      ['requires', msg('ops.hotBody.6')],
      ['incidents', msg('ops.hotBody.5')],
      ['skipped', msg('ops.hotBody.4')],
    ] as const) {
      const items = (n[f] as Item[] | undefined) ?? [];
      if (!items.length) continue;
      rows.push(`${title}${p.colon}`);
      items.forEach((it, j) => {
        const x = it.v;
        if (isRow(x)) {
          const tail = x.evidence
            ? p.brackets(evText(x.evidence, language))
            : x.action != null
              ? msg('ops.tail.1', { action: text(x.action) })
              : '';
          rows.push(`  ${j + 1}. ${oneLine(x.text)}${tail}`);
        } else rows.push(`  ${j + 1}. ${oneLine(x)}`);
      });
    }
    const evs = ((n.evidence as Item[] | undefined) ?? []).map((it) => it.v);
    if (evs.length) {
      rows.push(msg('ops.hotBody.3'));
      evs.forEach((e, j) => rows.push(`  ${j + 1}. ${evOne(e, language)}`));
    }
    const acts = [...(direct.get(nid) ?? [])].sort((a, b) => a - b);
    if (acts.length) {
      const w = files(nid);
      rows.push(
        msg('ops.hotBody.2', { length: acts.length, acts: ranges(acts) }) +
          (w.length ? msg('ops.hotBody.1', { p: w.slice(0, 6).join(', ') }) : ''),
      );
    }
    out.push(...rows.map((r) => `${pad}  ${r}`));
  };
  const order = tree.sortedIds(),
    depth = new Map<string, number>();
  for (const gid of order) {
    const par = tree.goals.get(gid)!.parent;
    depth.set(gid, typeof par === 'string' && tree.goals.has(par) ? (depth.get(par) ?? -1) + 1 : 0);
  }
  for (const gid of order) {
    const g = tree.goals.get(gid)!;
    const tags = [
      [msg('ops.tags.3'), g.status === 'failed'],
      [msg('ops.tags.2'), !!g.side],
      [msg('ops.tags.1'), !!g.unrealized],
    ]
      .filter(([, on]) => on)
      .map(([label]) => label);
    const pad = '  '.repeat(depth.get(gid)!);
    out.push(
      `${pad}- **${gid}** ${oneLine(g.name)}` + (tags.length ? p.parens(tags.join(p.comma)) : ''),
    );
    body(g, pad);
  }
  for (const [cid, c] of tree.cons) {
    out.push(
      msg('ops.renderCompactTree.2', {
        cid,
        name: oneLine(c.name),
        p: c.parent ? msg('ops.renderCompactTree.1', { parent: text(c.parent) }) : '',
      }),
    );
    body(c, '');
  }
  return out.join('\n');
}

const head = (s: string, n: number) => Array.from(s).slice(0, n).join('');

/** Long evidence lists show the first and last entries with their original numbers for drop/move. */
function evidenceCapped(
  evs: unknown[],
  capHead = 1,
  capTail = 4,
  language: MessageLanguage = 'en',
): string[] {
  const n = evs.length;
  if (n <= capHead + capTail + 1) return evs.map((e, j) => `  ${j + 1}. ${evOne(e, language)}`);
  const rows: string[] = [];
  for (let j = 1; j <= capHead; j++) rows.push(`  ${j}. ${evOne(evs[j - 1], language)}`);
  rows.push(t('ops.evidenceCapped.1', { p: n - capHead - capTail }, language));
  for (let j = n - capTail + 1; j <= n; j++) rows.push(`  ${j}. ${evOne(evs[j - 1], language)}`);
  return rows;
}

export interface CompactTree {
  readonly text: string;
  /** Goals shown on a line of their own, folded or not. */
  readonly visible: ReadonlySet<string>;
  /** Old roots archived to one line. */
  readonly coldRoots: ReadonlySet<string>;
}

/**
 * The tree folded into three zones so the view stays the same size as the run grows. Hot: goals
 * advanced in the last `hotWindow` actions (or reopened) and their ancestors, fully expanded.
 * Warm: quiet subtrees under a hot goal, one line each. Cold: roots superseded by a later main
 * root and quiet for more than 60 actions, archived to one line.
 */
export function renderCompactTree(
  tree: GoalTree,
  writes: ReadonlyMap<number, readonly string[]>,
  curStart: number,
  hotWindow = 48,
  language: MessageLanguage = tree.language,
): CompactTree {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  if (!tree.goals.size && !tree.cons.size)
    return { text: msg('ops.text.1'), visible: new Set(), coldRoots: new Set() };
  const direct = tree.direct();
  const order = tree.sortedIds();
  const kids = new Map<string | null, string[]>();
  for (const gid of order) {
    const p = tree.goals.get(gid)!.parent;
    const key = typeof p === 'string' && tree.goals.has(p) && p !== gid ? p : null;
    kids.set(key, [...(kids.get(key) ?? []), gid]);
  }
  const subActs = new Map<string, number[]>(),
    descCount = new Map<string, number>();
  const calcSub = (gid: string): [number[], number] => {
    const acts = (direct.get(gid) ?? []).filter((a) => a < curStart);
    let cnt = 0;
    for (const c of kids.get(gid) ?? []) {
      const [ca, cc] = calcSub(c);
      acts.push(...ca);
      cnt += 1 + cc;
    }
    acts.sort((a, b) => a - b);
    subActs.set(gid, acts);
    descCount.set(gid, cnt);
    return [acts, cnt];
  };
  const roots = kids.get(null) ?? [];
  for (const r of roots) calcSub(r);
  const reopened = new Map(
    Object.entries(isRow(tree.extra.reopened) ? tree.extra.reopened : {}).filter(
      (e): e is [string, number] => typeof e[1] === 'number',
    ),
  );
  const recentlyReopened = (gid: string) =>
    reopened.has(gid) && curStart - reopened.get(gid)! <= hotWindow;
  const directHot = (gid: string) => {
    if (curStart <= 1 || recentlyReopened(gid)) return true;
    const own = (direct.get(gid) ?? []).filter((a) => a < curStart);
    if (own.length && own.at(-1)! >= curStart - hotWindow) return true;
    return !subActs.get(gid)?.length;
  };
  const mainRoots = roots.filter((r) => !tree.goals.get(r)!.side);
  const latestMain = mainRoots.at(-1);
  const coldRoots = new Set<string>();
  for (const r of roots) {
    const sa = subActs.get(r) ?? [];
    if (recentlyReopened(r)) continue;
    if (r !== latestMain && sa.length && curStart - sa.at(-1)! > 60) coldRoots.add(r);
  }
  const hot = new Set<string>();
  for (const gid of order)
    if (directHot(gid)) for (const x of [gid, ...tree.ancestors(gid)]) hot.add(x);
  for (const [rid, at] of reopened)
    if (tree.goals.has(rid) && curStart - at <= hotWindow)
      for (const x of [rid, ...(kids.get(rid) ?? []), ...tree.ancestors(rid)]) hot.add(x);
  if (latestMain) hot.add(latestMain);

  const out: string[] = [],
    visible = new Set<string>();
  const files = (nid: string) => [
    ...new Set((direct.get(nid) ?? []).flatMap((i) => writes.get(i) ?? [])),
  ];
  const hotBody = (n: Row, pad: string) => {
    const nid = n.id as string,
      rows: string[] = [];
    if (n.summary) rows.push(msg('ops.hotBody.8', { summary: oneLine(n.summary) }));
    const prog = tree.state.get(nid)?.progress;
    if (prog && oneLine(prog) !== oneLine(n.summary))
      rows.push(msg('ops.hotBody.7', { prog: oneLine(prog) }));
    for (const [f, title] of [
      ['requires', msg('ops.hotBody.6')],
      ['incidents', msg('ops.hotBody.5')],
      ['skipped', msg('ops.hotBody.4')],
    ] as const) {
      const items = (n[f] as Item[] | undefined) ?? [];
      if (!items.length) continue;
      rows.push(`${title}${p.colon}`);
      const compact = f === 'requires' && items.length >= 4;
      items.forEach((it, j) => {
        const x = it.v;
        if (!isRow(x)) return void rows.push(`  ${j + 1}. ${oneLine(x)}`);
        const ev = Array.isArray(x.evidence) ? x.evidence : [];
        const tail =
          compact && j + 1 < items.length - 1
            ? ''
            : ev.length
              ? p.brackets(evText(ev, language))
              : x.action != null
                ? msg('ops.tail.1', { action: text(x.action) })
                : '';
        rows.push(`  ${j + 1}. ${oneLine(x.text)}${tail}`);
      });
    }
    const evs = ((n.evidence as Item[] | undefined) ?? []).map((it) => it.v);
    if (evs.length) rows.push(msg('ops.hotBody.3'), ...evidenceCapped(evs, 1, 2, language));
    const acts = [...(direct.get(nid) ?? [])].sort((a, b) => a - b);
    if (acts.length) {
      const w = files(nid);
      rows.push(
        msg('ops.hotBody.2', { length: acts.length, acts: ranges(acts) }) +
          (w.length ? msg('ops.hotBody.1', { p: w.slice(0, 4).join(', ') }) : ''),
      );
    }
    out.push(...rows.map((r) => `${pad}  ${r}`));
  };
  const walk = (gid: string, d: number) => {
    const g = tree.goals.get(gid)!;
    visible.add(gid);
    const pad = '  '.repeat(d);
    const tags = [
      [msg('ops.tags.3'), g.status === 'failed'],
      [msg('ops.tags.2'), !!g.side],
      [msg('ops.tags.1'), !!g.unrealized],
    ]
      .filter(([, on]) => on)
      .map(([label]) => label);
    const tag = tags.length ? p.parens(tags.join(p.comma)) : '';
    const sa = subActs.get(gid) ?? [];
    const span = sa.length ? msg('ops.span.2', { p: sa[0], p2: sa.at(-1) }) : msg('ops.span.1');
    const brief = head(oneLine(g.summary || tree.state.get(gid)?.progress || ''), 115);
    const dc = descCount.get(gid) ?? 0;
    const line = `${pad}- **${gid}** ${oneLine(g.name)}${tag}`;
    if (coldRoots.has(gid)) {
      const note = dc ? msg('ops.note.4', { dc, span }) : msg('ops.note.3', { span });
      out.push(`${line} ${note}` + (brief ? msg('ops.walk.2', { brief }) : ''));
      return;
    }
    if (!hot.has(gid)) {
      const note = dc ? msg('ops.note.2', { dc, span }) : msg('ops.note.1', { span });
      out.push(`${line} ${note}` + (brief ? msg('ops.walk.1', { brief }) : ''));
      return;
    }
    out.push(line);
    hotBody(g, pad);
    for (const c of kids.get(gid) ?? []) walk(c, d + 1);
  };
  for (const r of roots) walk(r, 0);
  for (const [cid, c] of tree.cons) {
    if (coldRoots.has(c.parent as string)) continue;
    out.push(
      msg('ops.renderCompactTree.2', {
        cid,
        name: oneLine(c.name),
        p: c.parent ? msg('ops.renderCompactTree.1', { parent: text(c.parent) }) : '',
      }),
    );
    hotBody(c, '');
  }
  return { text: out.join('\n'), visible, coldRoots };
}

export interface RestOptions {
  /** Show only precedence between goals both visible in the folded tree. */
  readonly visible?: ReadonlySet<string>;
  readonly uncertain?: boolean;
  readonly language?: MessageLanguage;
}

/** Assignment reasons before `upto` (exclusive); before `since` only pending ones. Order, uncertainty. */
export function renderRest(
  tree: GoalTree,
  upto: number,
  since = 0,
  options: RestOptions = {},
): string[] {
  const language = options.language ?? tree.language;
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const p = punct(language);
  const out: string[] = [];
  const labs = [...tree.labels.keys()]
    .sort((a, b) => a - b)
    .filter((i) => i < upto && (i >= since || tree.labels.get(i)!.pending))
    .map((i) => tree.labels.get(i)!);
  if (labs.length || since > 1) {
    out.push(msg('ops.renderRest.7'), '', msg('ops.renderRest.6'), '');
    if (since > 1) out.push(msg('ops.renderRest.5', { p: since - 1 }), '');
    for (const l of labs) {
      const pend = l.pending ? msg('ops.pend.1', { pending: oneLine(l.pending) }) : '';
      out.push(`${text(l.action)} → ${text(l.goal ?? 'None')}${pend}${p.colon}${oneLine(l.why)}`);
    }
    out.push('');
  }
  const { visible } = options;
  const order = tree.order.filter(
    (o) => !visible || (visible.has(o.before as string) && visible.has(o.after as string)),
  );
  if (order.length) {
    out.push(msg('ops.renderRest.4'), '');
    for (const o of order)
      out.push(`- ${text(o.before)} → ${text(o.after)}${p.colon}${oneLine(o.why)}`);
    out.push('');
  }
  if ((options.uncertain ?? true) && tree.uncertain.length) {
    out.push(msg('ops.renderRest.3'), '', msg('ops.renderRest.2'), '');
    tree.uncertain.forEach((u, j) => {
      const x = isRow(u.v) ? u.v : {};
      const about = Array.isArray(x.about) ? x.about.map(text).join(p.enum) : '';
      out.push(
        msg('ops.renderRest.1', {
          p: j + 1,
          about,
          chosen: oneLine(x.chosen),
          alternative: oneLine(x.alternative),
          why: oneLine(x.why),
        }),
      );
    });
    out.push('');
  }
  return out;
}

/** Suggested new ids: each prefix continues after its largest used number. */
export function nextIds(tree: GoalTree, language: MessageLanguage = tree.language): string {
  const p = punct(language);
  const top = new Map<string, number>();
  for (const nid of tree.used) {
    const m = /^([A-Za-z]+)(\d+)$/u.exec(nid);
    if (m) top.set(m[1]!, Math.max(top.get(m[1]!) ?? 0, Number(m[2])));
  }
  if (!top.has('g')) top.set('g', 0);
  if (!top.has('c')) top.set('c', 0);
  const key = (s: string) => [s.replace(/\d/gu, ''), Number(s.replace(/\D/gu, '') || 0)] as const;
  const gone = [...tree.used]
    .filter((s) => !tree.goals.has(s) && !tree.cons.has(s))
    .sort((a, b) => {
      const [pa, na] = key(a),
        [pb, nb] = key(b);
      return pa < pb ? -1 : pa > pb ? 1 : na - nb;
    });
  const hint = [...top]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([prefix, n]) => `${prefix}${n + 1}`)
    .join(p.enum);
  return (
    t('ops.nextIds.2', { hint }, language) +
    (gone.length ? t('ops.nextIds.1', { p: gone.join(p.enum) }, language) : '')
  );
}

// ---------- program checks (REQUIREMENTS.md, only what a program can verify) ----------

type ActionList = 'unlabeled' | 'repeated' | 'unknown' | 'onRoot';

export type LabelIssueCode =
  | 'duplicate-id'
  | 'missing-parent'
  | 'missing-name'
  | 'cycle'
  | 'unlabeled'
  | 'repeated'
  | 'unknown'
  | 'shared-id'
  | 'unknown-goal'
  | 'missing-why'
  | 'quote-unknown-action'
  | 'quote-mismatch'
  | 'missing-evidence'
  | 'empty-requirement'
  | 'requirement-missing-evidence'
  | 'non-root-side'
  | 'invalid-status'
  | 'no-actions'
  | 'unrealized-with-actions'
  | 'order-unknown-goal'
  | 'order-ancestry'
  | 'order-different-parent'
  | 'order-inverted'
  | 'constraint-missing-parent'
  | 'constraint-non-root-parent'
  | 'on-root';

export interface LabelIssue {
  readonly req: number;
  readonly target: string;
  readonly problem: string;
  readonly code?: LabelIssueCode;
  /** Goals and constraints the issue is about. */
  readonly goals?: readonly string[];
  /** Actions the issue is about. */
  readonly actions?: readonly number[];
  /** Set when the problem lists `actions`; `narrowIssue` rewrites it for a subset. */
  readonly list?: ActionList;
}

const LIST_TEXT: Record<ActionList, (a: readonly number[], language: MessageLanguage) => string> = {
  unlabeled: (a, language) =>
    t('ops.unlabeled.1', { length: a.length, a: JSON.stringify(a) }, language),
  repeated: (a, language) => t('ops.repeated.1', { a: JSON.stringify(a) }, language),
  unknown: (a, language) => t('ops.unknown.1', { a: JSON.stringify(a) }, language),
  onRoot: (a, language) => t('ops.onRoot.1', { a: JSON.stringify(a) }, language),
};

const LIST_CODE: Record<ActionList, LabelIssueCode> = {
  unlabeled: 'unlabeled',
  repeated: 'repeated',
  unknown: 'unknown',
  onRoot: 'on-root',
};

/** The same list issue limited to `actions`. */
export function narrowIssue(
  x: LabelIssue,
  actions: readonly number[],
  language: MessageLanguage = 'en',
): LabelIssue {
  return x.list ? { ...x, actions, problem: LIST_TEXT[x.list](actions, language) } : x;
}

export function checkLabels(
  actions: readonly Action[],
  L: WorkingLabels,
  language: MessageLanguage = 'en',
): LabelIssue[] {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const issues: LabelIssue[] = [];
  const add = (
    req: number,
    code: LabelIssueCode,
    target: string,
    problem: string,
    about: Pick<LabelIssue, 'goals' | 'actions'> = {},
  ) => issues.push({ req, code, target, problem, ...about });
  const addList = (req: number, list: ActionList, a: readonly number[]) =>
    issues.push({
      req,
      code: LIST_CODE[list],
      target: 'labels',
      problem: LIST_TEXT[list](a, language),
      actions: a,
      list,
    });
  const acts = new Map(actions.map((a, i) => [i + 1, a]));
  const goals = L.goals ?? [];
  const ids = goals.map((g) => g.id);
  const counts = new Map<unknown, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [gid, n] of counts)
    if (n > 1)
      add(0, 'duplicate-id', text(gid), msg('ops.checkLabels.19', { n }), { goals: [text(gid)] });
  const G = new Map(goals.filter((g) => g.id).map((g) => [g.id as string, g]));
  for (const g of goals) {
    if (g.parent != null && !G.has(g.parent as string))
      add(2, 'missing-parent', text(g.id), msg('ops.checkLabels.18', { parent: text(g.parent) }), {
        goals: [text(g.id)],
      });
    if (!norm(g.name)) add(1, 'missing-name', text(g.id), msg('ops.checkLabels.17'));
  }
  const ancestors = (gid: string): string[] | null => {
    const seen: string[] = [];
    let cur = G.get(gid)?.parent;
    while (cur != null && G.has(cur as string)) {
      if (seen.includes(cur as string) || cur === gid) return null;
      seen.push(cur as string);
      cur = G.get(cur as string)!.parent;
    }
    return seen;
  };
  for (const gid of G.keys())
    if (ancestors(gid) === null)
      add(2, 'cycle', gid, msg('ops.validateLabels.6'), { goals: [gid] });
  const labels = L.labels ?? [];
  const count = new Map<unknown, number>();
  for (const l of labels) count.set(l.action, (count.get(l.action) ?? 0) + 1);
  const missing = [...acts].filter(([i, a]) => a.kind !== 'user' && !count.get(i)).map(([i]) => i);
  if (missing.length) addList(8, 'unlabeled', missing);
  const dup = [...count].filter(([, n]) => n > 1).map(([i]) => i as number);
  if (dup.length) addList(8, 'repeated', dup);
  const unknown = labels.map((l) => l.action as number).filter((i) => !acts.has(i));
  if (unknown.length) addList(8, 'unknown', unknown);
  const C = new Map((L.constraints ?? []).filter((c) => c.id).map((c) => [c.id as string, c]));
  for (const cid of C.keys())
    if (G.has(cid)) add(0, 'shared-id', cid, msg('ops.checkLabels.16'), { goals: [cid] });
  for (const l of labels) {
    if (l.goal != null && !G.has(l.goal as string) && !C.has(l.goal as string))
      add(
        8,
        'unknown-goal',
        `action ${text(l.action)}`,
        msg('ops.checkLabels.15', { goal: text(l.goal) }),
        {
          actions: [l.action as number],
        },
      );
    if (!norm(l.why)) add(9, 'missing-why', `action ${text(l.action)}`, msg('ops.checkLabels.14'));
  }
  const quotes = (owner: string, ev: unknown, gid: string) => {
    for (const e of Array.isArray(ev) ? ev.filter(isRow) : []) {
      if ('material' in e) continue;
      const a = acts.get(e.action as number);
      if (!a)
        add(6, 'quote-unknown-action', owner, msg('ops.quotes.2', { action: text(e.action) }), {
          goals: [gid],
        });
      else if (e.quote && !norm(a.description).includes(norm(e.quote)))
        add(
          6,
          'quote-mismatch',
          owner,
          msg('ops.quotes.1', { action: text(e.action), p: text(e.quote).slice(0, 60) }),
        );
    }
  };
  for (const g of [...goals, ...C.values()]) {
    const id = text(g.id);
    const ev = Array.isArray(g.evidence) ? g.evidence : [];
    if (!ev.length) add(6, 'missing-evidence', id, msg('ops.checkLabels.13'));
    quotes(id, ev, id);
    (Array.isArray(g.requires) ? g.requires : []).forEach((r: unknown, k: number) => {
      const row = isRow(r) ? r : { text: r };
      if (!norm(row.text)) add(0, 'empty-requirement', id, msg('ops.checkLabels.12', { p: k + 1 }));
      if (!Array.isArray(row.evidence) || !row.evidence.length)
        add(6, 'requirement-missing-evidence', id, msg('ops.checkLabels.11', { p: k + 1 }));
      quotes(`${id} requires ${k + 1}`, row.evidence, id);
    });
    if (g.side && g.parent != null) add(5, 'non-root-side', id, msg('ops.checkLabels.10'));
    if (g.status != null && g.status !== 'failed')
      add(0, 'invalid-status', id, msg('ops.checkLabels.9', { status: text(g.status) }));
  }
  const under = new Map<string, number>();
  for (const l of labels) {
    if (typeof l.goal !== 'string' || !G.has(l.goal)) continue;
    for (const x of [l.goal, ...(ancestors(l.goal) ?? [])]) under.set(x, (under.get(x) ?? 0) + 1);
  }
  for (const g of goals) {
    const n = under.get(g.id as string) ?? 0;
    if (!n && !g.unrealized)
      add(7, 'no-actions', text(g.id), msg('ops.checkLabels.8'), {
        goals: [text(g.id)],
      });
    if (n && g.unrealized)
      add(7, 'unrealized-with-actions', text(g.id), msg('ops.checkLabels.7', { n }));
  }
  for (const o of L.order ?? []) {
    const a = o.before as string,
      b = o.after as string;
    const pair = { goals: [text(a), text(b)] };
    if (!G.has(a) || !G.has(b)) {
      add(3, 'order-unknown-goal', `${text(a)}->${text(b)}`, msg('ops.checkLabels.6'), pair);
      continue;
    }
    if ((ancestors(b) ?? []).includes(a) || (ancestors(a) ?? []).includes(b))
      add(3, 'order-ancestry', `${a}->${b}`, msg('ops.checkLabels.5'), pair);
    else if ((G.get(a)!.parent ?? null) !== (G.get(b)!.parent ?? null))
      add(
        4,
        'order-different-parent',
        `${a}->${b}`,
        msg('ops.checkLabels.4', {
          pa: text(G.get(a)!.parent ?? 'null'),
          pb: text(G.get(b)!.parent ?? 'null'),
        }),
        pair,
      );
    else if (ids.indexOf(a) > ids.indexOf(b))
      add(4, 'order-inverted', `${a}->${b}`, msg('ops.checkLabels.3'));
  }
  for (const [cid, c] of C) {
    const cp = c.parent;
    if (cp != null) {
      if (!G.has(cp as string))
        add(0, 'constraint-missing-parent', cid, msg('ops.checkLabels.2', { cp: text(cp) }), {
          goals: [cid],
        });
      else if (G.get(cp as string)!.parent != null)
        add(0, 'constraint-non-root-parent', cid, msg('ops.checkLabels.1', { cp: text(cp) }));
    }
  }
  const roots = new Set(goals.filter((g) => g.parent == null).map((g) => g.id));
  const onRoot = labels
    .filter((l) => roots.has(l.goal) && acts.get(l.action as number)?.kind !== 'user')
    .map((l) => l.action as number)
    .sort((a, b) => a - b);
  if (onRoot.length) addList(8, 'onRoot', onRoot);
  return issues;
}

const BATCH_HARD_CODES: ReadonlySet<LabelIssueCode> = new Set([
  'duplicate-id',
  'missing-parent',
  'unlabeled',
  'unknown',
  'shared-id',
  'unknown-goal',
  'quote-unknown-action',
  'no-actions',
  'order-ancestry',
  'order-different-parent',
]);

export const REORG_HARD_CODES: ReadonlySet<LabelIssueCode> = new Set([
  ...BATCH_HARD_CODES,
  'cycle',
  'order-unknown-goal',
  'constraint-missing-parent',
  'on-root',
]);

/** Hard issues break the next batch and go back to the labeler; soft ones are only recorded. */
export function validateLabels(
  actions: readonly Action[],
  L: WorkingLabels,
  state: WorkingState,
  changes: readonly Row[],
  last: boolean,
  previousIds: ReadonlySet<string>,
  language: MessageLanguage = 'en',
): { hard: string[]; soft: string[] } {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const hard: string[] = [],
    soft: string[] = [];
  const ids = new Set([...L.goals, ...(L.constraints ?? [])].map((g) => g.id as string));
  const found = checkLabels(actions, L, language);
  const cyc = found.filter((x) => x.code === 'cycle').map((x) => x.target);
  if (cyc.length) hard.push(msg('ops.validateLabels.7', { p: cyc.sort().join(' ') }));
  for (const x of found) {
    if (x.code === 'cycle') continue;
    (x.code && BATCH_HARD_CODES.has(x.code) ? hard : soft).push(
      msg('ops.validateLabels.5', { req: x.req, target: x.target, problem: x.problem }),
    );
  }
  for (const gid of [...ids].sort())
    if (!(gid in state)) soft.push(msg('ops.validateLabels.4', { gid }));
  for (const [gid, st] of Object.entries(state))
    if (ids.has(gid) && !text(st.progress).trim()) soft.push(msg('ops.validateLabels.3', { gid }));
  const mentioned = new Set(changes.flatMap((c) => (Array.isArray(c.targets) ? c.targets : [])));
  for (const gid of [...previousIds].sort())
    if (!ids.has(gid) && !mentioned.has(gid)) soft.push(msg('ops.validateLabels.2', { gid }));
  if (last) {
    const pend = L.labels.filter((l) => l.pending).map((l) => l.action);
    if (pend.length) soft.push(msg('ops.validateLabels.1', { pend: JSON.stringify(pend) }));
  }
  return { hard, soft };
}

export interface LabelsDiff {
  added: string[];
  removed: string[];
  reparented: string[];
  renamed: string[];
  relabeled: number[];
  pending: number[];
}
export function labelsDiff(prev: WorkingLabels, cur: WorkingLabels, prevEnd: number): LabelsDiff {
  const pg = new Map(prev.goals.map((g) => [g.id as string, g]));
  const cg = new Map(cur.goals.map((g) => [g.id as string, g]));
  const pl = new Map(prev.labels.map((l) => [l.action as number, l.goal]));
  const cl = new Map(cur.labels.map((l) => [l.action as number, l.goal]));
  const both = [...pg.keys()].filter((g) => cg.has(g)).sort();
  return {
    added: [...cg.keys()].filter((g) => !pg.has(g)).sort(),
    removed: [...pg.keys()].filter((g) => !cg.has(g)).sort(),
    reparented: both.filter((g) => (pg.get(g)!.parent ?? null) !== (cg.get(g)!.parent ?? null)),
    renamed: both.filter((g) => pg.get(g)!.name !== cg.get(g)!.name),
    relabeled: [...pl]
      .filter(([i, goal]) => i <= prevEnd && cl.get(i) !== goal)
      .map(([i]) => i)
      .sort((a, b) => a - b),
    pending: cur.labels
      .filter((l) => l.pending)
      .map((l) => l.action as number)
      .sort((a, b) => a - b),
  };
}

// ---------- publication as a GoalSnapshot ----------

export interface SnapshotScope {
  readonly runId: string;
  readonly sessionId: string;
  readonly revision: number;
  /** The run has ended: goal statuses are no longer active. */
  readonly last: boolean;
  /** Source location of each action, keyed by action ID. */
  readonly sources: Readonly<Record<string, SourceRef>>;
}

/**
 * Derive the published snapshot. Fields the working format leaves implicit get defined defaults:
 * claim bases, missing claim evidence (the node's own evidence) and unlabeled user messages
 * (null attribution). Unmatched quotes and unresolvable references are dropped with a warning.
 */
export function labelsToSnapshot(
  L: WorkingLabels,
  actions: readonly Action[],
  scope: SnapshotScope,
  language: MessageLanguage = 'en',
): { snapshot: GoalSnapshot; warnings: string[] } {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const warnings: string[] = [];
  const qualify = (id: string) => scope.sessionId + '/' + id;
  const goalIds = new Set(L.goals.map((g) => g.id as string));
  const consIds = new Set((L.constraints ?? []).map((c) => c.id as string));
  const action = (n: unknown) => (typeof n === 'number' ? actions[n - 1] : undefined);
  const source = (a: Action): SourceRef =>
    scope.sources[a.id] ?? { uri: 'artifact:trace.actions', locator: 'action:' + a.id };
  const evidence = (ev: unknown, owner: string): Evidence[] =>
    (Array.isArray(ev) ? ev : []).flatMap((e: unknown): Evidence[] => {
      if (!isRow(e)) return [];
      const quote = typeof e.quote === 'string' && e.quote.trim() ? e.quote : undefined;
      if (e.material) {
        return [
          {
            source: {
              uri: 'material:' + encodeURIComponent(text(e.material)),
              locator: 'document',
            },
            ...(quote ? { quote } : {}),
          },
        ];
      }
      const a = action(e.action);
      if (!a) {
        warnings.push(msg('ops.evidence.2', { owner, action: text(e.action) }));
        return [];
      }
      const matched = quote && norm(a.description).includes(norm(quote));
      if (quote && !matched)
        warnings.push(msg('ops.evidence.1', { owner, action: text(e.action) }));
      return [{ source: source(a), eventId: a.eventIds[0]!, ...(matched ? { quote } : {}) }];
    });
  const claim = (body: unknown, basis: Claim['basis'], ev: Evidence[]): Claim => ({
    text: oneLine(body),
    basis,
    evidence: ev,
  });
  const direct = new Map<string, number[]>();
  for (const l of L.labels)
    if (typeof l.goal === 'string')
      direct.set(l.goal, [...(direct.get(l.goal) ?? []), l.action as number]);
  const nodeEvidence = (n: Row): Evidence[] => {
    const own = evidence(n.evidence, text(n.id));
    if (own.length) return own;
    const first = direct.get(n.id as string)?.[0];
    return first ? evidence([{ action: first }], text(n.id)) : [];
  };
  const goals = L.goals.map((g) => {
    const id = g.id as string;
    const ev = nodeEvidence(g);
    const parent = typeof g.parent === 'string' && goalIds.has(g.parent) ? g.parent : null;
    const side = !!g.side && parent === null;
    if (g.side && !side) warnings.push(msg('ops.goals.1', { id }));
    const requires = (Array.isArray(g.requires) ? g.requires : []).map((r: unknown) => {
      const row = isRow(r) ? r : { text: r };
      const own = evidence(row.evidence, id + ' requires');
      return claim(row.text, 'observed', own.length ? own : ev);
    });
    const incidents = (Array.isArray(g.incidents) ? g.incidents : []).flatMap((x: unknown) => {
      const row = isRow(x) ? x : { text: x };
      const a =
        action(row.action) ??
        action((Array.isArray(row.evidence) ? row.evidence[0] : undefined)?.action);
      if (!a) {
        warnings.push(msg('ops.incidents.1', { id, text: oneLine(row.text) }));
        return [];
      }
      const own = evidence(row.evidence ?? [{ action: actions.indexOf(a) + 1 }], id + ' incidents');
      return [{ description: claim(row.text, 'observed', own), actionId: a.id }];
    });
    const skipped = (Array.isArray(g.skipped) ? g.skipped : []).map((s: unknown) =>
      claim(isRow(s) ? s.text : s, 'inferred', ev),
    );
    const status =
      g.status === 'failed'
        ? 'failed'
        : g.unrealized
          ? 'not-attempted'
          : scope.last
            ? 'unknown'
            : 'active';
    return {
      id: qualify(id),
      parentId: parent === null ? null : qualify(parent),
      kind: 'goal' as const,
      track: side ? ('side' as const) : ('main' as const),
      title: oneLine(g.name),
      status: status as GoalSnapshot['goals'][number]['status'],
      evidence: ev,
      versions: [],
      requirements: requires,
      incidents,
      skippedSteps: skipped,
      ...(oneLine(g.summary) ? { outcome: claim(g.summary, 'inferred', ev) } : {}),
    };
  });
  const constraints = (L.constraints ?? []).map((c) => {
    const id = c.id as string;
    const ev = nodeEvidence(c);
    return {
      id: qualify(id),
      goalId: typeof c.parent === 'string' && goalIds.has(c.parent) ? qualify(c.parent) : null,
      description: oneLine(c.name),
      evidence: ev,
      status: 'unknown' as const,
      ...(oneLine(c.summary) ? { outcome: claim(c.summary, 'inferred', ev) } : {}),
    };
  });
  const byAction = new Map(L.labels.map((l) => [l.action as number, l]));
  const assignments = actions.flatMap((a, i) => {
    const l = byAction.get(i + 1);
    const self = evidence([{ action: i + 1 }], 'action ' + (i + 1));
    if (!l)
      return a.kind === 'user'
        ? [
            {
              actionId: a.id,
              target: null,
              rationale: claim(msg('ops.rationale.2'), 'inferred', self),
            },
          ]
        : [];
    const goal = typeof l.goal === 'string' ? l.goal : null;
    const target =
      goal && goalIds.has(goal)
        ? { kind: 'goal' as const, id: qualify(goal) }
        : goal && consIds.has(goal)
          ? { kind: 'constraint' as const, id: qualify(goal) }
          : null;
    return [{ actionId: a.id, target, rationale: claim(l.why, 'inferred', self) }];
  });
  const relations = L.order.flatMap((o) => {
    const a = o.before as string,
      b = o.after as string;
    if (!goalIds.has(a) || !goalIds.has(b)) return [];
    const after = goals.find((g) => g.id === qualify(b))!;
    return [
      {
        kind: 'precedes' as const,
        from: qualify(a),
        to: qualify(b),
        rationale: claim(oneLine(o.why) || msg('ops.rationale.1'), 'inferred', after.evidence),
      },
    ];
  });
  const uncertainties = L.uncertain.flatMap((u, j) => {
    const subjects: SubjectRef[] = [];
    for (const s of Array.isArray(u.about) ? u.about : []) {
      const m = /^(?:action|动作)\s*(\d+)$/iu.exec(text(s).trim());
      const a = m ? action(Number(m[1])) : typeof s === 'number' ? action(s) : undefined;
      if (a) subjects.push({ kind: 'action', id: a.id });
      else if (goalIds.has(text(s))) subjects.push({ kind: 'goal', id: qualify(text(s)) });
      else if (consIds.has(text(s))) subjects.push({ kind: 'constraint', id: qualify(text(s)) });
    }
    const ev = subjects.flatMap((s) =>
      s.kind === 'action'
        ? evidence([{ action: actions.findIndex((a) => a.id === s.id) + 1 }], 'u' + (j + 1))
        : ((s.kind === 'goal' ? goals : constraints).find((n) => n.id === s.id)?.evidence ?? []),
    );
    if (!subjects.length || !ev.length || !oneLine(u.chosen) || !oneLine(u.alternative)) {
      warnings.push(msg('ops.uncertainties.1', { p: j + 1 }));
      return [];
    }
    return [
      {
        subjects,
        chosen: oneLine(u.chosen),
        alternative: oneLine(u.alternative),
        rationale: claim(oneLine(u.why) || oneLine(u.chosen), 'inferred', ev.slice(0, 3)),
      },
    ];
  });
  return {
    snapshot: {
      schemaVersion: '0.1',
      runId: scope.runId,
      sessionId: scope.sessionId,
      revision: scope.revision,
      goals,
      constraints,
      assignments,
      relations,
      uncertainties,
    },
    warnings,
  };
}
