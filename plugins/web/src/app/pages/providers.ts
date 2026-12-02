import type {
  AgentSetting,
  AnalysisStage,
  ApiKeyInput,
  ConfigInput,
  ConfigView,
  HealthEntry,
  ProviderInput,
  ProviderView,
} from '../../shared/protocol.js';
import { savedProviderInput } from '../agent-table.js';
import { api } from '../api.js';
import { h, modal, replace, toast, type Child } from '../dom.js';
import { healthButton } from '../health.js';
import { t, uiLocale } from '../i18n.js';
import { icon } from '../icons.js';
import { logo, providerLogo } from '../logos.js';
import { helpTip } from '../tooltip.js';

const NAME = /^[a-zA-Z][\w-]{0,63}$/;
const ENV = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A provider as typed in its dialog. */
interface Form {
  name: string;
  protocol: string;
  baseURL: string;
  key: 'none' | 'env' | 'stored' | 'value';
  env: string;
  value: string;
  /** Hint of the key stored when the dialog opened. */
  stored?: string;
  /** Variable name when the dialog opened, and whether the service process has it. */
  loadedEnv?: string;
  envPresent?: boolean;
}

function formOf(p: ProviderView | undefined, fresh: string): Form {
  if (!p) return { name: fresh, protocol: '', baseURL: '', key: 'env', env: '', value: '' };
  return {
    name: p.name,
    protocol: p.protocol ?? '',
    baseURL: p.baseURL ?? '',
    key: p.apiKey.kind,
    env: p.apiKey.kind === 'env' ? p.apiKey.name : '',
    value: '',
    ...(p.apiKey.kind === 'stored' ? { stored: p.apiKey.hint } : {}),
    ...(p.apiKey.kind === 'env' ? { loadedEnv: p.apiKey.name, envPresent: p.apiKey.present } : {}),
  };
}

function inputOf(form: Form, previous: string | undefined): ProviderInput {
  const apiKey: ApiKeyInput =
    form.key === 'env'
      ? { kind: 'env', name: form.env.trim() }
      : form.key === 'value'
        ? { kind: 'value', value: form.value }
        : form.key === 'stored'
          ? { kind: 'keep' }
          : { kind: 'none' };
  const protocol = form.protocol.trim();
  const baseURL = form.baseURL.trim();
  return {
    name: form.name.trim(),
    ...(previous ? { previousName: previous } : {}),
    ...(protocol ? { protocol } : {}),
    ...(baseURL ? { baseURL } : {}),
    apiKey,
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

/** Problems of the form by field; `taken` are the names of the other providers. */
function problems(form: Form, taken: readonly string[]): Map<string, string> {
  const errors = new Map<string, string>();
  const name = form.name.trim();
  if (!NAME.test(name)) errors.set('name', t('settings.providers.error.name'));
  else if (taken.includes(name)) errors.set('name', t('settings.providers.error.taken'));
  if (form.baseURL.trim() && !validURL(form.baseURL.trim()))
    errors.set('baseURL', t('settings.providers.error.url'));
  if (form.key === 'env' && !ENV.test(form.env.trim()))
    errors.set('env', t('settings.providers.error.env'));
  if (form.key === 'value' && (!form.value || /[\r\n\0]/.test(form.value)))
    errors.set('value', t('settings.providers.error.value'));
  return errors;
}

/**
 * The saved configuration with provider `previous` replaced by `next`, `next` added when there
 * is no `previous`, or `previous` removed when there is no `next`. The default and the stages on
 * a renamed provider follow it; those on a removed one go back to the agent's own login.
 */
function withProvider(
  view: ConfigView,
  previous: string | undefined,
  next: ProviderInput | undefined,
): ConfigInput {
  const providers = view.providers.map(savedProviderInput);
  const at = providers.findIndex((p) => p.name === previous);
  if (at < 0) {
    if (next) providers.push(next);
  } else if (next) providers[at] = next;
  else providers.splice(at, 1);
  const follow = (s: AgentSetting): AgentSetting => {
    if (previous === undefined || s.provider !== previous) return s;
    if (next) return { ...s, provider: next.name };
    return {
      ...(s.client ? { client: s.client } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
    };
  };
  return {
    ...(view.prefill ? { prefill: view.prefill } : {}),
    ...(view.language ? { language: view.language } : {}),
    ...(view.details ? { details: view.details } : {}),
    agent: follow(view.agent),
    stages: Object.fromEntries(
      Object.entries(view.stages).map(([stage, setting]) => [stage, follow(setting)]),
    ),
    providers,
  };
}

/** Saves one provider change over the file as it is now, not as the page last read it. */
async function save(previous: string | undefined, next: ProviderInput | undefined) {
  const current = await api.get<ConfigView>('/api/config');
  return api.put<ConfigView>('/api/config', withProvider(current, previous, next));
}

/** Called with the configuration after a change, and the provider's name before and after. */
export type ProviderSaved = (view: ConfigView, from?: string, to?: string) => void;

/** The dialog that adds a provider, or edits `existing`, and saves only that provider. */
function editProvider(view: ConfigView, existing: ProviderView | undefined, saved: ProviderSaved) {
  let n = view.providers.length + 1;
  while (view.providers.some((p) => p.name === `provider${n}`)) n++;
  const form = formOf(existing, `provider${n}`);
  const taken = view.providers.map((p) => p.name).filter((name) => name !== existing?.name);
  let saving = false;
  /** Fields typed in; the others keep their problems to the Save button's tooltip. */
  const edited = new Set<string>();
  const body = h('div', { class: 'provider-form' });
  const submit = h(
    'button',
    { type: 'submit', class: 'button primary' },
    existing ? t('settings.providers.save') : t('settings.providers.add'),
  );
  const update = () => {
    const errors = problems(form, taken);
    for (const element of body.querySelectorAll<HTMLElement>('[data-error]')) {
      const key = element.dataset.error!;
      const message = edited.has(key) ? errors.get(key) : undefined;
      element.textContent = message ?? '';
      element.hidden = !message;
    }
    submit.disabled = saving || errors.size > 0;
    submit.title = [...errors.values()][0] ?? t('settings.providers.save.title');
  };
  const error = (key: string) =>
    h('div', { class: 'field-error', 'data-error': key, hidden: true });
  const text = (
    key: string,
    value: string,
    set: (v: string) => void,
    attrs: Record<string, string> = {},
  ) =>
    h('input', {
      type: 'text',
      value,
      spellcheck: 'false',
      autocomplete: 'off',
      ...attrs,
      oninput: (event: Event) => {
        set((event.target as HTMLInputElement).value);
        edited.add(key);
        update();
      },
    });
  const field = (label: string, control: Child, help: string, errorKey?: string) =>
    h(
      'label',
      { class: 'form-field' },
      h('span', { class: 'form-label' }, label, helpTip(help)),
      control,
      errorKey && error(errorKey),
    );

  const render = () => {
    const protocol = h(
      'select',
      {
        'aria-label': t('settings.providers.protocol'),
        onchange: (event: Event) => {
          form.protocol = (event.target as HTMLSelectElement).value;
          render();
        },
      },
      h('option', { value: '' }, t('settings.providers.protocol.choose')),
      view.options.protocols.map((o) => h('option', { value: o.id }, o.label)),
    );
    protocol.value = form.protocol;
    const modes = (['none', 'env', form.stored !== undefined ? 'stored' : 'value'] as const).map(
      (mode) =>
        h(
          'button',
          {
            type: 'button',
            class: (
              mode === 'none' || mode === 'env'
                ? form.key === mode
                : form.key === 'stored' || form.key === 'value'
            )
              ? 'on'
              : '',
            title:
              mode === 'none'
                ? t('settings.providers.key.none.title')
                : mode === 'env'
                  ? t('settings.providers.key.env.title')
                  : t('settings.providers.key.file.title'),
            onclick: () => {
              form.key = mode;
              render();
            },
          },
          mode === 'none'
            ? t('settings.providers.key.none')
            : mode === 'env'
              ? t('settings.providers.key.env')
              : t('settings.providers.key.file'),
        ),
    );
    let key: Child = h('span', { class: 'muted small' }, t('settings.providers.key.none.help'));
    if (form.key === 'env')
      key = h(
        'div',
        { class: 'inline' },
        text('env', form.env, (v) => (form.env = v), {
          placeholder: 'TEAM_MODEL_KEY',
          'aria-label': t('settings.providers.key.envName'),
        }),
        form.loadedEnv !== undefined &&
          form.env.trim() === form.loadedEnv &&
          h(
            'span',
            { class: `presence ${form.envPresent ? 'ok' : 'missing'}` },
            form.envPresent
              ? t('settings.providers.key.envSet')
              : t('settings.providers.key.envMissing'),
          ),
      );
    else if (form.key === 'stored')
      key = h(
        'div',
        { class: 'inline' },
        h('span', { class: 'stored' }, t('settings.providers.key.stored', { hint: form.stored })),
        h(
          'button',
          {
            type: 'button',
            class: 'button small quiet',
            title: t('settings.providers.key.replace.title'),
            onclick: () => {
              form.key = 'value';
              form.value = '';
              render();
            },
          },
          t('settings.providers.key.replace'),
        ),
      );
    else if (form.key === 'value')
      key = h(
        'div',
        { class: 'inline' },
        h('input', {
          type: 'password',
          value: form.value,
          autocomplete: 'off',
          placeholder: t('settings.providers.key.paste'),
          'aria-label': t('settings.providers.key'),
          oninput: (event: Event) => {
            form.value = (event.target as HTMLInputElement).value;
            edited.add('value');
            update();
          },
        }),
        form.stored !== undefined &&
          h(
            'button',
            {
              type: 'button',
              class: 'button small quiet',
              title: t('settings.providers.key.keep.title'),
              onclick: () => {
                form.key = 'stored';
                form.value = '';
                render();
              },
            },
            t('settings.providers.key.keep'),
          ),
      );
    replace(
      body,
      field(
        t('settings.providers.name'),
        text('name', form.name, (v) => (form.name = v), {
          class: 'mono',
          placeholder: 'name',
          'aria-label': t('settings.providers.name.label'),
        }),
        t('settings.providers.name.help'),
        'name',
      ),
      field(
        t('settings.providers.protocol'),
        protocol,
        view.options.protocols.find((o) => o.id === form.protocol)?.description ??
          t('settings.providers.protocol.help'),
      ),
      field(
        t('settings.providers.address'),
        text('baseURL', form.baseURL, (v) => (form.baseURL = v), {
          placeholder: 'https://…',
          inputmode: 'url',
          'aria-label': t('settings.providers.address'),
        }),
        t('settings.providers.address.help'),
        'baseURL',
      ),
      h(
        'div',
        { class: 'form-field' },
        h(
          'span',
          { class: 'form-label' },
          t('settings.providers.key'),
          helpTip(t('settings.providers.key.help')),
        ),
        h('div', { class: 'seg small' }, modes),
        key,
        error('env'),
        error('value'),
      ),
    );
    update();
  };

  const dialog = modal(
    h(
      'form',
      {
        class: 'confirm',
        onsubmit: (event: Event) => {
          event.preventDefault();
          void commit();
        },
      },
      h('p', { class: 'muted small' }, t('settings.providers.intro')),
      body,
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'button quiet',
            title: t('settings.providers.cancel.title'),
            onclick: () => dialog.close(),
          },
          t('settings.providers.cancel'),
        ),
        submit,
      ),
    ),
    {
      title: existing
        ? t('settings.providers.edit.dialog', { name: existing.name })
        : t('settings.providers.add.dialog'),
      className: 'provider-dialog',
    },
  );
  async function commit() {
    if (saving || problems(form, taken).size) return;
    saving = true;
    update();
    try {
      const input = inputOf(form, existing?.name);
      const next = await save(existing?.name, input);
      dialog.close();
      toast(
        existing
          ? t('settings.providers.saved', { name: input.name })
          : t('settings.providers.added', { name: input.name }),
      );
      saved(next, existing?.name, input.name);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      saving = false;
      update();
    }
  }
  render();
  if (!existing) body.querySelector<HTMLInputElement>('input')?.select();
}

/** Asks before removing a provider, naming the default and the stages that use it. */
function removeProvider(view: ConfigView, p: ProviderView, saved: ProviderSaved) {
  const users = [
    ...(view.agent.provider === p.name ? [t('settings.providers.remove.default')] : []),
    ...view.options.stages
      .filter((s) => view.stages[s.id as AnalysisStage]?.provider === p.name)
      .map((s) => s.label),
  ];
  const remove = h(
    'button',
    { class: 'button danger', title: t('settings.providers.remove.title') },
    t('settings.providers.remove'),
  );
  const dialog = modal(
    h(
      'div',
      { class: 'confirm' },
      h('p', null, t('settings.providers.remove.message', { name: p.name })),
      users.length > 0 &&
        h(
          'p',
          { class: 'warn-note' },
          t(
            users.length > 1
              ? 'settings.providers.remove.users.other'
              : 'settings.providers.remove.users.one',
            {
              users: new Intl.ListFormat(uiLocale()).format(users),
            },
          ),
        ),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          {
            class: 'button quiet',
            title: t('settings.providers.keepIt'),
            onclick: () => dialog.close(),
          },
          t('settings.providers.cancel'),
        ),
        remove,
      ),
    ),
    { title: t('settings.providers.remove.dialog', { name: p.name }) },
  );
  remove.addEventListener('click', () => {
    remove.disabled = true;
    void save(p.name, undefined).then(
      (next) => {
        dialog.close();
        toast(t('settings.providers.removed', { name: p.name }));
        saved(next, p.name);
      },
      (error: unknown) => {
        remove.disabled = false;
        toast((error as Error).message, 'error');
      },
    );
  });
}

const hostOf = (address: string) => {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
};

/** What a provider's tile or row shows besides its name. */
function providerParts(
  view: ConfigView,
  health: readonly HealthEntry[],
  p: ProviderView,
  saved: ProviderSaved,
) {
  const entry = health.find((e) => e.kind === 'provider' && e.id === p.name);
  const protocol = view.options.protocols.find((o) => o.id === p.protocol)?.label;
  const issues = view.issues.filter(
    (i) => i.field === `providers.${p.name}` || i.field.startsWith(`providers.${p.name}.`),
  );
  const action = (kind: 'edit' | 'remove') =>
    h(
      'button',
      {
        type: 'button',
        class: kind === 'edit' ? 'tile-action' : 'tile-action remove',
        title: t(
          kind === 'edit' ? 'settings.providers.tile.edit' : 'settings.providers.tile.remove',
          {
            name: p.name,
          },
        ),
        'aria-label': t(
          kind === 'edit'
            ? 'settings.providers.tile.edit.label'
            : 'settings.providers.tile.remove.label',
          { name: p.name },
        ),
        onclick: () =>
          kind === 'edit' ? editProvider(view, p, saved) : removeProvider(view, p, saved),
      },
      icon(kind === 'edit' ? 'pencil' : 'minus'),
    );
  const known = providerLogo(p.baseURL, p.protocol);
  return {
    mark: known ? logo(known) : icon('plug'),
    sub: h(
      'span',
      { class: 'tile-sub', title: p.baseURL ?? '' },
      [
        protocol ?? t('settings.providers.noProtocol'),
        p.baseURL ? hostOf(p.baseURL) : t('settings.providers.noAddress'),
      ].join(' · '),
    ),
    state: entry
      ? healthButton(entry)
      : h(
          'span',
          { class: 'health-state' },
          h('span', { class: 'light' }),
          t('settings.providers.notChecked'),
        ),
    issue:
      issues.length > 0 &&
      h(
        'span',
        { class: 'tile-issue', title: issues.map((i) => i.message).join('\n') },
        issues[0]!.message,
      ),
    actions: h('span', { class: 'tile-actions' }, action('edit'), action('remove')),
  };
}

/** A tile per provider, with its light and its edit and remove buttons, then one that adds one. */
export function providerTiles(
  view: ConfigView,
  health: readonly HealthEntry[],
  saved: ProviderSaved,
): HTMLElement[] {
  const tile = (p: ProviderView) => {
    const parts = providerParts(view, health, p, saved);
    return h(
      'div',
      { class: 'tile engine provider' },
      h('span', { class: 'tile-icon brand' }, parts.mark),
      h(
        'span',
        { class: 'tile-text' },
        h('span', { class: 'tile-name mono' }, p.name),
        parts.sub,
        parts.state,
        parts.issue,
      ),
      parts.actions,
    );
  };
  return [
    ...view.providers.map(tile),
    h(
      'button',
      {
        type: 'button',
        class: 'tile add',
        title: t('settings.providers.addTile.title'),
        onclick: () => editProvider(view, undefined, saved),
      },
      h('span', { class: 'tile-plus' }, icon('plus')),
      h('span', { class: 'tile-name' }, t('settings.providers.addTile')),
    ),
  ];
}

/** The same as list rows, for the engine list on the home page. */
export function providerRows(
  view: ConfigView,
  health: readonly HealthEntry[],
  saved: ProviderSaved,
): HTMLElement[] {
  const row = (p: ProviderView) => {
    const parts = providerParts(view, health, p, saved);
    return h(
      'div',
      { class: 'engine-row provider' },
      h('span', { class: 'engine-badge' }, parts.mark),
      h(
        'span',
        { class: 'engine-text' },
        h('span', { class: 'engine-name mono' }, p.name),
        parts.sub,
        parts.issue,
      ),
      h('span', { class: 'engine-status' }, parts.state),
      parts.actions,
    );
  };
  return [
    ...view.providers.map(row),
    h(
      'button',
      {
        type: 'button',
        class: 'engine-row add',
        title: t('settings.providers.addTile.title'),
        onclick: () => editProvider(view, undefined, saved),
      },
      h('span', { class: 'engine-badge' }, icon('plus')),
      h('span', { class: 'engine-name' }, t('settings.providers.addTile')),
    ),
  ];
}
