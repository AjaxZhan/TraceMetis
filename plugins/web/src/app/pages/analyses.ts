import { AGENT_NAMES, type AnalysisControl, type AnalysisSummary } from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { h, plural, relative, stamp, toast } from '../dom.js';
import { agentStrip, totalActions } from '../agents.js';
import { icon } from '../icons.js';
import {
  active,
  analysisButtons,
  confirmDeleteAnalyses,
  confirmDeleteAnalysis,
  describe,
  errorBlock,
  runsBySession,
  showLog,
  stateBadge,
} from './common.js';

/** `session` limits the list to the analyses of one library session. */
export const analysesPage: Page = (container, ctx, session) => {
  const list = h('div', { class: 'analysis-list' });
  const heading = h('h1', null, icon('type-hierarchy'), 'Analyses');
  let includeSubagents = false;
  const subagentToggle = h(
    'button',
    {
      type: 'button',
      class: 'button small quiet',
      hidden: true,
      title: 'Show or hide on-demand subagent goal-tree analyses',
      onclick: () => {
        includeSubagents = !includeSubagents;
        update(all);
      },
    },
    icon('robot'),
    'Subagents',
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
            title: 'Show the analyses of every session',
          },
          'Show all',
        ),
      h('span', { class: 'grow' }),
      subagentToggle,
      ctx.state.mode === 'service' &&
        h(
          'a',
          {
            class: 'button',
            href: '#/sessions',
            title: 'Go to Sessions to choose sessions and start an analysis',
          },
          'Analyze sessions',
        ),
    ),
    list,
  );
  // Only service mode can delete; a running analysis must be stopped before it can be picked.
  const service = ctx.state.mode === 'service';
  const selected = new Set<string>();
  const bar = h('div', { class: 'selection-bar', hidden: true });
  if (service) container.append(bar);

  let all: readonly AnalysisSummary[] = [];
  let analyses: readonly AnalysisSummary[] = [];
  let runs = new Map<string, AnalysisSummary[]>();
  const update = (items: readonly AnalysisSummary[]) => {
    all = items;
    runs = runsBySession(all);
    const subCount = all.filter((s) => !!s.parentAnalysis).length;
    subagentToggle.hidden = !!session || subCount === 0;
    subagentToggle.classList.toggle('on', includeSubagents);
    subagentToggle.replaceChildren(
      icon('robot'),
      includeSubagents ? `Hide subagents (${subCount})` : `Subagents (${subCount})`,
    );
    analyses = session
      ? all.filter((s) => s.session === session)
      : includeSubagents
        ? all
        : all.filter((s) => !s.parentAnalysis);
    const title = analyses.find((s) => s.title)?.title;
    heading.replaceChildren(
      icon('type-hierarchy'),
      session ? `Analyses of “${title ?? 'this session'}”` : 'Analyses',
    );
    for (const id of [...selected]) {
      const s = analyses.find((a) => a.id === id);
      if (!s || active(s)) selected.delete(id);
    }
    render();
  };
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
      { class: 'pick-cell', title: ids.length ? label : 'Stop the analysis before deleting it' },
      box,
    );
  };
  const renderBar = () => {
    const chosen = analyses.filter((s) => selected.has(s.id));
    bar.hidden = !chosen.length;
    if (!chosen.length) return;
    bar.replaceChildren(
      h('span', null, h('b', null, plural(chosen.length, 'analysis', 'analyses')), ' selected'),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          class: 'button quiet',
          title: 'Unselect every analysis',
          onclick: () => {
            selected.clear();
            render();
          },
        },
        'Clear',
      ),
      h(
        'button',
        {
          class: 'button danger',
          title: 'Delete the selected analyses after a confirmation',
          onclick: () =>
            confirmDeleteAnalyses(
              chosen,
              (gone) => {
                for (const id of gone) selected.delete(id);
                update(all.filter((a) => !gone.has(a.id)));
              },
              (s) => {
                const list = s.session ? runs.get(s.session) : undefined;
                return list && list.length > 1 ? `Run ${list.indexOf(s) + 1}` : undefined;
              },
            ),
        },
        icon('trash'),
        chosen.length === 1 ? 'Delete' : `Delete ${chosen.length}`,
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
    renderBar();
    if (!analyses.length) {
      list.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          h('h2', null, session && all.length ? 'This session has no analyses' : 'No analyses yet'),
          h(
            'p',
            null,
            'Choose sessions on the Sessions page, or run "tracemetis analyze" in a terminal; analyses started there appear here too.',
          ),
        ),
      );
      return;
    }
    // One block per session, newest activity first; its analyses newest first.
    const blocks = new Map<string, AnalysisSummary[]>();
    for (const s of analyses) {
      const key = s.session ?? s.source ?? s.id;
      (blocks.get(key) ?? blocks.set(key, []).get(key)!).push(s);
    }
    list.replaceChildren(
      ...[...blocks.values()].map((items) => {
        const first = items[0]!;
        const several = items.length > 1;
        const all = first.session ? runs.get(first.session) : undefined;
        const head = h(
          'header',
          { class: 'session-block-head' },
          h(
            'div',
            { class: 'block-title' },
            service &&
              picker(
                items,
                several ? 'Select every analysis of this session' : 'Select the analysis',
              ),
            h(
              'a',
              {
                class: 'row-title',
                href: `#/analysis/${encodeURIComponent(first.id)}`,
                title: several ? 'Open the latest analysis' : 'Open the analysis',
              },
              icon('comment-discussion'),
              first.title ?? first.id,
            ),
          ),
          h(
            'div',
            { class: 'row-sub' },
            first.format &&
              h('span', { class: `chip agent ${first.format}` }, AGENT_NAMES[first.format]),
            several && h('span', { class: 'chip' }, `${items.length} analyses`),
            first.source && h('span', { class: 'path', title: first.source }, first.source),
          ),
        );
        const block = h(
          'section',
          {
            class: `session-block${several ? ' several' : ''}${!several && selected.has(first.id) ? ' selected' : ''}${service ? ' picking' : ''}`,
          },
          several ? openable(head, first.id) : head,
          items.map((s) => row(s, all ? all.indexOf(s) + 1 : 0, several)),
        );
        return several ? block : openable(block, first.id);
      }),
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
          { class: 'row-sub run-line' },
          service && several && picker([s], 'Select this analysis'),
          several &&
            h(
              'a',
              { class: 'run-name', href: `#/analysis/${encodeURIComponent(s.id)}` },
              run ? `Run ${run}` : 'Analysis',
            ),
          s.mode === 'live' && h('span', { class: 'chip live' }, 'live session'),
          h('span', { title: stamp(s.createdAt) }, `started ${relative(s.createdAt)}`),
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
  const load = () =>
    api
      .get<AnalysisSummary[]>('/api/analyses')
      .then(update, (error: unknown) => toast((error as Error).message, 'error'));
  void load();
  const timer = setInterval(render, 30_000);
  const off = ctx.on((event) => {
    if (event.type === 'analyses') update(event.analyses);
  });
  return () => {
    off();
    clearInterval(timer);
  };
};
