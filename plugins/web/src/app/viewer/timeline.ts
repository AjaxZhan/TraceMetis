import type { TimelineFrame } from '@tracemetis/core';
import { clock, h, replace } from '../dom.js';
import { t, tp } from '../i18n.js';
import { icon, iconic, type IconName } from '../icons.js';

export interface TimelineState {
  readonly frames: readonly TimelineFrame[];
  /** Shown frame; -1 before the first commit. */
  readonly index: number;
  /** Actions read from the session so far. */
  readonly observed: number;
  readonly analyzing?: { readonly from: number; readonly to: number } | undefined;
  readonly live: boolean;
  readonly following: boolean;
  readonly playing: boolean;
  readonly speed: number;
  /** Action indexes of user messages. */
  readonly users: readonly number[];
  /** Action indexes of the selected block. */
  readonly marks: readonly number[];
}

export interface TimelineHandlers {
  seek(index: number): void;
  play(): void;
  pause(): void;
  speed(value: number): void;
  follow(): void;
  toggle?(hidden: boolean): void;
}

const SPEEDS = [0.5, 1, 2, 4, 8];

export class Timeline {
  readonly element: HTMLElement;
  private readonly track: HTMLElement;
  private readonly label: HTMLElement;
  private readonly barSummary: HTMLElement;
  private readonly playButton: HTMLButtonElement;
  private readonly liveButton: HTMLButtonElement;
  private readonly speedSelect: HTMLSelectElement;
  private readonly axis: HTMLElement;
  private readonly buttons: Record<'first' | 'prev' | 'next' | 'last', HTMLButtonElement>;
  private state: TimelineState | undefined;
  private dragging = false;

  constructor(private readonly handlers: TimelineHandlers) {
    const button = (name: IconName, title: string, onclick: () => void) =>
      h(
        'button',
        { type: 'button', class: 'tl-button', title, 'aria-label': title, onclick },
        icon(name),
      );
    this.buttons = {
      first: button('skip-back', t('viewer.tl.first'), () => handlers.seek(0)),
      prev: button('step-back', t('viewer.tl.prev'), () =>
        handlers.seek((this.state?.index ?? 0) - 1),
      ),
      next: button('step-forward', t('viewer.tl.next'), () =>
        handlers.seek((this.state?.index ?? 0) + 1),
      ),
      last: button('skip-forward', t('viewer.tl.last'), () =>
        handlers.seek((this.state?.frames.length ?? 1) - 1),
      ),
    };
    this.playButton = h('button', {
      type: 'button',
      class: 'tl-button play',
      title: t('viewer.tl.replay'),
      onclick: () => (this.state?.playing ? handlers.pause() : handlers.play()),
    });
    this.speedSelect = h(
      'select',
      {
        class: 'tl-speed',
        title: t('viewer.tl.speed'),
        'aria-label': t('viewer.tl.speed'),
        onchange: () => handlers.speed(Number(this.speedSelect.value)),
      },
      SPEEDS.map((s) => h('option', { value: String(s) }, `${s}×`)),
    );
    this.liveButton = h('button', {
      type: 'button',
      class: 'tl-live',
      onclick: () => handlers.follow(),
    });
    this.label = h('span', { class: 'tl-label' });
    this.barSummary = h('span', { class: 'tl-bar-summary' });
    this.track = h('div', {
      class: 'tl-track',
      role: 'slider',
      tabindex: '0',
      'aria-label': t('viewer.tl.timeline'),
    });
    this.axis = h('div', { class: 'tl-axis' });

    const seam =
      handlers.toggle &&
      h(
        'div',
        {
          class: 'tl-seam',
          title: t('viewer.tl.hideDrag'),
          'aria-hidden': 'true',
        },
        h('span', { class: 'tl-grip' }),
      );

    const bar =
      handlers.toggle &&
      h(
        'div',
        {
          class: 'tl-bar',
          title: t('viewer.tl.showPull'),
        },
        this.barSummary,
        h(
          'button',
          {
            type: 'button',
            class: 'tl-button iconic tl-open',
            title: t('viewer.tl.showTitle'),
            onpointerdown: (e: Event) => e.stopPropagation(),
            onclick: () => handlers.toggle!(false),
          },
          iconic('chevron-up', t('viewer.tl.show')),
        ),
      );

    this.element = h(
      'div',
      { class: 'timeline' },
      seam,
      h(
        'div',
        { class: 'tl-body' },
        h(
          'div',
          { class: 'tl-controls' },
          this.buttons.first,
          this.buttons.prev,
          this.playButton,
          this.buttons.next,
          this.buttons.last,
          this.speedSelect,
          this.label,
          h('span', { class: 'grow' }),
          this.liveButton,
          handlers.toggle &&
            h(
              'button',
              {
                type: 'button',
                class: 'tl-button iconic tl-hide',
                title: t('viewer.tl.hideTitle'),
                onclick: () => handlers.toggle!(true),
              },
              iconic('chevron-down', t('viewer.tl.hide')),
            ),
        ),
        this.track,
        this.axis,
      ),
      bar,
    );

    if (seam) this.bindDrawerGesture(seam, 'down', () => handlers.toggle!(true));
    if (bar) this.bindDrawerGesture(bar, 'up', () => handlers.toggle!(false));

    this.track.addEventListener('pointerdown', (event) => {
      this.dragging = true;
      this.track.setPointerCapture(event.pointerId);
      this.scrub(event);
    });
    this.track.addEventListener('pointermove', (event) => {
      if (this.dragging) this.scrub(event);
    });
    const stop = () => (this.dragging = false);
    this.track.addEventListener('pointerup', stop);
    this.track.addEventListener('pointercancel', stop);
  }

  private bindDrawerGesture(target: HTMLElement, direction: 'up' | 'down', trigger: () => void) {
    let pointerId: number | undefined;
    let startX = 0;
    let startY = 0;
    let pulled = false;
    let moved = false;

    target.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      pulled = false;
      moved = false;
      target.setPointerCapture(event.pointerId);
    });

    target.addEventListener('pointermove', (event) => {
      if (pointerId !== event.pointerId || pulled) return;
      const dy = event.clientY - startY;
      const dx = event.clientX - startX;
      if (Math.abs(dy) > 4 || Math.abs(dx) > 4) moved = true;
      if (direction === 'up' && dy <= -8) {
        pulled = true;
        trigger();
      } else if (direction === 'down' && dy >= 12) {
        pulled = true;
        trigger();
      }
    });

    const finish = (event: PointerEvent, allowClick: boolean) => {
      if (pointerId !== event.pointerId) return;
      pointerId = undefined;
      if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
      if (allowClick && !pulled && !moved) trigger();
    };
    target.addEventListener('pointerup', (event) => finish(event, true));
    target.addEventListener('pointercancel', (event) => finish(event, false));
  }

  private total() {
    const s = this.state;
    if (!s) return 1;
    return Math.max(1, s.observed, s.frames.at(-1)?.actions.to ?? 0, s.analyzing?.to ?? 0);
  }

  private scrub(event: PointerEvent) {
    const s = this.state;
    if (!s?.frames.length) return;
    const rect = this.track.getBoundingClientRect();
    const at = Math.ceil(((event.clientX - rect.left) / rect.width) * this.total());
    let index = s.frames.findIndex((f) => f.actions.to >= at);
    if (index < 0) index = s.frames.length - 1;
    if (index !== s.index) this.handlers.seek(index);
  }

  update(state: TimelineState) {
    this.state = state;
    const { frames, index } = state;
    const total = this.total();
    const pct = (n: number) => `${(n / total) * 100}%`;
    const frame = frames[index];
    this.buttons.first.disabled = this.buttons.prev.disabled = index <= 0;
    this.buttons.next.disabled = this.buttons.last.disabled = index >= frames.length - 1;
    this.playButton.disabled = frames.length < 2;
    const glyph = state.playing ? 'media-pause' : 'media-play';
    if (!this.playButton.querySelector(`.icon-${glyph}`)) replace(this.playButton, icon(glyph));
    this.playButton.classList.toggle('on', state.playing);
    this.speedSelect.value = String(state.speed);

    if (!frame) {
      const empty = state.analyzing ? t('viewer.tl.building') : t('viewer.tl.noBatches');
      this.label.textContent = empty;
      this.barSummary.textContent = empty;
    } else {
      const range =
        frame.actions.to >= frame.actions.from
          ? t('viewer.tl.range', { from: frame.actions.from, to: frame.actions.to })
          : t('viewer.tl.noNew');
      replace(
        this.label,
        h('b', null, t('viewer.tl.batchOf', { n: index + 1, total: frames.length })),
        ` · ${range}`,
        frame.committedAt ? ` · ${clock(frame.committedAt)}` : '',
        !frame.accepted &&
          h('span', { class: 'tl-warn', title: t('viewer.tl.issuesTitle') }, t('viewer.tl.issues')),
      );
      const past = index < frames.length - 1;
      replace(
        this.barSummary,
        h(
          'span',
          { class: past ? 'tl-past' : 'tl-cur' },
          t('viewer.tl.batchOf', { n: index + 1, total: frames.length }),
        ),
        ` · ${tp('viewer.tl.actionsOne', 'viewer.tl.actionsOther', total)}`,
        state.live &&
          h(
            'span',
            { class: 'tl-bar-live' },
            state.following ? t('viewer.tl.barLiveOn') : t('viewer.tl.barLive'),
          ),
      );
    }

    this.liveButton.hidden = !state.live;
    this.liveButton.classList.toggle('following', state.following);
    this.liveButton.textContent = state.following ? t('viewer.tl.live') : t('viewer.tl.jump');
    this.liveButton.title = state.following ? t('viewer.tl.liveTitle') : t('viewer.tl.jumpTitle');

    const parts: HTMLElement[] = [];
    frames.forEach((f, i) => {
      const from = f.actions.from - 1;
      const width = Math.max(0, f.actions.to - from);
      parts.push(
        h('div', {
          class: `tl-seg${i < index ? ' past' : i === index ? ' current' : ' future'}${
            f.accepted ? '' : ' warn'
          }`,
          style: `left:${pct(from)};width:${pct(width)}`,
          title: t('viewer.tl.batchTitle', {
            n: i + 1,
            actions: tp('viewer.tl.actionsOne', 'viewer.tl.actionsOther', width),
          }),
        }),
      );
    });
    const analyzed = frames.at(-1)?.actions.to ?? 0;
    if (state.analyzing) {
      parts.push(
        h('div', {
          class: 'tl-work',
          style: `left:${pct(state.analyzing.from - 1)};width:${pct(
            state.analyzing.to - state.analyzing.from + 1,
          )}`,
          title: t('viewer.tl.analyzingTitle', {
            from: state.analyzing.from,
            to: state.analyzing.to,
          }),
        }),
      );
    }
    const buffered = Math.max(analyzed, state.analyzing?.to ?? 0);
    if (state.observed > buffered)
      parts.push(
        h('div', {
          class: 'tl-buffer',
          style: `left:${pct(buffered)};width:${pct(state.observed - buffered)}`,
          title: t('viewer.tl.waitingTitle', {
            actions: tp(
              'viewer.tl.actionsOne',
              'viewer.tl.actionsOther',
              state.observed - buffered,
            ),
          }),
        }),
      );
    for (const at of state.users)
      parts.push(
        h('div', {
          class: 'tl-user',
          style: `left:${pct(at - 0.5)}`,
          title: t('viewer.tl.userTitle', { n: at }),
        }),
      );
    for (const at of state.marks)
      parts.push(h('div', { class: 'tl-mark', style: `left:${pct(at - 0.5)}` }));
    if (frame) parts.push(h('div', { class: 'tl-cursor', style: `left:${pct(frame.actions.to)}` }));
    this.track.replaceChildren(...parts);
    this.track.setAttribute('aria-valuemin', '1');
    this.track.setAttribute('aria-valuemax', String(Math.max(1, frames.length)));
    this.track.setAttribute('aria-valuenow', String(index + 1));
    this.axis.replaceChildren(
      h('span', null, '1'),
      h('span', null, tp('viewer.tl.actionsOne', 'viewer.tl.actionsOther', total)),
    );
  }
}
