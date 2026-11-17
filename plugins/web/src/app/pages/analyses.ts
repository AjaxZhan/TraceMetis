import { AGENT_NAMES, type AnalysisControl, type AnalysisSummary } from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { h, relative, stamp, toast } from '../dom.js';
import { agentStrip } from '../agents.js';
import { analysisButtons, describe, showLog, stateBadge } from './common.js';

export const analysesPage: Page = (container, ctx) => {
  const list = h('div', { class: 'analysis-list' });
  container.append(
    h(
      'div',
      { class: 'page-head' },
      h('h1', null, 'Analyses'),
      h('span', { class: 'grow' }),
      ctx.state.mode === 'service' &&
        h('a', { class: 'button', href: '#/sessions' }, 'Analyze sessions'),
    ),
    list,
  );

  let analyses: readonly AnalysisSummary[] = [];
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
          h('h2', null, 'No analyses yet'),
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
        const progress = s.observedActions ? Math.min(1, s.analyzedActions / s.observedActions) : 0;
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
    api.get<AnalysisSummary[]>('/api/analyses').then(
      (items) => {
        analyses = items;
        render();
      },
      (error: unknown) => toast((error as Error).message, 'error'),
    );
  void load();
  const timer = setInterval(render, 30_000);
  const off = ctx.on((event) => {
    if (event.type === 'analyses') {
      analyses = event.analyses;
      render();
    }
  });
  return () => {
    off();
    clearInterval(timer);
  };
};
