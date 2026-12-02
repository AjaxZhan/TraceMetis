import type { AgentChoices, AnalysisStage, ConfigView } from '../../shared/protocol.js';
import {
  BUILT_IN,
  STAGES,
  agentTable,
  discoveries,
  isEmpty,
  resolveRow,
  rowOf,
  rowsOf,
  savedProviderInput,
  settingOf,
  tableProblems,
  type Fallback,
  type Field,
} from '../agent-table.js';
import { h, replace } from '../dom.js';
import { icon } from '../icons.js';
import { num, t, tp } from '../i18n.js';

/** The start dialog's choices, prefilled as the settings ask: the last start, or the settings. */
export function prefilled(view: ConfigView): AgentChoices {
  const last = (view.prefill ?? 'last') === 'last' ? view.lastUsed : undefined;
  return last ?? { agent: view.agent, stages: view.stages };
}

/**
 * Agent, provider, model and effort for every stage, and for each stage below them in a
 * collapsed part. An empty choice keeps what the settings say, and its label names that.
 * `changed` runs after every edit.
 */
export function agentPicker(initial: AgentChoices, changed: () => void = () => {}) {
  let view: ConfigView | undefined;
  const state = rowsOf(initial.agent, initial.stages);
  const fields = h('div', { class: 'agent-fields' });
  const stages = h('div', { class: 'stage-custom-body' });
  const summary = h('span', { class: 'muted' });
  const custom = h(
    'details',
    { class: 'stage-custom' },
    h(
      'summary',
      null,
      icon('chevron-right'),
      h('b', null, t('shell.picker.customize')),
      h('span', { class: 'grow' }),
      summary,
    ),
    stages,
  );
  const element = h('div', { class: 'agent-picker' }, fields, custom);
  const found = discoveries((name) => {
    const p = view?.providers.find((x) => x.name === name);
    return p && savedProviderInput(p);
  });
  const providers = () => view?.providers.map((p) => p.name) ?? [];

  const savedDefault = () => resolveRow(rowOf(view!.agent), BUILT_IN);
  const fallback = (stage: AnalysisStage | undefined): Fallback => {
    if (!stage) return { base: savedDefault(), from: () => t('shell.picker.asInSettings') };
    const saved = resolveRow(rowOf(view!.stages[stage]), savedDefault());
    const d = state.agent;
    const own = (field: Field) =>
      field === 'provider' || field === 'model' ? !!(d.provider || d.model.trim()) : !!d[field];
    return {
      base: resolveRow(d, saved),
      from: (field) => t(own(field) ? 'shell.picker.sameAsAbove' : 'shell.picker.asInSettings'),
    };
  };

  const update = () => {
    const own = STAGES.filter((s) => !isEmpty(state.stages[s])).length;
    summary.textContent = !own
      ? t('shell.picker.allStages', { n: num(STAGES.length) })
      : tp('shell.picker.ownOne', 'shell.picker.own', own);
    // A stage's problem would otherwise hide in the collapsed part.
    if ([...tableProblems(state, providers()).keys()].some((k) => k.startsWith('stage.')))
      custom.open = true;
  };

  let table: ReturnType<typeof agentTable> | undefined;
  function render() {
    if (!view) return;
    table = agentTable({
      view,
      rows: state,
      providers,
      discoveries: found,
      fallback,
      layout: 'dialog',
      changed: (rebuild) => {
        if (rebuild) render();
        else table?.refresh();
        update();
        changed();
      },
    });
    replace(fields, table.element);
    replace(stages, table.stageRows);
    update();
  }

  return {
    element,
    /** New settings keep the choices; a provider deleted since shows as a problem. */
    show(next: ConfigView) {
      view = next;
      render();
    },
    /** The first problem of the choices, if any. */
    problem(): string | undefined {
      return [...tableProblems(state, providers()).values()][0];
    },
    value(): AgentChoices {
      return {
        agent: settingOf(state.agent),
        stages: Object.fromEntries(
          STAGES.flatMap((s) =>
            isEmpty(state.stages[s]) ? [] : [[s, settingOf(state.stages[s])]],
          ),
        ),
      };
    },
  };
}
