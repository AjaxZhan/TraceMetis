import {
  AGENT_NAMES,
  type AgentFormat,
  type ConfigView,
  type ServiceState,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { AppContext } from '../app.js';
import { h, modal, plural, replace, toast } from '../dom.js';
import { icon } from '../icons.js';
import { FORMAT_LOGOS, logo } from '../logos.js';
import { pathField } from './add-session.js';

/** What each agent's folders hold, and what a scan reads in them. */
export const SOURCES: Readonly<
  Record<AgentFormat, { readonly what: string; readonly reads: string }>
> = {
  'claude-code': {
    what: 'Project sessions',
    reads: 'the Claude Code session logs in these folders, with the names kept in them',
  },
  codex: {
    what: 'Current and archived sessions',
    reads:
      'the Codex session logs in these folders, and the thread names Codex keeps in the session_index.jsonl beside them',
  },
  cursor: {
    what: 'Project chat transcripts',
    reads:
      'the Cursor agent transcripts in these folders, and, without changing anything, the chat names each Cursor app keeps',
  },
  workbuddy: {
    what: 'Project sessions',
    reads: 'the WorkBuddy session logs in these folders, with the names kept in them',
  },
  antigravity: {
    what: 'App, CLI and IDE conversations',
    reads:
      'the Antigravity conversation transcripts in these folders, and, without changing anything, the conversation titles and workspaces Antigravity keeps',
  },
  pi: {
    what: 'Project sessions',
    reads: 'the Pi session logs in these folders, with the names kept in them',
  },
};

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
      title: `Add a folder that ${name} session logs are in`,
      onclick: () => {
        addRow('');
        rows.at(-1)!.input.focus();
        update();
      },
    },
    icon('plus'),
    'Add a folder',
  );
  const restore = h(
    'button',
    {
      type: 'button',
      class: 'button quiet',
      title: `Put back the folders ${name} keeps its sessions in; Save keeps them`,
      onclick: () => {
        fill(defaults());
        update();
      },
    },
    'Restore default',
  );
  const save = h('button', { type: 'button', class: 'button primary' }, 'Save');

  const folders = () => rows.map((r) => tidy(r.input.value));

  /** Problems by row, and the first one, which keeps Save off. */
  function problems() {
    const typed = folders();
    const byRow = typed.map((folder, i) =>
      !folder
        ? ''
        : !ROOTED.test(folder)
          ? 'Start with / or ~, as in ~/sessions'
          : typed.indexOf(folder) < i
            ? 'Listed twice'
            : '',
    );
    const first =
      byRow.find(Boolean) ??
      (typed.some((f) => !f) ? 'Fill in or remove the empty folder' : undefined);
    return { byRow, first };
  }

  function addRow(value: string) {
    const field = pathField(
      () => undefined,
      () => {},
      {
        id: `source-${made++}`,
        placeholder: '~/path/to/sessions',
        label: `${name} sessions folder`,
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
              'aria-label': 'Remove this folder',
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
          ? `A scan reads at least one folder; to stop scanning ${name}, turn it off under Agents to scan in Settings`
          : 'Remove this folder';
    });
    const own = defaults();
    const isDefault = same(now, own);
    restore.disabled = isDefault || saving;
    save.disabled = saving || !!first || same(now, saved);
    save.title =
      first ?? (same(now, saved) ? 'Nothing changed' : `Scan these folders for ${name} sessions`);
    replace(
      status,
      isDefault
        ? h('span', { class: 'chip' }, 'Default')
        : [
            h('span', { class: 'chip custom' }, 'Custom'),
            h(
              'span',
              { class: 'muted small' },
              own.length === 1 ? 'The default is ' : 'The defaults are ',
              own.map((f, i) => [i ? ', ' : '', h('code', null, f)]),
            ),
          ],
    );
  }

  const count = ctx.state.sessionCounts[format] ?? 0;
  const body = h(
    'div',
    { class: 'scope sources' },
    h('p', { class: 'scope-intro' }, `A scan reads ${SOURCES[format].reads}. Nothing is uploaded.`),
    status,
    list,
    add,
    h(
      'dl',
      { class: 'scope-list' },
      h('dt', null, 'Converted sessions are kept in'),
      h('dd', null, h('code', null, `${ctx.state.workDirectory}/sessions`)),
    ),
    count > 0 &&
      h(
        'p',
        { class: 'muted small' },
        `${plural(count, 'session')} from ${name} ${count === 1 ? 'is' : 'are'} in your list; changing the folders keeps them there.`,
      ),
    h(
      'p',
      { class: 'scope-note' },
      'Scanning happens on this computer and calls no model. The next scan reads these folders.',
    ),
    h(
      'div',
      { class: 'modal-actions' },
      restore,
      h('span', { class: 'grow' }),
      h(
        'button',
        { type: 'button', class: 'button quiet', onclick: () => dialog.close() },
        'Cancel',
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
      toast(`Saved; the next scan reads ${plural(now.length, 'folder')} for ${name}`);
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      saving = false;
      update();
    }
  });

  const dialog = modal(body, {
    title: `${name} session source`,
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
