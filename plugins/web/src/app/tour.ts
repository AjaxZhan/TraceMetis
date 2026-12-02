import type { GuideId, ServiceState } from '../shared/protocol.js';
import { api } from './api.js';
import type { AppContext } from './app.js';
import { h, reducedMotion, toast } from './dom.js';
import { t } from './i18n.js';

export interface TourStep {
  /** The element to circle; the step is left out while it is missing, and centered without one. */
  readonly target?: () => Element | null | undefined;
  readonly title: string;
  readonly text: string;
}

const GAP = 12;
const PAD = 6;

/** Settled in this page, which a state sent before the save reached the service does not undo. */
const settled = new Set<GuideId>();

function saveSeen(ctx: AppContext, seen: readonly GuideId[]) {
  settled.clear();
  for (const id of seen) settled.add(id);
  ctx.state = { ...ctx.state, guidesSeen: seen };
  api.put<ServiceState>('/api/guides', { seen }).then(
    (state) => (ctx.state = state),
    (error: Error) => toast(error.message, 'error'),
  );
}

/** Every page shows its guide again on its next visit, in every browser. */
export function resetTours(ctx: AppContext) {
  saveSeen(ctx, []);
}

const shown = (element: Element | null | undefined): element is Element =>
  !!element && element.getClientRects().length > 0;

let current: { readonly id: GuideId; stop(): void } | undefined;

/** Ends the tour `id` without counting it as seen, as when its page is left. */
export function stopTour(id: GuideId) {
  if (current?.id === id) current.stop();
}

/**
 * Starts the tour `id` unless it was finished or skipped before, another one runs, or a dialog
 * is open. Returns whether it started, so that a page can offer it again once it has rendered.
 */
export function offerTour(ctx: AppContext, id: GuideId, steps: () => readonly TourStep[]): boolean {
  if (ctx.state.mode !== 'service' || current) return false;
  if (settled.has(id) || ctx.state.guidesSeen.includes(id)) return false;
  if (document.querySelector('dialog[open]')) return false;
  return startTour(ctx, id, steps());
}

export function startTour(ctx: AppContext, id: GuideId, all: readonly TourStep[]): boolean {
  current?.stop();
  const steps = all.filter((s) => !s.target || shown(s.target()));
  if (!steps.length) return false;
  let index = 0;
  let frame = 0;
  let last = '';
  /** The current step's element, kept until it leaves the page so the ring does not jump. */
  let pinned: Element | undefined;
  const target = () => {
    if (!pinned?.isConnected) {
      const found = steps[index]!.target?.();
      pinned = shown(found) ? found : undefined;
    }
    return pinned;
  };

  const ring = h('div', { class: 'tour-ring' });
  const count = h('span', { class: 'tour-count' });
  const title = h('h2', { id: 'tour-title' });
  const text = h('p', { class: 'tour-text' });
  const back = h(
    'button',
    { type: 'button', class: 'button small quiet', onclick: () => go(-1) },
    t('common.tour.back'),
  );
  const next = h('button', { type: 'button', class: 'button small primary', onclick: () => go(1) });
  const card = h(
    'div',
    { class: 'tour-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tour-title' },
    count,
    title,
    text,
    h(
      'div',
      { class: 'tour-actions' },
      h(
        'button',
        {
          type: 'button',
          class: 'link tour-skip',
          title: t('common.tour.skipTitle'),
          onclick: () => end(true),
        },
        t('common.tour.skip'),
      ),
      h('span', { class: 'grow' }),
      back,
      next,
    ),
  );
  const layer = h('div', { class: 'tour' }, ring, card);

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') end(true);
    else if (event.key === 'ArrowRight') go(1);
    else if (event.key === 'ArrowLeft' && index > 0) go(-1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  function end(done: boolean) {
    cancelAnimationFrame(frame);
    document.removeEventListener('keydown', onKey, true);
    layer.remove();
    if (done && !ctx.state.guidesSeen.includes(id)) saveSeen(ctx, [...ctx.state.guidesSeen, id]);
    current = undefined;
  }

  function go(by: number) {
    index += by;
    if (index >= steps.length) return end(true);
    show();
  }

  function show() {
    const step = steps[index]!;
    count.textContent = t('common.tour.count', { n: index + 1, total: steps.length });
    title.textContent = step.title;
    text.textContent = step.text;
    back.hidden = index === 0;
    next.textContent = index === steps.length - 1 ? t('common.tour.done') : t('common.tour.next');
    pinned = undefined;
    const element = target();
    if (element) {
      const box = element.getBoundingClientRect();
      if (box.top < 0 || box.bottom > innerHeight)
        element.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
    }
    last = '';
    next.focus();
  }

  /** Follows the target as the page scrolls, resizes or renders it again. */
  function place() {
    frame = requestAnimationFrame(place);
    const box = target()?.getBoundingClientRect();
    const key = box ? `${box.left},${box.top},${box.width},${box.height}` : 'none';
    const size = `${innerWidth},${innerHeight},${card.offsetWidth},${card.offsetHeight}`;
    if (key + size === last) return;
    last = key + size;
    layer.classList.toggle('centered', !box);
    if (!box) {
      ring.hidden = true;
      card.style.left = `${Math.max(GAP, (innerWidth - card.offsetWidth) / 2)}px`;
      card.style.top = `${Math.max(GAP, (innerHeight - card.offsetHeight) / 2)}px`;
      return;
    }
    ring.hidden = false;
    Object.assign(ring.style, {
      left: `${box.left - PAD}px`,
      top: `${box.top - PAD}px`,
      width: `${box.width + PAD * 2}px`,
      height: `${box.height + PAD * 2}px`,
    });
    const w = card.offsetWidth;
    const ch = card.offsetHeight;
    const below = box.bottom + PAD + GAP;
    const above = box.top - PAD - GAP - ch;
    const top =
      below + ch <= innerHeight - GAP
        ? below
        : above >= GAP
          ? above
          : Math.min(Math.max(GAP, box.top), innerHeight - ch - GAP);
    // A target too tall for the card above or below gets it beside, where there is room.
    const beside = top !== below && top !== above;
    const left = beside
      ? box.right + PAD + GAP + w <= innerWidth - GAP
        ? box.right + PAD + GAP
        : box.left - PAD - GAP - w
      : box.left + box.width / 2 - w / 2;
    card.style.left = `${Math.min(Math.max(GAP, left), innerWidth - w - GAP)}px`;
    card.style.top = `${Math.max(GAP, top)}px`;
  }

  document.body.appendChild(layer);
  document.addEventListener('keydown', onKey, true);
  current = { id, stop: () => end(false) };
  show();
  place();
  return true;
}
