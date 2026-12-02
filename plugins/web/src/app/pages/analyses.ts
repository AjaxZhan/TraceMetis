import {
  AGENT_NAMES,
  type AnalysisControl,
  type AnalysisSummary,
  type SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { h, relative, replace, stamp, toast } from '../dom.js';
import { t, tp, type MessageKey } from '../i18n.js';
import { agentStrip, totalActions } from '../agents.js';
import { icon } from '../icons.js';
import { FORMAT_LOGOS, logo } from '../logos.js';
import { offerTour, stopTour, type TourStep } from '../tour.js';
import {
  active,
  analysisButtons,
  confirmDeleteAnalyses,
  confirmDeleteAnalysis,
  describe,
  errorBlock,
  projectKey,
  runsBySession,
  showLog,
  stateBadge,
} from './common.js';
import { hostChip } from './ssh.js';
import { basename } from './start.js';

const COLLAPSED_KEY = 'tracemetis.analyses.collapsed';

const STATE_FILTERS = [
  { id: 'all', label: 'analyses.filter.all', test: () => true },
  { id: 'active', label: 'analyses.filter.active', test: active },
  { id: 'complete', label: 'analyses.filter.complete', test: (s) => s.state === 'complete' },
  { id: 'stopped', label: 'analyses.filter.stopped', test: (s) => s.state === 'stopped' },
  { id: 'failed', label: 'analyses.filter.failed', test: (s) => s.state === 'failed' },
  { id: 'cancelled', label: 'analyses.filter.cancelled', test: (s) => s.state === 'cancelled' },
] as const satisfies readonly {
  id: string;
  label: MessageKey;
  test: (s: AnalysisSummary) => boolean;
}[];
type StateFilter = (typeof STATE_FILTERS)[number]['id'];

/** `session` limits the list to the analyses of one library session. */
export const analysesPage: Page = (container, ctx, session) => {
  const list = h('div', { class: 'analysis-list' });
  const filter: { text: string; state: StateFilter } = { text: '', state: 'all' };
  const search = h('input', {
    type: 'search',
    placeholder: t('analyses.search.placeholder'),
    'aria-label': t('analyses.search.label'),
    oninput: () => {
      filter.text = search.value.trim().toLowerCase();
      render();
    },
  });
  const stateFilter = h('select', {
    'aria-label': t('analyses.stateFilter.label'),
    title: t('analyses.stateFilter.title'),
    onchange: () => {
      filter.state = stateFilter.value as StateFilter;
      render();
    },
  });
  const shown = h('span', { class: 'muted small' });
  const filters = h(
    'div',
    { class: 'filters analysis-filters', hidden: true },
    search,
    stateFilter,
    h('span', { class: 'grow' }),
    shown,
  );
  const filtering = () => !!filter.text || filter.state !== 'all';
  const heading = h('h1', null, icon('type-hierarchy'), t('analyses.heading'));
  let includeSubagents = false;
  const subagentToggle = h(
    'button',
    {
      type: 'button',
      class: 'button small quiet',
      hidden: true,
      title: t('analyses.subagents.title'),
      onclick: () => {
        includeSubagents = !includeSubagents;
        update(all);
      },
    },
    icon('robot'),
    t('analyses.subagents.label'),
  );
  const analyzeLink =
    ctx.state.mode === 'service' &&
    h(
      'a',
      {
        class: 'button',
        href: '#/sessions',
        title: t('analyses.analyzeSessions.title'),
      },
      t('analyses.analyzeSessions'),
    );
  container.append(
    h(
      'div',
      { class: 'page-head' },
      heading,
      session &&
        h(
          'a',
          {
            class: 'button small quiet',
            href: '#/analyses',
            title: t('analyses.showAll.title'),
          },
          t('analyses.showAll'),
        ),
      h('span', { class: 'grow' }),
      subagentToggle,
      analyzeLink,
    ),
    filters,
    list,
  );
  // Only service mode can delete; a running analysis must be stopped before it can be picked.
  const service = ctx.state.mode === 'service';
  const selected = new Set<string>();
  const bar = h('div', { class: 'selection-bar', hidden: true });
  if (service) container.append(bar);

  let all: readonly AnalysisSummary[] = [];
  let analyses: readonly AnalysisSummary[] = [];
  /** The analyses the search and the state filter let through. */
  let visible: readonly AnalysisSummary[] = [];
  let runs = new Map<string, AnalysisSummary[]>();
  /** The library's sessions by ID, for the project of each analysis. */
  let sessions = new Map<string, SessionEntry>();
  /** Projects whose analyses are folded away, kept across visits. */
  const collapsed = new Set<string>(
    (() => {
      try {
        return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[];
      } catch {
        return [];
      }
    })(),
  );
  const saveCollapsed = () => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch {
      // Private windows may refuse storage; folding still works for this visit.
    }
  };
  const update = (items: readonly AnalysisSummary[]) => {
    all = items;
    runs = runsBySession(all);
    const subCount = all.filter((s) => !!s.parentAnalysis).length;
    subagentToggle.hidden = !!session || subCount === 0;
    subagentToggle.classList.toggle('on', includeSubagents);
    subagentToggle.replaceChildren(
      icon('robot'),
      includeSubagents
        ? t('analyses.subagents.hide', { n: subCount })
        : t('analyses.subagents.show', { n: subCount }),
    );
    analyses = session
      ? all.filter((s) => s.session === session)
      : includeSubagents
        ? all
        : all.filter((s) => !s.parentAnalysis);
    const title = analyses.find((s) => s.title)?.title;
    heading.replaceChildren(
      icon('type-hierarchy'),
      session
        ? t('analyses.headingOf', { title: title ?? t('analyses.thisSession') })
        : t('analyses.heading'),
    );
    replace(
      stateFilter,
      STATE_FILTERS.map((f) =>
        h(
          'option',
          { value: f.id },
          `${t(f.label)} (${f.id === 'all' ? analyses.length : analyses.filter(f.test).length})`,
        ),
      ),
    );
    stateFilter.value = filter.state;
    filters.hidden = !analyses.length;
    render();
  };
  /** What a search reads of an analysis: its title, session, project, host, agents and models. */
  const searchText = (s: AnalysisSummary) => {
    const owner = (s.parentAnalysis && all.find((a) => a.id === s.parentAnalysis)) || s;
    const entry = owner.session ? sessions.get(owner.session) : undefined;
    return [
      s.title,
      s.id,
      s.source,
      s.format && AGENT_NAMES[s.format],
      entry?.directory,
      entry?.remote?.target,
      ...(s.agents ?? []).flatMap((a) => [a.client, a.provider, a.model, a.reportedModel]),
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase();
  };
  const matches = (s: AnalysisSummary) =>
    STATE_FILTERS.find((f) => f.id === filter.state)!.test(s) &&
    (!filter.text || filter.text.split(/\s+/).every((word) => searchText(s).includes(word)));
  /**
   * Selects or unselects every analysis of `items` that can be deleted. The label takes clicks
   * on the whole left edge of its header or row.
   */
  const picker = (items: readonly AnalysisSummary[], label: string) => {
    const ids = items.filter((s) => !active(s)).map((s) => s.id);
    const box = h('input', {
      type: 'checkbox',
      class: 'pick',
      'aria-label': label,
      disabled: !ids.length,
      onchange: () => {
        for (const id of ids) {
          if (box.checked) selected.add(id);
          else selected.delete(id);
        }
        render();
      },
    });
    box.checked = ids.length > 0 && ids.every((id) => selected.has(id));
    box.indeterminate = !box.checked && ids.some((id) => selected.has(id));
    return h(
      'label',
      { class: 'pick-cell', title: ids.length ? label : t('analyses.pick.stopFirst') },
      box,
    );
  };
  const renderBar = () => {
    const chosen = visible.filter((s) => selected.has(s.id));
    bar.hidden = !chosen.length;
    if (!chosen.length) return;
    bar.replaceChildren(
      h(
        'span',
        null,
        t('analyses.selected', {
          count: tp('analyses.count.one', 'analyses.count.other', chosen.length),
        }),
      ),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          class: 'button quiet',
          title: t('analyses.clear.title'),
          onclick: () => {
            selected.clear();
            render();
          },
        },
        t('analyses.clear'),
      ),
      h(
        'button',
        {
          class: 'button danger',
          title: t('analyses.delete.title'),
          onclick: () =>
            confirmDeleteAnalyses(
              chosen,
              (gone) => {
                for (const id of gone) selected.delete(id);
                update(all.filter((a) => !gone.has(a.id)));
              },
              (s) => {
                const list = s.session ? runs.get(s.session) : undefined;
                return list && list.length > 1
                  ? t('analyses.run', { n: list.indexOf(s) + 1 })
                  : undefined;
              },
            ),
        },
        icon('trash'),
        chosen.length === 1 ? t('analyses.delete') : t('analyses.deleteN', { n: chosen.length }),
      ),
    );
  };
  const control = async (id: string, action: AnalysisControl) => {
    try {
      await api.post(`/api/analyses/${encodeURIComponent(id)}/${action}`);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  /** As a Sessions row: a click anywhere but on a control or in selected text opens `id`. */
  const openable = <T extends HTMLElement>(element: T, id: string): T => {
    element.classList.add('openable');
    element.addEventListener('click', (event) => {
      const target = event.target as Element;
      if (target.closest('a, button, input, select, label, details, .buttons')) return;
      if (getSelection()?.isCollapsed === false) return;
      ctx.navigate(`#/analysis/${encodeURIComponent(id)}`);
    });
    return element;
  };
  const render = () => {
    visible = analyses.filter(matches);
    // A hidden analysis is not deleted with the shown ones.
    for (const id of [...selected]) {
      const s = visible.find((a) => a.id === id);
      if (!s || active(s)) selected.delete(id);
    }
    const totalText = tp('analyses.count.one', 'analyses.count.other', analyses.length);
    shown.textContent = filtering()
      ? t('analyses.shownOf', { shown: visible.length, total: totalText })
      : totalText;
    renderBar();
    if (!analyses.length) {
      list.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          h(
            'h2',
            null,
            session && all.length ? t('analyses.empty.session') : t('analyses.empty.all'),
          ),
          h('p', null, t('analyses.empty.help')),
        ),
      );
      return;
    }
    if (!visible.length) {
      list.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          h('h2', null, t('analyses.noMatch')),
          h(
            'button',
            {
              class: 'button',
              title: t('analyses.clearFilters.title'),
              onclick: () => {
                search.value = filter.text = '';
                stateFilter.value = filter.state = 'all';
                render();
              },
            },
            t('analyses.clearFilters'),
          ),
        ),
      );
      return;
    }
    // One block per session, newest activity first; its analyses newest first.
    const blocks = new Map<string, AnalysisSummary[]>();
    for (const s of visible) {
      const key = s.session ?? s.source ?? s.id;
      (blocks.get(key) ?? blocks.set(key, []).get(key)!).push(s);
    }
    if (session) list.replaceChildren(...[...blocks.values()].map(block));
    else {
      // The blocks are grouped by project as on Sessions, in the order of their latest analysis.
      const groups = new Map<string, AnalysisSummary[][]>();
      for (const items of blocks.values()) {
        const key = projectOf(items[0]!);
        (groups.get(key) ?? groups.set(key, []).get(key)!).push(items);
      }
      list.replaceChildren(...[...groups].map(([key, items]) => group(key, items)));
    }
    if (list.querySelector('.analysis-row')) offerTour(ctx, 'analyses', tourSteps);
  };
  const first = (selector: string) => list.querySelector(`.analysis-row ${selector}`);
  const tourSteps = (): TourStep[] => [
    {
      target: () => list.querySelector('.session-block'),
      title: t('analyses.tour.row'),
      text: t('analyses.tour.rowText'),
    },
    {
      target: () => first('.row-progress'),
      title: t('analyses.tour.progress'),
      text: t('analyses.tour.progressText'),
    },
    {
      target: () => first('.row-state'),
      title: t('analyses.tour.state'),
      text: t('analyses.tour.stateText'),
    },
    {
      target: () => first('.buttons'),
      title: t('analyses.tour.actions'),
      text: t('analyses.tour.actionsText'),
    },
    {
      target: () => list.querySelector('.pick-cell'),
      title: t('analyses.tour.select'),
      text: t('analyses.tour.selectText'),
    },
    {
      target: () => filters,
      title: t('analyses.tour.filter'),
      text: t('analyses.tour.filterText'),
    },
    {
      target: () => analyzeLink || undefined,
      title: t('analyses.tour.more'),
      text: t('analyses.tour.moreText'),
    },
  ];
  /** The project of the session analyzed; a subagent's analysis is in its parent's. */
  const projectOf = (s: AnalysisSummary) => {
    const owner = (s.parentAnalysis && all.find((a) => a.id === s.parentAnalysis)) || s;
    const entry = owner.session ? sessions.get(owner.session) : undefined;
    return entry ? projectKey(entry) : '';
  };
  const group = (key: string, blocks: readonly AnalysisSummary[][]) => {
    const entry = [...sessions.values()].find((s) => projectKey(s) === key);
    const directory = entry?.directory;
    const host = entry?.remote?.target;
    // A search shows its matches in folded projects too.
    const folded = collapsed.has(key) && !filtering();
    const count = blocks.reduce((n, items) => n + items.length, 0);
    return h(
      'section',
      { class: `project-group${folded ? ' folded' : ''}` },
      h(
        'button',
        {
          type: 'button',
          class: 'group-toggle project-head',
          'aria-expanded': String(!folded),
          title: folded ? t('analyses.unfold') : t('analyses.fold'),
          onclick: () => {
            if (collapsed.has(key)) collapsed.delete(key);
            else collapsed.add(key);
            saveCollapsed();
            render();
          },
        },
        icon(folded ? 'chevron-right' : 'chevron-down'),
        icon(folded ? 'folder' : 'folder-opened'),
        h('b', null, directory ? basename(directory) : t('analyses.noDirectory')),
        host && hostChip(host, t('analyses.sshHost', { host })),
        directory &&
          h(
            'span',
            { class: 'dir-path', title: host ? `${host}:${directory}` : directory },
            directory,
          ),
        h(
          'span',
          { class: 'muted small' },
          tp('analyses.count.one', 'analyses.count.other', count),
        ),
      ),
      !folded && blocks.map(block),
    );
  };
  /** The title of an analysis after the logo of the agent that wrote its session. */
  const titleLink = (s: AnalysisSummary, title: string) =>
    h(
      'a',
      { class: 'row-title', href: `#/analysis/${encodeURIComponent(s.id)}`, title },
      s.format
        ? h(
            'span',
            {
              class: 'agent-mark',
              role: 'img',
              title: AGENT_NAMES[s.format],
              'aria-label': AGENT_NAMES[s.format],
            },
            logo(FORMAT_LOGOS[s.format]),
          )
        : icon('comment-discussion'),
      s.title ?? s.id,
    );
  /** A session's analyses; one analysis is a single row that carries the title. */
  const block = (items: readonly AnalysisSummary[]) => {
    const first = items[0]!;
    const several = items.length > 1;
    const all = first.session ? runs.get(first.session) : undefined;
    const rows = items.map((s) => row(s, all ? all.indexOf(s) + 1 : 0, several));
    if (!several)
      return openable(
        h(
          'section',
          {
            class: `session-block${selected.has(first.id) ? ' selected' : ''}${service ? ' picking' : ''}`,
          },
          rows,
        ),
        first.id,
      );
    const head = h(
      'header',
      { class: 'session-block-head' },
      h(
        'div',
        { class: 'block-title' },
        service && picker(items, t('analyses.pick.session')),
        titleLink(first, t('analyses.openLatest')),
        h(
          'span',
          { class: 'chip' },
          tp('analyses.count.one', 'analyses.count.other', items.length),
        ),
      ),
    );
    return h(
      'section',
      { class: `session-block several${service ? ' picking' : ''}` },
      openable(head, first.id),
      rows,
    );
  };
  /** `run` numbers the analyses of a session from its first; 0 when unknown. */
  const row = (s: AnalysisSummary, run: number, several: boolean) => {
    const path = `/api/analyses/${encodeURIComponent(s.id)}`;
    const total = totalActions(s);
    const progress = total ? Math.min(1, s.analyzedActions / total) : 0;
    const article = h(
      'article',
      {
        class: `analysis-row state-${s.state}${several && selected.has(s.id) ? ' selected' : ''}`,
      },
      h(
        'div',
        { class: 'row-main' },
        h(
          'div',
          { class: several ? 'row-sub run-line' : 'block-title run-line' },
          service && picker([s], several ? t('analyses.pick.this') : t('analyses.pick.the')),
          several
            ? h(
                'a',
                { class: 'run-name', href: `#/analysis/${encodeURIComponent(s.id)}` },
                run ? t('analyses.run', { n: run }) : t('analyses.analysis'),
              )
            : titleLink(s, t('analyses.open')),
          s.mode === 'live' && h('span', { class: 'chip live' }, t('analyses.live')),
          h(
            'span',
            { class: 'started', title: stamp(s.createdAt) },
            t('analyses.started', { when: relative(s.createdAt) }),
          ),
        ),
        agentStrip(s),
        s.error && errorBlock(s.error),
      ),
      h(
        'div',
        { class: 'row-progress' },
        h(
          'div',
          { class: 'progress' },
          h('span', { style: `width:${Math.round(progress * 100)}%` }),
        ),
        h('div', { class: 'muted small' }, describe(s)),
      ),
      h('div', { class: 'row-state' }, stateBadge(s)),
      h(
        'div',
        { class: 'buttons' },
        analysisButtons(s, {
          control: (action) => void control(s.id, action),
          log: () => showLog(path, s.title ?? s.id),
          exportHref: `${path}/export`,
          ...(ctx.state.mode === 'service'
            ? {
                remove: () =>
                  confirmDeleteAnalysis(s, () => update(all.filter((a) => a.id !== s.id))),
              }
            : {}),
        }),
      ),
    );
    return several ? openable(article, s.id) : article;
  };
  /** Without the sessions the analyses are still listed, in one group. */
  const loadSessions = () =>
    api.get<SessionEntry[]>('/api/sessions').then(
      (list) => {
        sessions = new Map(list.map((s) => [s.id, s]));
      },
      () => undefined,
    );
  const load = () =>
    Promise.all([api.get<AnalysisSummary[]>('/api/analyses'), loadSessions()]).then(
      ([list]) => update(list),
      (error: unknown) => toast((error as Error).message, 'error'),
    );
  void load();
  const timer = setInterval(render, 30_000);
  let reload: ReturnType<typeof setTimeout> | undefined;
  const off = ctx.on((event) => {
    if (event.type === 'analyses') update(event.analyses);
    else if (event.type === 'sessions') {
      clearTimeout(reload);
      reload = setTimeout(() => void loadSessions().then(render), 400);
    }
  });
  return () => {
    off();
    clearInterval(timer);
    clearTimeout(reload);
    stopTour('analyses');
  };
};
