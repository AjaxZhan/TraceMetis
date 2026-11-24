import type { TraceEvent } from '@tracemetis/core';
import { AGENT_NAMES, type AnalysisData, type SubagentSummary } from '../shared/protocol.js';
import { decodeFrames } from '../shared/timeline.js';
import { agentStrip } from './agents.js';
import { h, stamp } from './dom.js';
import { icon } from './icons.js';
import { Viewer, type ViewerViewState } from './viewer/viewer.js';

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
        { class: 'picker', 'aria-label': 'Session' },
        choices.map(({ a, index }) =>
          h('option', { value: String(index) }, a.summary.title ?? a.summary.id),
        ),
      )
    : null;
  const topAgents = h('span', { class: 'top-agents' });
  root.replaceChildren(
    h(
      'header',
      { class: 'top' },
      h('span', { class: 'brand' }, h('span', { class: 'logo' }), 'TraceMetis'),
      multi && h('span', { class: 'page-title' }, page.title),
      picker,
      h('span', { class: 'grow' }),
      topAgents,
      h(
        'span',
        { class: 'note', title: stamp(page.generatedAt) },
        `Exported ${stamp(page.generatedAt)}`,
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

  const show = (data: AnalysisData, restore?: ViewerViewState) => {
    viewer?.destroy();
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
        parentLabel: stack.length > 1 ? 'Parent tree' : 'Main tree',
        ...(top.parentGoal ? { parentGoal: top.parentGoal } : {}),
        subagentLabel: top.subagentLabel,
        onBack: pop,
      });
    }
    const s = data.summary;
    const displayTitle = top?.subagentLabel ?? s.title ?? s.id;
    const strip = agentStrip(s);
    const compactAgentsInTop = !multi && strip && strip.childElementCount <= 2;
    topAgents.replaceChildren(compactAgentsInTop ? strip : '');
    main.replaceChildren(
      h(
        'div',
        { class: 'analysis-head' },
        top && h('span', { class: 'chip sub-role' }, icon('robot'), 'subagent'),
        h('h1', null, displayTitle),
        s.format && h('span', { class: `chip agent ${s.format}` }, AGENT_NAMES[s.format]),
        h('span', { class: 'grow' }),
        h(
          'span',
          { class: 'muted' },
          `${s.batches} batches · ${s.goals} goals · ${s.analyzedActions} actions`,
        ),
      ),
      !compactAgentsInTop && strip ? strip : '',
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
  else main.append(h('p', { class: 'hint' }, 'This page contains no analyses.'));
}
