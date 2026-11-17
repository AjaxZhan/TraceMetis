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

/** The start dialog's choices, prefilled as the settings ask: the last start, or the settings. */
export function prefilled(view: ConfigView): { choices: AgentChoices; from: 'last' | 'settings' } {
  const last = (view.prefill ?? 'last') === 'last' ? view.lastUsed : undefined;
  return last
    ? { choices: last, from: 'last' }
    : { choices: { agent: view.agent, stages: view.stages }, from: 'settings' };
}

/**
 * Agent, provider, model and effort for the default and each stage. An empty choice keeps
 * what the settings say, and its label names that. `changed` runs after every edit.
 */
export function agentPicker(initial: AgentChoices, changed: () => void = () => {}) {
  let view: ConfigView | undefined;
  const state = rowsOf(initial.agent, initial.stages);
  const element = h('div', { class: 'agent-picker' });
  const found = discoveries((name) => {
    const p = view?.providers.find((x) => x.name === name);
    return p && savedProviderInput(p);
  });
  const providers = () => view?.providers.map((p) => p.name) ?? [];

  const savedDefault = () => resolveRow(rowOf(view!.agent), BUILT_IN);
  const fallback = (stage: AnalysisStage | undefined): Fallback => {
    if (!stage) return { base: savedDefault(), from: () => 'As in Settings' };
    const saved = resolveRow(rowOf(view!.stages[stage]), savedDefault());
    const d = state.agent;
    const own = (field: Field) =>
      field === 'provider' || field === 'model' ? !!(d.provider || d.model.trim()) : !!d[field];
    return {
      base: resolveRow(d, saved),
      from: (field) => (own(field) ? 'Same as default' : 'As in Settings'),
    };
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
      changed: (rebuild) => {
        if (rebuild) render();
        else table?.refresh();
        changed();
      },
    });
    replace(element, table.element);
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
