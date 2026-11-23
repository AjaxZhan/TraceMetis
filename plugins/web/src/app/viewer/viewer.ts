import { analyzingText, detailsText } from '../agents.js';
import type { Action, Presentation, TimelineFrame } from '@tracemetis/core';
import type { ActionDetail, AnalysisSummary, SubagentSummary } from '../../shared/protocol.js';
import { h, plural, reducedMotion, replace, type Child } from '../dom.js';
import { icon, iconic, type IconName } from '../icons.js';
import { renderDetail, showAction } from './detail.js';
import { diffModels, notable, type Change } from './diff.js';
import { FirstBatch } from './first-batch.js';
import { budgetFor, openGoals, type Level } from './fold.js';
import { ancestors, anchor, buildModel, subtreeActions, type TreeModel } from './model.js';
import { Timeline } from './timeline.js';
import { TreeView } from './tree.js';

export interface ViewerSource {
  /** The analysis may still commit frames. */
  readonly live: boolean;
  loadAction(index: number): Promise<ActionDetail>;
  /** Asks for the detail card of one block, offered while the summary allows it. */
  requestDetail?(target: string): Promise<void>;
  openSubagentFlow?(subagent: SubagentSummary): void;
  analyzeSubagent?(subagent: SubagentSummary): Promise<void>;
  openSubagentTree?(subagent: SubagentSummary, parentGoalTitle?: string): void;
  /** A switch that asks for a notification when analysis `id` ends. */
  notifyToggle?(id: string): HTMLElement | null;
}

export interface ViewerData {
  readonly summary?: AnalysisSummary | undefined;
  readonly actions: readonly Action[];
  readonly frames: readonly TimelineFrame[];
  readonly presentation?: Presentation | undefined;
  readonly pendingDetails?: readonly string[] | undefined;
  readonly subagents?: readonly SubagentSummary[] | undefined;
}

export interface ParentTrail {
  readonly parentLabel: string;
  readonly parentGoal?: string;
  readonly subagentLabel: string;
  readonly onBack: () => void;
}

export interface ViewerViewState {
  readonly index: number;
  readonly following: boolean;
  readonly selected?: string | undefined;
  readonly focus?: string | undefined;
  readonly level: Level;
  readonly overrides: ReadonlyMap<string, boolean>;
  readonly fullLists: ReadonlySet<string>;
  readonly query: string;
  readonly scrollLeft: number;
  readonly scrollTop: number;
}

/** What the detail panel shows of the analysis's own state. */
const detailState = (s: AnalysisSummary | undefined) =>
  `${s?.canRequestDetails}|${s?.state}|${s?.phase}`;

const LEVELS: readonly Level[] = ['auto', 0, 1, 2, 3, 'all'];

const LEVEL_TEXT: Record<string, { label: string; title: string; icon?: IconName }> = {
  auto: {
    label: 'Auto',
    title: 'Unfold what fits, favouring large, troubled and changing blocks (A)',
  },
  0: { label: 'Collapse all', title: 'Show only the top blocks (0)', icon: 'collapse-all' },
  1: { label: '1', title: 'Unfold the first level below the top (1)' },
  2: { label: '2', title: 'Unfold two levels below the top (2)' },
  3: { label: '3', title: 'Unfold three levels below the top (3)' },
  all: { label: 'Expand all', title: 'Unfold everything (E)', icon: 'expand-all' },
};

export class Viewer {
  readonly element: HTMLElement;
  private frames: readonly TimelineFrame[] = [];
  private actions: readonly Action[] = [];
  private users: number[] = [];
  private summary: AnalysisSummary | undefined;
  private presentation: Presentation | undefined;
  private pending: ReadonlySet<string> = new Set();
  private subagents: readonly SubagentSummary[] = [];
  private parentTrail: ParentTrail | undefined;
  private subagentsFocusKey: string | undefined;
  private index = -1;
  private following: boolean;
  private playing = false;
  private speed = 1;
  private timer: ReturnType<typeof setInterval> | undefined;
  private selected: string | undefined;
  /** The block whose user messages are open in the details. */
  private usersOpen: string | undefined;
  private focus: string | undefined;
  private level: Level = 'auto';
  private overrides = new Map<string, boolean>();
  private fullLists = new Set<string>();
  private query = '';
  private hot = new Set<string>();
  private changes = new Map<string, Change>();
  private models = new Map<number, TreeModel>();
  private shown: TreeModel | undefined;
  private readonly tree: TreeView;
  private readonly timeline: Timeline;
  private readonly detail: HTMLElement;
  private readonly crumbs: HTMLElement;
  private readonly levels: HTMLElement;
  private readonly status: HTMLElement;
  private readonly main: HTMLElement;
  private readonly firstBatch: FirstBatch;
  private readonly search: HTMLInputElement;
  private readonly detailToggle: HTMLButtonElement;
  private readonly resize: ResizeObserver;
  private budget = 60;

  constructor(private readonly source: ViewerSource) {
    this.following = source.live;
    this.tree = new TreeView({
      select: (key) => this.select(key),
      toggle: (key, open) => {
        this.overrides.set(key, open);
        this.render(true);
      },
      focus: (key) => this.zoomIn(key),
      showUsers: (key) => this.showUsers(key),
      showSubagents: (key) => this.showSubagents(key),
      expandList: (key) => {
        this.fullLists.add(key);
        this.render(true);
      },
    });
    this.timeline = new Timeline({
      seek: (index) => {
        this.pause();
        if (this.source.live) this.following = index >= this.frames.length - 1;
        this.go(index);
      },
      play: () => this.play(),
      pause: () => this.pause(),
      speed: (value) => {
        this.speed = value;
        if (this.playing) {
          this.pause();
          this.play();
        }
      },
      follow: () => {
        this.pause();
        this.following = true;
        this.go(this.frames.length - 1);
      },
    });
    this.detail = h('aside', { class: 'viewer-detail', 'aria-label': 'Details' });
    this.crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Focus' });
    this.levels = h(
      'div',
      { class: 'seg', role: 'group', 'aria-label': 'Expand levels' },
      LEVELS.map((level) => {
        const text = LEVEL_TEXT[level]!;
        return h(
          'button',
          {
            ...(text.icon ? { class: 'iconic' } : {}),
            'data-level': String(level),
            title: text.title,
            onclick: () => this.setLevel(level),
          },
          text.icon ? iconic(text.icon, text.label) : text.label,
        );
      }),
    );
    this.search = h('input', {
      class: 'search',
      type: 'search',
      placeholder: 'Find a block  /',
      'aria-label': 'Find a block',
      oninput: () => {
        this.query = this.search.value.trim().toLowerCase();
        this.render(false);
      },
    });
    this.status = h('div', { class: 'canvas-status', role: 'status' });
    this.firstBatch = new FirstBatch(source.notifyToggle?.bind(source));
    this.main = h(
      'div',
      { class: 'viewer-main' },
      this.tree.element,
      this.status,
      this.firstBatch.element,
    );
    this.detailToggle = h(
      'button',
      {
        class: 'icon-button panel-toggle',
        title: 'Show or hide details',
        'aria-label': 'Show or hide details',
        'aria-pressed': 'true',
        onclick: () => this.showDetail(this.element.classList.contains('no-detail')),
      },
      icon('panel-right'),
    );
    const bar = h(
      'div',
      { class: 'viewer-bar' },
      this.crumbs,
      h('span', { class: 'grow' }),
      this.search,
      this.levels,
      this.detailToggle,
    );
    this.element = h(
      'div',
      { class: 'viewer', tabindex: '0' },
      bar,
      h('div', { class: 'viewer-body' }, this.main, this.detail),
      this.timeline.element,
    );
    this.element.addEventListener('keydown', (event) => this.key(event));
    let pending = false;
    this.resize = new ResizeObserver(() => {
      const next = budgetFor(this.tree.element.clientWidth, this.tree.element.clientHeight);
      if (Math.abs(next - this.budget) < 6 || pending) return;
      this.budget = next;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        if (this.shown) this.render(false);
      });
    });
    this.resize.observe(this.tree.element);
  }

  destroy() {
    this.pause();
    this.resize.disconnect();
    this.firstBatch.destroy();
  }

  load(data: ViewerData) {
    this.frames = data.frames;
    this.setActionsInternal(data.actions);
    this.summary = data.summary;
    this.presentation = data.presentation;
    this.pending = new Set(data.pendingDetails);
    this.subagents = data.subagents ?? [];
    this.models.clear();
    this.index = this.frames.length - 1;
    this.selected = undefined;
    this.focus = undefined;
    this.usersOpen = undefined;
    this.subagentsFocusKey = undefined;
    this.overrides.clear();
    this.fullLists.clear();
    this.search.value = '';
    this.query = '';
    this.shown = undefined;
    this.changes = new Map();
    this.hot = new Set();
    this.render(false);
  }

  setSubagents(subagents: readonly SubagentSummary[]) {
    this.subagents = subagents;
    this.models.clear();
    this.render(false);
  }

  setParentTrail(trail: ParentTrail | undefined) {
    this.parentTrail = trail;
    this.updateCrumbs(this.shown);
  }

  saveViewState(): ViewerViewState {
    return {
      index: this.index,
      following: this.following,
      selected: this.selected,
      focus: this.focus,
      level: this.level,
      overrides: new Map(this.overrides),
      fullLists: new Set(this.fullLists),
      query: this.query,
      scrollLeft: this.tree.element.scrollLeft,
      scrollTop: this.tree.element.scrollTop,
    };
  }

  restoreViewState(state: ViewerViewState) {
    if (this.frames.length) this.index = Math.max(0, Math.min(state.index, this.frames.length - 1));
    this.following = state.following;
    this.selected = state.selected;
    this.focus = state.focus;
    this.level = state.level;
    this.overrides = new Map(state.overrides);
    this.fullLists = new Set(state.fullLists);
    this.query = state.query;
    this.search.value = state.query;
    this.render(false);
    requestAnimationFrame(() => {
      this.tree.element.scrollTo({
        left: state.scrollLeft,
        top: state.scrollTop,
        behavior: 'auto',
      });
    });
  }

  /** Keeps the first `from` frames and appends `frames`. */
  replaceFrames(from: number, frames: readonly TimelineFrame[]) {
    this.frames = [...this.frames.slice(0, from), ...frames];
    this.updateStatus();
    for (const index of [...this.models.keys()]) if (index >= from) this.models.delete(index);
    if (this.following && !this.playing) this.go(this.frames.length - 1);
    else if (this.index >= from || this.index >= this.frames.length) {
      this.index = Math.min(Math.max(this.index, 0), this.frames.length - 1);
      this.go(this.index);
    } else this.updateTimeline();
  }

  replaceActions(from: number, actions: readonly Action[]) {
    this.setActionsInternal([...this.actions.slice(0, from), ...actions]);
    const covered = this.frames[this.index]?.actions.to ?? 0;
    if (from < covered) {
      this.models.clear();
      this.render(false);
    } else this.updateTimeline();
  }

  setSummary(summary: AnalysisSummary) {
    const before = detailState(this.summary);
    this.summary = summary;
    this.updateStatus();
    this.updateTimeline();
    if (detailState(summary) !== before) this.renderDetail();
  }

  setPresentation(presentation: Presentation, pending: readonly string[] = []) {
    this.presentation = presentation;
    this.pending = new Set(pending);
    this.renderDetail();
  }

  private setActionsInternal(actions: readonly Action[]) {
    this.actions = actions;
    this.users = actions.flatMap((a, i) => (a.kind === 'user' ? [i + 1] : []));
  }

  private model(index: number): TreeModel | undefined {
    const frame = this.frames[index];
    if (!frame) return undefined;
    let model = this.models.get(index);
    if (!model) {
      model = buildModel(frame, index, this.actions, this.subagents);
      this.models.set(index, model);
      if (this.models.size > 24) this.models.delete(this.models.keys().next().value!);
    }
    return model;
  }

  /** Shows a frame, animating what changed since the shown one. */
  private go(index: number) {
    if (!this.frames.length) {
      this.index = -1;
      this.render(false);
      return;
    }
    const target = Math.max(0, Math.min(index, this.frames.length - 1));
    const next = this.model(target)!;
    const previous = this.shown;
    this.index = target;
    this.changes = previous && previous !== next ? diffModels(previous, next) : new Map();
    this.hot = new Set();
    for (const [key, change] of this.changes) {
      if (change.kind === 'removed' || !notable(change)) continue;
      const holder = anchor(next, key);
      if (holder) this.hot.add(holder);
    }
    this.render(true, true, previous);
  }

  private matches(model: TreeModel): Set<string> | undefined {
    if (!this.query) return undefined;
    const q = this.query;
    const result = new Set<string>();
    for (const [key, node] of model.goals)
      if (
        node.title.toLowerCase().includes(q) ||
        node.goal.title.toLowerCase().includes(q) ||
        node.result?.toLowerCase().includes(q) ||
        node.subagents.some(
          (s) =>
            s.description.toLowerCase().includes(q) ||
            (s.agentType?.toLowerCase().includes(q) ?? false) ||
            q === 'subagent' ||
            q === 'subagents',
        )
      )
        result.add(key);
    for (const [key, node] of model.constraints)
      if (
        node.title.toLowerCase().includes(q) ||
        node.constraint.description.toLowerCase().includes(q)
      )
        result.add(key);
    return result;
  }

  private render(animate: boolean, effects = false, previous?: TreeModel) {
    const model = this.model(this.index);
    this.updateLevels();
    this.updateStatus();
    if (!model) {
      this.shown = undefined;
      this.tree.render({
        model: buildModel(
          {
            revision: 0,
            actions: { from: 1, to: 0 },
            accepted: true,
            snapshot: {
              schemaVersion: '0.1',
              runId: '',
              sessionId: '',
              revision: 0,
              goals: [],
              constraints: [],
              assignments: [],
              relations: [],
              uncertainties: [],
            },
            labels: {},
          },
          -1,
          [],
        ),
        open: new Set(),
        fullLists: new Set(),
        changes: new Map(),
        animate: false,
        effects: false,
        hot: new Set(),
      });
      this.detail.replaceChildren(
        h(
          'div',
          { class: 'detail-body' },
          h('p', { class: 'hint' }, 'The tree appears when the first batch is committed.'),
        ),
      );
      this.updateCrumbs(undefined);
      this.updateTimeline();
      return;
    }
    if (this.focus && !model.goals.has(this.focus)) this.focus = undefined;
    const matches = this.matches(model);
    const open = openGoals({
      model,
      level: this.level,
      budget: this.budget,
      overrides: this.overrides,
      hot: this.hot,
      selected: this.selected ? anchor(model, this.selected) : undefined,
      focus: this.focus,
      matches,
    });
    this.tree.render({
      model,
      previous,
      open,
      fullLists: this.level === 'all' ? new Set(model.goals.keys()) : this.fullLists,
      selected: this.selected,
      focus: this.focus,
      matches,
      changes: this.changes,
      animate,
      effects,
      hot: this.hot,
    });
    this.shown = model;
    this.updateCrumbs(model);
    this.renderDetail();
    this.updateTimeline();
    if (effects && this.hot.size && this.following) {
      const first = [...this.hot][0]!;
      this.tree.reveal(first);
    }
  }

  private renderDetail() {
    const model = this.shown;
    if (!model) return;
    const request = this.summary?.canRequestDetails ? this.source.requestDetail : undefined;
    renderDetail(this.detail, {
      requestDetail: request && ((target) => request.call(this.source, target)),
      model,
      key: this.selected,
      frames: this.frames,
      actions: this.actions,
      presentation: this.index === this.frames.length - 1 ? this.presentation : undefined,
      pending: this.pending,
      pendingLabel:
        this.summary?.state === 'running' && this.summary.phase === 'presentation'
          ? '详情生成中'
          : '详情未生成',
      select: (key) => this.select(key),
      seek: (index) => {
        this.pause();
        if (this.source.live) this.following = index >= this.frames.length - 1;
        this.go(index);
      },
      openAction: (index) => this.openAction(index),
      focus: (key) => this.zoomIn(key),
      focused: this.focus,
      usersOpen: !!this.selected && this.usersOpen === this.selected,
      toggleUsers: (open) => (this.usersOpen = open ? this.selected : undefined),
      subagentsFocus: !!this.selected && this.subagentsFocusKey === this.selected,
      openSubagentFlow: this.source.openSubagentFlow && ((sa) => this.source.openSubagentFlow!(sa)),
      analyzeSubagent: this.source.analyzeSubagent && ((sa) => this.source.analyzeSubagent!(sa)),
      openSubagentTree:
        this.source.openSubagentTree &&
        ((sa, parentTitle) => this.source.openSubagentTree!(sa, parentTitle)),
    });
  }

  private openAction(index: number) {
    const owner = this.shown?.owner.get(index);
    const title = owner
      ? (this.shown?.goals.get(owner)?.title ?? this.shown?.constraints.get(owner)?.title)
      : undefined;
    showAction(() => this.source.loadAction(index), index, title);
  }

  private select(key: string | undefined) {
    this.selected = this.selected === key ? undefined : key;
    // Reveal a selection the user had folded away.
    const model = this.shown;
    if (model && this.selected) {
      const at = anchor(model, this.selected);
      if (at)
        for (const a of [...ancestors(model, at), ...(at !== this.selected ? [at] : [])])
          this.overrides.delete(a);
    }
    this.render(true);
    if (this.selected) this.tree.reveal(this.selected);
  }

  /** The details follow the block the user zoomed into. */
  private zoomIn(key: string) {
    this.selected = key;
    this.setFocus(key);
  }

  private showUsers(key: string) {
    this.usersOpen = key;
    if (this.selected !== key) this.select(key);
    else this.renderDetail();
    this.detail
      .querySelector('.d-users')
      ?.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  private showDetail(show: boolean) {
    this.element.classList.toggle('no-detail', !show);
    this.detailToggle.setAttribute('aria-pressed', String(show));
    replace(this.detailToggle, icon(show ? 'panel-right' : 'panel-right-off'));
  }

  private showSubagents(key: string) {
    this.showDetail(true);
    this.subagentsFocusKey = key;
    if (this.selected !== key) this.select(key);
    else this.renderDetail();
    this.detail
      .querySelector('.d-subagents')
      ?.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    setTimeout(() => {
      if (this.subagentsFocusKey === key) {
        this.subagentsFocusKey = undefined;
        this.detail.querySelector('.d-subagents')?.classList.remove('pulse');
      }
    }, 1400);
  }

  private zoomOut() {
    if (this.focus) this.setFocus(this.shown?.goals.get(this.focus)?.parent ?? undefined);
  }

  private setFocus(key: string | undefined) {
    this.focus = key;
    this.render(true);
    this.tree.element.scrollTo({ left: 0, top: 0 });
  }

  private play() {
    if (this.frames.length < 2) return;
    if (this.index >= this.frames.length - 1) {
      this.shown = undefined;
      this.index = 0;
      this.changes = new Map();
      this.hot = new Set();
      this.render(false);
    }
    this.playing = true;
    this.following = false;
    this.timer = setInterval(() => {
      if (this.index >= this.frames.length - 1) {
        this.pause();
        if (this.source.live) this.following = true;
        this.updateTimeline();
        return;
      }
      this.go(this.index + 1);
    }, 1600 / this.speed);
    this.updateTimeline();
  }

  private pause() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.playing = false;
    this.updateTimeline();
  }

  private setLevel(level: Level) {
    this.level = level;
    this.overrides.clear();
    this.fullLists.clear();
    this.render(true);
  }

  private key(event: KeyboardEvent) {
    const target = event.target as HTMLElement;
    if (target.closest('input, select, textarea, dialog')) {
      if (event.key === 'Escape' && target === this.search) {
        this.search.value = '';
        this.query = '';
        this.render(false);
        this.element.focus();
      }
      return;
    }
    const step = (index: number) => {
      event.preventDefault();
      this.pause();
      if (this.source.live) this.following = index >= this.frames.length - 1;
      this.go(index);
    };
    switch (event.key) {
      case 'ArrowLeft':
        return step(this.index - 1);
      case 'ArrowRight':
        return step(this.index + 1);
      case 'Home':
        return step(0);
      case 'End':
        return step(this.frames.length - 1);
      case ' ':
        event.preventDefault();
        return this.playing ? this.pause() : this.play();
      case '/':
        event.preventDefault();
        return this.search.focus();
      case 'f':
        if (this.selected?.startsWith('g:')) this.zoomIn(this.selected);
        return;
      case '0':
      case '1':
      case '2':
      case '3':
        return this.setLevel(Number(event.key) as Level);
      case 'a':
        return this.setLevel('auto');
      case 'e':
        return this.setLevel('all');
      case 'Escape':
        if (this.focus) this.zoomOut();
        else if (this.selected) this.select(this.selected);
        else if (this.parentTrail) this.parentTrail.onBack();
        return;
    }
  }

  private updateLevels() {
    for (const button of this.levels.querySelectorAll<HTMLElement>('button'))
      button.classList.toggle('on', button.dataset.level === String(this.level));
  }

  private updateCrumbs(model: TreeModel | undefined) {
    const trail = this.parentTrail;
    const prefix: Child[] = trail
      ? [
          h(
            'button',
            {
              type: 'button',
              class: 'button small crumb-back',
              title: 'Return to the parent goal tree (Esc)',
              onclick: () => trail.onBack(),
            },
            icon('arrow-left'),
            trail.parentLabel,
          ),
          trail.parentGoal && [
            h('span', { class: 'sep' }, '›'),
            h('span', { class: 'crumb-parent-goal', title: trail.parentGoal }, trail.parentGoal),
          ],
          h('span', { class: 'sep' }, '›'),
          h('span', { class: 'chip sub-role crumb-sub' }, icon('robot'), trail.subagentLabel),
        ]
      : [];

    if (!model) {
      replace(this.crumbs, ...prefix);
      return;
    }
    if (!this.focus) {
      const goals = model.goals.size;
      const summaryParts = [
        plural(goals, 'goal'),
        plural(model.actions, 'action'),
        model.subagents.length > 0 ? plural(model.subagents.length, 'subagent') : '',
      ]
        .filter(Boolean)
        .join(' · ');
      replace(
        this.crumbs,
        ...prefix,
        trail && h('span', { class: 'sep' }, '·'),
        h('span', { class: 'muted' }, summaryParts),
      );
      return;
    }
    const path = [...ancestors(model, this.focus), this.focus];
    replace(
      this.crumbs,
      ...prefix,
      trail && h('span', { class: 'sep' }, '·'),
      h(
        'button',
        {
          class: 'button small iconic zoom-out',
          title: 'Show the block that contains this one (Esc)',
          onclick: () => this.zoomOut(),
        },
        iconic('minimize-2', 'Back to the parent block'),
      ),
      h(
        'button',
        {
          class: 'link',
          title: 'Show the whole tree again',
          onclick: () => this.setFocus(undefined),
        },
        trail ? 'Subagent tree' : 'Whole tree',
      ),
      path.map((key) => [
        h('span', { class: 'sep' }, '›'),
        key === this.focus
          ? h('b', null, model.goals.get(key)!.title)
          : h(
              'button',
              { class: 'link', title: 'Focus on this block', onclick: () => this.setFocus(key) },
              model.goals.get(key)!.title,
            ),
      ]),
    );
  }

  private updateStatus() {
    const s = this.summary;
    const text = !s
      ? ''
      : s.analyzing
        ? analyzingText(s)!
        : s.state === 'watching'
          ? 'Watching the session for new actions'
          : s.state === 'running' || s.state === 'queued'
            ? s.phase === 'presentation'
              ? detailsText(s)
              : s.state === 'queued'
                ? 'Waiting to start…'
                : 'Working…'
            : '';
    const waiting =
      !this.frames.length &&
      !!s &&
      ['queued', 'running', 'watching'].includes(s.state) &&
      s.phase !== 'presentation';
    this.firstBatch.update(waiting ? s : undefined);
    this.main.classList.toggle('waiting', waiting);
    this.status.replaceChildren(text ? h('span', { class: 'spinner' }) : '', text);
    this.status.hidden = !text || waiting;
  }

  private updateTimeline() {
    const marks =
      this.selected && this.shown
        ? this.selected.startsWith('g:')
          ? subtreeActions(this.shown, this.selected)
          : (this.shown.constraints.get(this.selected)?.direct ?? [])
        : [];
    this.timeline.update({
      frames: this.frames,
      index: this.index,
      observed: Math.max(this.actions.length, this.summary?.observedActions ?? 0),
      analyzing: this.summary?.analyzing,
      live:
        this.source.live &&
        !!this.summary &&
        ['running', 'watching', 'queued'].includes(this.summary.state),
      following: this.following,
      playing: this.playing,
      speed: this.speed,
      users: this.users,
      marks,
    });
  }
}
