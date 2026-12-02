import { t, uiLocale } from './i18n.js';

export type Child = Node | string | number | null | undefined | false | readonly Child[];
type AttrValue = string | number | boolean | null | undefined;
type Handler = (event: Event) => void;
export type Attrs = { readonly [name: string]: AttrValue | Handler };

/** Creates an element. `on<event>` keys add listeners; `false`/`null` attributes are omitted. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (typeof value === 'function') element.addEventListener(name.slice(2), value);
    else if (value === true) element.setAttribute(name, '');
    else if (value !== false && value !== null && value !== undefined)
      element.setAttribute(name, String(value));
  }
  append(element, children);
  return element;
}

export function append(parent: Node, children: readonly Child[]) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(parent, child);
    else
      parent.appendChild(
        typeof child === 'string' || typeof child === 'number'
          ? document.createTextNode(String(child))
          : (child as Node),
      );
  }
}

export function replace(parent: Element, ...children: Child[]) {
  parent.replaceChildren();
  append(parent, children);
}

/**
 * An English count with its noun, as "1 session" or "3 sessions". Interface text goes through
 * `tp` from i18n.ts instead, which reads both forms from the catalog.
 */
export const plural = (n: number, one: string, many = one + 's') =>
  `${n.toLocaleString(uiLocale())} ${n === 1 ? one : many}`;

export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, '')}M`;
}

export function bytes(n: number | undefined): string {
  if (n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function relative(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const s = Math.round((now - time) / 1000);
  if (s < 45) return t('common.justNow');
  if (s < 3600) return t('common.minAgo', { n: Math.round(s / 60) });
  if (s < 86400) return t('common.hoursAgo', { n: Math.round(s / 3600) });
  if (s < 86400 * 30) return t('common.daysAgo', { n: Math.round(s / 86400) });
  return new Date(time).toLocaleDateString(uiLocale());
}

export function stamp(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(uiLocale());
}

export function clock(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleTimeString(uiLocale(), {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
}

export const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A modal dialog that removes itself when closed. */
export function modal(
  content: Child,
  options: {
    readonly title?: string;
    /** A line under the title. */
    readonly subtitle?: Child;
    readonly wide?: boolean;
    /** Extra classes of the dialog. */
    readonly className?: string;
    readonly onClose?: () => void;
    /** Asked when Esc, the close button or a click beside the dialog would close it. */
    readonly canClose?: () => boolean;
  } = {},
): { readonly dialog: HTMLDialogElement; close(): void } {
  const request = () => {
    if (options.canClose?.() !== false) dialog.close();
  };
  const dialog = h(
    'dialog',
    {
      class: ['modal', options.wide && 'wide', options.className].filter(Boolean).join(' '),
    },
    h(
      'div',
      { class: 'modal-head' },
      options.subtitle
        ? h(
            'div',
            { class: 'modal-titles' },
            h('h2', null, options.title ?? ''),
            h('p', { class: 'modal-subtitle' }, options.subtitle),
          )
        : h('h2', null, options.title ?? ''),
      h(
        'button',
        {
          class: 'icon-button',
          'aria-label': t('common.close'),
          title: t('common.closeEsc'),
          onclick: request,
        },
        '×',
      ),
    ),
    h('div', { class: 'modal-body' }, content),
  );
  dialog.addEventListener('close', () => {
    dialog.remove();
    options.onClose?.();
  });
  dialog.addEventListener('cancel', (event) => {
    if (options.canClose?.() === false) event.preventDefault();
  });
  // A press that began inside, such as on a list that hides on mousedown, may end on the backdrop.
  let pressedBeside = false;
  dialog.addEventListener('pointerdown', (event) => {
    pressedBeside = event.target === dialog;
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && pressedBeside) request();
    pressedBeside = false;
  });
  document.body.appendChild(dialog);
  dialog.showModal();
  return { dialog, close: () => dialog.close() };
}

/** Hovering `host` shows `text` only while `clipped` cuts it off. */
export function titleWhenClipped(clipped: HTMLElement, text: string, host: HTMLElement = clipped) {
  host.addEventListener('pointerenter', () => {
    if (clipped.scrollWidth > clipped.clientWidth) host.title = text;
    else host.removeAttribute('title');
  });
}

export function toast(message: string, kind: 'info' | 'error' = 'info') {
  let host = document.querySelector<HTMLElement>('.toasts');
  if (!host) {
    host = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(host);
  }
  const item = h('div', { class: `toast ${kind}` }, message);
  host.appendChild(item);
  setTimeout(
    () => {
      item.classList.add('leaving');
      setTimeout(() => item.remove(), 300);
    },
    kind === 'error' ? 6000 : 3200,
  );
}
