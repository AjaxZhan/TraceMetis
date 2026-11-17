import type { TraceEvent } from '@tracemetis/core';
import { AGENT_NAMES, type AnalysisData } from '../shared/protocol.js';
import { decodeFrames } from '../shared/timeline.js';
import { agentStrip } from './agents.js';
import { h, stamp } from './dom.js';
import { Viewer } from './viewer/viewer.js';

export interface EmbeddedPage {
  readonly title: string;
  readonly generatedAt: string;
  readonly analyses: readonly AnalysisData[];
}

/** An exported page: the same viewer over embedded data, with no service behind it. */
export function mountStatic(root: HTMLElement, page: EmbeddedPage) {
  document.body.classList.add('static');
  const main = h('main', { class: 'page page-analysis' });
  const picker =
    page.analyses.length > 1
      ? h(
          'select',
          { class: 'picker', 'aria-label': 'Session' },
          page.analyses.map((a, i) =>
            h('option', { value: String(i) }, a.summary.title ?? a.summary.id),
          ),
        )
      : null;
  root.replaceChildren(
    h(
      'header',
      { class: 'top' },
      h('span', { class: 'brand' }, h('span', { class: 'logo' }), 'TraceMetis'),
      h('span', { class: 'page-title' }, page.title),
      picker,
      h('span', { class: 'grow' }),
      h(
        'span',
        { class: 'note', title: stamp(page.generatedAt) },
        `Exported ${stamp(page.generatedAt)}`,
      ),
    ),
    main,
  );

  let viewer: Viewer | undefined;
  const show = (data: AnalysisData) => {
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
    });
    const s = data.summary;
    main.replaceChildren(
      h(
        'div',
        { class: 'analysis-head' },
        h('h1', null, s.title ?? s.id),
        s.format && h('span', { class: 'chip agent' }, AGENT_NAMES[s.format]),
        h(
          'span',
          { class: 'muted' },
          `${s.batches} batches · ${s.goals} goals · ${s.analyzedActions} actions`,
        ),
      ),
      agentStrip(s) ?? '',
      viewer.element,
    );
    viewer.load({
      summary: s,
      actions: data.actions,
      frames: decodeFrames(data.frames),
      presentation: data.presentation,
    });
    viewer.element.focus();
  };
  picker?.addEventListener('change', () => show(page.analyses[Number(picker.value)]!));
  if (page.analyses[0]) show(page.analyses[0]);
  else main.append(h('p', { class: 'hint' }, 'This page contains no analyses.'));
}
