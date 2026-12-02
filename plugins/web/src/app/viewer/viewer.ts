import { analyzingText, detailsText } from '../agents.js';
import type { Action, Presentation, TimelineFrame } from '@tracemetis/core';
import type { ActionDetail, AnalysisSummary, SubagentSummary } from '../../shared/protocol.js';
import {
  DEFAULT_DETAIL_WIDTH,
  MAX_DETAIL_WIDTH,
  MIN_DETAIL_WIDTH,
  clampDetailWidth,
  maxDetailWidth,
  parseViewerLayout,
  type ViewerLayout,
} from '../../shared/layout.js';
import { h, reducedMotion, replace, toast, type Child } from '../dom.js';
import { t, tp } from '../i18n.js';
import { explainError } from '../errors.js';
import { icon, iconic, type IconName } from '../icons.js';
import { renderDetail, showAction } from './detail.js';
import { diffModels, notable, type Change } from './diff.js';
import { FirstBatch } from './first-batch.js';
import { budgetFor, openGoals, type Level } from './fold.js';
import {
  ancestors,
  anchor,
  buildModel,
  constraintKey,
  goalKey,
  subtreeActions,
  type TreeModel,
} from './model.js';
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

/** The analysis may still commit frames. */
const isLive = (s: AnalysisSummary | undefined) =>
  !!s && ['running', 'watching', 'queued'].includes(s.state);

/** A run of the analysis is under way or waits for its turn, so cards asked for get written. */
const isRunning = (s: AnalysisSummary | undefined) =>
  !!s && (s.state === 'running' || s.state === 'queued');

const LEVELS: readonly Level[] = ['auto', 0, 1, 2, 3, 'all'];

const levelText = (): Record<string, { label: string; title: string; icon?: IconName }> => ({
  auto: { label: t('viewer.level.auto'), title: t('viewer.level.autoTitle') },
  0: {
    label: t('viewer.level.collapse'),
    title: t('viewer.level.collapseTitle'),
    icon: 'collapse-all',
  },
  1: { label: '1', title: t('viewer.level.oneTitle') },
  2: { label: '2', title: t('viewer.level.twoTitle') },
  3: { label: '3', title: t('viewer.level.threeTitle') },
  all: {
    label: t('viewer.level.expand'),
    title: t('viewer.level.expandTitle'),
    icon: 'expand-all',
  },
});

const LAYOUT_KEY = 'tracemetis.viewer.layout';

function readLayout(): ViewerLayout {
  try {
    return parseViewerLayout(localStorage.getItem(LAYOUT_KEY));
  } catch {
    return {};
  }
}

function writeLayout(layout: ViewerLayout) {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // Offline exports and private windows may refuse storage.
  }
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

export class Viewer {
  readonly element: HTMLElement;
  private frames: readonly TimelineFrame[] = [];
  private actions: readonly Action[] = [];
  private users: number[] = [];
  private summary: AnalysisSummary | undefined;
  private presentation: Presentation | undefined;
  private pending: ReadonlySet<string> = new Set();
  /**
   * Detail cards asked for here, by target, until they are written or the run ends; `true`
   * once the service has the request.
   */
  private readonly requested = new Map<string, boolean>();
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
  private lastOpen: ReadonlySet<string> = new Set();
  private detailWidth: number | undefined;
  private detailHidden = false;
  private timelineHidden = false;
  private resizing = false;
  private readonly tree: TreeView;
  private readonly timeline: Timeline;
  private readonly body: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly resizer: HTMLElement;
  private readonly detailToggle: HTMLButtonElement;
  private readonly crumbs: HTMLElement;
  private readonly levels: HTMLElement;
  private readonly status: HTMLElement;
  private readonly main: HTMLElement;
  private readonly firstBatch: FirstBatch;
  private readonly search: HTMLInputElement;
  private readonly resize: ResizeObserver;
  private budget = 60;

  constructor(private readonly source: ViewerSource) {
    this.following = source.live;
    const saved = readLayout();
    this.detailWidth = saved.detailWidth;
    this.detailHidden = saved.noDetail ?? false;
    this.timelineHidden = saved.noTimeline ?? false;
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
      toggle: (hidden) => this.setTimelineHidden(hidden),
    });
    this.detail = h('aside', { class: 'viewer-detail', 'aria-label': t('viewer.details') });
    this.resizer = h('div', {
      class: 'detail-resizer',
      role: 'separator',
      tabindex: '0',
      'aria-orientation': 'vertical',
      'aria-label': t('viewer.resize'),
      'aria-valuemin': String(MIN_DETAIL_WIDTH),
      'aria-valuemax': String(MAX_DETAIL_WIDTH),
      'aria-valuenow': String(this.detailWidth ?? DEFAULT_DETAIL_WIDTH),
      title: t('viewer.resizeTitle'),
    });
    this.crumbs = h('nav', { class: 'crumbs', 'aria-label': t('viewer.focus') });
    this.levels = h(
      'div',
      { class: 'seg', role: 'group', 'aria-label': t('viewer.level.group') },
      LEVELS.map((level) => {
        const text = levelText()[level]!;
        return h(
          'button',
          {
            type: 'button',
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
      placeholder: t('viewer.findPlaceholder'),
      'aria-label': t('viewer.find'),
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
        type: 'button',
        class: 'icon-button panel-toggle',
        title: t('viewer.toggleDetailsTitle'),
        'aria-label': t('viewer.toggleDetails'),
        'aria-pressed': String(!this.detailHidden),
        onclick: () => this.setDetailHidden(!this.detailHidden),
      },
      icon(this.detailHidden ? 'panel-right-off' : 'panel-right'),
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
    this.body = h('div', { class: 'viewer-body' }, this.main, this.resizer, this.detail);
    const classes = [
      'viewer',
      this.detailHidden ? 'no-detail' : '',
      this.timelineHidden ? 'no-timeline' : '',
    ]
      .filter(Boolean)
      .join(' ');
    this.element = h(
      'div',
      { class: classes, tabindex: '0' },
      bar,
      this.body,
      this.timeline.element,
    );
    if (this.detailWidth !== undefined)
      this.element.style.setProperty('--detail-width', `${this.detailWidth}px`);
    this.bindResizer();
    this.element.addEventListener('keydown', (event) => this.key(event));
    let pending = false;
    this.resize = new ResizeObserver(() => {
      if (this.resizing || pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        this.syncBudget();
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
    this.requested.clear();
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
    const ended = isLive(this.summary) && !isLive(summary);
    const stopped = isRunning(this.summary) && !isRunning(summary);
    this.summary = summary;
    this.updateStatus();
    this.updateTimeline();
    if (stopped && this.dropRequested(summary)) this.renderDetail();
    else if (detailState(summary) !== before) this.renderDetail();
    if (ended && !this.playing && this.index === this.frames.length - 1) this.settle();
  }

  setPresentation(presentation: Presentation, pending: readonly string[] = []) {
    this.presentation = presentation;
    this.pending = new Set(pending);
    for (const node of presentation.nodes)
      if (node.sections.length) this.requested.delete(node.target.id);
    this.renderDetail();
  }

  /**
   * Once a run ends, the cards asked for that it did not write are no longer being written;
   * a failure says why. Returns whether any were.
   */
  private dropRequested(summary: AnalysisSummary): boolean {
    const missed = [...this.requested].filter(([, asked]) => asked).map(([id]) => id);
    for (const id of missed) this.requested.delete(id);
    if (missed.length && summary.state === 'failed') {
      const model = this.shown;
      const title = (id: string) =>
        model?.goals.get(goalKey(id))?.title ?? model?.constraints.get(constraintKey(id))?.title;
      const what =
        missed.length === 1
          ? t('viewer.cardMissedOne', { title: title(missed[0]!) ?? missed[0] })
          : t('viewer.cardMissedMany', { n: missed.length });
      toast(`${what} ${summary.error ? explainError(summary.error).text : ''}`.trim(), 'error');
    }
    return missed.length > 0;
  }

  /** Asks for the card of `target`; it spins until it is written or the run ends. */
  private async request(target: string) {
    const ask = this.source.requestDetail;
    if (!ask) return;
    this.requested.set(target, false);
    this.renderDetail();
    try {
      await ask.call(this.source, target);
      if (this.requested.has(target)) this.requested.set(target, true);
    } catch (error) {
      this.requested.delete(target);
      this.renderDetail();
      throw error;
    }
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

  /** No frame follows the shown one, so what it changed stops being news. */
  private settle() {
    if (!this.changes.size) return;
    this.changes = new Map();
    this.tree.fadeMarks();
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
        h('div', { class: 'detail-body' }, h('p', { class: 'hint' }, t('viewer.treeAppears'))),
      );
      this.updateCrumbs(undefined);
      this.updateTimeline();
      return;
    }
    if (!this.shown && !this.resizing) {
      const w = this.tree.element.clientWidth;
      const h = this.tree.element.clientHeight;
      if (w > 0 && h > 0) this.budget = budgetFor(w, h);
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
    this.lastOpen = open;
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
    const request =
      this.summary?.canRequestDetails && this.source.requestDetail
        ? (target: string) => this.request(target)
        : undefined;
    const writing = new Set([
      ...this.requested.keys(),
      ...(isRunning(this.summary) ? this.pending : []),
    ]);
    renderDetail(this.detail, {
      requestDetail: request,
      model,
      key: this.selected,
      frames: this.frames,
      actions: this.actions,
      presentation: this.index === this.frames.length - 1 ? this.presentation : undefined,
      pending: this.pending,
      writing,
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
    if (this.detailHidden) this.setDetailHidden(false);
    if (this.selected !== key) this.select(key);
    else this.renderDetail();
    this.detail
      .querySelector('.d-users')
      ?.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  private showDetail(show: boolean) {
    if (show === this.detailHidden) this.setDetailHidden(!show);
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

  private saveLayout() {
    writeLayout({
      ...(this.detailWidth !== undefined ? { detailWidth: this.detailWidth } : {}),
      ...(this.detailHidden ? { noDetail: true } : {}),
      ...(this.timelineHidden ? { noTimeline: true } : {}),
    });
  }

  private applyDetailWidth(width: number, save: boolean) {
    this.detailWidth = width;
    this.element.style.setProperty('--detail-width', `${width}px`);
    this.resizer.setAttribute('aria-valuenow', String(width));
    if (save) this.saveLayout();
  }

  private resetDetailWidth() {
    this.detailWidth = undefined;
    this.element.style.removeProperty('--detail-width');
    this.resizer.setAttribute('aria-valuenow', String(DEFAULT_DETAIL_WIDTH));
    this.saveLayout();
    requestAnimationFrame(() => this.syncBudget());
  }

  private setDetailHidden(hidden: boolean) {
    this.detailHidden = hidden;
    this.element.classList.toggle('no-detail', hidden);
    this.detailToggle.setAttribute('aria-pressed', String(!hidden));
    replace(this.detailToggle, icon(hidden ? 'panel-right-off' : 'panel-right'));
    this.saveLayout();
    requestAnimationFrame(() => this.syncBudget());
  }

  private setTimelineHidden(hidden: boolean) {
    this.timelineHidden = hidden;
    if (hidden && this.playing) this.pause();
    this.element.classList.toggle('no-timeline', hidden);
    this.saveLayout();
    requestAnimationFrame(() => this.syncBudget());
  }

  private bindResizer() {
    let grabOffset = 0;
    this.resizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.detailHidden) return;
      event.preventDefault();
      this.resizing = true;
      grabOffset = event.clientX - this.detail.getBoundingClientRect().left;
      this.element.classList.add('resizing');
      this.resizer.setPointerCapture(event.pointerId);
    });
    this.resizer.addEventListener('pointermove', (event) => {
      if (!this.resizing) return;
      const rect = this.body.getBoundingClientRect();
      this.applyDetailWidth(
        clampDetailWidth(rect.right - (event.clientX - grabOffset), rect.width),
        false,
      );
    });
    const stop = () => {
      if (!this.resizing) return;
      this.resizing = false;
      this.element.classList.remove('resizing');
      this.saveLayout();
      this.syncBudget();
    };
    this.resizer.addEventListener('pointerup', stop);
    this.resizer.addEventListener('pointercancel', stop);
    this.resizer.addEventListener('lostpointercapture', stop);
    this.resizer.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.resetDetailWidth();
    });
    this.resizer.addEventListener('keydown', (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const step = event.shiftKey ? 64 : 24;
      const current = Math.round(this.detail.getBoundingClientRect().width) || DEFAULT_DETAIL_WIDTH;
      const bodyWidth = this.body.getBoundingClientRect().width;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        this.applyDetailWidth(clampDetailWidth(current + step, bodyWidth), true);
        requestAnimationFrame(() => this.syncBudget());
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        this.applyDetailWidth(clampDetailWidth(current - step, bodyWidth), true);
        requestAnimationFrame(() => this.syncBudget());
      } else if (event.key === 'Enter' || event.key === '0') {
        event.preventDefault();
        event.stopPropagation();
        this.resetDetailWidth();
      }
    });
  }

  private syncBudget() {
    if (this.resizing) return;
    const w = this.tree.element.clientWidth;
    const h = this.tree.element.clientHeight;
    if (w <= 0 || h <= 0) return;
    const bodyWidth = this.body.getBoundingClientRect().width;
    if (bodyWidth > 0)
      this.resizer.setAttribute('aria-valuemax', String(maxDetailWidth(bodyWidth)));
    const next = budgetFor(w, h);
    if (Math.abs(next - this.budget) < 6) return;
    this.budget = next;
    const model = this.shown;
    if (!model || this.level !== 'auto') return;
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
    if (sameSet(open, this.lastOpen)) return;
    this.lastOpen = open;
    this.tree.render({
      model,
      open,
      fullLists: this.fullLists,
      selected: this.selected,
      focus: this.focus,
      matches,
      changes: this.changes,
      animate: false,
      effects: false,
      hot: this.hot,
    });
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
        this.settle();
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
    if (level === 'auto') {
      const w = this.tree.element.clientWidth;
      const h = this.tree.element.clientHeight;
      if (w > 0 && h > 0) this.budget = budgetFor(w, h);
    }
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
    if (event.metaKey || event.ctrlKey || event.altKey) return;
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
        if (target.closest('button, a, summary')) return;
        event.preventDefault();
        return this.playing ? this.pause() : this.play();
      case '/':
        event.preventDefault();
        return this.search.focus();
      case 'f':
      case 'F':
        if (this.selected?.startsWith('g:')) this.zoomIn(this.selected);
        return;
      case '0':
      case '1':
      case '2':
      case '3':
        return this.setLevel(Number(event.key) as Level);
      case 'a':
      case 'A':
        return this.setLevel('auto');
      case 'e':
      case 'E':
        return this.setLevel('all');
      case 'd':
      case 'D':
        return this.setDetailHidden(!this.detailHidden);
      case 't':
      case 'T':
        return this.setTimelineHidden(!this.timelineHidden);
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
              title: t('viewer.backToParentTree'),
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
        tp('viewer.goalsOne', 'viewer.goalsOther', goals),
        tp('viewer.actionsOne', 'viewer.actionsOther', model.actions),
        model.subagents.length > 0
          ? tp('viewer.subagentsOne', 'viewer.subagentsOther', model.subagents.length)
          : '',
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
          title: t('viewer.zoomOutTitle'),
          onclick: () => this.zoomOut(),
        },
        iconic('minimize-2', t('viewer.zoomOut')),
      ),
      h(
        'button',
        {
          class: 'link',
          title: t('viewer.wholeTreeTitle'),
          onclick: () => this.setFocus(undefined),
        },
        trail ? t('viewer.subagentTree') : t('viewer.wholeTree'),
      ),
      path.map((key) => [
        h('span', { class: 'sep' }, '›'),
        key === this.focus
          ? h('b', null, model.goals.get(key)!.title)
          : h(
              'button',
              { class: 'link', title: t('viewer.focusBlock'), onclick: () => this.setFocus(key) },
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
          ? t('viewer.watching')
          : s.state === 'running' || s.state === 'queued'
            ? s.phase === 'presentation'
              ? detailsText(s)
              : s.state === 'queued'
                ? t('viewer.waitingStart')
                : t('viewer.working')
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
      live: this.source.live && isLive(this.summary),
      following: this.following,
      playing: this.playing,
      speed: this.speed,
      users: this.users,
      marks,
    });
  }
}
