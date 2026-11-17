import type {
  AgentSetting,
  AnalysisStage,
  ConfigOption,
  ConfigView,
  DiscoverModelsResult,
  ProviderInput,
  ProviderView,
} from '../shared/protocol.js';
import { api } from './api.js';
import { combo } from './combo.js';
import { h, replace } from './dom.js';

export const STAGES: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];

/** One row as typed; empty fields fall back to the row's defaults. */
export interface AgentRow {
  client: string;
  provider: string;
  model: string;
  effort: string;
}

export interface AgentRows {
  agent: AgentRow;
  stages: Record<AnalysisStage, AgentRow>;
}

export type Field = keyof AgentRow;

/** What every row falls back to at last: Claude on its own login, its model and the pipeline's effort. */
export const BUILT_IN: Readonly<AgentRow> = {
  client: 'claude',
  provider: '',
  model: '',
  effort: '',
};

export const rowOf = (s: AgentSetting | undefined): AgentRow => ({
  client: s?.client ?? '',
  provider: s?.provider ?? '',
  model: s?.model ?? '',
  effort: s?.effort ?? '',
});

export const rowsOf = (agent: AgentSetting | undefined, stages: AgentRowsInput): AgentRows => ({
  agent: rowOf(agent),
  stages: Object.fromEntries(STAGES.map((s) => [s, rowOf(stages[s])])) as AgentRows['stages'],
});
type AgentRowsInput = Readonly<Partial<Record<AnalysisStage, AgentSetting>>>;

export function settingOf(r: AgentRow): AgentSetting {
  const client = r.client.trim();
  const provider = r.provider.trim();
  const model = r.model.trim();
  const effort = r.effort.trim();
  return {
    ...(client ? { client } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export const isEmpty = (r: AgentRow) => !Object.keys(settingOf(r)).length;

/**
 * The row's values over what it falls back to. A provider and model are taken together, as
 * the analysis does: a row that names either one does not inherit the other.
 */
export function resolveRow(row: AgentRow, base: Readonly<AgentRow>): AgentRow {
  const own = !!(row.provider || row.model.trim());
  return {
    client: row.client || base.client,
    provider: own ? row.provider : base.provider,
    model: own ? row.model.trim() : base.model,
    effort: row.effort || base.effort,
  };
}

/** Problems of one row, by field. */
export function rowProblems(row: AgentRow, providers: readonly string[]) {
  const problems: Partial<Record<'provider' | 'model', string>> = {};
  if (row.provider && !providers.includes(row.provider))
    problems.provider = 'Choose a defined provider';
  if (/[\r\n\0]/.test(row.model)) problems.model = 'One line only';
  else if (row.provider && !row.model.trim())
    problems.model = 'Enter the model the provider serves';
  return problems;
}

/** Problems of every row, keyed `agent.<field>` and `stage.<stage>.<field>`. */
export function tableProblems(rows: AgentRows, providers: readonly string[]) {
  const errors = new Map<string, string>();
  const add = (key: string, row: AgentRow) => {
    for (const [field, message] of Object.entries(rowProblems(row, providers)))
      errors.set(`${key}.${field}`, message);
  };
  add('agent', rows.agent);
  for (const s of STAGES) add(`stage.${s}`, rows.stages[s]);
  return errors;
}

/** The provider form a discovery sends for a saved provider; its key stays on the host. */
export function savedProviderInput(p: ProviderView): ProviderInput {
  return {
    name: p.name,
    previousName: p.name,
    ...(p.protocol ? { protocol: p.protocol } : {}),
    ...(p.baseURL ? { baseURL: p.baseURL } : {}),
    apiKey:
      p.apiKey.kind === 'env'
        ? { kind: 'env', name: p.apiKey.name }
        : p.apiKey.kind === 'stored'
          ? { kind: 'keep' }
          : { kind: 'none' },
  };
}

/** What a discovery found for a provider; every row on that provider offers it. */
export interface Discovery {
  busy: boolean;
  found?: readonly string[];
  message?: string;
  failed?: boolean;
}

/** Discoveries by provider name; `forget` drops a provider's after it is edited. */
export function discoveries(input: (provider: string) => ProviderInput | undefined) {
  const known = new Map<string, Discovery>();
  return {
    get: (provider: string) => known.get(provider),
    forget: (provider: string) => known.delete(provider),
    clear: () => known.clear(),
    /** Calls `done` once when the answer arrives, and before, to show the progress. */
    async run(provider: string, done: () => void) {
      const form = input(provider);
      if (!form) return;
      known.set(provider, { busy: true, message: 'Asking the provider…' });
      done();
      try {
        const { models } = await api.post<DiscoverModelsResult>('/api/config/models', {
          provider: form,
        });
        known.set(provider, {
          busy: false,
          found: models,
          message: `${models.length} models found. Choose one, or type any name.`,
        });
      } catch (e) {
        known.set(provider, { busy: false, failed: true, message: (e as Error).message });
      }
      done();
    },
  };
}

export type Discoveries = ReturnType<typeof discoveries>;

/** What a row's empty fields mean. */
export interface Fallback {
  /** The values they resolve to. */
  readonly base: Readonly<AgentRow>;
  /** Names where they come from, such as `Default`; none means built-in defaults. */
  readonly from: (field: Field) => string | undefined;
}

export interface AgentTableOptions {
  readonly view: ConfigView;
  readonly rows: AgentRows;
  readonly providers: () => readonly string[];
  readonly discoveries: Discoveries;
  readonly fallback: (stage: AnalysisStage | undefined) => Fallback;
  /** `rebuild` asks for a new table, after a change that alters its controls. */
  readonly changed: (rebuild: boolean) => void;
  /** Label of the row for every stage. */
  readonly defaultLabel?: string;
}

const optionLabel = (options: readonly ConfigOption[], id: string) =>
  options.find((o) => o.id === id)?.label ?? id;

/**
 * Agent, provider, model and effort for the default and each stage. Typing only refreshes
 * labels; `refresh` does the same after outside changes.
 */
export function agentTable(o: AgentTableOptions) {
  const { view } = o;
  const refreshers: (() => void)[] = [];
  const agentLabel = (id: string) => optionLabel(view.options.agents, id);
  const effortLabel = (id: string) => optionLabel(view.options.efforts, id).toLowerCase();

  function row(stage: AnalysisStage | undefined): HTMLElement {
    const r = stage ? o.rows.stages[stage] : o.rows.agent;
    const where = stage ? (view.options.stages.find((s) => s.id === stage)?.label ?? stage) : '';
    const scope = stage ? `for ${where}` : 'for every stage';
    const labelled = (field: Field, shown: string, own: string) => {
      const from = o.fallback(stage).from(field);
      return from ? `${from} (${shown})` : own;
    };

    const client = h('select', {
      'aria-label': `Agent ${scope}`,
      onchange: () => {
        r.client = client.value;
        o.changed(false);
      },
    });
    replace(
      client,
      h('option', { value: '' }),
      view.options.agents.map((a) => h('option', { value: a.id }, a.label)),
    );
    client.value = r.client;

    const provider = h('select', {
      'aria-label': `Provider ${scope}`,
      onchange: () => {
        r.provider = provider.value;
        o.changed(true);
      },
    });
    const names = o.providers();
    // A provider deleted since is not offered; the row shows the problem until it is changed.
    const listed = r.provider && !names.includes(r.provider) ? [...names, r.provider] : names;
    replace(
      provider,
      h('option', { value: '' }),
      listed.map((n) => h('option', { value: n }, n)),
    );
    provider.value = r.provider;

    const found = r.provider ? o.discoveries.get(r.provider) : undefined;
    const model = h('input', {
      type: 'text',
      value: r.model,
      spellcheck: 'false',
      autocomplete: 'off',
      'aria-label': `Model ${scope}`,
      oninput: () => {
        r.model = model.value;
        o.changed(false);
      },
    });
    const discover =
      r.provider &&
      h(
        'button',
        {
          type: 'button',
          class: 'button small',
          disabled: !!found?.busy,
          title: `Ask ${r.provider} which models it serves`,
          onclick: () => void o.discoveries.run(r.provider, () => o.changed(true)),
        },
        found?.busy ? 'Discovering…' : 'Discover models',
      );

    const effort = h('select', {
      'aria-label': `Thinking effort ${scope}`,
      onchange: () => {
        r.effort = effort.value;
        o.changed(false);
      },
    });
    replace(
      effort,
      h('option', { value: '' }),
      view.options.efforts.map((e) => h('option', { value: e.id }, e.label)),
    );
    effort.value = r.effort;

    const providerError = h('div', { class: 'field-error', hidden: true });
    const modelError = h('div', { class: 'field-error', hidden: true });
    refreshers.push(() => {
      const { base } = o.fallback(stage);
      client.options[0]!.textContent = labelled(
        'client',
        agentLabel(base.client),
        agentLabel(BUILT_IN.client),
      );
      const ownModel = !!r.model.trim();
      provider.options[0]!.textContent = ownModel
        ? 'Agent’s own login'
        : labelled('provider', base.provider || 'agent’s own login', 'Agent’s own login');
      model.placeholder = r.provider
        ? 'Model name'
        : labelled(
            'model',
            [base.provider, base.model || 'agent’s default model'].filter(Boolean).join(' · '),
            'Agent’s default model',
          );
      effort.options[0]!.textContent = labelled(
        'effort',
        base.effort ? effortLabel(base.effort) : 'pipeline decides',
        'Pipeline decides',
      );
      const problems = rowProblems(r, o.providers());
      providerError.textContent = problems.provider ?? '';
      providerError.hidden = !problems.provider;
      modelError.textContent = problems.model ?? '';
      modelError.hidden = !problems.model;
    });

    const description = stage
      ? (view.options.stages.find((s) => s.id === stage)?.description ?? '')
      : 'Every stage without its own choice';
    return h(
      'div',
      { class: `stage-row${stage ? '' : ' default-row'}` },
      h(
        'div',
        { class: 'stage-name' },
        h('b', null, stage ? where : (o.defaultLabel ?? 'Default')),
        h('span', { class: 'muted small' }, description),
      ),
      client,
      h('div', null, provider, providerError),
      h(
        'div',
        { class: 'model-cell' },
        h('div', { class: 'inline tight' }, combo(model, found?.found ?? []), discover),
        found?.message &&
          h('div', { class: `discovery${found.failed ? ' failed' : ''}` }, found.message),
        modelError,
      ),
      effort,
    );
  }

  const element = h(
    'div',
    { class: 'stage-table agent-table' },
    h(
      'div',
      { class: 'stage-row head-row' },
      h('span', null, 'Stage'),
      h('span', null, 'Agent'),
      h('span', null, 'Provider'),
      h('span', null, 'Model'),
      h('span', null, 'Thinking effort'),
    ),
    row(undefined),
    STAGES.map((s) => row(s)),
  );
  const refresh = () => refreshers.forEach((r) => r());
  refresh();
  return { element, refresh };
}
