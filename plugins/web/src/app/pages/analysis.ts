import type { TimelineFrame } from '@tracemetis/core';
import type {
  ActionDetail,
  AnalysisControl,
  AnalysisEvent,
  AnalysisSummary,
  SessionEntry,
} from '../../shared/protocol.js';
import { decodeFrames } from '../../shared/timeline.js';
import { api, listen } from '../api.js';
import type { Page } from '../app.js';
import { h, relative, stamp, toast } from '../dom.js';
import { Viewer } from '../viewer/viewer.js';
import { agentStrip } from '../agents.js';
import {
  STATE_LABEL,
  analysisButtons,
  describe,
  runsBySession,
  sessionRunsHref,
  active,
  showLog,
  stateBadge,
} from './common.js';
import { blocked, followButton, isActive, startAnalyses } from './start.js';

export const analysisPage: Page = (container, ctx, id) => {
  if (!id) {
    ctx.navigate('#/analyses');
    return;
  }
  const path = `/api/analyses/${encodeURIComponent(id)}`;
  const viewer = new Viewer({
    live: true,
    loadAction: (index) => api.get<ActionDetail>(`${path}/actions/${index}`),
  });
  const title = h('h1', null, 'Loading…');
  const meta = h('span', { class: 'muted' });
  const badge = h('span');
  const buttons = h('span', { class: 'buttons' });
  const agents = h('div', { class: 'analysis-agents' });
  const runs = h('nav', { class: 'analysis-runs', hidden: true });
  let all: readonly AnalysisSummary[] = [];
  let current: AnalysisSummary | undefined;
  const showRuns = () => {
    const list = current?.session ? (runsBySession(all).get(current.session) ?? []) : [];
    runs.hidden = list.length < 2;
    if (runs.hidden) return;
    runs.replaceChildren(
      h(
        'a',
        { class: 'label', href: sessionRunsHref(current!.session!) },
        `${list.length} analyses of this session`,
      ),
      ...list.map((s, i) =>
        h(
          s.id === id ? 'span' : 'a',
          {
            class: `run state-${s.state}${s.id === id ? ' on' : ''}`,
            ...(s.id === id ? {} : { href: `#/analysis/${encodeURIComponent(s.id)}` }),
            title: `${stamp(s.createdAt)} · ${STATE_LABEL[s.state]}`,
          },
          `Run ${i + 1}`,
          h('span', { class: 'muted' }, ` · ${relative(s.createdAt)} · ${STATE_LABEL[s.state]}`),
        ),
      ),
    );
  };
  /** The library entry of the analyzed session, known only in service mode. */
  let session: SessionEntry | undefined;
  const loadSession = () => {
    const sid = current?.session;
    if (ctx.state.mode !== 'service' || !sid) return;
    void api.get<SessionEntry[]>('/api/sessions').then(
      (list) => {
        session = list.find((s) => s.id === sid);
        showButtons();
      },
      () => {},
    );
  };
  if (ctx.state.mode === 'service') {
    void api.get<AnalysisSummary[]>('/api/analyses').then(
      (items) => {
        all = items;
        showRuns();
        showButtons();
      },
      () => {},
    );
  }
  let reload: ReturnType<typeof setTimeout> | undefined;
  const offEvents = ctx.on((event) => {
    if (event.type === 'analyses') {
      all = event.analyses;
      showRuns();
      showButtons();
    } else if (event.type === 'sessions') {
      clearTimeout(reload);
      reload = setTimeout(loadSession, 400);
    }
  });
  container.append(
    h(
      'div',
      { class: 'analysis-head' },
      ctx.state.mode === 'service' &&
        h('a', { class: 'back', href: '#/analyses', title: 'All analyses' }, '←'),
      title,
      badge,
      meta,
      h('span', { class: 'grow' }),
      buttons,
    ),
    runs,
    agents,
    viewer.element,
  );

  const control = async (action: AnalysisControl) => {
    try {
      showSummary(await api.post<AnalysisSummary>(`${path}/${action}`));
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  /** Follow, Re-analyze and Watch live act on the session, as on the Sessions page. */
  const sessionButtons = (s: SessionEntry) => {
    const own = runsBySession(all).get(s.id) ?? [];
    const idle = !own.some(active) && !(current && active(current));
    const startable = idle && !blocked(s);
    const runCount = (e: SessionEntry) =>
      Math.max(runsBySession(all).get(e.id)?.length ?? 0, e.analyses.length);
    return [
      followButton(s, loadSession),
      startable &&
        h(
          'button',
          {
            class: 'button small',
            onclick: () => startAnalyses(ctx, [s], false, { runCount }),
            title: 'Start another analysis of this session from the beginning; this one is kept',
          },
          'Re-analyze',
        ),
      startable &&
        isActive(s) &&
        h(
          'button',
          {
            class: 'button small live',
            onclick: () => startAnalyses(ctx, [s], true, { runCount }),
            title:
              'The agent wrote to this session in the last 10 minutes: start a new analysis that builds the tree while it keeps working',
          },
          'Watch live',
        ),
    ];
  };
  const showButtons = () => {
    if (!current) return;
    const summary = current;
    buttons.replaceChildren(
      ...analysisButtons(summary, {
        control,
        log: () => showLog(path, summary.title ?? summary.id),
        exportHref: `${path}/export`,
        open: false,
        extra:
          session && session.id === summary.session
            ? sessionButtons(session).filter((b) => b !== false)
            : [],
      }),
    );
  };
  const showSummary = (summary: AnalysisSummary) => {
    const first = !current;
    current = summary;
    showRuns();
    title.textContent = summary.title ?? summary.id;
    document.title = `${summary.title ?? 'Analysis'} · TraceMetis`;
    badge.replaceChildren(stateBadge(summary));
    meta.textContent = describe(summary);
    const strip = agentStrip(summary);
    agents.replaceChildren(...(strip ? [strip] : []));
    agents.hidden = !strip;
    showButtons();
    viewer.setSummary(summary);
    if (first) loadSession();
  };

  let frames: TimelineFrame[] = [];
  const close = listen<AnalysisEvent>(`${path}/stream`, (event) => {
    switch (event.type) {
      case 'init':
        frames = decodeFrames(event.data.frames);
        viewer.load({
          summary: event.data.summary,
          actions: event.data.actions,
          frames,
          presentation: event.data.presentation,
          pendingDetails: event.data.pendingDetails,
        });
        showSummary(event.data.summary);
        return;
      case 'frames': {
        const added = decodeFrames(event.frames, frames[event.from - 1]);
        frames = [...frames.slice(0, event.from), ...added];
        viewer.replaceFrames(event.from, added);
        return;
      }
      case 'actions':
        viewer.replaceActions(event.from, event.actions);
        return;
      case 'summary':
        showSummary(event.summary);
        return;
      case 'presentation':
        viewer.setPresentation(event.presentation, event.pendingDetails);
        return;
    }
  });
  viewer.element.focus();
  return () => {
    offEvents();
    clearTimeout(reload);
    close();
    viewer.destroy();
    document.title = 'TraceMetis';
  };
};
