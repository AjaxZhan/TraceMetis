import type { TimelineFrame } from '@tracemetis/core';
import { clock, h, plural, replace } from '../dom.js';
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
      first: button('skip-back', 'First batch (Home)', () => handlers.seek(0)),
      prev: button('step-back', 'Previous batch (←)', () =>
        handlers.seek((this.state?.index ?? 0) - 1),
      ),
      next: button('step-forward', 'Next batch (→)', () =>
        handlers.seek((this.state?.index ?? 0) + 1),
      ),
      last: button('skip-forward', 'Last batch (End)', () =>
        handlers.seek((this.state?.frames.length ?? 1) - 1),
      ),
    };
    this.playButton = h('button', {
      type: 'button',
      class: 'tl-button play',
      title: 'Replay (Space)',
      onclick: () => (this.state?.playing ? handlers.pause() : handlers.play()),
    });
    this.speedSelect = h(
      'select',
      {
        class: 'tl-speed',
        title: 'Replay speed',
        'aria-label': 'Replay speed',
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
      'aria-label': 'Timeline',
    });
    this.axis = h('div', { class: 'tl-axis' });

    const seam =
      handlers.toggle &&
      h(
        'div',
        {
          class: 'tl-seam',
          title: 'Drag down or click to hide timeline (T)',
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
          title: 'Pull up or click to show timeline (T)',
        },
        this.barSummary,
        h('span', { class: 'tl-pull', 'aria-hidden': 'true' }, icon('chevron-up')),
        h(
          'button',
          {
            type: 'button',
            class: 'tl-button iconic tl-open',
            title: 'Show the timeline (T)',
            onpointerdown: (e: Event) => e.stopPropagation(),
            onclick: () => handlers.toggle!(false),
          },
          iconic('chevron-up', 'Show timeline'),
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
                title: 'Hide the timeline (T)',
                onclick: () => handlers.toggle!(true),
              },
              iconic('chevron-down', 'Hide timeline'),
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
      const empty = state.analyzing ? 'Building the first batch…' : 'No batches yet';
      this.label.textContent = empty;
      this.barSummary.textContent = empty;
    } else {
      const range =
        frame.actions.to >= frame.actions.from
          ? `actions ${frame.actions.from}–${frame.actions.to}`
          : 'no new actions';
      replace(
        this.label,
        h('b', null, `Batch ${index + 1} of ${frames.length}`),
        ` · ${range}`,
        frame.committedAt ? ` · ${clock(frame.committedAt)}` : '',
        !frame.accepted &&
          h(
            'span',
            { class: 'tl-warn', title: 'Issues remained after repair' },
            ' · unresolved issues',
          ),
      );
      const past = index < frames.length - 1;
      replace(
        this.barSummary,
        h('span', { class: past ? 'tl-past' : 'tl-cur' }, `Batch ${index + 1} of ${frames.length}`),
        ` · ${plural(total, 'action')}`,
        state.live &&
          h('span', { class: 'tl-bar-live' }, state.following ? ' · ● Live' : ' · Live'),
      );
    }

    this.liveButton.hidden = !state.live;
    this.liveButton.classList.toggle('following', state.following);
    this.liveButton.textContent = state.following ? '● Live' : 'Jump to live';
    this.liveButton.title = state.following
      ? 'Showing each batch as it is committed'
      : 'Return to the latest batch and follow new ones';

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
          title: `Batch ${i + 1}: ${plural(width, 'action')}`,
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
          title: `Analyzing actions ${state.analyzing.from}–${state.analyzing.to}`,
        }),
      );
    }
    const buffered = Math.max(analyzed, state.analyzing?.to ?? 0);
    if (state.observed > buffered)
      parts.push(
        h('div', {
          class: 'tl-buffer',
          style: `left:${pct(buffered)};width:${pct(state.observed - buffered)}`,
          title: `${plural(state.observed - buffered, 'action')} waiting for the next batch`,
        }),
      );
    for (const at of state.users)
      parts.push(
        h('div', {
          class: 'tl-user',
          style: `left:${pct(at - 0.5)}`,
          title: `User message · action ${at}`,
        }),
      );
    for (const at of state.marks)
      parts.push(h('div', { class: 'tl-mark', style: `left:${pct(at - 0.5)}` }));
    if (frame) parts.push(h('div', { class: 'tl-cursor', style: `left:${pct(frame.actions.to)}` }));
    this.track.replaceChildren(...parts);
    this.track.setAttribute('aria-valuemin', '1');
    this.track.setAttribute('aria-valuemax', String(Math.max(1, frames.length)));
    this.track.setAttribute('aria-valuenow', String(index + 1));
    this.axis.replaceChildren(h('span', null, '1'), h('span', null, plural(total, 'action')));
  }
}
