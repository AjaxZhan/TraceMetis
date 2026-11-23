import {
  AGENT_FORMATS,
  AGENT_NAMES,
  type PathCompletion,
  type PathEntry,
  type SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import { h, modal, relative, replace, stamp, toast } from '../dom.js';
import { icon } from '../icons.js';
import { basename } from './start.js';

const LIST_GAP = 4;
const LIST_MARGIN = 8;
const LIST_MAX = 264;

/**
 * A path input that lists the folders and session logs the typed path can continue with, as an
 * editor's file picker does: arrows move, Tab or Enter takes an entry, Escape closes the list.
 */
function pathField() {
  const list = h('ul', { class: 'path-suggestions', id: 'path-suggestions', role: 'listbox' });
  const input = h('input', {
    type: 'text',
    class: 'path-input',
    placeholder: '~/.claude/projects/…/session.jsonl',
    'aria-label': 'Session file path',
    spellcheck: 'false',
    autocomplete: 'off',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-controls': 'path-suggestions',
    'aria-expanded': 'false',
  });
  let base = '';
  let entries: readonly PathEntry[] = [];
  let active = -1;
  let asked = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const shown = () => input.getAttribute('aria-expanded') === 'true';

  /**
   * The list is fixed to the window under the field, as the dialog clips what passes its edges;
   * it opens upward when there is more room above.
   */
  const place = () => {
    if (!shown()) return;
    const box = input.getBoundingClientRect();
    const below = innerHeight - box.bottom - LIST_GAP - LIST_MARGIN;
    const above = box.top - LIST_GAP - LIST_MARGIN;
    const up = below < Math.min(LIST_MAX, list.scrollHeight) && above > below;
    list.style.left = `${box.left}px`;
    list.style.width = `${box.width}px`;
    list.style.maxHeight = `${Math.max(0, Math.min(LIST_MAX, up ? above : below))}px`;
    list.style.top = up ? '' : `${box.bottom + LIST_GAP}px`;
    list.style.bottom = up ? `${innerHeight - box.top + LIST_GAP}px` : '';
  };

  const close = () => {
    asked++;
    clearTimeout(timer);
    removeEventListener('resize', place);
    document.removeEventListener('scroll', place, true);
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    list.replaceChildren();
  };

  const highlight = (index: number) => {
    active = index;
    for (const [i, item] of [...list.querySelectorAll('[role=option]')].entries()) {
      item.classList.toggle('active', i === index);
      item.setAttribute('aria-selected', String(i === index));
      if (i === index) item.scrollIntoView({ block: 'nearest' });
    }
    if (index >= 0) input.setAttribute('aria-activedescendant', `path-option-${index}`);
    else input.removeAttribute('aria-activedescendant');
  };

  const render = (more: boolean) => {
    if (!entries.length) return close();
    const typed = input.value.slice(base.length).length;
    replace(
      list,
      entries.map((entry, i) =>
        h(
          'li',
          {
            id: `path-option-${i}`,
            role: 'option',
            'aria-selected': 'false',
            onmousedown: (event: Event) => event.preventDefault(),
            onmousemove: () => active !== i && highlight(i),
            onclick: () => take(i),
          },
          icon(entry.directory ? 'folder' : 'file-text'),
          h(
            'span',
            { class: 'path-name' },
            h('b', null, entry.name.slice(0, typed)),
            entry.name.slice(typed),
            entry.directory && '/',
          ),
          entry.modified &&
            h(
              'span',
              { class: 'path-time', title: stamp(entry.modified) },
              relative(entry.modified),
            ),
        ),
      ),
      more && h('li', { class: 'path-more' }, 'More entries; keep typing to narrow them'),
    );
    input.setAttribute('aria-expanded', 'true');
    addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    place();
    highlight(0);
  };

  async function suggest() {
    clearTimeout(timer);
    const ask = ++asked;
    try {
      const found = await api.get<PathCompletion>(
        '/api/sessions/complete?path=' + encodeURIComponent(input.value),
      );
      if (ask !== asked || document.activeElement !== input) return;
      base = found.base;
      entries = found.entries;
      render(found.more);
    } catch {
      if (ask === asked) close();
    }
  }

  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void suggest(), 120);
  };

  function take(index: number) {
    const entry = entries[index];
    if (!entry) return;
    input.value = base + entry.name + (entry.directory ? '/' : '');
    input.setSelectionRange(input.value.length, input.value.length);
    input.focus();
    if (entry.directory) void suggest();
    else close();
  }

  input.addEventListener('input', later);
  input.addEventListener('focus', later);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (event) => {
    const open = shown();
    const count = entries.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) return void suggest();
      highlight((active + (event.key === 'ArrowDown' ? 1 : count - 1)) % count);
    } else if ((event.key === 'Tab' || event.key === 'Enter') && open && active >= 0) {
      event.preventDefault();
      take(active);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === ' ' && event.ctrlKey) {
      event.preventDefault();
      void suggest();
    }
  });

  return {
    element: h('div', { class: 'path-field' }, input, list),
    input,
    close,
  };
}

/**
 * Adds one session log by its path, without scanning anything else. TraceMetis reads the log
 * where it is, so a session still being written keeps up. `added` runs with the converted session.
 */
export function addSession(added: (entry: SessionEntry) => void) {
  const field = pathField();
  const path = field.input;
  const format = h(
    'select',
    { 'aria-label': 'Agent of the session', title: 'Which agent wrote the log' },
    h('option', { value: '' }, 'Auto Detect'),
    AGENT_FORMATS.map((f) => h('option', { value: f }, AGENT_NAMES[f])),
  );
  const submit = h(
    'button',
    {
      type: 'submit',
      class: 'button primary wide',
      title: 'Add the session log at this path and convert it; no model is called',
    },
    'Add session',
  );

  async function importPath() {
    const file = path.value.trim();
    if (!file) {
      path.focus();
      return;
    }
    field.close();
    path.disabled = format.disabled = submit.disabled = true;
    replace(submit, h('span', { class: 'spinner' }), `Converting ${basename(file)}…`);
    try {
      const entry = await api.post<SessionEntry>('/api/sessions/import', {
        path: file,
        ...(format.value ? { format: format.value } : {}),
      });
      dialog.close();
      toast(`Added “${entry.title ?? basename(entry.path)}”`);
      added(entry);
    } catch (error) {
      path.disabled = format.disabled = submit.disabled = false;
      replace(submit, 'Add session');
      toast((error as Error).message, 'error');
    }
  }

  const dialog = modal(
    h(
      'form',
      {
        class: 'add-session',
        onsubmit: (event: Event) => {
          event.preventDefault();
          void importPath();
        },
      },
      h('div', { class: 'import-row' }, field.element, format),
      h(
        'p',
        { class: 'muted small' },
        'Start with ~/ for your home folder. Folders and .jsonl files are suggested as you type; ↑ ↓ choose one and Tab or Enter fills it in.',
      ),
      submit,
    ),
    { title: 'Add a session file', className: 'add-session-dialog', onClose: field.close },
  );
  path.focus();
}
