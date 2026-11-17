import { AGENT_NAMES, type AnalysisControl, type AnalysisSummary } from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { h, relative, stamp, toast } from '../dom.js';
import { agentStrip, totalActions } from '../agents.js';
import {
  analysisButtons,
  describe,
  runChip,
  runsBySession,
  showLog,
  stateBadge,
} from './common.js';

/** `session` limits the list to the analyses of one library session. */
export const analysesPage: Page = (container, ctx, session) => {
  const list = h('div', { class: 'analysis-list' });
  const heading = h('h1', null, 'Analyses');
  container.append(
    h(
      'div',
      { class: 'page-head' },
      heading,
      session && h('a', { class: 'button small quiet', href: '#/analyses' }, 'Show all'),
      h('span', { class: 'grow' }),
      ctx.state.mode === 'service' &&
        h('a', { class: 'button', href: '#/sessions' }, 'Analyze sessions'),
    ),
    list,
  );

  let all: readonly AnalysisSummary[] = [];
  let analyses: readonly AnalysisSummary[] = [];
  let runs = new Map<string, AnalysisSummary[]>();
  const update = (items: readonly AnalysisSummary[]) => {
    all = items;
    runs = runsBySession(all);
    analyses = session ? all.filter((s) => s.session === session) : all;
    const title = analyses.find((s) => s.title)?.title;
    heading.textContent = session ? `Analyses of “${title ?? 'this session'}”` : 'Analyses';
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
    list.replaceChildren(
      ...analyses.map((s) => {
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
              'a',
              { class: 'row-title', href: `#/analysis/${encodeURIComponent(s.id)}` },
              s.title ?? s.id,
            ),
            h(
              'div',
              { class: 'row-sub' },
              runChip(s, runs),
              s.format && h('span', { class: 'chip agent' }, AGENT_NAMES[s.format]),
              s.mode === 'live' && h('span', { class: 'chip live' }, 'live session'),
              h('span', { title: stamp(s.createdAt) }, `started ${relative(s.createdAt)}`),
              s.source && h('span', { class: 'path', title: s.source }, s.source),
            ),
            agentStrip(s),
            s.error && h('div', { class: 'row-error' }, s.error),
          ),
          h(
            'div',
            { class: 'row-progress' },
            stateBadge(s),
            h(
              'div',
              { class: 'progress' },
              h('span', { style: `width:${Math.round(progress * 100)}%` }),
            ),
            h('div', { class: 'muted small' }, describe(s)),
          ),
          h(
            'div',
            { class: 'buttons' },
            analysisButtons(s, {
              control: (action) => void control(s.id, action),
              log: () => showLog(path, s.title ?? s.id),
              exportHref: `${path}/export`,
              open: true,
            }),
          ),
        );
      }),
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
