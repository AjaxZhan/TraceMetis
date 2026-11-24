import type { Action } from '@tracemetis/contracts';
import { actionWrites, splitLines, type GoalTree } from './goal-ops.js';
import { t, type MessageKey, type MessageLanguage } from './locales.gen.js';

/**
 * Document facts of one action, supplied by the host that understands the log format: files
 * written and read, and a one-line outline of each document it wrote or read.
 */
export interface ActionFacts {
  readonly writes: readonly string[];
  readonly reads: readonly string[];
  readonly outlines: readonly string[];
}

/** A document's content as of one action, rebuilt from the log alone (never read from disk). */
export interface DocumentSnapshot {
  /** One-based action number. */
  readonly action: number;
  readonly op: 'write' | 'edit' | 'read' | 'read_multi' | 'agent_report';
  readonly path: string;
  readonly paths: readonly string[];
  readonly outline: string;
  readonly content: string;
}

/** What the labeler, the brief and consolidation know about one action. */
export interface ActionRow {
  readonly n: number;
  readonly kind: Action['kind'];
  /** Tool name for tool actions, '' otherwise. */
  readonly tool: string;
  readonly description: string;
  readonly clock: string;
  /** Seconds since the first action; 0 when a time is missing. */
  readonly t: number;
  readonly failed: boolean;
  readonly writes: readonly string[];
  readonly reads: readonly string[];
  readonly outlines: readonly string[];
}

/** Waiting, clock and quota probes: an error-free one counts a quarter action when batching. */
export const QUIET_TOOLS: ReadonlySet<string> = new Set([
  'WaitAgent',
  'Wait',
  'Clock',
  'Quota',
  'ListAgents',
  'wait_agent',
  'wait',
  'sleep',
  'list_agents',
  'write_stdin',
  'clock__curr_time',
  'mcp__codex_app__get_usage_limits',
]);
/** Tools that start a child agent. */
export const SPAWN_TOOLS: ReadonlySet<string> = new Set([
  'SpawnAgent',
  'Task',
  'Agent',
  'spawn_agent',
]);
const CODEX_QUIET = new Set([
  'clock__curr_time',
  'mcp__codex_app__get_usage_limits',
  'write_stdin',
]);

export function toolOf(a: Pick<Action, 'kind' | 'description'>): string {
  if (a.kind !== 'tool') return '';
  return /^(.+?)(?: ×\d+)?(?:: |$| \[\d+ failed\]$)/u.exec(a.description)?.[1] ?? '';
}

/** An error-free waiting or probing action. A Codex exec cell is quiet when it calls only probes. */
export function quietAction(a: Pick<Action, 'kind' | 'description'>): boolean {
  if (a.kind !== 'tool' || /\[\d+ failed\]$/u.test(a.description)) return false;
  const tool = toolOf(a);
  if (QUIET_TOOLS.has(tool)) return true;
  if (tool !== 'exec') return false;
  return [...a.description.matchAll(/tools\.(\w+)\(/gu)].every((m) => CODEX_QUIET.has(m[1]!));
}

export function actionRows(
  actions: readonly Action[],
  facts: readonly (ActionFacts | undefined)[] = [],
): ActionRow[] {
  const start = Date.parse(actions[0]?.startedAt ?? '');
  return actions.map((a, i) => {
    const at = Date.parse(a.startedAt ?? '');
    const f = facts[i];
    return {
      n: i + 1,
      kind: a.kind,
      tool: toolOf(a),
      description: a.description,
      clock: (a.startedAt && /T(\d\d:\d\d:\d\d)/u.exec(a.startedAt)?.[1]) || '',
      t: Number.isFinite(at) && Number.isFinite(start) ? (at - start) / 1000 : 0,
      failed: /\[\d+ failed\]$/u.test(a.description),
      writes: f?.writes ?? actionWrites(a.description),
      reads: f?.reads ?? [],
      outlines: f?.outlines ?? [],
    };
  });
}

// ---------- document structure (artifacts.py) ----------

export const DOC_EXTS: ReadonlySet<string> = new Set([
  '.md',
  '.markdown',
  '.rst',
  '.txt',
  '.sql',
  '.prisma',
  '.proto',
  '.graphql',
  '.gql',
  '.yaml',
  '.yml',
  '.toml',
]);
const CODE_EXTS = new Set([
  '.py',
  '.js',
  '.ts',
  '.tsx',
  '.go',
  '.rs',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.java',
  '.sh',
]);
const W = String.raw`[\p{L}\p{N}_]`;
const HEADING = /^#{1,3}\s+\S/gmu;
const LIST = /^[ \t]*(?:[-*•]|\d+[.)])\s+\S/gmu;
const TABLE = /^\|.+\|\s*$/gmu;
const SCHEMA_SRC = String.raw`^\s*(?:CREATE\s+TABLE|ALTER\s+TABLE|model\s+${W}+|message\s+${W}+|interface\s+${W}+|type\s+${W}+)`;
const SCHEMA = new RegExp(SCHEMA_SRC, 'gimu');
const SCHEMA_AT = new RegExp(SCHEMA_SRC, 'iu');
const count = (re: RegExp, s: string) => s.match(re)?.length ?? 0;
const chars = (s: string) => Array.from(s).length;
const head = (s: string, n: number) => Array.from(s).slice(0, n).join('');
const words = (s: string) => s.split(/\s+/u).filter(Boolean).join(' ');

/** os.path.splitext(path)[1].lower() */
export function extname(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const body = base.replace(/^\.+/u, '');
  const i = body.lastIndexOf('.');
  return i > 0 ? body.slice(i).toLowerCase() : '';
}

/** os.path.dirname(path) */
export function dirname(path: string): string {
  const prefix = path.slice(0, path.lastIndexOf('/') + 1);
  return prefix && !/^\/+$/u.test(prefix) ? prefix.replace(/\/+$/u, '') : prefix;
}

/** A structured, governing-looking message: long, or a list or bold sections. */
export function isMilestoneSay(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (chars(t) >= 130) return true;
  return count(LIST, t) >= 2 || (t.includes('**') && chars(t) >= 80);
}

/** How structured and governing a file's content is, independent of its subject. */
export function docStructureScore(path: string, content: string): number {
  const ext = extname(path);
  if (path.startsWith('/tmp/')) return -4;
  let score = DOC_EXTS.has(ext) ? 3.5 : ext === '.json' ? 0.5 : CODE_EXTS.has(ext) ? -2.5 : -1;
  const heads = count(HEADING, content),
    lists = count(LIST, content),
    tables = count(TABLE, content),
    schemas = count(SCHEMA, content);
  if (heads) score += Math.min(heads, 8) * 0.7;
  if (lists >= 3) score += Math.min(lists, 10) * 0.25;
  if (tables >= 2) score += 1.5;
  if (schemas) score += Math.min(schemas, 6) * 0.8;
  if (chars(content) < 80) score -= 2;
  return score;
}

// ---------- brief.py ----------

/** Headings and the first two definitions or table rows under each, outside code fences. */
export function extractDocDigest(content: string, maxChars = 380): string {
  if (!content) return '';
  const lines: string[] = [];
  let fence = false;
  for (const r of splitLines(content)) {
    if (r.trim().startsWith('```')) {
      fence = !fence;
      continue;
    }
    if (!fence) lines.push(r);
  }
  const picked: string[] = [];
  let used = 0,
    bullets = 0;
  for (const raw of lines) {
    const st = raw.trim();
    const ln = words(st);
    if (!ln || ln.startsWith('<!--') || ln.toLowerCase().includes('incremental update')) continue;
    const isHead = /^#{1,3}\s+\S/u.test(st);
    const isBullet = /^(?:[-*•]|\d+[.)])\s+\S/u.test(st);
    const isTable = st.startsWith('|') && st.endsWith('|') && !st.includes('---');
    let take = false;
    if (isHead) {
      bullets = 0;
      take = true;
    } else if ((isBullet || isTable || SCHEMA_AT.test(st)) && bullets < 2) {
      bullets++;
      take = true;
    }
    if (!take) continue;
    const clip = head(ln, 95);
    if (picked.includes(clip)) continue;
    picked.push(clip);
    used += chars(clip) + 3;
    if (used >= maxChars) break;
  }
  if (!picked.length) return head(words(content), maxChars);
  return head(picked.join(' / '), maxChars);
}

/** A structured excerpt for reading inline: headings, tables, schemas and each section's first lines. */
export function extractDocExcerpt(
  content: string,
  maxChars = 1900,
  language: MessageLanguage = 'zh',
): string {
  if (!content) return '';
  const text = content.trim();
  if (chars(text) <= maxChars) return text;
  const out: string[] = [];
  let total = 0,
    lines = 0,
    omitted = false;
  for (const raw of splitLines(text)) {
    const s = raw.trimEnd(),
      st = s.trim();
    if (!st) {
      if (out.length && out.at(-1) !== '') {
        out.push('');
        total++;
      }
      continue;
    }
    const limit = (cap: number) => {
      if (lines > cap) {
        if (!omitted) out.push('  …');
        omitted = true;
        return true;
      }
      lines++;
      return false;
    };
    let add: string;
    if (/^#{1,4}\s+\S/u.test(st)) {
      lines = 0;
      omitted = false;
      add = head(s, 140);
    } else if ((st.startsWith('|') && st.endsWith('|')) || SCHEMA_AT.test(st)) {
      if (limit(14)) continue;
      add = head(s, 160);
    } else if (/^(?:[-*•]|\d+[.)])\s+\S/u.test(st)) {
      if (limit(8)) continue;
      add = head(s, 150);
    } else {
      if (limit(4)) continue;
      add = head(s, 160);
    }
    if (total + chars(add) + 1 > maxChars) {
      out.push(t('brief.extractDocExcerpt.1', {}, language));
      break;
    }
    out.push(add);
    total += chars(add) + 1;
  }
  return out.join('\n').trim();
}

interface Scored {
  readonly score: number;
  readonly path: string;
  readonly snapshot: DocumentSnapshot;
  readonly touched: readonly number[];
}

/** Documents up to `upto` scored by structure and by how actions in [lo, hi] used them. */
function scoreDocuments(
  rows: readonly ActionRow[],
  documents: readonly DocumentSnapshot[],
  lo: number,
  hi: number,
  upto: number,
): Scored[] {
  const acts = rows.filter((a) => a.n <= upto);
  const byN = new Map(acts.map((a) => [a.n, a]));
  const recs = documents.filter((r) => r.action <= upto);
  if (!recs.length) return [];
  const segWrites = new Set<string>(),
    burstBefore = new Set<string>();
  for (const a of acts) {
    if (lo <= a.n && a.n <= hi) for (const w of a.writes) segWrites.add(w);
    if (Math.max(1, lo - 12) <= a.n && a.n <= hi) {
      let fanout = false;
      for (let j = a.n + 1; j <= Math.min(upto, a.n + 6); j++) {
        const b = byN.get(j);
        if (b && (SPAWN_TOOLS.has(b.tool) || b.writes.length >= 2)) fanout = true;
      }
      if (fanout) for (const p of [...a.writes, ...a.reads]) burstBefore.add(p);
    }
  }
  const touches = new Map<string, number[]>();
  const snapHi = new Map<string, DocumentSnapshot>(),
    snapAll = new Map<string, DocumentSnapshot>();
  const multi: DocumentSnapshot[] = [];
  const newer = (prev: DocumentSnapshot | undefined, r: DocumentSnapshot) =>
    !prev ||
    ['write', 'edit', 'agent_report'].includes(r.op) ||
    chars(r.content) >= chars(prev.content) * 0.8;
  for (const r of recs) {
    for (const p of r.paths.length ? r.paths : [r.path])
      if (p) touches.set(p, [...(touches.get(p) ?? []), r.action]);
    if (r.op === 'read_multi') {
      if (Math.max(1, lo - 10) <= r.action && r.action <= hi) multi.push(r);
      continue;
    }
    if (!r.path || !r.content) continue;
    if (r.action <= hi && newer(snapHi.get(r.path), r)) snapHi.set(r.path, r);
    if (newer(snapAll.get(r.path), r)) snapAll.set(r.path, r);
  }
  const candidates = new Map<string, DocumentSnapshot>();
  for (const p of touches.keys()) {
    const rec = snapHi.get(p) ?? snapAll.get(p);
    if (rec) candidates.set(p, rec);
  }
  for (const mr of multi) {
    const docs = mr.paths.filter((p) => DOC_EXTS.has(extname(p)) && !candidates.has(p));
    if (docs.length) {
      const key = docs.slice(0, 3).join('+');
      candidates.set(key, { ...mr, path: key });
    }
  }
  const scored: Scored[] = [];
  for (const [p, rec] of candidates) {
    const base = rec.paths.length ? rec.paths : [p];
    const sDoc = docStructureScore(base[0]!, rec.content);
    if (sDoc <= -1.5) continue;
    const all = [...new Set(base.flatMap((bp) => touches.get(bp) ?? []))].sort((a, b) => a - b);
    const inSeg = all.filter((x) => Math.max(1, lo - 12) <= x && x <= hi);
    const beforeSeg = all.filter((x) => x < Math.max(1, lo - 12));
    let sTopo = 0;
    if (inSeg.length) sTopo += 4.5;
    if (beforeSeg.length && inSeg.length) sTopo += 3.5;
    else if (!inSeg.length) {
      if (all.length >= 3) sTopo += 1.5;
      else continue;
    }
    sTopo += Math.min(all.length, 6) * 0.9;
    const dir = dirname(base[0]!);
    let hits = 0;
    for (const w of segWrites)
      if (w !== base[0] && (!dir || w === dir || w.startsWith(dir + '/'))) hits++;
    sTopo += Math.min(hits, 8) * 0.55;
    if (base.some((bp) => burstBefore.has(bp))) sTopo += 2;
    if (p.startsWith('@subagent/')) sTopo -= 1;
    const score = Math.round((sDoc + sTopo) * 100) / 100;
    if (score >= 5.5) scored.push({ score, path: p, snapshot: rec, touched: all });
  }
  return scored.sort(
    (a, b) => b.score - a.score || (b.touched.at(-1) ?? 0) - (a.touched.at(-1) ?? 0),
  );
}

const planItems = (a: ActionRow) => a.description.replace(/^Plan(?: ×\d+)?(?:: ?|$)/u, '');

/**
 * The working brief in each batch.md (at most about 1600 characters, no model call): the
 * labeler's own memo, up to three governing documents and the last structured messages that
 * scrolled out of the context window.
 */
export function renderWorkingBrief(
  tree: GoalTree,
  rows: readonly ActionRow[],
  documents: readonly DocumentSnapshot[],
  curStart: number,
  curEnd: number,
  language: MessageLanguage = tree.language,
): string[] {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const memo = typeof tree.extra.brief === 'string' ? tree.extra.brief.trim() : '';
  const acts = rows.filter((a) => a.n <= curEnd);
  const scored = scoreDocuments(acts, documents, Math.max(1, curStart - 90), curEnd, curEnd);
  const picked: Scored[] = [];
  const dirs = new Set<string>();
  for (const s of scored) {
    if (s.path.startsWith('@subagent/')) continue;
    const dir = dirname(s.path);
    if (picked.length >= 2 && dirs.has(dir)) continue;
    picked.push(s);
    dirs.add(dir);
    if (picked.length >= 3) break;
  }
  const milestones = acts
    .filter(
      (a) =>
        a.kind === 'assistant' &&
        Math.max(1, curStart - 85) <= a.n &&
        a.n < Math.max(1, curStart - 6) &&
        isMilestoneSay(a.description),
    )
    .slice(-2);
  if (!memo && !picked.length && !milestones.length) return [];
  const out = [msg('brief.out.2'), '', msg('brief.out.1'), ''];
  if (memo) out.push(msg('brief.renderWorkingBrief.5'), head(memo, 650), '');
  if (picked.length) {
    out.push(msg('brief.renderWorkingBrief.4'));
    for (const s of picked)
      out.push(
        msg('brief.renderWorkingBrief.3', {
          path: s.path,
          action: s.snapshot.action,
          content: extractDocDigest(s.snapshot.content, 260),
        }),
      );
    out.push('');
  }
  if (milestones.length) {
    out.push(msg('brief.renderWorkingBrief.2'));
    for (const a of milestones)
      out.push(
        msg('brief.renderWorkingBrief.1', {
          n: a.n,
          p: head(words(a.description), 220),
          p2: chars(a.description) > 220 ? '…' : '',
        }),
      );
    out.push('');
  }
  return out;
}

/** Everything a single-call consolidation needs inline: instructions, plans, milestones, documents. */
export function buildConsolidationPack(
  rows: readonly ActionRow[],
  documents: readonly DocumentSnapshot[],
  lo: number,
  hi: number,
  upto: number,
  maxDocs = 5,
  docBudget = 8500,
  language: MessageLanguage = 'zh',
): { text: string; documents: number } {
  const msg = (key: MessageKey, params?: Readonly<Record<string, unknown>>) =>
    t(key, params, language);
  const acts = rows.filter((a) => a.n <= upto);
  const users = acts.filter((a) => a.kind === 'user' && a.n <= hi);
  const plans = acts.filter((a) => a.tool === 'Plan' && a.n <= hi);
  const shownPlans = [
    ...plans.filter((p) => p.n < lo).slice(-1),
    ...plans.filter((p) => p.n >= lo),
  ];
  const milestones = acts.filter(
    (a) =>
      a.kind === 'assistant' &&
      Math.max(1, lo - 6) <= a.n &&
      a.n <= hi &&
      isMilestoneSay(a.description),
  );
  const picked: Scored[] = [];
  for (const s of scoreDocuments(acts, documents, lo, hi, upto)) {
    if (s.path.startsWith('@subagent/') && picked.length >= maxDocs - 1) continue;
    picked.push(s);
    if (picked.length >= maxDocs) break;
  }
  const lines = [
    msg('brief.lines.3', { lo, hi, upto }),
    '',
    msg('brief.lines.2'),
    msg('brief.lines.1'),
    '',
  ];
  if (users.length) {
    lines.push(msg('brief.buildConsolidationPack.8'), '');
    for (const a of users.length <= 8 ? users : [...users.slice(0, 2), ...users.slice(-6)])
      lines.push(
        msg('brief.buildConsolidationPack.9', {
          n: a.n,
          clock: a.clock,
          p: lo <= a.n && a.n <= hi ? msg('brief.buildConsolidationPack.7') : '',
          description: head(a.description, 320),
        }),
      );
    lines.push('');
  }
  if (shownPlans.length) {
    lines.push(msg('brief.buildConsolidationPack.6'), '');
    for (const p of shownPlans.slice(-6))
      lines.push(
        msg('brief.buildConsolidationPack.5', {
          n: p.n,
          clock: p.clock,
          p: head(planItems(p), 400),
        }),
      );
    lines.push('');
  }
  if (milestones.length) {
    lines.push(msg('brief.buildConsolidationPack.4'), '');
    const shown =
      milestones.length <= 16 ? milestones : [...milestones.slice(0, 5), ...milestones.slice(-11)];
    for (const a of shown) {
      const body = words(a.description);
      lines.push(
        msg('brief.buildConsolidationPack.3', {
          n: a.n,
          clock: a.clock,
          body: head(body, 300),
          p: chars(body) > 300 ? '…' : '',
        }),
      );
    }
    lines.push('');
  }
  if (picked.length) {
    lines.push(msg('brief.buildConsolidationPack.2'), '');
    const perDoc = Math.max(1100, Math.floor(docBudget / Math.max(1, picked.length)));
    for (const s of picked) {
      const touched = s.touched.slice(0, 8).join(', ') + (s.touched.length > 8 ? '…' : '');
      lines.push(
        msg('brief.buildConsolidationPack.1', { path: s.path, action: s.snapshot.action, touched }),
        '```text',
        extractDocExcerpt(s.snapshot.content, perDoc, language),
        '```',
        '',
      );
    }
  }
  return { text: lines.join('\n').trimEnd() + '\n', documents: picked.length };
}
