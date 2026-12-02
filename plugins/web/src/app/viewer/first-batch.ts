import { totalActions } from '../agents.js';
import type { AnalysisSummary } from '../../shared/protocol.js';
import { h, replace } from '../dom.js';
import { localized, t } from '../i18n.js';
import { icon } from '../icons.js';

type Stage = 'label' | 'organize' | 'name';
type StepState = 'done' | 'active' | 'pending';

const BUSY: Readonly<Record<Stage, string>> = localized(() => ({
  label: t('viewer.first.busy.label'),
  organize: t('viewer.first.busy.organize'),
  name: t('viewer.first.busy.name'),
}));

const DOING: Readonly<Record<Stage, string>> = localized(() => ({
  label: t('viewer.first.doing.label'),
  organize: t('viewer.first.doing.organize'),
  name: t('viewer.first.doing.name'),
}));

type Step = 'read' | Stage | 'details';

const STEPS: readonly (readonly [Step, string])[] = localized(() => [
  ['read', t('viewer.first.step.read')],
  ['label', t('viewer.first.step.label')],
  ['organize', t('viewer.first.step.organize')],
  ['name', t('viewer.first.step.name')],
  ['details', t('viewer.first.step.details')],
]);

const ORDER: readonly Stage[] = ['label', 'organize', 'name'];

/** Details are written after the tree is built, so they never start before the first batch. */
function stepState(s: AnalysisSummary, step: Step): StepState {
  const a = s.analyzing;
  if (step === 'details') return 'pending';
  if (step === 'read')
    return s.state === 'queued' ? 'pending' : a || s.state === 'watching' ? 'done' : 'active';
  if (!a) return 'pending';
  const current = ORDER.indexOf(a.stage ?? 'label');
  const index = ORDER.indexOf(step);
  return index < current ? 'done' : index === current ? 'active' : 'pending';
}

/** `m:ss`, or `h:mm:ss` from an hour on. */
export function duration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}

/** Fills the empty canvas until the first batch of an analysis is committed. */
export class FirstBatch {
  readonly element = h('div', { class: 'first-batch', hidden: true });
  private readonly elapsed = h('b');
  private summary: AnalysisSummary | undefined;
  /** What the card shows, so that unrelated summary changes keep its animations running. */
  private shown = '';
  private timer: ReturnType<typeof setInterval> | undefined;
  private toggle: { readonly id: string; readonly element: HTMLElement | null } | undefined;

  constructor(private readonly notifyToggle?: (id: string) => HTMLElement | null) {}

  /** Shows the progress of `summary`, or hides the panel without one. */
  update(summary: AnalysisSummary | undefined) {
    this.summary = summary;
    this.element.hidden = !summary;
    if (!summary) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.shown = '';
      return;
    }
    if (this.toggle?.id !== summary.id)
      this.toggle = { id: summary.id, element: this.notifyToggle?.(summary.id) ?? null };
    this.tick();
    this.timer ??= setInterval(() => this.tick(), 1000);
    const { id, state, analyzing, batches, analyzedActions, observedActions, sourceActions } =
      summary;
    const shown = JSON.stringify([
      id,
      state,
      analyzing,
      batches,
      analyzedActions,
      observedActions,
      sourceActions,
    ]);
    if (shown === this.shown) return;
    this.shown = shown;
    replace(this.element, this.card(summary));
  }

  destroy() {
    clearInterval(this.timer);
  }

  private tick() {
    const start = Date.parse(this.summary?.createdAt ?? '');
    this.elapsed.textContent = Number.isNaN(start) ? '—' : duration(Date.now() - start);
  }

  private card(s: AnalysisSummary): HTMLElement {
    const a = s.analyzing;
    const stage = a?.stage ?? 'label';
    const batch = s.batches + 1;
    const total = Math.max(totalActions(s), a?.to ?? 0);
    const done = Math.min(s.analyzedActions, total);
    const busy = a ? Math.max(0, a.to - a.from + 1) : 0;
    const waiting = Math.max(0, total - done - busy);
    const [title, text, card] =
      s.state === 'queued'
        ? [
            t('viewer.first.queuedTitle'),
            t('viewer.first.queuedText'),
            t('viewer.first.queuedCard'),
          ]
        : a
          ? [
              t('viewer.first.buildingTitle'),
              t('viewer.first.buildingText', { doing: DOING[stage], from: a.from, to: a.to }),
              BUSY[stage],
            ]
          : s.state === 'watching'
            ? [
                t('viewer.first.watchingTitle'),
                t('viewer.first.watchingText'),
                t('viewer.first.watchingCard'),
              ]
            : [
                t('viewer.first.readyTitle'),
                t('viewer.first.readyText'),
                t('viewer.first.readyCard'),
              ];
    const share = (n: number) => `width:${total ? (100 * n) / total : 0}%`;
    return h(
      'div',
      { class: 'fb-card' },
      h(
        'div',
        { class: 'fb-sketch', 'aria-hidden': 'true' },
        h('div', { class: 'fb-node root' }, h('i'), h('i')),
        h(
          'div',
          { class: 'fb-kids' },
          h('div', { class: 'fb-node' }, h('i'), h('i')),
          h('div', { class: 'fb-node' }, h('i'), h('i')),
          h('div', { class: 'fb-node busy' }, h('span', { class: 'spinner' }), card),
        ),
      ),
      h('h2', null, title),
      h('p', { class: 'fb-text' }, text),
      h(
        'div',
        { class: 'fb-line' },
        h(
          'span',
          null,
          t('viewer.first.batch', { n: batch }),
          a ? t('viewer.first.batchActions', { from: a.from, to: a.to }) : '',
        ),
        h('span', null, t('viewer.first.elapsed'), this.elapsed),
      ),
      h(
        'div',
        { class: 'fb-bar', role: 'img', 'aria-label': t('viewer.first.bar', { done, total }) },
        h('span', { class: 'done', style: share(done) }),
        h('span', { class: 'busy', style: share(busy) }),
      ),
      h(
        'div',
        { class: 'fb-legend' },
        h('span', null, h('i', { class: 'done' }), t('viewer.first.done'), h('b', null, done)),
        h('span', null, h('i', { class: 'busy' }), t('viewer.first.analyzing'), h('b', null, busy)),
        h('span', null, h('i'), t('viewer.first.waiting'), h('b', null, waiting)),
      ),
      h(
        'ol',
        { class: 'fb-steps' },
        STEPS.map(([step, name]) => {
          const state = stepState(s, step);
          const note =
            step === 'read'
              ? total
                ? `${s.observedActions} / ${total}`
                : '—'
              : step === 'details' || state === 'pending'
                ? '—'
                : t('viewer.first.batch', { n: batch });
          return h(
            'li',
            { class: state },
            h(
              'span',
              { class: 'fb-dot' },
              state === 'done'
                ? icon('check')
                : state === 'active'
                  ? h('span', { class: 'spinner' })
                  : '',
            ),
            h('b', null, name),
            h('span', null, note),
          );
        }),
      ),
      h(
        'div',
        { class: 'fb-foot' },
        h('span', null, t('viewer.first.leave')),
        this.toggle?.element ?? null,
      ),
    );
  }
}
