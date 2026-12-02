import {
  AGENT_NAMES,
  type AgentFormat,
  type ConfigView,
  type ServiceState,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { AppContext } from '../app.js';
import { h, modal, replace, toast } from '../dom.js';
import { icon } from '../icons.js';
import { localized, t, tp } from '../i18n.js';
import { FORMAT_LOGOS, logo } from '../logos.js';
import { pathField } from './add-session.js';

/** What each agent's folders hold, and what a scan reads in them. */
export const SOURCES: Readonly<
  Record<AgentFormat, { readonly what: string; readonly reads: string }>
> = localized(() => ({
  'claude-code': {
    what: t('sessions.sources.projectSessions'),
    reads: t('sessions.sources.reads.claude'),
  },
  codex: {
    what: t('sessions.sources.codexWhat'),
    reads: t('sessions.sources.reads.codex'),
  },
  cursor: {
    what: t('sessions.sources.cursorWhat'),
    reads: t('sessions.sources.reads.cursor'),
  },
  workbuddy: {
    what: t('sessions.sources.projectSessions'),
    reads: t('sessions.sources.reads.workbuddy'),
  },
  antigravity: {
    what: t('sessions.sources.antigravityWhat'),
    reads: t('sessions.sources.reads.antigravity'),
  },
  pi: {
    what: t('sessions.sources.projectSessions'),
    reads: t('sessions.sources.reads.pi'),
  },
}));

/** A folder as typed, without the slashes that end it; the root keeps its own. */
const tidy = (folder: string) => folder.trim().replace(/(.)[\\/]+$/, '$1');

/** Absolute on this computer, or from the home folder. */
const ROOTED = /^(~(?:$|[\\/])|[\\/]|[A-Za-z]:[\\/])/;

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((f, i) => f === b[i]);

/**
 * The folders a scan reads for one agent: each can be edited, removed or added, and Restore
 * default puts back the folders the agent keeps its sessions in. Save writes them to the
 * configuration file; folders that are the agent's own are not written, so they follow it.
 */
export function openSources(ctx: AppContext, format: AgentFormat) {
  const name = AGENT_NAMES[format];
  const defaults = () => (ctx.state.defaultScanRoots[format] ?? []).map(tidy);
  /** The folders as saved, as typed. */
  let saved: string[] = (ctx.state.scanRoots[format] ?? []).map(tidy);
  let rows: {
    readonly element: HTMLElement;
    readonly input: HTMLInputElement;
    readonly close: () => void;
  }[] = [];
  let made = 0;
  let saving = false;

  const list = h('div', { class: 'source-folders' });
  const status = h('div', { class: 'source-status' });
  const add = h(
    'button',
    {
      type: 'button',
      class: 'link source-add',
      title: t('sessions.sources.addTitle', { name }),
      onclick: () => {
        addRow('');
        rows.at(-1)!.input.focus();
        update();
      },
    },
    icon('plus'),
    t('sessions.sources.add'),
  );
  const restore = h(
    'button',
    {
      type: 'button',
      class: 'button quiet',
      title: t('sessions.sources.restoreTitle', { name }),
      onclick: () => {
        fill(defaults());
        update();
      },
    },
    t('sessions.sources.restore'),
  );
  const save = h('button', { type: 'button', class: 'button primary' }, t('sessions.sources.save'));

  const folders = () => rows.map((r) => tidy(r.input.value));

  /** Problems by row, and the first one, which keeps Save off. */
  function problems() {
    const typed = folders();
    const byRow = typed.map((folder, i) =>
      !folder
        ? ''
        : !ROOTED.test(folder)
          ? t('sessions.sources.rooted')
          : typed.indexOf(folder) < i
            ? t('sessions.sources.twice')
            : '',
    );
    const first =
      byRow.find(Boolean) ?? (typed.some((f) => !f) ? t('sessions.sources.empty') : undefined);
    return { byRow, first };
  }

  function addRow(value: string) {
    const field = pathField(
      () => undefined,
      () => {},
      {
        id: `source-${made++}`,
        placeholder: '~/path/to/sessions',
        label: t('sessions.sources.folderLabel', { name }),
        folders: true,
      },
    );
    field.input.value = value;
    field.input.addEventListener('input', update);
    field.input.addEventListener('change', update);
    const error = h('div', { class: 'field-error', hidden: true });
    const row = {
      input: field.input,
      close: field.close,
      element: h(
        'div',
        { class: 'source-row' },
        h(
          'div',
          { class: 'source-line' },
          icon('folder'),
          field.element,
          h(
            'button',
            {
              type: 'button',
              class: 'icon-button source-remove',
              'aria-label': t('sessions.sources.remove'),
              onclick: () => {
                field.close();
                rows = rows.filter((r) => r !== row);
                row.element.remove();
                update();
              },
            },
            icon('trash'),
          ),
        ),
        error,
      ),
    };
    rows.push(row);
    list.append(row.element);
  }

  function fill(values: readonly string[]) {
    for (const row of rows) row.close();
    rows = [];
    list.replaceChildren();
    for (const value of values.length ? values : ['']) addRow(value);
  }

  function update() {
    const now = folders();
    const { byRow, first } = problems();
    rows.forEach((row, i) => {
      const error = row.element.querySelector<HTMLElement>('.field-error')!;
      error.textContent = byRow[i] ?? '';
      error.hidden = !byRow[i];
      const remove = row.element.querySelector<HTMLButtonElement>('.source-remove')!;
      remove.disabled = rows.length === 1;
      remove.title =
        rows.length === 1
          ? t('sessions.sources.lastFolder', { name })
          : t('sessions.sources.remove');
    });
    const own = defaults();
    const isDefault = same(now, own);
    restore.disabled = isDefault || saving;
    save.disabled = saving || !!first || same(now, saved);
    save.title =
      first ??
      (same(now, saved)
        ? t('sessions.sources.nothingChanged')
        : t('sessions.sources.saveTitle', { name }));
    replace(
      status,
      isDefault
        ? h('span', { class: 'chip' }, t('sessions.sources.default'))
        : [
            h('span', { class: 'chip custom' }, t('sessions.sources.custom')),
            h(
              'span',
              { class: 'muted small' },
              own.length === 1
                ? t('sessions.sources.defaultIs')
                : t('sessions.sources.defaultsAre'),
              own.map((f, i) => [i ? t('sessions.sources.listSep') : '', h('code', null, f)]),
            ),
          ],
    );
  }

  const count = ctx.state.sessionCounts[format] ?? 0;
  const body = h(
    'div',
    { class: 'scope sources' },
    h('p', { class: 'scope-intro' }, t('sessions.sources.intro', { reads: SOURCES[format].reads })),
    status,
    list,
    add,
    h(
      'dl',
      { class: 'scope-list' },
      h('dt', null, t('sessions.sources.keptIn')),
      h('dd', null, h('code', null, `${ctx.state.workDirectory}/sessions`)),
    ),
    count > 0 &&
      h(
        'p',
        { class: 'muted small' },
        tp('sessions.sources.inListOne', 'sessions.sources.inListOther', count, { name }),
      ),
    h('p', { class: 'scope-note' }, t('sessions.sources.note')),
    h(
      'div',
      { class: 'modal-actions' },
      restore,
      h('span', { class: 'grow' }),
      h(
        'button',
        { type: 'button', class: 'button quiet', onclick: () => dialog.close() },
        t('sessions.start.cancel'),
      ),
      save,
    ),
  );

  save.addEventListener('click', async () => {
    const now = folders();
    saving = true;
    update();
    try {
      ctx.state = await api.put<ServiceState>('/api/config/sources', {
        agent: format,
        ...(same(now, defaults()) ? {} : { folders: now }),
      });
      dialog.close();
      toast(tp('sessions.sources.savedOne', 'sessions.sources.savedOther', now.length, { name }));
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      saving = false;
      update();
    }
  });

  const dialog = modal(body, {
    title: t('sessions.sources.title', { name }),
    subtitle: h(
      'span',
      { class: 'source-brand' },
      logo(FORMAT_LOGOS[format]),
      SOURCES[format].what,
    ),
    className: 'sources-modal',
    onClose: () => rows.forEach((r) => r.close()),
  });

  fill(saved);
  update();
  // The folders as typed, with ~, replace those read from the service's state until one is edited.
  void api.get<ConfigView>('/api/config').then(
    (view) => {
      const typed = view.scan.sources?.[format]?.map(tidy);
      if (!typed || !same(folders(), saved)) return;
      saved = typed;
      fill(typed);
      update();
    },
    () => {},
  );
}
