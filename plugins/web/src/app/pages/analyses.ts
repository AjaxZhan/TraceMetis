import { AGENT_NAMES, type AnalysisControl, type AnalysisSummary } from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { h, relative, stamp, toast } from '../dom.js';
import { agentStrip, totalActions } from '../agents.js';
import { icon } from '../icons.js';
import {
  analysisButtons,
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
    render();
  };
  const control = async (id: string, action: AnalysisControl) => {
    try {
      await api.post(`/api/analyses/${encodeURIComponent(id)}/${action}`);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  const render = () => {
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
        return h(
          'section',
          { class: `session-block${several ? ' several' : ''}` },
          h(
            'header',
            { class: 'session-block-head' },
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
            h(
              'div',
              { class: 'row-sub' },
              first.format && h('span', { class: 'chip agent' }, AGENT_NAMES[first.format]),
              several && h('span', { class: 'chip' }, `${items.length} analyses`),
              first.source && h('span', { class: 'path', title: first.source }, first.source),
            ),
          ),
          items.map((s) => row(s, all ? all.indexOf(s) + 1 : 0, several)),
        );
      }),
    );
  };
  /** `run` numbers the analyses of a session from its first; 0 when unknown. */
  const row = (s: AnalysisSummary, run: number, several: boolean) => {
    const path = `/api/analyses/${encodeURIComponent(s.id)}`;
    const total = totalActions(s);
    const progress = total ? Math.min(1, s.analyzedActions / total) : 0;
    return h(
      'article',
      { class: `analysis-row state-${s.state}` },
      h(
        'div',
        { class: 'row-main' },
        h(
          'div',
          { class: 'row-sub run-line' },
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
          open: true,
          ...(ctx.state.mode === 'service'
            ? {
                remove: () =>
                  confirmDeleteAnalysis(s, () => update(all.filter((a) => a.id !== s.id))),
              }
            : {}),
        }),
      ),
    );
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
