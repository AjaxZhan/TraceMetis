import type { TraceEvent } from '@tracemetis/core';
import {
  AGENT_NAMES,
  OFFLINE_THEME_KEY,
  type AnalysisData,
  type SubagentSummary,
} from '../shared/protocol.js';
import { decodeFrames } from '../shared/timeline.js';
import { agentsPill } from './agents.js';
import { h, stamp } from './dom.js';
import { icon } from './icons.js';
import { languageButton, pageTheme, themeButton } from './theme.js';
import { Viewer, type ViewerViewState } from './viewer/viewer.js';
import { keepUiLanguageInBrowser, setUiLanguage, t, tp } from './i18n.js';

export interface EmbeddedPage {
  readonly title: string;
  readonly generatedAt: string;
  readonly analyses: readonly AnalysisData[];
}

/** An exported page: the same viewer over embedded data, with no service behind it. */
export function mountStatic(root: HTMLElement, page: EmbeddedPage) {
  document.body.classList.add('static');
  const main = h('main', { class: 'page page-analysis' });
  const topLevel = page.analyses
    .map((a, index) => ({ a, index }))
    .filter(({ a }) => !a.summary.parentAnalysis);
  const choices = topLevel.length ? topLevel : page.analyses.map((a, index) => ({ a, index }));
  const byId = new Map(page.analyses.map((a) => [a.summary.id, a]));
  const multi = choices.length > 1;
  const picker = multi
    ? h(
        'select',
        { class: 'picker', 'aria-label': t('shell.static.session') },
        choices.map(({ a, index }) =>
          h('option', { value: String(index) }, a.summary.title ?? a.summary.id),
        ),
      )
    : null;
  const theme = themeButton((next) => {
    try {
      localStorage.setItem(OFFLINE_THEME_KEY, next);
    } catch {
      // Browsers may keep no storage for pages opened from disk; the choice then lasts the visit.
    }
    theme.show(next);
  });
  theme.show(pageTheme());
  root.replaceChildren(
    h(
      'header',
      { class: 'top' },
      h('span', { class: 'brand' }, h('span', { class: 'logo' }), 'TraceMetis'),
      multi && h('span', { class: 'page-title' }, page.title),
      picker,
      h('span', { class: 'grow' }),
      h(
        'span',
        { class: 'note', title: stamp(page.generatedAt) },
        t('shell.static.exported', { when: stamp(page.generatedAt) }),
      ),
      h(
        'span',
        { class: 'top-actions' },
        theme.element,
        languageButton((next) => {
          keepUiLanguageInBrowser(next);
          return setUiLanguage(next);
        }),
      ),
    ),
    main,
  );

  const stack: {
    data: AnalysisData;
    parentGoal?: string | undefined;
    subagentLabel: string;
    savedState: ViewerViewState;
  }[] = [];
  let viewer: Viewer | undefined;
  let agents: ReturnType<typeof agentsPill> | undefined;

  const show = (data: AnalysisData, restore?: ViewerViewState) => {
    viewer?.destroy();
    agents?.destroy();
    const events = new Map<string, TraceEvent>((data.events ?? []).map((e) => [e.id, e]));
    viewer = new Viewer({
      live: false,
      async loadAction(index) {
        const action = data.actions[index - 1];
        if (!action) throw new Error(`Action ${index} is not in this page`);
        return {
          index,
          action,
          events: action.eventIds.flatMap((id) => (events.has(id) ? [events.get(id)!] : [])),
        };
      },
      openSubagentTree: (sa: SubagentSummary, parentGoalTitle?: string) => {
        const child = sa.analysis ? byId.get(sa.analysis.id) : undefined;
        if (!child || !viewer) return;
        stack.push({
          data,
          parentGoal: parentGoalTitle,
          subagentLabel: sa.agentType ? `[${sa.agentType}] ${sa.description}` : sa.description,
          savedState: viewer.saveViewState(),
        });
        show(child);
      },
    });
    const pop = () => {
      const prev = stack.pop();
      if (prev) show(prev.data, prev.savedState);
    };
    const top = stack.at(-1);
    if (top) {
      viewer.setParentTrail({
        parentLabel: t(stack.length > 1 ? 'shell.static.parentTree' : 'shell.static.mainTree'),
        ...(top.parentGoal ? { parentGoal: top.parentGoal } : {}),
        subagentLabel: top.subagentLabel,
        onBack: pop,
      });
    }
    const s = data.summary;
    const displayTitle = top?.subagentLabel ?? s.title ?? s.id;
    agents = agentsPill();
    agents.show(s);
    main.replaceChildren(
      h(
        'div',
        { class: 'analysis-head' },
        top && h('span', { class: 'chip sub-role' }, icon('robot'), t('shell.static.subagent')),
        h('h1', null, displayTitle),
        s.format && h('span', { class: `chip agent ${s.format}` }, AGENT_NAMES[s.format]),
        h('span', { class: 'grow' }),
        h(
          'span',
          { class: 'muted' },
          [
            tp('shell.count.batch', 'shell.count.batches', s.batches),
            tp('shell.count.goal', 'shell.count.goals', s.goals),
            tp('shell.count.action', 'shell.count.actions', s.analyzedActions),
          ].join(' · '),
        ),
        agents.element,
      ),
      viewer.element,
    );
    viewer.load({
      summary: s,
      actions: data.actions,
      frames: decodeFrames(data.frames),
      presentation: data.presentation,
      subagents: data.subagents,
    });
    if (restore) viewer.restoreViewState(restore);
    viewer.element.focus();
  };
  picker?.addEventListener('change', () => {
    stack.length = 0;
    show(page.analyses[Number(picker.value)]!);
  });
  if (choices[0]) show(choices[0].a);
  else main.append(h('p', { class: 'hint' }, t('shell.static.empty')));
}
