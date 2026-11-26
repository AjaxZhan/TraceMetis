import type { TimelineFrame } from '@tracemetis/core';
import {
  AGENT_NAMES,
  type ActionDetail,
  type AnalysisControl,
  type AnalysisEvent,
  type AnalysisSummary,
  type SessionEntry,
  type SubagentSummary,
} from '../../shared/protocol.js';
import { decodeFrames } from '../../shared/timeline.js';
import { api, listen } from '../api.js';
import type { Page } from '../app.js';
import { h, plural, relative, stamp, toast } from '../dom.js';
import { icon, iconic } from '../icons.js';
import { FORMAT_LOGOS, logo } from '../logos.js';
import { notifyToggle } from '../notify.js';
import { Viewer, type ViewerViewState } from '../viewer/viewer.js';
import { agentsPill } from '../agents.js';
import {
  STATE_LABEL,
  analysisButtons,
  confirmDeleteAnalysis,
  describe,
  runsBySession,
  sessionRunsHref,
  active,
  showLog,
  stateBadge,
} from './common.js';
import { showSubagentActions } from './session-actions.js';
import {
  blocked,
  followButton,
  isActive,
  lastLanguage,
  startAnalyses,
  watchButton,
} from './start.js';

interface DrillFrame {
  readonly id: string;
  readonly parentTitle: string;
  readonly parentGoal?: string | undefined;
  readonly subagentLabel: string;
  readonly savedState: ViewerViewState;
}

export const analysisPage: Page = (container, ctx, id) => {
  if (!id) {
    ctx.navigate('#/analyses');
    return;
  }
  let activeId = id;
  const stack: DrillFrame[] = [];
  const activePath = () => `/api/analyses/${encodeURIComponent(activeId)}`;
  const requestDetails = async (targets: 'all' | readonly string[]) => {
    try {
      showSummary(await api.post<AnalysisSummary>(`${activePath()}/details`, { targets }));
    } catch (error) {
      toast((error as Error).message, 'error');
      throw error;
    }
  };
  let closeStream: (() => void) | undefined;

  const syncTrail = () => {
    const top = stack.at(-1);
    if (!top) {
      viewer.setParentTrail(undefined);
      return;
    }
    viewer.setParentTrail({
      parentLabel: stack.length > 1 ? 'Parent tree' : 'Main tree',
      ...(top.parentGoal ? { parentGoal: top.parentGoal } : {}),
      subagentLabel: top.subagentLabel,
      onBack: () => popSubagent(),
    });
  };

  const drillIntoSubagent = (sa: SubagentSummary, parentGoalTitle?: string) => {
    if (!sa.analysis) return;
    const label = sa.agentType ? `[${sa.agentType}] ${sa.description}` : sa.description;
    stack.push({
      id: activeId,
      parentTitle: current?.title ?? activeId,
      parentGoal: parentGoalTitle,
      subagentLabel: label,
      savedState: viewer.saveViewState(),
    });
    activeId = sa.analysis.id;
    current = undefined;
    session = undefined;
    syncTrail();
    connectStream();
  };

  const popSubagent = () => {
    const prev = stack.pop();
    if (!prev) return;
    activeId = prev.id;
    current = undefined;
    session = undefined;
    syncTrail();
    connectStream(prev.savedState);
  };

  const viewer = new Viewer({
    live: true,
    loadAction: (index) => api.get<ActionDetail>(`${activePath()}/actions/${index}`),
    requestDetail: (target) => requestDetails([target]),
    openSubagentFlow: (sa) => showSubagentActions(activeId, sa, current?.format),
    ...(ctx.state.mode === 'service'
      ? {
          notifyToggle,
          analyzeSubagent: async (sa) => {
            try {
              await api.post<AnalysisSummary>(
                `${activePath()}/subagents/${encodeURIComponent(sa.id)}/analyze`,
              );
              toast('Building subagent goal tree…');
            } catch (error) {
              toast((error as Error).message, 'error');
              throw error;
            }
          },
        }
      : {}),
    openSubagentTree: (sa, parentGoalTitle) => drillIntoSubagent(sa, parentGoalTitle),
  });
  /** Blocks of the latest tree without a detail card that the analysis has not asked for. */
  let skipped: readonly string[] = [];
  /** Blocks whose card is asked for and not written yet. */
  let pending: readonly string[] = [];
  const title = h('h1', null, 'Loading…');
  /** The logo of the agent that wrote the analyzed session. */
  const mark = h('span', { class: 'agent-mark', hidden: true });
  const meta = h('span', { class: 'muted' });
  const badge = h('span');
  const buttons = h('span', { class: 'buttons' });
  const agents = agentsPill();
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
          s.id === activeId ? 'span' : 'a',
          {
            class: `run state-${s.state}${s.id === activeId ? ' on' : ''}`,
            ...(s.id === activeId ? {} : { href: `#/analysis/${encodeURIComponent(s.id)}` }),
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
  /** Leaves for the list once the analysis is deleted, here or in another window. */
  let gone = false;
  const leave = (message?: string) => {
    if (gone) return;
    gone = true;
    if (message) toast(message);
    const others = current?.session ? (runsBySession(all).get(current.session)?.length ?? 0) : 0;
    ctx.navigate(others > 1 ? sessionRunsHref(current!.session!) : '#/analyses');
  };
  let reload: ReturnType<typeof setTimeout> | undefined;
  const offEvents = ctx.on((event) => {
    if (event.type === 'analyses') {
      if (current && !event.analyses.some((a) => a.id === activeId)) {
        if (stack.length) {
          toast('Subagent analysis was removed');
          popSubagent();
          return;
        }
        return leave('This analysis was deleted');
      }
      all = event.analyses;
      showRuns();
      showButtons();
    } else if (event.type === 'sessions') {
      clearTimeout(reload);
      reload = setTimeout(loadSession, 400);
    }
  });
  const parentLink = h('span');
  container.append(
    h(
      'div',
      { class: 'analysis-head' },
      ctx.state.mode === 'service' &&
        h(
          'a',
          {
            class: 'back',
            href: '#/analyses',
            title: 'All analyses',
            'aria-label': 'All analyses',
          },
          icon('arrow-left'),
        ),
      parentLink,
      mark,
      title,
      badge,
      meta,
      agents.element,
      h('span', { class: 'grow' }),
      buttons,
    ),
    runs,
    viewer.element,
  );

  const control = async (action: AnalysisControl) => {
    try {
      showSummary(await api.post<AnalysisSummary>(`${activePath()}/${action}`));
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  };
  /** Follow, Re-analyze and Watch live act on the session, as on the Sessions page. */
  const sessionButtons = (s: SessionEntry) => {
    const own = runsBySession(all).get(s.id) ?? [];
    const idle = !own.some(active) && !(current && active(current));
    const startable = idle && !blocked(s);
    const options = {
      runCount: (e: SessionEntry) =>
        Math.max(runsBySession(all).get(e.id)?.length ?? 0, e.analyses.length),
      lastLanguage: (e: SessionEntry) => lastLanguage(runsBySession(all).get(e.id)),
    };
    return [
      followButton(s, loadSession),
      startable &&
        h(
          'button',
          {
            class: 'button small iconic',
            onclick: () => startAnalyses(ctx, [s], false, options),
            title: 'Start another analysis of this session from the beginning; this one is kept',
          },
          iconic('debug-restart', 'Re-analyze'),
        ),
      startable && isActive(s) && watchButton(ctx, s, current, options),
    ];
  };
  const detailsButton = (s: AnalysisSummary) => {
    // Cards a stopped run left unwritten are missing too; a running one still writes them.
    const missing = skipped.length + (active(s) ? 0 : pending.length);
    if (!s.canRequestDetails || !missing) return undefined;
    const button = h(
      'button',
      {
        class: 'button small iconic',
        title: `${plural(missing, 'block')} ${missing === 1 ? 'has' : 'have'} no detail card. Write the reader questions and facts of every block with the “Write details” agent; later batches of this analysis get theirs too.`,
        onclick: () => {
          button.disabled = true;
          void requestDetails('all').catch(() => (button.disabled = false));
        },
      },
      iconic('note', 'Write detail cards'),
    );
    return button;
  };
  const showButtons = () => {
    if (!current) return;
    const summary = current;
    const path = activePath();
    const details = detailsButton(summary);
    buttons.replaceChildren(
      ...analysisButtons(summary, {
        control,
        log: () => showLog(path, summary.title ?? summary.id),
        exportHref: `${path}/export`,
        ...(ctx.state.mode === 'service'
          ? {
              remove: () =>
                confirmDeleteAnalysis(summary, () => (stack.length ? popSubagent() : leave())),
            }
          : {}),
        extra: [
          ...(details ? [details] : []),
          ...(session && session.id === summary.session
            ? sessionButtons(session).filter((b) => b instanceof HTMLElement)
            : []),
        ],
      }),
    );
  };
  const showSummary = (summary: AnalysisSummary) => {
    const first = !current;
    current = summary;
    showRuns();
    const top = stack.at(-1);
    parentLink.replaceChildren(
      ...(top
        ? [h('span', { class: 'chip sub-role' }, icon('robot'), 'subagent')]
        : summary.parentAnalysis
          ? [
              h(
                'a',
                {
                  class: 'button small quiet',
                  href: `#/analysis/${encodeURIComponent(summary.parentAnalysis)}`,
                  title: 'Open parent goal tree',
                },
                icon('arrow-left'),
                'Main tree',
              ),
              h('span', { class: 'chip sub-role' }, icon('robot'), 'subagent'),
            ]
          : []),
    );
    const displayTitle = top?.subagentLabel ?? summary.title ?? summary.id;
    title.textContent = displayTitle;
    document.title = `${displayTitle} · TraceMetis`;
    const format = summary.format;
    mark.hidden = !format;
    if (format) {
      const name = AGENT_NAMES[format];
      mark.title = name;
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', name);
      mark.replaceChildren(logo(FORMAT_LOGOS[format]));
    }
    badge.replaceChildren(stateBadge(summary));
    meta.textContent = describe(summary);
    agents.show(summary);
    showButtons();
    viewer.setSummary(summary);
    if (first) loadSession();
  };

  let frames: TimelineFrame[] = [];
  function connectStream(restore?: ViewerViewState) {
    closeStream?.();
    frames = [];
    skipped = [];
    pending = [];
    let restored = restore;
    const targetPath = activePath();
    closeStream = listen<AnalysisEvent>(`${targetPath}/stream`, (event) => {
      switch (event.type) {
        case 'init':
          frames = decodeFrames(event.data.frames);
          skipped = event.data.skippedDetails ?? [];
          pending = event.data.pendingDetails ?? [];
          viewer.load({
            summary: event.data.summary,
            actions: event.data.actions,
            frames,
            presentation: event.data.presentation,
            pendingDetails: event.data.pendingDetails,
            subagents: event.data.subagents,
          });
          if (restored) {
            viewer.restoreViewState(restored);
            restored = undefined;
          }
          showSummary(event.data.summary);
          viewer.element.focus({ preventScroll: true });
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
          skipped = event.skippedDetails ?? [];
          pending = event.pendingDetails ?? [];
          viewer.setPresentation(event.presentation, event.pendingDetails);
          showButtons();
          return;
        case 'subagents':
          viewer.setSubagents(event.subagents);
          return;
      }
    });
  }

  connectStream();
  viewer.element.focus();
  return () => {
    offEvents();
    agents.destroy();
    clearTimeout(reload);
    closeStream?.();
    viewer.destroy();
    document.title = 'TraceMetis';
  };
};
