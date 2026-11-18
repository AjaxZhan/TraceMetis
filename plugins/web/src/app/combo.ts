import { h, replace } from './dom.js';

const SHOWN = 300;

/**
 * A text input with a list of suggestions below it. Any text can be typed; choosing a
 * suggestion sets the input and fires its `input` event.
 */
export function combo(input: HTMLInputElement, options: readonly string[]): HTMLElement {
  const wrap = h('div', { class: 'combo' }, input);
  if (!options.length) return wrap;
  wrap.classList.add('has-list');
  const list = h('ul', { class: 'combo-list', role: 'listbox', hidden: true });
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  let items: string[] = [];
  let active = -1;
  let picking = false;

  const mark = () =>
    list.querySelectorAll('li[role="option"]').forEach((li, i) => {
      li.classList.toggle('on', i === active);
      li.setAttribute('aria-selected', String(i === active));
      if (i === active) li.scrollIntoView({ block: 'nearest' });
    });
  const close = () => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
  };
  const pick = (value: string) => {
    picking = true;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    picking = false;
    close();
  };
  const open = (all: boolean) => {
    const query = input.value.trim().toLowerCase();
    items =
      all || !query || options.includes(input.value)
        ? [...options]
        : options.filter((o) => o.toLowerCase().includes(query));
    active = items.indexOf(input.value);
    replace(
      list,
      items.slice(0, SHOWN).map((name) =>
        h(
          'li',
          {
            role: 'option',
            // Keeps the focus in the input, so blur does not close the list first.
            onmousedown: (e: Event) => {
              e.preventDefault();
              pick(name);
            },
          },
          name,
        ),
      ),
      items.length > SHOWN &&
        h('li', { class: 'note' }, `${items.length - SHOWN} more; type to narrow the list`),
      !items.length && h('li', { class: 'note' }, 'No match; the typed name is used as it is'),
    );
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    mark();
  };

  const toggle = h(
    'button',
    {
      type: 'button',
      class: 'combo-toggle',
      tabindex: '-1',
      'aria-label': 'Show the suggestions',
      title: 'Show the suggestions; you can also type any name',
      onmousedown: (e: Event) => {
        e.preventDefault();
        if (list.hidden) {
          input.focus();
          open(true);
        } else close();
      },
    },
    '▾',
  );
  input.addEventListener('input', () => {
    if (!picking) open(false);
  });
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (e) => {
    const shown = Math.min(items.length, SHOWN);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) return open(true);
      if (!shown) return;
      active = e.key === 'ArrowDown' ? (active + 1) % shown : (active - 1 + shown) % shown;
      mark();
    } else if (e.key === 'Enter' && !list.hidden && active >= 0 && active < shown) {
      e.preventDefault();
      pick(items[active]!);
    } else if (e.key === 'Escape' && !list.hidden) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  wrap.append(toggle, list);
  return wrap;
}
