import type {
  AnalysisStage,
  ApiKeyInput,
  BudgetField,
  BudgetName,
  Budgets,
  ConfigInput,
  ConfigOption,
  ConfigView,
  DiscoverModelsResult,
  ProviderInput,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { combo } from '../combo.js';
import { h, modal, replace, toast, type Child } from '../dom.js';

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
  previousName?: string;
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
  /** Empty means `last`, the default. */
  prefill: string;
  agent: DraftAgent;
  stages: Record<AnalysisStage, DraftAgent>;
  providers: DraftProvider[];
  models: DraftModel[];
  /** The fields each budget has, as typed; empty means the default. */
  budgets: Record<BudgetName, Partial<Record<BudgetField, string>>>;
}

/** What a discovery found for a model card; kept out of the draft so it never marks it dirty. */
interface Discovery {
  busy: boolean;
  found?: readonly string[];
  message?: string;
  failed?: boolean;
}

const STAGES: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];
const PREFILL_OPTIONS: readonly ConfigOption[] = [
  {
    id: 'last',
    label: 'The last choices',
    description:
      'The agents and models of the last analysis you started; these settings until there is one.',
  },
  {
    id: 'settings',
    label: 'The settings below',
    description: 'The default and stage choices below, every time.',
  },
];
const BUDGET_NAMES: readonly BudgetName[] = ['goals', 'presentation'];
const BUDGET_FIELDS: readonly BudgetField[] = [
  'maxModelCalls',
  'maxInputTokens',
  'maxOutputTokens',
  'maxRepairRounds',
];
const BUDGET_ROWS: Record<BudgetName, { label: string; description: string }> = {
  goals: {
    label: 'Goal analysis',
    description: 'Each batch’s labeling, each consolidation and each naming pass.',
  },
  presentation: {
    label: 'Detail cards',
    description: 'All the cards of one run together.',
  },
};
const BUDGET_COLUMNS: Record<BudgetField, string> = {
  maxModelCalls: 'Model calls',
  maxInputTokens: 'Input tokens',
  maxOutputTokens: 'Output tokens',
  maxRepairRounds: 'Repair rounds',
};
/** The problem keys each section's fields report, so its link can show a problem. */
const SECTION_ERRORS: Record<string, readonly string[]> = {
  'settings-agents': ['agent.', 'stage.'],
  'settings-budgets': ['budget.'],
  'settings-models': ['model.'],
  'settings-providers': ['provider.'],
};
const NAME = /^[a-zA-Z][\w-]{0,63}$/;
const ENV = /^[A-Za-z_][A-Za-z0-9_]*$/;

function budgetDraft(view: ConfigView): Draft['budgets'] {
  return Object.fromEntries(
    BUDGET_NAMES.map((b) => [
      b,
      Object.fromEntries(
        BUDGET_FIELDS.filter((f) => view.options.budgets[b]?.[f] !== undefined).map((f) => {
          const value = view.budgets[b]?.[f];
          return [f, value === undefined ? '' : String(value)];
        }),
      ),
    ]),
  ) as Draft['budgets'];
}

function budgetsOf(draft: Draft): Budgets {
  return Object.fromEntries(
    BUDGET_NAMES.flatMap((b) => {
      const set = Object.entries(draft.budgets[b])
        .filter(([, v]) => v.trim())
        .map(([f, v]) => [f, Number(v.trim())] as const);
      return set.length ? [[b, Object.fromEntries(set)]] : [];
    }),
  );
}

function draftOf(view: ConfigView): Draft {
  const agent = (s: { client?: string; model?: string } | undefined): DraftAgent => ({
    client: s?.client ?? '',
    model: s?.model ?? '',
  });
  return {
    engine: view.engine ?? '',
    prefill: view.prefill ?? '',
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
      previousName: m.name,
      provider: m.provider ?? '',
      model: m.model ?? '',
      effort: m.effort ?? '',
    })),
    budgets: budgetDraft(view),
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
  const prefill = draft.prefill === 'last' || draft.prefill === 'settings' ? draft.prefill : '';
  return {
    ...(engine ? { engine } : {}),
    ...(prefill ? { prefill } : {}),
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
    budgets: budgetsOf(draft),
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
  for (const b of BUDGET_NAMES)
    for (const [f, value] of Object.entries(draft.budgets[b])) {
      const least = f === 'maxRepairRounds' ? 0 : 1;
      const text = value.trim();
      if (text && (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || +text < least))
        errors.set(`budget.${b}.${f}`, `A whole number of at least ${least}`);
    }
  return errors;
}

function preview(draft: Draft): string {
  const input = inputOf(draft);
  const out: Record<string, unknown> = {};
  if (input.engine) out.engine = input.engine;
  if (input.prefill) out.prefill = input.prefill;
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
  if (input.budgets && Object.keys(input.budgets).length) out.budgets = input.budgets;
  return JSON.stringify(out, null, 2);
}

type Kind = 'provider' | 'model';
type Item = DraftProvider | DraftModel;
const itemsOf = (d: Draft, kind: Kind): Item[] => (kind === 'provider' ? d.providers : d.models);

/**
 * The saved configuration with one item of the draft saved or deleted, in the draft's order.
 * Unsaved edits to other items are left out; references follow a rename or a deletion.
 */
function savingOne(saved: Draft, draft: Draft, kind: Kind, item: Item, remove: boolean): Draft {
  const base = structuredClone(saved);
  const old = itemsOf(base, kind);
  const byName = new Map(old.map((s) => [s.name, s]));
  const used = new Set<Item>();
  const list: Item[] = [];
  for (const current of itemsOf(draft, kind)) {
    const previous = current.previousName ? byName.get(current.previousName) : undefined;
    if (previous) used.add(previous);
    if (current === item) {
      if (!remove) list.push(structuredClone(item));
    } else if (previous) list.push(previous);
  }
  list.push(...old.filter((s) => !used.has(s)));
  const from = item.previousName;
  const to = remove ? '' : item.name.trim();
  if (kind === 'provider') {
    base.providers = list as DraftProvider[];
    if (from) for (const m of base.models) if (m.provider === from) m.provider = to;
  } else {
    base.models = list as DraftModel[];
    if (from)
      for (const a of [base.agent, ...STAGES.map((s) => base.stages[s])])
        if (a.model === from) a.model = to;
  }
  return base;
}

const isDefault = (d: Draft) =>
  !d.engine &&
  !d.prefill &&
  [d.agent, ...STAGES.map((s) => d.stages[s])].every((a) => !a.client && !a.model) &&
  BUDGET_NAMES.every((b) => Object.values(d.budgets[b]).every((v) => !v.trim()));

export const settingsPage: Page = (container, ctx) => {
  let view: ConfigView | undefined;
  let draft: Draft | undefined;
  /** The draft of the file as last loaded or saved. */
  let savedDraft: Draft | undefined;
  let saved = '';
  let saving = false;
  let discoveries = new WeakMap<DraftModel, Discovery>();
  const selected = new WeakMap<HTMLSelectElement, () => string>();
  /** The open tab of each list, kept across renders and renames. */
  const open: Record<Kind, Item | undefined> = { provider: undefined, model: undefined };
  const tabItems = new WeakMap<HTMLElement, { kind: Kind; item: Item }>();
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
  const restore = h(
    'button',
    {
      class: 'button quiet',
      title:
        'Clear what new analyses propose, the default agent and model, each stage’s choices, the budgets and the engine. Providers and models stay. Save to apply.',
      onclick: () => {
        if (!draft) return;
        draft.engine = '';
        draft.prefill = '';
        draft.agent = { client: '', model: '' };
        for (const s of STAGES) draft.stages[s] = { client: '', model: '' };
        for (const b of BUDGET_NAMES)
          for (const f of Object.keys(draft.budgets[b]) as BudgetField[]) draft.budgets[b][f] = '';
        render();
      },
    },
    'Restore defaults',
  );
  const nav = h('nav', { class: 'settings-nav', 'aria-label': 'Settings sections' });
  /** Links follow the sections the last render produced. */
  const buildNav = () => {
    const sections = [...body.querySelectorAll<HTMLElement>('[data-nav]')];
    replace(
      nav,
      sections.map((section) =>
        h(
          'a',
          {
            class: 'settings-nav-link',
            href: '#' + section.id,
            'data-target': section.id,
            onclick: (event: Event) => {
              event.preventDefault();
              if (section instanceof HTMLDetailsElement) section.open = true;
              section.scrollIntoView({ behavior: 'smooth', block: 'start' });
              mark(section.id);
            },
          },
          section.dataset.nav!,
        ),
      ),
    );
    spy();
  };
  const mark = (id: string | undefined) => {
    for (const link of nav.querySelectorAll<HTMLElement>('[data-target]'))
      link.classList.toggle('on', link.dataset.target === id);
  };
  /** The section under the top bar is current; at the bottom of the page, the last one. */
  const spy = () => {
    const sections = [...body.querySelectorAll<HTMLElement>('[data-nav]')];
    const bottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
    const current = bottom
      ? sections.at(-1)
      : (sections.filter((s) => s.getBoundingClientRect().top <= 120).at(-1) ?? sections[0]);
    mark(current?.id);
  };
  let frame = 0;
  const onScroll = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      spy();
    });
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  container.append(
    h(
      'div',
      { class: 'page-head' },
      h('h1', null, 'Settings'),
      h('span', { class: 'grow' }),
      status,
    ),
    h(
      'div',
      { class: 'settings-layout' },
      nav,
      h(
        'div',
        { class: 'settings-main' },
        body,
        h(
          'div',
          { class: 'save-bar' },
          h('span', { class: 'muted small path-note' }),
          h('span', { class: 'grow' }),
          restore,
          discard,
          save,
        ),
      ),
    ),
  );

  const dirty = () => !!draft && JSON.stringify(draft) !== saved;

  function loaded(next: ConfigView) {
    view = next;
    draft = draftOf(next);
    savedDraft = draftOf(next);
    saved = JSON.stringify(draft);
    discoveries = new WeakMap();
  }

  const savedItem = (kind: Kind, item: Item) =>
    item.previousName
      ? itemsOf(savedDraft!, kind).find((s) => s.name === item.previousName)
      : undefined;
  const itemDirty = (kind: Kind, item: Item) => {
    const old = savedItem(kind, item);
    return !old || JSON.stringify(old) !== JSON.stringify(item);
  };
  const itemErrors = (kind: Kind, item: Item, errors: Map<string, string>) => {
    const prefix = `${kind}.${itemsOf(draft!, kind).indexOf(item)}.`;
    return [...errors.keys()].some((k) => k.startsWith(prefix));
  };

  /** Writes one item, or its deletion, and keeps the other unsaved edits in the draft. */
  async function commitItem(kind: Kind, item: Item, remove: boolean) {
    if (!draft || !savedDraft || saving) return;
    saving = true;
    update();
    try {
      const base = savingOne(savedDraft, draft, kind, item, remove);
      const next = await api.put<ConfigView>('/api/config', inputOf(base));
      view = next;
      savedDraft = draftOf(next);
      saved = JSON.stringify(savedDraft);
      const list = itemsOf(draft, kind);
      const at = list.indexOf(item);
      if (remove) {
        list.splice(at, 1);
        if (kind === 'provider') {
          for (const m of draft.models) if (m.provider === item.name) m.provider = '';
        } else
          for (const a of [draft.agent, ...STAGES.map((s) => draft!.stages[s])])
            if (a.model === item.name) a.model = '';
        open[kind] = list[Math.min(at, list.length - 1)];
        toast(`Deleted ${kind} “${item.name}”`);
      } else {
        const fresh = itemsOf(savedDraft, kind).find((s) => s.name === item.name.trim());
        if (fresh) {
          list[at] = structuredClone(fresh);
          open[kind] = list[at];
        }
        toast(`Saved ${kind} “${item.name.trim()}”`);
      }
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      saving = false;
      render();
    }
  }

  function confirmDelete(kind: Kind, item: Item) {
    const list = itemsOf(draft!, kind);
    if (!savedItem(kind, item)) {
      const at = list.indexOf(item);
      list.splice(at, 1);
      open[kind] = list[Math.min(at, list.length - 1)];
      render();
      return;
    }
    const s = savedDraft!;
    const users =
      kind === 'provider'
        ? s.models.filter((m) => m.provider === item.previousName).map((m) => `“${m.name}”`)
        : [];
    const chosen =
      kind === 'model' &&
      [s.agent, ...STAGES.map((stage) => s.stages[stage])].some(
        (a) => a.model === item.previousName,
      );
    const remove = h('button', { class: 'button danger' }, 'Delete');
    const dialog = modal(
      h(
        'div',
        { class: 'confirm' },
        h(
          'p',
          null,
          `This removes “${item.previousName}” from the configuration file now. Other unsaved changes stay unsaved.`,
        ),
        (users.length > 0 || chosen) &&
          h(
            'p',
            { class: 'warn-note' },
            users.length
              ? `${users.join(', ')} will use the agent’s own login instead.`
              : 'The default or the stages that chose it fall back to the default model.',
          ),
        h(
          'div',
          { class: 'modal-actions' },
          h('button', { class: 'button quiet', onclick: () => dialog.close() }, 'Cancel'),
          remove,
        ),
      ),
      { title: `Delete ${kind} “${item.previousName}”?` },
    );
    remove.addEventListener('click', () => {
      dialog.close();
      void commitItem(kind, item, true);
    });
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
    const keys = [...errors.keys()];
    for (const [id, prefixes] of Object.entries(SECTION_ERRORS))
      nav.querySelector(`[data-target="${id}"]`)?.classList.toggle(
        'has-error',
        keys.some((k) => prefixes.some((p) => k.startsWith(p))),
      );
    save.disabled = saving || !dirty() || errors.size > 0;
    discard.disabled = saving || !dirty();
    restore.disabled = saving || isDefault(draft);
    for (const element of body.querySelectorAll<HTMLElement>('[data-tab], [data-item-save]')) {
      const entry = tabItems.get(element);
      if (!entry) continue;
      const { kind, item } = entry;
      const changed = itemDirty(kind, item);
      const broken = itemErrors(kind, item, errors);
      if (element.dataset.tab !== undefined) {
        element.querySelector('.tab-name')!.textContent = item.name.trim() || 'unnamed';
        element.classList.toggle('dirty', changed);
        element.classList.toggle('invalid', broken);
        element.title = broken ? 'Has errors' : changed ? 'Unsaved changes' : 'Saved';
      } else {
        (element as HTMLButtonElement).disabled = saving || !changed || broken;
        element.textContent = savedItem(kind, item) ? 'Save' : `Save new ${kind}`;
      }
    }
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
  // An empty name is no reference: empty choices mean the default or the agent's own login.
  const renameProvider = (p: DraftProvider, name: string) => {
    if (p.name) for (const m of draft!.models) if (m.provider === p.name) m.provider = name;
    p.name = name;
  };
  const renameModel = (m: DraftModel, name: string) => {
    const d = draft!;
    if (m.name)
      for (const a of [d.agent, ...STAGES.map((s) => d.stages[s])])
        if (a.model === m.name) a.model = name;
    m.name = name;
  };

  /** Names filled in from the provider and model, which keep following them until edited. */
  const autoNames = new WeakMap<DraftModel, string>();
  const suggestName = (m: DraftModel): string => {
    const model = m.model.trim();
    if (!model) return '';
    let base = [m.provider, model]
      .filter(Boolean)
      .join('-')
      .replace(/[^\w-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!/^[a-zA-Z]/.test(base)) base = 'm-' + base;
    base = base.slice(0, 64);
    const taken = new Set(draft!.models.filter((o) => o !== m).map((o) => o.name.trim()));
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base.slice(0, 60)}-${n}`;
    return name;
  };
  /** Fills in an unnamed model configuration, or one whose name was filled in this way. */
  const autoName = (m: DraftModel) => {
    if (m.name.trim() && m.name !== autoNames.get(m)) return;
    const name = suggestName(m);
    if (!name || name === m.name) return;
    renameModel(m, name);
    autoNames.set(m, name);
    const input = body.querySelector<HTMLInputElement>(
      '.tabbed[data-kind="model"] .item-panel .service-name',
    );
    if (input) input.value = name;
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
      itemActions('provider', p),
    );
  }

  function itemActions(kind: Kind, item: Item): HTMLElement {
    const store = h(
      'button',
      {
        type: 'button',
        class: 'button small primary',
        'data-item-save': '',
        onclick: () => void commitItem(kind, item, false),
      },
      'Save',
    );
    tabItems.set(store, { kind, item });
    return h(
      'div',
      { class: 'item-actions' },
      h(
        'span',
        { class: 'muted small' },
        'Saves only this ' + kind + '; other unsaved changes stay unsaved.',
      ),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          type: 'button',
          class: 'button small quiet danger',
          onclick: () => confirmDelete(kind, item),
        },
        'Delete',
      ),
      store,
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
    const nameInput = text(
      m.model,
      (v) => {
        m.model = v;
        autoName(m);
      },
      {
        class: 'model-name',
        placeholder: m.provider ? 'claude-sonnet-4-5, gpt-5, …' : 'opus, gpt-5, …',
        'aria-label': 'Model name',
      },
    );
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
          placeholder: 'name (filled in from the model)',
          'aria-label': 'Model configuration name',
        }),
      ),
      error(`model.${i}.name`),
      field(
        'Provider',
        'Without a provider, the agent’s own login serves the model.',
        listSelect(
          'providers',
          () => m.provider,
          (v) => {
            m.provider = v;
            autoName(m);
          },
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
            combo(nameInput, found?.found ?? []),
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
      itemActions('model', m),
    );
  }

  /** One tab per item, `+` at the far right, and the open item's form below. */
  function tabbed(
    kind: Kind,
    list: Item[],
    panel: (item: Item, i: number) => HTMLElement,
    create: () => Item,
  ): HTMLElement {
    const current = open[kind];
    const shown =
      (current && list.includes(current) ? current : list.find((x) => x.name === current?.name)) ??
      list[0];
    open[kind] = shown;
    const bar = h(
      'div',
      { class: 'item-tabs', role: 'tablist' },
      list.map((item) => {
        const tab = h(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: `item-tab${item === shown ? ' on' : ''}`,
            'aria-selected': String(item === shown),
            'data-tab': '',
            onclick: () => {
              open[kind] = item;
              render();
            },
          },
          h('span', { class: 'dot' }),
          h('span', { class: 'tab-name' }),
        );
        tabItems.set(tab, { kind, item });
        return tab;
      }),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          type: 'button',
          class: 'item-tab add',
          title: `New ${kind}`,
          'aria-label': `New ${kind}`,
          onclick: () => {
            const item = create();
            list.push(item);
            open[kind] = item;
            render();
            // A new model's configuration name follows its model name, so that comes first.
            body
              .querySelector<HTMLInputElement>(
                `.tabbed[data-kind="${kind}"] .item-panel ${kind === 'model' ? '.model-name' : '.service-name'}`,
              )
              ?.select();
          },
        },
        '+',
      ),
    );
    return h(
      'div',
      { class: 'tabbed', 'data-kind': kind },
      bar,
      shown
        ? h('div', { class: 'item-panel', role: 'tabpanel' }, panel(shown, list.indexOf(shown)))
        : h(
            'p',
            { class: 'muted item-empty' },
            kind === 'provider'
              ? 'No providers. Choose + to add one.'
              : 'No model configurations. Choose + to add one.',
          ),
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

  function budgetTable(): HTMLElement {
    const d = draft!;
    const defaults = view!.options.budgets;
    return h(
      'div',
      { class: 'budget-table' },
      h(
        'div',
        { class: 'budget-row head-row' },
        h('span', null, 'Applies to'),
        BUDGET_FIELDS.map((f) => h('span', null, BUDGET_COLUMNS[f])),
      ),
      BUDGET_NAMES.map((b) =>
        h(
          'div',
          { class: 'budget-row' },
          h(
            'div',
            { class: 'stage-name' },
            h('b', null, BUDGET_ROWS[b].label),
            h('span', { class: 'muted small' }, BUDGET_ROWS[b].description),
          ),
          BUDGET_FIELDS.map((f) => {
            const fallback = defaults[b]?.[f];
            if (fallback === undefined)
              return h(
                'span',
                {
                  class: 'muted small budget-none',
                  title: 'Goal analysis takes its repair rounds from --rounds',
                },
                '—',
              );
            return h(
              'div',
              null,
              text(d.budgets[b][f] ?? '', (v) => (d.budgets[b][f] = v), {
                inputmode: 'numeric',
                placeholder: fallback.toLocaleString('en-US'),
                'aria-label': `${BUDGET_COLUMNS[f]} for ${BUDGET_ROWS[b].label}`,
              }),
              error(`budget.${b}.${f}`),
            );
          }),
        ),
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
        { class: 'card', id: 'settings-agents', 'data-nav': 'Analysis agents' },
        h('h2', null, 'Analysis agents'),
        h(
          'p',
          { class: 'muted' },
          'Turning the log into actions is mechanical. The other stages each run on a coding agent and a model; a stage without its own choice uses the default.',
        ),
        field(
          'New analyses propose',
          'Starting an analysis always shows these choices for confirmation first.',
          choices(PREFILL_OPTIONS, d.prefill, 'last', (x) => (d.prefill = x)),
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
        { class: 'card', id: 'settings-budgets', 'data-nav': 'Budgets' },
        h('h2', null, 'Budgets'),
        h(
          'p',
          { class: 'muted' },
          'Limits on model use. A run that reaches one stops with its work saved; raise the limit and resume to finish, since each launch starts a fresh allowance. Empty fields use the default shown.',
        ),
        budgetTable(),
      ),
      h(
        'section',
        { class: 'card', id: 'settings-models', 'data-nav': 'Models' },
        h('h2', null, 'Models'),
        h(
          'p',
          { class: 'muted' },
          'A model configuration names a model, the provider that serves it and its thinking effort. Agents pick one by name.',
        ),
        tabbed(
          'model',
          d.models,
          (m, i) => modelCard(m as DraftModel, i),
          () => {
            // Named from its provider and model once the model name is entered.
            return {
              name: '',
              provider: d.providers.length === 1 ? d.providers[0]!.name : '',
              model: '',
              effort: '',
            };
          },
        ),
      ),
      h(
        'section',
        { class: 'card', id: 'settings-providers', 'data-nav': 'Providers' },
        h('h2', null, 'Providers'),
        h(
          'p',
          { class: 'muted' },
          'Optional. By default the agent uses its own login. A provider sends requests through an API gateway or another compatible endpoint. Claude needs an Anthropic Messages endpoint; Codex needs a Responses endpoint.',
        ),
        tabbed(
          'provider',
          d.providers,
          (p, i) => providerCard(p as DraftProvider, i),
          () => {
            let n = d.providers.length + 1;
            while (d.providers.some((p) => p.name === `provider${n}`)) n++;
            return {
              name: `provider${n}`,
              protocol: '',
              baseURL: '',
              key: 'env',
              env: '',
              value: '',
            };
          },
        ),
      ),
      h(
        'details',
        { class: 'card preview', id: 'settings-preview', 'data-nav': 'File preview' },
        h('summary', null, 'File preview'),
        h(
          'p',
          { class: 'muted small' },
          'What Save writes to the configuration file. Stored keys are hidden here.',
        ),
        h('pre', { class: 'json-preview' }),
      ),
    );
    buildNav();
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
    window.removeEventListener('scroll', onScroll);
    cancelAnimationFrame(frame);
  };
};
