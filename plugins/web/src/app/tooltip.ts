import { h, replace, type Child } from './dom.js';
import { icon } from './icons.js';

const DELAY_MS = 250;
const GAP = 8;
const MARGIN = 6;

const contents = new WeakMap<HTMLElement, () => Child[]>();

/** Gives `control` the same tooltip as the icon buttons, filled by `render` while it shows. */
export function tooltipContent(control: HTMLElement, render: () => Child[]) {
  control.classList.add('has-tip');
  contents.set(control, render);
}

/** A question mark beside a setting's name that shows `text`, the setting's explanation. */
export function helpTip(text: string) {
  const tip = h(
    'span',
    {
      class: 'help-tip',
      tabindex: '0',
      role: 'img',
      'aria-label': text,
      // Inside a label, a click would otherwise go to the labelled control.
      onclick: (event: Event) => event.preventDefault(),
    },
    icon('circle-help'),
  );
  tooltipContent(tip, () => [h('div', null, text)]);
  return tip;
}

/**
 * One tooltip for the `.iconic` controls, which show only their icon: it names the control and
 * adds its `title`. It floats above the page, so showing it moves nothing, and it is larger than
 * the browser's own tooltip, which is held back while it shows.
 */
export function installTooltips() {
  const tip = h('div', { class: 'tooltip', 'aria-hidden': 'true' });
  document.body.append(tip);
  let target: HTMLElement | undefined;
  let pending: HTMLElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;
  let closedAt = -Infinity;

  const hide = () => {
    clearTimeout(timer);
    clearInterval(watch);
    pending = undefined;
    if (tip.classList.contains('on')) closedAt = performance.now();
    tip.classList.remove('on');
    if (target?.dataset.title !== undefined) {
      target.title = target.dataset.title;
      delete target.dataset.title;
    }
    target = undefined;
  };

  const show = (control: HTMLElement) => {
    pending = undefined;
    const render = contents.get(control);
    const label = control.querySelector(':scope > .label')?.textContent?.trim();
    if (!render && !label) return;
    target = control;
    const detail = control.title.trim();
    if (control.title) {
      control.dataset.title = control.title;
      control.removeAttribute('title');
    }
    // A modal dialog is drawn above the rest of the page, so the tooltip shows inside it.
    const layer = control.closest('dialog') ?? document.body;
    if (tip.parentElement !== layer) layer.append(tip);
    const fill = () => {
      if (render) replace(tip, ...render());
      else
        replace(
          tip,
          h('b', null, label),
          detail && detail !== label ? h('span', null, detail) : null,
        );
      const box = control.getBoundingClientRect();
      const size = tip.getBoundingClientRect();
      const below = box.bottom + GAP + size.height <= innerHeight - MARGIN;
      const top = below ? box.bottom + GAP : box.top - GAP - size.height;
      const left = Math.min(
        Math.max(box.left + box.width / 2 - size.width / 2, MARGIN),
        innerWidth - size.width - MARGIN,
      );
      tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    };
    fill();
    tip.classList.add('on');
    // A page that renders again replaces the control without a pointerout.
    watch = setInterval(() => {
      if (!target?.isConnected) hide();
      else if (render) fill();
    }, 400);
  };

  const iconic = (node: EventTarget | null) =>
    node instanceof Element ? node.closest<HTMLElement>('.iconic, .has-tip') : null;

  document.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    const control = iconic(event.target);
    if (!control || control === (target ?? pending)) return;
    hide();
    // Moving on to the next control shows its tooltip at once, as editors do.
    if (performance.now() - closedAt < DELAY_MS) show(control);
    else {
      pending = control;
      timer = setTimeout(() => show(control), DELAY_MS);
    }
  });
  document.addEventListener('pointerout', (event) => {
    const owner = target ?? pending;
    if (owner && !owner.contains(event.relatedTarget as Node | null)) hide();
  });
  document.addEventListener('focusin', (event) => {
    const control = iconic(event.target);
    if (control && control.matches(':focus-visible') && control !== target) {
      hide();
      show(control);
    }
  });
  document.addEventListener('focusout', hide);
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('scroll', hide, true);
  document.addEventListener('keydown', (event) => event.key === 'Escape' && hide());
  addEventListener('resize', hide);
}
