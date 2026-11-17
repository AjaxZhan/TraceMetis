import type {
  AnalysisStage,
  ApiKeyInput,
  ConfigInput,
  ConfigOption,
  ConfigView,
  DiscoverModelsResult,
  ProviderInput,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { h, replace, toast, type Child } from '../dom.js';

interface DraftProvider {
  name: string;
  previousName?: string;
  protocol: string;
  baseURL: string;
  key: 'none' | 'env' | 'stored' | 'value';
  env: string;
  value: string;
  /** Hint of the key stored when loaded. */
  stored?: string;
  /** Variable name when loaded, and whether the service process has it. */
  loadedEnv?: string;
  envPresent?: boolean;
}

interface DraftModel {
  name: string;
  provider: string;
  model: string;
  effort: string;
}

interface DraftAgent {
  client: string;
  model: string;
}

interface Draft {
  engine: string;
  agent: DraftAgent;
  stages: Record<AnalysisStage, DraftAgent>;
  providers: DraftProvider[];
  models: DraftModel[];
}

/** What a discovery found for a model card; kept out of the draft so it never marks it dirty. */
interface Discovery {
  busy: boolean;
  found?: readonly string[];
  message?: string;
  failed?: boolean;
}

const STAGES: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];
const NAME = /^[a-zA-Z][\w-]{0,63}$/;
const ENV = /^[A-Za-z_][A-Za-z0-9_]*$/;

function draftOf(view: ConfigView): Draft {
  const agent = (s: { client?: string; model?: string } | undefined): DraftAgent => ({
    client: s?.client ?? '',
    model: s?.model ?? '',
  });
  return {
    engine: view.engine ?? '',
    agent: agent(view.agent),
    stages: Object.fromEntries(STAGES.map((s) => [s, agent(view.stages[s])])) as Draft['stages'],
    providers: view.providers.map((p) => ({
      name: p.name,
      previousName: p.name,
      protocol: p.protocol ?? '',
      baseURL: p.baseURL ?? '',
      key: p.apiKey.kind,
      env: p.apiKey.kind === 'env' ? p.apiKey.name : '',
      value: '',
      ...(p.apiKey.kind === 'stored' ? { stored: p.apiKey.hint } : {}),
      ...(p.apiKey.kind === 'env'
        ? { loadedEnv: p.apiKey.name, envPresent: p.apiKey.present }
        : {}),
    })),
    models: view.models.map((m) => ({
      name: m.name,
      provider: m.provider ?? '',
      model: m.model ?? '',
      effort: m.effort ?? '',
    })),
  };
}

const opt = (value: string) => value.trim() || undefined;

function providerInput(p: DraftProvider): ProviderInput {
  const apiKey: ApiKeyInput =
    p.key === 'env'
      ? { kind: 'env', name: p.env.trim() }
      : p.key === 'value'
        ? { kind: 'value', value: p.value }
        : p.key === 'stored'
          ? { kind: 'keep' }
          : { kind: 'none' };
  const protocol = opt(p.protocol);
  const baseURL = opt(p.baseURL);
  return {
    name: p.name.trim(),
    ...(p.previousName ? { previousName: p.previousName } : {}),
    ...(protocol ? { protocol } : {}),
    ...(baseURL ? { baseURL } : {}),
    apiKey,
  };
}

function inputOf(draft: Draft): ConfigInput {
  const agent = (a: DraftAgent) => {
    const client = opt(a.client);
    const model = opt(a.model);
    return { ...(client ? { client } : {}), ...(model ? { model } : {}) };
  };
  const engine = opt(draft.engine);
  return {
    ...(engine ? { engine } : {}),
    agent: agent(draft.agent),
    stages: Object.fromEntries(
      STAGES.flatMap((s) => {
        const setting = agent(draft.stages[s]);
        return Object.keys(setting).length ? [[s, setting]] : [];
      }),
    ),
    providers: draft.providers.map(providerInput),
    models: draft.models.map((m) => {
      const provider = opt(m.provider);
      const model = opt(m.model);
      const effort = opt(m.effort);
      return {
        name: m.name.trim(),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      };
    }),
  };
}

function validURL(text: string) {
  try {
    const url = new URL(text);
    return (
      /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    );
  } catch {
    return false;
  }
}

function problems(draft: Draft): Map<string, string> {
  const errors = new Map<string, string>();
  const names = (kind: string, list: readonly { name: string }[]) => {
    const seen = new Set<string>();
    list.forEach((item, i) => {
      const name = item.name.trim();
      if (!NAME.test(name))
        errors.set(`${kind}.${i}.name`, 'Use a letter, then letters, digits, - or _ (up to 64)');
      else if (seen.has(name)) errors.set(`${kind}.${i}.name`, `Another ${kind} has this name`);
      seen.add(name);
    });
    return seen;
  };
  const providers = names('provider', draft.providers);
  const models = names('model', draft.models);
  draft.providers.forEach((p, i) => {
    if (p.baseURL.trim() && !validURL(p.baseURL.trim()))
      errors.set(
        `provider.${i}.baseURL`,
        'An http(s) address without credentials, query or fragment',
      );
    if (p.key === 'env' && !ENV.test(p.env.trim()))
      errors.set(`provider.${i}.env`, 'A variable name such as TEAM_MODEL_KEY');
    if (p.key === 'value' && (!p.value || /[\r\n\0]/.test(p.value)))
      errors.set(`provider.${i}.value`, 'Paste the key on one line');
  });
  draft.models.forEach((m, i) => {
    if (!m.model.trim()) errors.set(`model.${i}.model`, 'Enter or choose a model name');
    else if (/[\r\n\0]/.test(m.model)) errors.set(`model.${i}.model`, 'One line only');
    if (m.provider && !providers.has(m.provider))
      errors.set(`model.${i}.provider`, 'Choose a defined provider');
  });
  for (const [key, agent] of [
    ['agent', draft.agent],
    ...STAGES.map((s) => [`stage.${s}`, draft.stages[s]] as const),
  ] as const)
    if (agent.model && !models.has(agent.model))
      errors.set(`${key}.model`, 'Choose a defined model');
  return errors;
}

function preview(draft: Draft): string {
  const input = inputOf(draft);
  const out: Record<string, unknown> = {};
  if (input.engine) out.engine = input.engine;
  if (Object.keys(input.agent).length) out.agent = input.agent;
  if (Object.keys(input.stages).length) out.stages = input.stages;
  if (input.providers.length)
    out.providers = Object.fromEntries(
      input.providers.map((p) => [
        p.name,
        {
          ...(p.protocol ? { protocol: p.protocol } : {}),
          ...(p.baseURL ? { baseURL: p.baseURL } : {}),
          ...(p.apiKey.kind === 'env'
            ? { apiKey: { env: p.apiKey.name } }
            : p.apiKey.kind === 'none'
              ? {}
              : { apiKey: '•••••••• (stored in the file)' }),
        },
      ]),
    );
  if (input.models.length)
    out.models = Object.fromEntries(input.models.map(({ name, ...rest }) => [name, rest] as const));
  return JSON.stringify(out, null, 2);
}

export const settingsPage: Page = (container, ctx) => {
  let view: ConfigView | undefined;
  let draft: Draft | undefined;
  let saved = '';
  let saving = false;
  let discoveries = new WeakMap<DraftModel, Discovery>();
  const selected = new WeakMap<HTMLSelectElement, () => string>();
  const body = h('div', { class: 'settings' }, h('p', { class: 'muted' }, 'Loading…'));
  const status = h('span', { class: 'save-status' });
  const save = h('button', { class: 'button primary', onclick: () => void submit() }, 'Save');
  const discard = h(
    'button',
    {
      class: 'button quiet',
      onclick: () => {
        if (view) draft = draftOf(view);
        render();
      },
    },
    'Discard changes',
  );
  container.append(
    h(
      'div',
      { class: 'page-head' },
      h('h1', null, 'Settings'),
      h('span', { class: 'grow' }),
      status,
    ),
    body,
    h(
      'div',
      { class: 'save-bar' },
      h('span', { class: 'muted small path-note' }),
      h('span', { class: 'grow' }),
      discard,
      save,
    ),
  );

  const dirty = () => !!draft && JSON.stringify(draft) !== saved;

  function loaded(next: ConfigView) {
    view = next;
    draft = draftOf(next);
    saved = JSON.stringify(draft);
    discoveries = new WeakMap();
  }

  async function load() {
    try {
      loaded(await api.get<ConfigView>('/api/config'));
      render();
    } catch (error) {
      body.replaceChildren(h('p', { class: 'warn' }, (error as Error).message));
    }
  }

  async function submit() {
    if (!draft || saving) return;
    saving = true;
    update();
    try {
      loaded(await api.put<ConfigView>('/api/config', inputOf(draft)));
      toast('Settings saved');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      saving = false;
      render();
    }
  }

  const label = (options: readonly ConfigOption[], id: string) =>
    options.find((o) => o.id === id)?.label ?? id;

  /** What an empty choice falls back to, shown in the selects that offer it. */
  const fallback = (kind: 'client' | 'model', select: HTMLSelectElement) => {
    const d = draft!;
    if (select.dataset.scope === 'default')
      return kind === 'client' ? 'Claude' : 'The agent’s default model';
    const client = d.agent.client || 'claude';
    return kind === 'client'
      ? `Default (${label(view!.options.agents, client)})`
      : `Default (${d.agent.model || 'agent’s default'})`;
  };

  /** Refreshes the save bar, preview and name lists without rebuilding inputs. */
  function update() {
    if (!draft || !view) return;
    const errors = problems(draft);
    save.disabled = saving || !dirty() || errors.size > 0;
    discard.disabled = saving || !dirty();
    status.textContent = saving
      ? 'Saving…'
      : dirty()
        ? 'Unsaved changes'
        : view.exists
          ? 'Saved'
          : 'Using defaults';
    status.className = `save-status${dirty() ? ' dirty' : ''}`;
    for (const element of body.querySelectorAll<HTMLElement>('[data-error]')) {
      const message = errors.get(element.dataset.error!);
      element.textContent = message ?? '';
      element.hidden = !message;
    }
    const pre = body.querySelector('.json-preview');
    if (pre) pre.textContent = preview(draft);
    for (const select of body.querySelectorAll<HTMLSelectElement>('select[data-list]')) {
      const current = selected.get(select)?.() ?? select.value;
      const kind = select.dataset.list as 'providers' | 'models' | 'clients';
      const names =
        kind === 'clients'
          ? view.options.agents.map((a) => a.id)
          : (kind === 'providers' ? draft.providers : draft.models)
              .map((s) => s.name.trim())
              .filter(Boolean);
      const empty =
        select.dataset.empty ?? fallback(kind === 'clients' ? 'client' : 'model', select);
      replace(
        select,
        h('option', { value: '' }, empty),
        names.map((n) =>
          h('option', { value: n }, kind === 'clients' ? label(view!.options.agents, n) : n),
        ),
      );
      select.value = names.includes(current) ? current : '';
    }
  }

  const error = (key: string) =>
    h('div', { class: 'field-error', 'data-error': key, hidden: true });

  const field = (name: string, help: Child, control: Child, errorKey?: string) =>
    h(
      'div',
      { class: 'field' },
      h('label', null, name),
      h('div', { class: 'control' }, control, errorKey && error(errorKey)),
      help && h('div', { class: 'help' }, help),
    );

  const text = (value: string, set: (v: string) => void, attrs: Record<string, string> = {}) =>
    h('input', {
      type: 'text',
      value,
      spellcheck: 'false',
      autocomplete: 'off',
      ...attrs,
      oninput: (e: Event) => {
        set((e.target as HTMLInputElement).value);
        update();
      },
    });

  const choices = (
    options: readonly ConfigOption[],
    value: string,
    defaultId: string,
    set: (v: string) => void,
  ) =>
    h(
      'div',
      { class: 'choices', role: 'radiogroup' },
      options.map((o) =>
        h(
          'button',
          {
            type: 'button',
            role: 'radio',
            class: `choice${(value || defaultId) === o.id ? ' on' : ''}`,
            'aria-checked': String((value || defaultId) === o.id),
            onclick: () => {
              set(o.id === defaultId ? '' : o.id);
              render();
            },
          },
          h('b', null, o.label, o.id === defaultId && h('span', { class: 'chip' }, 'default')),
          h('span', null, o.description),
        ),
      ),
    );

  /** A select over a list that `update` keeps current; `empty` is the label of no choice. */
  const listSelect = (
    list: 'providers' | 'models' | 'clients',
    get: () => string,
    set: (v: string) => void,
    attrs: Record<string, string> = {},
  ) => {
    const select = h('select', {
      'data-list': list,
      ...attrs,
      onchange: (e: Event) => {
        set((e.target as HTMLSelectElement).value);
        update();
        if (list === 'providers' || attrs['data-scope'] === 'default') render();
      },
    });
    selected.set(select, get);
    return select;
  };

  /** Renames move every reference along, so a renamed provider or model stays selected. */
  const renameProvider = (p: DraftProvider, name: string) => {
    for (const m of draft!.models) if (m.provider === p.name) m.provider = name;
    p.name = name;
  };
  const renameModel = (m: DraftModel, name: string) => {
    const d = draft!;
    for (const a of [d.agent, ...STAGES.map((s) => d.stages[s])])
      if (a.model === m.name) a.model = name;
    m.name = name;
  };

  const issuesFor = (prefix: string) =>
    view!.issues.filter((i) => i.field === prefix || i.field.startsWith(prefix + '.'));
  const issueList = (list: readonly { message: string }[]) =>
    list.length > 0 &&
    h(
      'ul',
      { class: 'issues' },
      list.map((i) => h('li', null, i.message)),
    );

  function providerCard(p: DraftProvider, i: number): HTMLElement {
    const keyTabs = (['none', 'env', p.stored !== undefined ? 'stored' : 'value'] as const).map(
      (mode) =>
        h(
          'button',
          {
            type: 'button',
            class: (
              mode === 'value' || mode === 'stored'
                ? p.key === 'stored' || p.key === 'value'
                : p.key === mode
            )
              ? 'on'
              : '',
            onclick: () => {
              p.key = mode;
              render();
            },
          },
          mode === 'none' ? 'None' : mode === 'env' ? 'Environment variable' : 'Store in file',
        ),
    );
    let keyControl: Child = h(
      'span',
      { class: 'muted small' },
      'Requests carry no key; the endpoint must not need one.',
    );
    if (p.key === 'env')
      keyControl = h(
        'div',
        { class: 'inline' },
        text(p.env, (v) => (p.env = v), {
          placeholder: 'TEAM_MODEL_KEY',
          'aria-label': 'Variable name',
        }),
        p.loadedEnv !== undefined &&
          p.env.trim() === p.loadedEnv &&
          h(
            'span',
            { class: `presence ${p.envPresent ? 'ok' : 'missing'}` },
            p.envPresent ? 'set in this environment' : 'not set where this service runs',
          ),
        error(`provider.${i}.env`),
      );
    else if (p.key === 'stored')
      keyControl = h(
        'div',
        { class: 'inline' },
        h('span', { class: 'stored' }, `A key is stored (${p.stored})`),
        h(
          'button',
          {
            type: 'button',
            class: 'button small quiet',
            onclick: () => {
              p.key = 'value';
              p.value = '';
              render();
            },
          },
          'Replace',
        ),
      );
    else if (p.key === 'value')
      keyControl = h(
        'div',
        { class: 'inline' },
        h('input', {
          type: 'password',
          value: p.value,
          autocomplete: 'off',
          placeholder: 'Paste the API key',
          'aria-label': 'API key',
          oninput: (e: Event) => {
            p.value = (e.target as HTMLInputElement).value;
            update();
          },
        }),
        p.stored !== undefined &&
          h(
            'button',
            {
              type: 'button',
              class: 'button small quiet',
              onclick: () => {
                p.key = 'stored';
                p.value = '';
                render();
              },
            },
            'Keep the stored key',
          ),
        error(`provider.${i}.value`),
      );

    const protocol = h(
      'select',
      {
        'aria-label': 'Protocol',
        onchange: (e: Event) => {
          p.protocol = (e.target as HTMLSelectElement).value;
          render();
        },
      },
      h('option', { value: '' }, 'Choose a protocol'),
      view!.options.protocols.map((t) => h('option', { value: t.id }, t.label)),
    );
    protocol.value = p.protocol;
    const help = view!.options.protocols.find((t) => t.id === p.protocol)?.description;

    return h(
      'article',
      { class: 'service-card' },
      h(
        'div',
        { class: 'service-head' },
        text(p.name, (v) => renameProvider(p, v), {
          class: 'service-name',
          placeholder: 'name',
          'aria-label': 'Provider name',
        }),
        h('span', { class: 'grow' }),
        h(
          'button',
          {
            type: 'button',
            class: 'button small quiet danger',
            onclick: () => {
              draft!.providers.splice(i, 1);
              for (const m of draft!.models) if (m.provider === p.name) m.provider = '';
              render();
            },
          },
          'Remove',
        ),
      ),
      error(`provider.${i}.name`),
      field('Protocol', help ?? 'The API the endpoint speaks.', protocol),
      field(
        'Address',
        'Base URL of the endpoint, such as https://gateway.example.org',
        text(p.baseURL, (v) => (p.baseURL = v), { placeholder: 'https://…', inputmode: 'url' }),
        `provider.${i}.baseURL`,
      ),
      field(
        'API key',
        p.key === 'value'
          ? 'Saved in the configuration file with owner-only permissions; the browser never receives it back.'
          : null,
        h('div', null, h('div', { class: 'seg small' }, keyTabs), keyControl),
      ),
      issueList(issuesFor(`providers.${p.previousName ?? p.name}`)),
    );
  }

  async function discover(m: DraftModel) {
    const provider = draft!.providers.find((p) => p.name === m.provider);
    if (!provider) return;
    discoveries.set(m, { busy: true, message: 'Asking the provider…' });
    render();
    try {
      const { models } = await api.post<DiscoverModelsResult>('/api/config/models', {
        provider: providerInput(provider),
      });
      discoveries.set(m, {
        busy: false,
        found: models,
        message: `${models.length} models found. Choose one, or type any name.`,
      });
    } catch (e) {
      discoveries.set(m, { busy: false, failed: true, message: (e as Error).message });
    }
    render();
  }

  function modelCard(m: DraftModel, i: number): HTMLElement {
    const found = discoveries.get(m);
    const listId = `models-${i}`;
    const nameInput = text(m.model, (v) => (m.model = v), {
      placeholder: m.provider ? 'claude-sonnet-4-5, gpt-5, …' : 'opus, gpt-5, …',
      list: listId,
      'aria-label': 'Model name',
    });
    const picker =
      found?.found?.length &&
      h(
        'select',
        {
          'aria-label': 'Discovered models',
          onchange: (e: Event) => {
            const value = (e.target as HTMLSelectElement).value;
            if (!value) return;
            m.model = value;
            nameInput.value = value;
            update();
          },
        },
        h('option', { value: '' }, `Choose from ${found.found.length} discovered models…`),
        found.found.map((name) => h('option', { value: name }, name)),
      );
    if (picker && found.found!.includes(m.model)) picker.value = m.model;
    const effort = h(
      'select',
      {
        'aria-label': 'Thinking effort',
        onchange: (e: Event) => {
          m.effort = (e.target as HTMLSelectElement).value;
          update();
        },
      },
      h('option', { value: '' }, 'Per stage (the pipeline decides)'),
      view!.options.efforts.map((o) => h('option', { value: o.id }, o.label)),
    );
    effort.value = m.effort;
    return h(
      'article',
      { class: 'service-card' },
      h(
        'div',
        { class: 'service-head' },
        text(m.name, (v) => renameModel(m, v), {
          class: 'service-name',
          placeholder: 'name',
          'aria-label': 'Model configuration name',
        }),
        h('span', { class: 'grow' }),
        h(
          'button',
          {
            type: 'button',
            class: 'button small quiet danger',
            onclick: () => {
              const d = draft!;
              d.models.splice(i, 1);
              for (const a of [d.agent, ...STAGES.map((s) => d.stages[s])])
                if (a.model === m.name) a.model = '';
              render();
            },
          },
          'Remove',
        ),
      ),
      error(`model.${i}.name`),
      field(
        'Provider',
        'Without a provider, the agent’s own login serves the model.',
        listSelect(
          'providers',
          () => m.provider,
          (v) => (m.provider = v),
          {
            'data-empty': 'Agent’s own login',
            'aria-label': 'Provider',
          },
        ),
        `model.${i}.provider`,
      ),
      field(
        'Model name',
        m.provider
          ? 'Discover lists what the provider serves; any name can be typed, listed or not.'
          : 'The name the agent accepts, such as an alias of its own login.',
        h(
          'div',
          null,
          h(
            'div',
            { class: 'inline tight' },
            nameInput,
            m.provider &&
              h(
                'button',
                {
                  type: 'button',
                  class: 'button small',
                  disabled: !!found?.busy,
                  title: 'Ask the provider which models it serves',
                  onclick: () => void discover(m),
                },
                found?.busy ? 'Discovering…' : 'Discover models',
              ),
          ),
          h(
            'datalist',
            { id: listId },
            (found?.found ?? []).map((name) => h('option', { value: name })),
          ),
          picker && h('div', { class: 'inline' }, picker),
          found?.message &&
            h('div', { class: `discovery${found.failed ? ' failed' : ''}` }, found.message),
        ),
        `model.${i}.model`,
      ),
      field(
        'Thinking effort',
        'Applies to every call on this model. Only Claude and the Codex command honor it.',
        effort,
      ),
      issueList(issuesFor(`models.${m.name}`)),
    );
  }

  function stageRow(stage: AnalysisStage): HTMLElement {
    const d = draft!;
    const option = view!.options.stages.find((s) => s.id === stage);
    const setting = d.stages[stage];
    return h(
      'div',
      { class: 'stage-row' },
      h(
        'div',
        { class: 'stage-name' },
        h('b', null, option?.label ?? stage),
        h('span', { class: 'muted small' }, option?.description ?? ''),
      ),
      listSelect(
        'clients',
        () => setting.client,
        (v) => (setting.client = v),
        {
          'aria-label': `Agent for ${option?.label ?? stage}`,
        },
      ),
      h(
        'div',
        null,
        listSelect(
          'models',
          () => setting.model,
          (v) => (setting.model = v),
          {
            'aria-label': `Model for ${option?.label ?? stage}`,
          },
        ),
        error(`stage.${stage}.model`),
      ),
    );
  }

  function render() {
    if (!draft || !view) return;
    const d = draft;
    const v = view;
    const topIssues = v.issues.filter(
      (i) => !i.field.startsWith('providers.') && !i.field.startsWith('models.'),
    );
    container.querySelector('.path-note')!.textContent = v.path;
    replace(
      body,
      !v.exists &&
        h(
          'div',
          { class: 'banner' },
          'No configuration file yet. TraceMetis uses each agent’s own login and settings until you save changes here.',
        ),
      issueList(topIssues),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Analysis agents'),
        h(
          'p',
          { class: 'muted' },
          'Turning the log into actions is mechanical. The other stages each run on a coding agent and a model; a stage without its own choice uses the default.',
        ),
        field(
          'Default agent',
          null,
          choices(v.options.agents, d.agent.client, 'claude', (x) => (d.agent.client = x)),
        ),
        field(
          'Default model',
          'A model configuration below, or the model the agent is set up with.',
          listSelect(
            'models',
            () => d.agent.model,
            (x) => (d.agent.model = x),
            {
              'data-scope': 'default',
              'aria-label': 'Default model',
            },
          ),
          'agent.model',
        ),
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
          STAGES.map(stageRow),
        ),
        h(
          'details',
          { class: 'advanced' },
          h('summary', null, 'Advanced'),
          field(
            'Engine for analyze-goals',
            'The complete analyze command and this web service always use AnyAgent.',
            choices(v.options.engines, d.engine, 'anyagent', (x) => (d.engine = x)),
          ),
        ),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Models'),
        h(
          'p',
          { class: 'muted' },
          'A model configuration names a model, the provider that serves it and its thinking effort. Agents pick one by name.',
        ),
        h('div', { class: 'services' }, d.models.map(modelCard)),
        h(
          'button',
          {
            type: 'button',
            class: 'button',
            onclick: () => {
              let n = d.models.length + 1;
              while (d.models.some((m) => m.name === `model${n}`)) n++;
              d.models.push({
                name: `model${n}`,
                provider: d.providers.length === 1 ? d.providers[0]!.name : '',
                model: '',
                effort: '',
              });
              render();
            },
          },
          '+ Add a model',
        ),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Providers'),
        h(
          'p',
          { class: 'muted' },
          'Optional. By default the agent uses its own login. A provider sends requests through an API gateway or another compatible endpoint. Claude needs an Anthropic Messages endpoint; Codex needs a Responses endpoint.',
        ),
        h('div', { class: 'services' }, d.providers.map(providerCard)),
        h(
          'button',
          {
            type: 'button',
            class: 'button',
            onclick: () => {
              let n = d.providers.length + 1;
              while (d.providers.some((p) => p.name === `provider${n}`)) n++;
              d.providers.push({
                name: `provider${n}`,
                protocol: '',
                baseURL: '',
                key: 'env',
                env: '',
                value: '',
              });
              render();
            },
          },
          '+ Add a provider',
        ),
      ),
      h(
        'details',
        { class: 'card preview' },
        h('summary', null, 'File preview'),
        h(
          'p',
          { class: 'muted small' },
          'What Save writes to the configuration file. Stored keys are hidden here.',
        ),
        h('pre', { class: 'json-preview' }),
      ),
    );
    update();
  }

  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (dirty()) event.preventDefault();
  };
  window.addEventListener('beforeunload', beforeUnload);
  const off = ctx.on((event) => {
    if (event.type === 'config' && !dirty() && !saving) void load();
  });
  void load();
  return () => {
    off();
    window.removeEventListener('beforeunload', beforeUnload);
  };
};
