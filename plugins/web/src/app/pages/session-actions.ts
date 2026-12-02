import type { Action, ActionKind } from '@tracemetis/core';
import {
  AGENT_NAMES,
  type ActionDetail,
  type AgentFormat,
  type SessionActions,
  type SessionEntry,
  type SubagentSummary,
} from '../../shared/protocol.js';
import { toolParts } from '../../shared/trace.js';
import { api } from '../api.js';
import { clock, h, modal, relative, replace, stamp, titleWhenClipped, type Child } from '../dom.js';
import { icon, type IconName } from '../icons.js';
import { localized, num, t, tp } from '../i18n.js';
import { eventListView } from '../viewer/detail.js';
import { inlineMarkdown } from '../viewer/markdown.js';
import { hostChip } from './ssh.js';
import { isActive } from './start.js';

const PAGE = 300;

const KINDS: readonly {
  readonly kind: ActionKind;
  readonly label: string;
  readonly icon: IconName;
}[] = localized(() => [
  { kind: 'user', label: t('sessions.actions.kind.user'), icon: 'person' },
  { kind: 'assistant', label: t('sessions.actions.kind.assistant'), icon: 'message-square' },
  { kind: 'tool', label: t('sessions.actions.kind.tool'), icon: 'wrench' },
  { kind: 'agent', label: t('sessions.actions.kind.agent'), icon: 'robot' },
]);
const kindOf = (kind: ActionKind) => KINDS.find((k) => k.kind === kind);

const FAILED = / \[(\d+) failed\]$/u;
const failed = (a: Action) => a.kind === 'tool' && FAILED.test(a.description);

/** The text with every match of the lowercased query marked. */
function marked(text: string, query: string): Child {
  if (!query) return text;
  const lower = text.toLowerCase();
  // Lowercasing can change the length of some letters; their offsets would not line up.
  if (lower.length !== text.length) return text;
  const parts: Child[] = [];
  let at = 0;
  for (let i = lower.indexOf(query); i >= 0; i = lower.indexOf(query, at)) {
    parts.push(text.slice(at, i), h('mark', null, text.slice(i, i + query.length)));
    at = i + query.length;
  }
  parts.push(text.slice(at));
  return parts;
}

/** The text is clamped inside its box, so a bubble's padding never shows a cut line. */
function content(a: Action, query: string): HTMLElement {
  const agent =
    a.agentId !== 'main' &&
    h(
      'span',
      { class: 'chip sa-agent', title: t('sessions.actions.agentTitle', { id: a.agentId }) },
      a.agentId,
    );
  const box = (...children: Child[]) =>
    h('div', { class: 'sa-text' }, h('div', { class: 'sa-clamp' }, ...children));
  if (a.kind !== 'tool')
    return box(agent, query ? marked(a.description, query) : inlineMarkdown(a.description));
  const tool = toolParts(a.description);
  return box(
    agent,
    tool.name &&
      h(
        'span',
        { class: 'sa-tool' },
        marked(tool.name, query),
        tool.calls > 1 &&
          h(
            'span',
            {
              class: 'sa-calls',
              title: tp('sessions.actions.callsOne', 'sessions.actions.callsOther', tool.calls),
            },
            `×${tool.calls}`,
          ),
      ),
    tool.input && h('span', { class: 'sa-input' }, marked(tool.input, query)),
    tool.failed > 0 &&
      h(
        'span',
        { class: 'chip sa-fail' },
        t('sessions.actions.failedCount', { n: num(tool.failed) }),
      ),
  );
}

/** Starts an analysis of the shown session; `done` closes the actions once one starts. */
export interface AnalyzeOption {
  /** The session was analyzed before. */
  readonly again: boolean;
  start(done: () => void): void;
}

/** Opens the session's analysis: the one in progress, or the latest result. */
export interface ViewOption {
  readonly href: string;
  readonly title: string;
  /** The state of the analysis in progress; unset for a finished one. */
  readonly running?: string;
}

interface ActionsModalOptions {
  readonly base: string;
  readonly initial: SessionEntry;
  readonly subagentRole?: string;
  readonly allowReload?: (session: SessionEntry) => boolean;
  readonly analyze?: AnalyzeOption | undefined;
  readonly view?: ViewOption | undefined;
}

/**
 * Shows the actions converted from a session's log, the units an analysis groups into goals,
 * without starting one. An action opens to the events it was made of.
 */
export function showSessionActions(
  entry: SessionEntry,
  options: { analyze?: AnalyzeOption | undefined; view?: ViewOption | undefined } = {},
) {
  openActionsModal({
    base: `/api/sessions/${encodeURIComponent(entry.id)}/actions`,
    initial: entry,
    allowReload: isActive,
    ...options,
  });
}

/** Shows the converted action flow of a delegated subagent's own trajectory log. */
export function showSubagentActions(
  analysisId: string,
  subagent: SubagentSummary,
  format: AgentFormat = 'claude-code',
) {
  const title = subagent.agentType
    ? `[${subagent.agentType}] ${subagent.description}`
    : subagent.description;
  openActionsModal({
    base: `/api/analyses/${encodeURIComponent(analysisId)}/subagents/${encodeURIComponent(subagent.id)}/actions`,
    initial: {
      id: `${analysisId}:${subagent.id}`,
      format,
      path: '',
      title,
      parentSession: analysisId,
      origin: 'import',
      analyses: subagent.analysis ? [subagent.analysis.id] : [],
    },
    ...(subagent.agentType ? { subagentRole: subagent.agentType } : {}),
  });
}

function openActionsModal(options: ActionsModalOptions) {
  const { base } = options;
  let session = options.initial;
  let actions: readonly Action[] = [];
  let loaded = false;
  let limit = PAGE;
  const filter = { q: '', kind: 'all' as 'all' | ActionKind, failed: false };
  /** Opened actions by 1-based index; they stay open across filters and reloads. */
  const open = new Set<number>();
  const details = new Map<number, Promise<ActionDetail>>();

  const meta = h('div', { class: 'sa-meta' });
  const search = h('input', {
    type: 'search',
    placeholder: t('sessions.actions.search'),
    'aria-label': t('sessions.actions.search'),
    spellcheck: 'false',
    oninput: () => {
      filter.q = search.value.trim().toLowerCase();
      limit = PAGE;
      render();
    },
  });
  const kinds = h('div', {
    class: 'seg small',
    role: 'group',
    'aria-label': t('sessions.actions.kindLabel'),
  });
  const failedBox = h('input', {
    type: 'checkbox',
    onchange: () => {
      filter.failed = failedBox.checked;
      limit = PAGE;
      render();
    },
  });
  const failedToggle = h(
    'label',
    { class: 'check', title: t('sessions.actions.failedTitle'), hidden: true },
    failedBox,
    t('sessions.actions.failedOnly'),
  );
  const reload = h(
    'button',
    {
      class: 'button small quiet',
      title: t('sessions.actions.reloadTitle'),
      hidden: true,
      onclick: () => void load(),
    },
    t('sessions.actions.reload'),
  );
  const { analyze } = options;
  const start =
    analyze &&
    h(
      'button',
      {
        class: 'button small primary',
        title: analyze.again
          ? t('sessions.actions.againTitle')
          : t('sessions.actions.analyzeTitle'),
        onclick: () => analyze.start(() => close()),
      },
      icon(analyze.again ? 'debug-restart' : 'play'),
      analyze.again ? t('sessions.actions.reanalyze') : t('sessions.actions.analyze'),
    );
  const { view } = options;
  const viewLink =
    view &&
    h(
      'a',
      {
        class: view.running ? 'button small running' : 'button small soft',
        href: view.href,
        title: view.title,
        onclick: () => close(),
      },
      view.running
        ? [h('span', { class: 'pulse' }), view.running]
        : [icon('search'), t('sessions.actions.view')],
    );
  const list = h(
    'div',
    { class: 'sa-list' },
    h('p', { class: 'muted' }, t('sessions.actions.loading')),
  );
  const { dialog, close } = modal(
    h(
      'div',
      { class: 'sa' },
      meta,
      h(
        'div',
        { class: 'sa-bar' },
        search,
        kinds,
        failedToggle,
        h('span', { class: 'grow' }),
        reload,
        viewLink,
        start,
      ),
      list,
    ),
    {
      title: options.initial.title ?? t('sessions.actions.untitled'),
      wide: true,
      className: 'session-actions',
    },
  );
  const heading = dialog.querySelector<HTMLElement>('.modal-head h2')!;
  titleWhenClipped(heading, heading.textContent ?? '');
  search.focus();

  function pathLine(path: string) {
    const text = h('span', null, path);
    const line = h('div', { class: 'sa-path' }, icon('note'), text);
    titleWhenClipped(text, path, line);
    return line;
  }

  function renderMeta() {
    const c = session.conversion;
    replace(
      meta,
      h(
        'div',
        { class: 'sa-facts' },
        h('span', { class: `chip agent ${session.format}` }, AGENT_NAMES[session.format]),
        session.remote && hostChip(session.remote.target),
        (session.parentSession || options.subagentRole) &&
          h('span', { class: 'chip' }, t('sessions.actions.subagent')),
        options.subagentRole &&
          h('span', { class: 'chip sub-role' }, icon('robot'), options.subagentRole),
        c
          ? h(
              'span',
              null,
              tp('sessions.start.actionsOne', 'sessions.start.actionsOther', c.actions),
            )
          : loaded &&
              h(
                'span',
                null,
                tp('sessions.start.actionsOne', 'sessions.start.actionsOther', actions.length),
              ),
        c &&
          h(
            'span',
            null,
            tp(
              'sessions.actions.userMessagesOne',
              'sessions.actions.userMessagesOther',
              c.userMessages,
            ),
          ),
        c &&
          h(
            'span',
            null,
            tp('sessions.actions.eventsOne', 'sessions.actions.eventsOther', c.events),
          ),
        session.startedAt &&
          h('span', null, t('sessions.actions.started', { when: stamp(session.startedAt) })),
        session.updatedAt &&
          h(
            'span',
            { title: stamp(session.updatedAt) },
            t('sessions.actions.updated', { when: relative(session.updatedAt) }),
          ),
      ),
      session.remote
        ? pathLine(`${session.remote.target}:${session.remote.path}`)
        : session.path && pathLine(session.path),
    );
    reload.hidden = !(options.allowReload?.(session) ?? false);
  }

  const setKind = (kind: typeof filter.kind) => {
    filter.kind = kind;
    limit = PAGE;
    render();
  };

  function render() {
    if (!loaded) return;
    const searched: (readonly [Action, number])[] = [];
    actions.forEach((a, i) => {
      if (filter.failed && !failed(a)) return;
      if (filter.q && !a.description.toLowerCase().includes(filter.q)) return;
      searched.push([a, i + 1]);
    });
    const counts = new Map<ActionKind, number>();
    for (const [a] of searched) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
    const present = KINDS.filter((k) => actions.some((a) => a.kind === k.kind));
    const kindButton = (kind: typeof filter.kind, label: Child, n: number, title: string) =>
      h(
        'button',
        {
          type: 'button',
          class: filter.kind === kind ? 'on' : '',
          'aria-pressed': String(filter.kind === kind),
          title,
          onclick: () => setKind(kind),
        },
        label,
        h('span', { class: 'n' }, num(n)),
      );
    replace(
      kinds,
      kindButton('all', t('sessions.actions.all'), searched.length, t('sessions.actions.allTitle')),
      present.map((k) =>
        kindButton(
          k.kind,
          [icon(k.icon), k.label],
          counts.get(k.kind) ?? 0,
          t('sessions.actions.kindOnly', { kind: k.label }),
        ),
      ),
    );
    failedToggle.hidden = !actions.some(failed);

    const visible =
      filter.kind === 'all' ? searched : searched.filter(([a]) => a.kind === filter.kind);
    if (!visible.length) {
      replace(
        list,
        h(
          'div',
          { class: 'empty' },
          actions.length ? t('sessions.actions.noMatch') : t('sessions.actions.none'),
        ),
      );
      return;
    }
    let last = '';
    replace(
      list,
      h(
        'ol',
        { class: 'sa-items' },
        visible.slice(0, limit).map(([a, n]) => {
          // A time is shown where it changes, so a burst of actions reads as one moment.
          const time = clock(a.startedAt);
          const changed = time !== last;
          last = time;
          return item(a, n, changed ? time : '');
        }),
      ),
      visible.length > limit &&
        h(
          'button',
          {
            class: 'button quiet more',
            title: t('sessions.actions.moreTitle'),
            onclick: () => {
              limit += PAGE;
              render();
            },
          },
          t('sessions.actions.more', {
            n: num(Math.min(PAGE, visible.length - limit)),
            rest: num(visible.length - limit),
          }),
        ),
    );
  }

  function item(a: Action, n: number, time: string): HTMLElement {
    const kind = kindOf(a.kind) ?? KINDS[3]!;
    const events = h('div', { class: 'sa-events' });
    const toggle = () => {
      if (open.has(n)) open.delete(n);
      else open.add(n);
      sync();
    };
    const row = h(
      'div',
      {
        class: 'sa-row',
        role: 'button',
        tabindex: '0',
        'aria-expanded': 'false',
        onclick: () => {
          // Selecting text in a row must not open or close it.
          if (getSelection()?.isCollapsed === false) return;
          toggle();
        },
        onkeydown: (event: Event) => {
          const key = (event as KeyboardEvent).key;
          if (key !== 'Enter' && key !== ' ') return;
          event.preventDefault();
          toggle();
        },
      },
      h('span', { class: 'sa-n' }, `#${n}`),
      h('span', { class: 'sa-icon', title: kind.label }, icon(kind.icon)),
      content(a, filter.q),
      h('span', { class: 'sa-time', title: stamp(a.startedAt) }, time),
    );
    const li = h('li', { class: `sa-item k-${a.kind}${failed(a) ? ' failed' : ''}` }, row, events);
    function sync() {
      const on = open.has(n);
      li.classList.toggle('open', on);
      row.setAttribute('aria-expanded', String(on));
      if (!on) {
        events.replaceChildren();
        return;
      }
      let detail = details.get(n);
      if (!detail) {
        detail = api.get<ActionDetail>(`${base}/${n}`);
        details.set(n, detail);
        detail.catch(() => details.delete(n));
      }
      events.replaceChildren(h('p', { class: 'muted small' }, t('sessions.actions.loadingEvents')));
      detail.then(
        (d) => {
          if (!open.has(n) || !events.isConnected) return;
          events.replaceChildren(
            d.events.length
              ? eventListView(d.events)
              : h('p', { class: 'muted small' }, t('sessions.actions.noEvents')),
          );
        },
        (error: Error) => {
          if (events.isConnected)
            events.replaceChildren(h('p', { class: 'warn small' }, error.message));
        },
      );
    }
    if (open.has(n)) sync();
    return li;
  }

  async function load() {
    reload.disabled = true;
    try {
      const data = await api.get<SessionActions>(base);
      session = data.session;
      actions = data.actions;
      loaded = true;
      // The last action can gain events while the log is written.
      details.clear();
      renderMeta();
      render();
    } catch (error) {
      replace(list, h('p', { class: 'warn' }, (error as Error).message));
    } finally {
      reload.disabled = false;
    }
  }

  renderMeta();
  void load();
}
