import type {
  AgentChoices,
  AgentSetting,
  AnalysisStage,
  ConfigView,
} from '../../shared/protocol.js';
import { h, replace } from '../dom.js';

const STAGES: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];

type Field = 'client' | 'model';
interface Choice {
  client: string;
  model: string;
}

/** The start dialog's choices, prefilled as the settings ask: the last start, or the settings. */
export function prefilled(view: ConfigView): { choices: AgentChoices; from: 'last' | 'settings' } {
  const last = (view.prefill ?? 'last') === 'last' ? view.lastUsed : undefined;
  return last
    ? { choices: last, from: 'last' }
    : { choices: { agent: view.agent, stages: view.stages }, from: 'settings' };
}

/**
 * Agent and model selects for the default and each stage. An empty choice keeps what the
 * settings say, and its label names that.
 */
export function agentPicker(initial: AgentChoices) {
  let view: ConfigView | undefined;
  const choice = (s: AgentSetting | undefined): Choice => ({
    client: s?.client ?? '',
    model: s?.model ?? '',
  });
  const state = {
    agent: choice(initial.agent),
    stages: Object.fromEntries(STAGES.map((s) => [s, choice(initial.stages[s])])) as Record<
      AnalysisStage,
      Choice
    >,
  };
  const element = h('div', { class: 'agent-picker' });

  const agentLabel = (id: string) => view?.options.agents.find((a) => a.id === id)?.label ?? id;
  const shown = (field: Field, value: string | undefined) =>
    field === 'client' ? agentLabel(value || 'claude') : value || 'the agent’s default model';
  /** What an empty select falls back to. */
  const fallback = (stage: AnalysisStage | undefined, field: Field) => {
    if (!stage) return `As in Settings (${shown(field, view!.agent[field])})`;
    if (state.agent[field]) return `Same as default (${shown(field, state.agent[field])})`;
    const saved = view!.stages[stage]?.[field] ?? view!.agent[field];
    return `As in Settings (${shown(field, saved)})`;
  };

  const select = (stage: AnalysisStage | undefined, field: Field) => {
    const target = stage ? state.stages[stage] : state.agent;
    const names =
      field === 'client' ? view!.options.agents.map((a) => a.id) : view!.models.map((m) => m.name);
    // A model configuration deleted since the last start is not offered.
    if (!names.includes(target[field])) target[field] = '';
    const control = h(
      'select',
      {
        'aria-label': `${field === 'client' ? 'Agent' : 'Model'} for ${stage ?? 'every stage'}`,
        onchange: (e: Event) => {
          target[field] = (e.target as HTMLSelectElement).value;
          // Stage labels name the default.
          if (!stage) render();
        },
      },
      h('option', { value: '' }, fallback(stage, field)),
      names.map((n) => h('option', { value: n }, field === 'client' ? agentLabel(n) : n)),
    );
    control.value = target[field];
    return control;
  };

  function render() {
    if (!view) return;
    const v = view;
    const row = (name: string, note: string, stage: AnalysisStage | undefined) =>
      h(
        'div',
        { class: `stage-row${stage ? '' : ' default-row'}` },
        h(
          'div',
          { class: 'stage-name' },
          h('b', null, name),
          h('span', { class: 'muted small' }, note),
        ),
        select(stage, 'client'),
        select(stage, 'model'),
      );
    replace(
      element,
      h(
        'div',
        { class: 'stage-table' },
        h(
          'div',
          { class: 'stage-row head-row' },
          h('span', null, 'Stage'),
          h('span', null, 'Agent'),
          h('span', null, 'Model'),
        ),
        row('Default', 'Every stage without its own choice', undefined),
        STAGES.map((s) => {
          const option = v.options.stages.find((o) => o.id === s);
          return row(option?.label ?? s, option?.description ?? '', s);
        }),
      ),
    );
  }

  return {
    element,
    /** New settings keep the choices that still exist. */
    show(next: ConfigView) {
      view = next;
      render();
    },
    value(): AgentChoices {
      const setting = (c: Choice): AgentSetting => ({
        ...(c.client ? { client: c.client } : {}),
        ...(c.model ? { model: c.model } : {}),
      });
      return {
        agent: setting(state.agent),
        stages: Object.fromEntries(
          STAGES.flatMap((s) => {
            const value = setting(state.stages[s]);
            return Object.keys(value).length ? [[s, value]] : [];
          }),
        ),
      };
    },
  };
}
