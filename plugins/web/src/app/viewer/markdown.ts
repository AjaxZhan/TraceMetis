import { h, type Child } from '../dom.js';

/**
 * Renders Markdown in detail cards, messages and trace events: headings, paragraphs, nested
 * lists, task lists, tables, quotes, rules, fenced code, links and emphasis. Everything becomes
 * DOM nodes; raw HTML is shown as text.
 */
export function markdown(text: string): HTMLElement {
  return h('div', { class: 'md' }, blocks(text.replace(/\r\n?/gu, '\n').split('\n')));
}

/**
 * Renders inline Markdown (`code`, **bold**, *italic*, ~~strike~~, [label](target)) for compact
 * single-line or line-clamped previews without block wrappers.
 */
export function inlineMarkdown(text: string): Child[] {
  return inline(text.replace(/^\s*#{1,6}\s+/u, ''), false);
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/u;
const TASK = /^\[([ xX])\]\s+(.*)$/su;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/u;
const HEADING = /^\s*(?:(#{1,6})\s+(.*?)\s*#*|\*\*([^*]+)\*\*[:：]?)\s*$/u;
const FENCE = /^\s*(`{3,}|~{3,})(?:\s*([^\s`~]+))?.*$/u;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/u;
const indent = (line: string) => /^\s*/u.exec(line)![0].replace(/\t/gu, '    ').length;
const isTable = (lines: readonly string[], i: number) =>
  lines[i]!.includes('|') &&
  i + 1 < lines.length &&
  DIVIDER.test(lines[i + 1]!) &&
  lines[i + 1]!.includes('-');
const starts = (lines: readonly string[], i: number) => {
  const line = lines[i]!;
  return (
    !line.trim() ||
    HEADING.test(line) ||
    RULE.test(line) ||
    FENCE.test(line) ||
    LIST.test(line) ||
    /^\s*>/u.test(line) ||
    isTable(lines, i)
  );
};

function cells(row: string): string[] {
  const body = row.trim().replace(/^\|/u, '').replace(/\|$/u, '');
  return body.split(/(?<!\\)\|/u).map((c) => c.trim().replace(/\\\|/gu, '|'));
}

function blocks(lines: readonly string[]): Child[] {
  const out: Child[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1]!;
      const ch = mark[0]!;
      const lang = fence[2];
      const isClose = (s: string) => {
        const t = s.trim();
        return t.length >= mark.length && [...t].every((c) => c === ch);
      };
      const body: string[] = [];
      for (i++; i < lines.length && !isClose(lines[i]!); i++) body.push(lines[i]!);
      i++;
      out.push(h('pre', lang ? { 'data-lang': lang } : null, h('code', null, body.join('\n'))));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 3;
      const content = inline(heading[2] ?? heading[3]!);
      out.push(
        level <= 2
          ? h('h3', { class: 'md-h' }, content)
          : level === 3
            ? h('h4', null, content)
            : h('h5', { class: 'md-sub' }, content),
      );
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push(h('hr'));
      i++;
      continue;
    }
    if (/^\s*>/u.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/u.test(lines[i]!); i++)
        body.push(lines[i]!.replace(/^\s*>\s?/u, ''));
      out.push(h('blockquote', null, blocks(body)));
      continue;
    }
    if (isTable(lines, i)) {
      const columns = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes('|') && lines[i]!.trim(); i++)
        rows.push(cells(lines[i]!));
      out.push(
        h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            null,
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                columns.map((c) => h('th', null, inline(c))),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((r) =>
                h(
                  'tr',
                  null,
                  columns.map((_, k) => h('td', null, inline(r[k] ?? ''))),
                ),
              ),
            ),
          ),
        ),
      );
      continue;
    }
    if (LIST.test(line)) {
      i = list(lines, i, out);
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && (para.length === 0 || !starts(lines, i)); i++)
      para.push(lines[i]!.trim());
    out.push(h('p', null, inline(para.join('\n'))));
  }
  return out;
}

/** A list starting at `start`; items more indented than its marker nest inside the item. */
function list(lines: readonly string[], start: number, out: Child[]): number {
  const first = LIST.exec(lines[start]!)!;
  const base = indent(lines[start]!);
  const ordered = /\d/u.test(first[2]!);
  const startNum = ordered ? Number.parseInt(first[2]!, 10) : 1;
  const items: string[][] = [];
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    const m = LIST.exec(line);
    if (m && indent(line) === base) {
      items.push([m[3]!]);
      continue;
    }
    if (!line.trim()) {
      // A blank line ends the list unless more of it follows.
      const next = lines.slice(i + 1).find((l) => l.trim());
      if (next === undefined || indent(next) < base || (indent(next) === base && !LIST.test(next)))
        break;
      items.at(-1)!.push('');
      continue;
    }
    if (indent(line) > base) items.at(-1)!.push(line);
    else if (!starts(lines, i)) items.at(-1)![0] += '\n' + line.trim();
    else break;
  }
  out.push(
    h(
      ordered ? 'ol' : 'ul',
      ordered && startNum > 1 ? { start: String(startNum) } : null,
      items.map(([lead, ...rest]) => {
        const inner = rest.filter((l) => l.trim());
        const shift = inner.length ? Math.min(...inner.map(indent)) : 0;
        const task = !ordered ? TASK.exec(lead!) : null;
        const done = task ? task[1]!.toLowerCase() === 'x' : false;
        return h(
          'li',
          task ? { class: `md-task-item${done ? ' done' : ''}` } : null,
          task && h('span', { class: 'md-task', 'aria-hidden': 'true' }, done ? '☑' : '☐'),
          inline(task ? task[2]! : lead!),
          rest.length ? blocks(rest.map((l) => l.slice(Math.min(shift, indent(l))))) : null,
        );
      }),
    ),
  );
  return i;
}

const INLINE =
  /``(.+?)``|`([^`\n]+)`|\*\*(.+?)\*\*|(?<![\p{L}\p{N}_])__(?!\s)(.+?)(?<!\s)__(?![\p{L}\p{N}_])|~~(.+?)~~|(?<![\p{L}\p{N}_*/])\*(?![\s*/])(.+?)(?<![\s*/])\*(?![\p{L}\p{N}_*/])|<br\s*\/?>|\n|\[([^\]]+)\]\(([^)\s]+)\)/gu;

function inline(text: string, allowBreaks = true): Child[] {
  const out: Child[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined || m[2] !== undefined) out.push(h('code', null, m[1] ?? m[2]!));
    else if (m[3] !== undefined || m[4] !== undefined)
      out.push(h('strong', null, inline(m[3] ?? m[4]!, allowBreaks)));
    else if (m[5] !== undefined) out.push(h('del', null, inline(m[5], allowBreaks)));
    else if (m[6] !== undefined) out.push(h('em', null, inline(m[6], allowBreaks)));
    else if (m[7] !== undefined && m[8] !== undefined) {
      const target = m[8];
      const children = inline(m[7], allowBreaks);
      out.push(
        /^https?:\/\//iu.test(target)
          ? h(
              'a',
              {
                class: 'md-link',
                href: target,
                target: '_blank',
                rel: 'noopener noreferrer',
                title: target,
              },
              children,
            )
          : h('span', { class: 'md-link', title: target }, children),
      );
    } else {
      out.push(allowBreaks ? h('br') : ' ');
    }
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
