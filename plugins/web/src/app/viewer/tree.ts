import { buildFlowUnits, layoutFlowUnit, type FlowUnit } from '../../shared/flow.js';
import {
  isCjkPredominant,
  solveChildDirections,
  type OrientNodeInput,
} from '../../shared/orient.js';
import type { SubagentSummary } from '../../shared/protocol.js';
import { h, reducedMotion, type Child } from '../dom.js';
import { t, tp } from '../i18n.js';
import { icon, iconic } from '../icons.js';
import { tooltipContent } from '../tooltip.js';
import { notable, type Change } from './diff.js';
import { slots, type Slot } from './fold.js';
import {
  anchor,
  STATUS_LABEL,
  type ConstraintNode,
  type GoalNode,
  type TreeModel,
} from './model.js';

export interface TreeHandlers {
  select(key: string): void;
  toggle(key: string, open: boolean): void;
  focus(key: string): void;
  showUsers(key: string): void;
  showSubagents(key: string): void;
  expandList(key: string): void;
}

export interface TreeRender {
  readonly model: TreeModel;
  readonly previous?: TreeModel | undefined;
  readonly open: ReadonlySet<string>;
  readonly fullLists: ReadonlySet<string>;
  readonly selected?: string | undefined;
  readonly focus?: string | undefined;
  /** When present, other blocks are dimmed. */
  readonly matches?: ReadonlySet<string> | undefined;
  /** Changes since the previous frame; folded blocks count those inside them. */
  readonly changes: ReadonlyMap<string, Change>;
  /** Move blocks smoothly to their new places. */
  readonly animate: boolean;
  /** Also mark the changes: a new frame, as opposed to folding or selecting. */
  readonly effects: boolean;
  /** Keys of goals that recently changed and should stay visible in trimmed lists. */
  readonly hot: ReadonlySet<string>;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface PendingWireGroup {
  readonly unit: FlowUnit;
  readonly unitEl: HTMLElement;
  readonly svg: SVGSVGElement;
  readonly slotEls: readonly HTMLElement[];
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function roundedOrthogonalPath(pts: readonly (readonly [number, number])[]): string {
  if (pts.length === 0) return '';
  const p0 = pts[0]!;
  if (pts.length === 1) return `M ${p0[0]} ${p0[1]}`;
  if (pts.length === 2) {
    const p1 = pts[1]!;
    return `M ${p0[0]} ${p0[1]} L ${p1[0]} ${p1[1]}`;
  }
  const cmds: string[] = [`M ${p0[0]} ${p0[1]}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]!;
    const cur = pts[i]!;
    const next = pts[i + 1]!;
    const dx1 = cur[0] - prev[0];
    const dy1 = cur[1] - prev[1];
    const dx2 = next[0] - cur[0];
    const dy2 = next[1] - cur[1];
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(6, len1 / 2, len2 / 2);
    if (r > 0.5 && len1 > 0 && len2 > 0) {
      const ix = cur[0] - (dx1 / len1) * r;
      const iy = cur[1] - (dy1 / len1) * r;
      const ox = cur[0] + (dx2 / len2) * r;
      const oy = cur[1] + (dy2 / len2) * r;
      cmds.push(`L ${ix} ${iy}`, `Q ${cur[0]} ${cur[1]} ${ox} ${oy}`);
    } else {
      cmds.push(`L ${cur[0]} ${cur[1]}`);
    }
  }
  const last = pts[pts.length - 1]!;
  cmds.push(`L ${last[0]} ${last[1]}`);
  return cmds.join(' ');
}

function syncBranchedUnit(group: PendingWireGroup): void {
  const { unit, unitEl, svg, slotEls } = group;
  if (!unitEl.isConnected) return;
  const measured = new Map<number, { w: number; h: number; anchorY: number }>();
  for (const s of unit.slots) {
    const el = slotEls[s];
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    if (!w || !h) return;
    const anchorY = el.classList.contains('stub') ? Math.round(h / 2) : 18;
    measured.set(s, { w, h, anchorY });
  }

  const layout = layoutFlowUnit(unit, (s) => measured.get(s)!);
  for (const s of unit.slots) {
    const el = slotEls[s]!;
    const pos = layout.positions.get(s)!;
    el.style.left = `${pos.x}px`;
    el.style.top = `${pos.y}px`;
  }
  unitEl.style.width = `${layout.width}px`;
  unitEl.style.height = `${layout.height}px`;

  if (!layout.routes.length) return;

  const lines = document.createElementNS(SVG_NS, 'g');
  lines.setAttribute('fill', 'none');
  lines.setAttribute('stroke', 'var(--flow-line)');
  lines.setAttribute('stroke-width', '2');
  lines.setAttribute('stroke-linecap', 'butt');
  lines.setAttribute('stroke-linejoin', 'round');

  const heads = document.createElementNS(SVG_NS, 'g');
  heads.setAttribute('fill', 'var(--flow-line)');

  const headTargets = new Map<string, { xTip: number; y: number }>();
  for (const route of layout.routes) {
    const { points, y2, xTip, v } = route;
    const d = roundedOrthogonalPath(points);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    lines.append(path);
    headTargets.set(`${v}:${Math.round(y2)}`, { xTip, y: y2 });
  }

  for (const { xTip, y } of headTargets.values()) {
    const tip = document.createElementNS(SVG_NS, 'path');
    tip.setAttribute('d', `M ${xTip - 5.5} ${y - 4} L ${xTip} ${y} L ${xTip - 5.5} ${y + 4} Z`);
    heads.append(tip);
  }

  svg.replaceChildren(lines, heads);
}

const STATUS_ICON: Readonly<Record<string, string>> = {
  unknown: '?',
  active: '',
  achieved: '✓',
  'partially-achieved': '◐',
  failed: '✕',
  abandoned: '–',
  'not-attempted': '○',
  held: '✓',
  violated: '✕',
};

interface PlannedChildren {
  readonly list: readonly Slot[];
  readonly units: readonly FlowUnit[];
}

const MAX_TROUBLE_PEEK = 2;

/** What a drag starting on it must leave alone: text to select, and controls. */
const SOLID =
  '.head, .result, .node-constraints, .pill, .stub, .fold, .strip, .band-label, [data-act], button, a, input, textarea, select';
const PAN_SLOP = 4;

export class TreeView {
  readonly element: HTMLElement;
  private readonly sizer: HTMLElement;
  private readonly content: HTMLElement;
  private readonly layer: HTMLElement;
  private readonly overlay: HTMLElement;
  private elements = new Map<string, HTMLElement>();
  private parents = new Map<string, string | undefined>();
  private rowGoals: ReadonlySet<string> = new Set();
  private plannedChildren = new Map<string, PlannedChildren>();
  private pendingWires: PendingWireGroup[] = [];
  private wireObservers: ResizeObserver[] = [];
  private last: TreeRender | undefined;
  private pan:
    { id: number; x: number; y: number; left: number; top: number; moved: boolean } | undefined;
  private panned = false;

  constructor(private readonly handlers: TreeHandlers) {
    this.layer = h('div', { class: 'tree-layer' });
    this.overlay = h('div', { class: 'tree-overlay', 'aria-hidden': 'true' });
    this.content = h('div', { class: 'tree-content' }, this.layer, this.overlay);
    this.sizer = h('div', { class: 'tree-sizer' }, this.content);
    this.element = h('div', { class: 'tree-canvas', tabindex: '-1' }, this.sizer);
    this.element.addEventListener('click', (event) => this.click(event));
    this.element.addEventListener('dblclick', (event) => {
      const target = event.target as Element;
      if (target.closest('[data-act]')) return;
      const key = target.closest<HTMLElement>('.node')?.dataset.key;
      const node = key ? this.last?.model.goals.get(key) : undefined;
      if (!key || !node?.children.length || key === this.last?.focus) return;
      getSelection()?.removeAllRanges();
      handlers.focus(key);
    });
    // A press on the background keeps the focus here and starts no text selection.
    this.element.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || !this.panStart(event)) return;
      event.preventDefault();
      this.element.focus({ preventScroll: true });
    });
    this.element.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.pointerType === 'touch' || !this.panStart(event)) return;
      this.pan = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        left: this.element.scrollLeft,
        top: this.element.scrollTop,
        moved: false,
      };
    });
    this.element.addEventListener('pointermove', (event) => this.panMove(event));
    this.element.addEventListener('pointerup', (event) => this.panEnd(event));
    this.element.addEventListener('pointercancel', (event) => this.panEnd(event));
    new ResizeObserver(() => this.fitSizer()).observe(this.content);
    new ResizeObserver(() => this.fitSizer()).observe(this.element);
  }

  /** Whether a press here may drag the view: the background or a block's empty part. */
  private panStart(event: MouseEvent): boolean {
    const target = event.target;
    if (!(target instanceof Element) || target.closest(SOLID)) return false;
    // The scrollbars belong to the canvas too, and keep their own dragging.
    const rect = this.element.getBoundingClientRect();
    const view = this.element;
    return (
      event.clientX - rect.left < view.clientLeft + view.clientWidth &&
      event.clientY - rect.top < view.clientTop + view.clientHeight
    );
  }

  private panMove(event: PointerEvent) {
    const pan = this.pan;
    if (!pan || event.pointerId !== pan.id) return;
    const dx = event.clientX - pan.x;
    const dy = event.clientY - pan.y;
    if (!pan.moved) {
      if (Math.hypot(dx, dy) < PAN_SLOP) return;
      pan.moved = true;
      this.element.setPointerCapture(event.pointerId);
      this.element.classList.add('panning');
    }
    this.element.scrollLeft = pan.left - dx;
    this.element.scrollTop = pan.top - dy;
  }

  private panEnd(event: PointerEvent) {
    const pan = this.pan;
    if (!pan || event.pointerId !== pan.id) return;
    this.pan = undefined;
    if (!pan.moved) return;
    this.element.classList.remove('panning');
    if (this.element.hasPointerCapture(event.pointerId))
      this.element.releasePointerCapture(event.pointerId);
    // The click that ends a drag must not select the block it was released on.
    this.panned = true;
    setTimeout(() => (this.panned = false), 0);
  }

  private click(event: MouseEvent) {
    if (this.panned) return;
    const target = event.target as Element;
    const action = target.closest<HTMLElement>('[data-act]');
    if (action) {
      event.stopPropagation();
      const key = action.dataset.key!;
      if (action.dataset.act === 'toggle') this.handlers.toggle(key, !this.last?.open.has(key));
      else if (action.dataset.act === 'open') this.handlers.toggle(key, true);
      else if (action.dataset.act === 'list') this.handlers.expandList(key);
      else if (action.dataset.act === 'select') this.handlers.select(key);
      else if (action.dataset.act === 'focus') this.handlers.focus(key);
      else if (action.dataset.act === 'users') this.handlers.showUsers(key);
      else if (action.dataset.act === 'subagents') this.handlers.showSubagents(key);
      return;
    }
    // The second click of a double-click would undo the selection the first one made.
    if (event.detail > 1) return;
    const key = target.closest<HTMLElement>('.node')?.dataset.key;
    if (key) this.handlers.select(key);
  }

  private fitSizer() {
    this.content.style.minWidth = `${this.element.clientWidth}px`;
    this.sizer.style.width = `${this.content.offsetWidth}px`;
    this.sizer.style.height = `${this.content.offsetHeight}px`;
  }

  reveal(key: string) {
    const element = this.elements.get(key);
    if (!element) return;
    const box = this.box(element);
    const view = this.element;
    const left = box.x;
    const top = box.y;
    const right = left + box.w;
    const bottom = top + Math.min(box.h, view.clientHeight * 0.6);
    const shown =
      Math.min(right, view.scrollLeft + view.clientWidth) - Math.max(left, view.scrollLeft);
    // A box wider than the view cannot fit; scrolling to show all of it would jump to its far end.
    const x =
      box.w > view.clientWidth - 48
        ? shown > 160
          ? view.scrollLeft
          : left - 24
        : left < view.scrollLeft
          ? left - 24
          : right > view.scrollLeft + view.clientWidth
            ? right - view.clientWidth + 24
            : view.scrollLeft;
    const y =
      top < view.scrollTop
        ? top - 24
        : bottom > view.scrollTop + view.clientHeight
          ? bottom - view.clientHeight + 24
          : view.scrollTop;
    if (x !== view.scrollLeft || y !== view.scrollTop)
      view.scrollTo({ left: x, top: y, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  private box(element: HTMLElement): Box {
    const base = this.content.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    return {
      x: rect.left - base.left,
      y: rect.top - base.top,
      w: rect.width,
      h: rect.height,
    };
  }

  private measure(): Map<string, Box> {
    const boxes = new Map<string, Box>();
    for (const [key, element] of this.elements)
      if (element.isConnected) boxes.set(key, this.box(element));
    return boxes;
  }

  render(render: TreeRender) {
    const animate = render.animate && !reducedMotion();
    const before = animate ? this.measure() : undefined;
    const previous = this.elements;
    const previousParents = this.parents;
    for (const obs of this.wireObservers) obs.disconnect();
    this.wireObservers = [];
    this.pendingWires = [];
    this.rowGoals = new Set();
    this.plannedChildren = new Map();
    this.elements = new Map();
    this.parents = new Map();
    this.last = render;
    this.layer.replaceChildren(...this.sections(render));
    this.badges(render);
    this.syncWires();
    this.fitSizer();
    if (animate && before) this.play(render, before, previous, previousParents);
    else this.overlay.replaceChildren();
  }

  /** Fades the change marks and counts on screen; the blocks keep their hue while effects end. */
  fadeMarks() {
    for (const element of this.layer.querySelectorAll('.mark-add, .mark-upd'))
      element.classList.add('mark-out');
    for (const badge of this.layer.querySelectorAll('.hot-badge')) badge.classList.add('out');
  }

  private syncWires() {
    for (const group of this.pendingWires) {
      syncBranchedUnit(group);
      const observer = new ResizeObserver(() => syncBranchedUnit(group));
      for (const s of group.unit.slots) {
        const el = group.slotEls[s];
        if (el) observer.observe(el);
      }
      this.wireObservers.push(observer);
    }
  }

  private sections(r: TreeRender): HTMLElement[] {
    const { model } = r;
    if (!model.goals.size) return [h('div', { class: 'tree-empty' }, t('viewer.tree.empty'))];
    const focused = r.focus && model.goals.has(r.focus) ? r.focus : undefined;
    this.prepareLayout(r, focused ? [focused] : model.roots, focused ? [] : model.side);
    if (focused) return [this.goal(r, focused, 0, undefined)];
    const out: HTMLElement[] = [];
    if (model.global.length)
      out.push(
        h(
          'div',
          { class: 'run-constraints' },
          h('span', { class: 'band-label' }, t('viewer.tree.runConstraints')),
          model.global.map((key) => this.constraint(r, model.constraints.get(key)!, undefined)),
        ),
      );
    for (const key of model.roots) out.push(this.goal(r, key, 0, undefined));
    if (model.side.length)
      out.push(
        h(
          'section',
          { class: 'side-band' },
          h('div', { class: 'band-label' }, t('viewer.tree.sideWork')),
          h(
            'div',
            { class: 'kids columns' },
            model.side.map((key) => this.goal(r, key, 1, undefined)),
          ),
        ),
      );
    return out;
  }

  private computePlan(r: TreeRender, node: GoalNode): PlannedChildren {
    const middleStart = 2;
    const middleEnd = Math.max(middleStart, node.children.length - 3);
    const troubleKeep = new Set<string>();
    if (!r.fullLists.has(node.key) && node.children.length > 8) {
      let peeked = 0;
      for (let i = middleStart; i < middleEnd && peeked < MAX_TROUBLE_PEEK; i++) {
        const c = node.children[i]!;
        const n = r.model.goals.get(c);
        if (n?.trouble) {
          troubleKeep.add(c);
          peeked++;
        }
      }
    }
    const important = (child: string) => {
      const n = r.model.goals.get(child)!;
      return (
        r.hot.has(child) ||
        troubleKeep.has(child) ||
        n.goal.status === 'active' ||
        r.selected === child ||
        !!r.matches?.has(child) ||
        (!!r.selected && r.model.goals.get(r.selected)?.parent === child)
      );
    };
    const list = slots(r.model, node.key, important, r.fullLists.has(node.key));
    if (!list.length) return { list, units: [] };

    const slotByGoalId = new Map<string, number>();
    const slotFirst = list.map((slot, idx) => {
      const keys = 'stub' in slot ? slot.stub : [slot.key];
      let first = Infinity;
      for (const k of keys) {
        const childNode = r.model.goals.get(k);
        if (!childNode) continue;
        slotByGoalId.set(childNode.id, idx);
        first = Math.min(first, childNode.orderFirst);
      }
      return first;
    });

    const rawSlotEdges: [number, number][] = [];
    for (const [a, u] of slotByGoalId) {
      for (const [b, v] of slotByGoalId) {
        if (u !== v && r.model.ordered.has(`${a}>${b}`)) rawSlotEdges.push([u, v]);
      }
    }

    const units = buildFlowUnits(list.length, rawSlotEdges, (idx) => slotFirst[idx] ?? Infinity);
    return { list, units };
  }

  private prepareLayout(r: TreeRender, roots: readonly string[], side: readonly string[]) {
    const orientNodes = new Map<string, OrientNodeInput>();
    const visit = (key: string) => {
      if (orientNodes.has(key)) return;
      const node = r.model.goals.get(key);
      if (!node) return;
      const open = r.open.has(key) && node.children.length > 0;
      let plan: PlannedChildren = { list: [], units: [] };
      if (open) {
        plan = this.computePlan(r, node);
        this.plannedChildren.set(key, plan);
      }
      orientNodes.set(key, {
        key,
        hasChildren: node.children.length > 0,
        open,
        title: node.title,
        hasResult: Boolean(node.result),
        constraintCount: node.constraints.length,
        slots: plan.list.map((s) =>
          'stub' in s ? { kind: 'stub' as const } : { kind: 'goal' as const, key: s.key },
        ),
        units: plan.units,
      });
      if (open) {
        for (const s of plan.list) {
          if (!('stub' in s)) visit(s.key);
        }
      }
    };
    for (const key of roots) visit(key);
    for (const key of side) visit(key);
    this.content.classList.toggle(
      'is-cjk',
      isCjkPredominant(Array.from(r.model.goals.values(), (g) => g.title)),
    );
    this.rowGoals = solveChildDirections({ roots, side, nodes: orientNodes });
  }

  /** Blocks the shown frame added or changed stay marked until the next frame or `fadeMarks`. */
  private mark(r: TreeRender, key: string): string {
    const change = r.changes.get(key);
    if (!change || !notable(change)) return '';
    return change.kind === 'added' ? 'mark-add' : change.kind === 'updated' ? 'mark-upd' : '';
  }

  private register(key: string, element: HTMLElement, parent: string | undefined) {
    this.elements.set(key, element);
    this.parents.set(key, parent);
  }

  private goal(r: TreeRender, key: string, depth: number, parent: string | undefined): HTMLElement {
    const node = r.model.goals.get(key)!;
    const goal = node.goal;
    const open = r.open.has(key) && node.children.length > 0;
    const isRow = open && this.rowGoals.has(key);
    const level = depth === 0 ? 'd0' : depth === 1 ? 'd1' : 'dn';
    const classes = [
      'node',
      level,
      isRow ? 'is-row' : '',
      `st-${goal.status}`,
      `k-${goal.kind}`,
      goal.track === 'side' ? 'side' : '',
      node.subagents.length > 0 ? 'has-subagent' : '',
      r.selected === key ? 'sel' : '',
      open ? 'open' : node.children.length ? 'folded' : 'leaf',
      r.matches ? (r.matches.has(key) ? 'match' : 'dim') : '',
      this.mark(r, key),
    ];
    const element = h('div', { class: classes.filter(Boolean).join(' '), 'data-key': key });
    this.register(key, element, parent);
    element.append(this.head(node, r.focus !== key));
    if (node.result) element.append(h('div', { class: 'result' }, node.result));
    if (node.constraints.length)
      element.append(
        h(
          'div',
          { class: 'node-constraints' },
          node.constraints.map((c) => this.constraint(r, r.model.constraints.get(c)!, key)),
        ),
      );
    if (open) element.append(this.children(r, node, depth));
    else if (node.children.length) element.append(this.fold(r, node));
    return element;
  }

  private head(node: GoalNode, zoomable: boolean): HTMLElement {
    const goal = node.goal;
    const versions = goal.versions.length > 1 ? goal.versions.length : 0;
    return h(
      'div',
      { class: 'head' },
      node.children.length
        ? h('button', {
            class: 'twisty',
            'data-act': 'toggle',
            'data-key': node.key,
            'aria-label': t('viewer.tree.fold'),
            title: t('viewer.tree.foldTitle'),
          })
        : h('span', { class: 'twisty-space' }),
      // Only judged outcomes get a status mark; in-progress and unjudged blocks stay plain.
      goal.status !== 'active' &&
        goal.status !== 'unknown' &&
        h(
          'span',
          { class: 'st', title: STATUS_LABEL[goal.status] },
          STATUS_ICON[goal.status] ?? '',
        ),
      this.renderTitle(node),
      h(
        'span',
        { class: 'chips' },
        this.subagentChip(node.key, node.subagents),
        goal.kind !== 'goal' &&
          h(
            'span',
            { class: `chip kind ${goal.kind}` },
            t(goal.kind === 'attempt' ? 'viewer.tree.kind.attempt' : 'viewer.tree.kind.iteration'),
          ),
        versions > 0 &&
          h(
            'span',
            { class: 'chip ver', title: t('viewer.tree.versionsN', { n: versions }) },
            `v${versions}`,
          ),
        goal.incidents.length > 0 &&
          h(
            'span',
            {
              class: 'chip incident',
              title: tp(
                'viewer.tree.incidentsOne',
                'viewer.tree.incidentsOther',
                goal.incidents.length,
              ),
            },
            `⚠ ${goal.incidents.length}`,
          ),
        this.corner(node, zoomable && node.children.length > 0),
      ),
    );
  }

  /** The action count and the Focus button share one slot; on hover the button takes its place. */
  private corner(node: GoalNode, zoomable: boolean) {
    const count =
      node.total > 0 &&
      h(
        'span',
        {
          class: 'chip count',
          title:
            node.direct.length !== node.total
              ? t('viewer.tree.countDirect', {
                  actions: tp('viewer.tl.actionsOne', 'viewer.tl.actionsOther', node.total),
                  n: node.direct.length,
                })
              : t('viewer.tree.countTitle', {
                  actions: tp('viewer.tl.actionsOne', 'viewer.tl.actionsOther', node.total),
                }),
        },
        String(node.total),
      );
    if (!zoomable) return count;
    return h(
      'span',
      { class: 'corner' },
      count,
      h(
        'button',
        {
          class: 'zoom-in iconic',
          'data-act': 'focus',
          'data-key': node.key,
          title: t('viewer.tree.focusTitle'),
        },
        iconic('move-diagonal', t('viewer.tree.focus')),
      ),
    );
  }

  private subagentChip(key: string, subagents: readonly SubagentSummary[]) {
    if (!subagents.length) return null;
    const anyFailed = subagents.some((s) => s.status === 'failed');
    const anyAnalyzing = subagents.some(
      (s) => s.analysis && ['queued', 'running', 'watching'].includes(s.analysis.state),
    );
    const allReady = subagents.some((s) => s.analysis?.state === 'complete');
    const chip = h(
      'button',
      {
        type: 'button',
        class: [
          'chip',
          'subagent-chip',
          subagents.length === 1 ? 'is-single' : '',
          anyFailed ? 'is-failed' : '',
          anyAnalyzing ? 'is-analyzing' : allReady ? 'is-ready' : '',
        ]
          .filter(Boolean)
          .join(' '),
        'data-act': 'subagents',
        'data-key': key,
        'aria-label': tp(
          'viewer.tree.delegatedOne',
          'viewer.tree.delegatedOther',
          subagents.length,
        ),
      },
      icon('robot'),
      subagents.length > 1 && h('span', { class: 'sub-chip-count' }, String(subagents.length)),
      allReady && !anyAnalyzing && h('span', { class: 'sub-dot', 'aria-hidden': 'true' }),
    );
    tooltipContent(chip, () => {
      const shown = subagents.slice(0, 4);
      const rows: Child[] = shown.map((s) => {
        const meta: string[] = [];
        if (s.stats?.actions) meta.push(t('viewer.tree.tip.actions', { n: s.stats.actions }));
        else if (s.stats?.toolUses) meta.push(t('viewer.tree.tip.tools', { n: s.stats.toolUses }));
        if (s.stats?.durationMs)
          meta.push(`${Math.max(1, Math.round(s.stats.durationMs / 1000))}s`);
        if (s.analysis?.state === 'complete')
          meta.push(t('viewer.tree.tip.goals', { n: s.analysis.goals }));
        else if (s.analysis && ['queued', 'running', 'watching'].includes(s.analysis.state))
          meta.push(t('viewer.tree.tip.analyzing'));
        else if (s.hasTrace) meta.push(t('viewer.tree.tip.ready'));
        return h(
          'div',
          { class: 'tip-sub-row' },
          h(
            'div',
            { class: 'tip-sub-head' },
            s.agentType && h('span', { class: 'tip-sub-role' }, s.agentType),
            h('span', { class: 'tip-name' }, s.description),
          ),
          meta.length > 0 && h('span', { class: 'tip-sub-meta' }, meta.join(' · ')),
        );
      });
      return [
        h(
          'b',
          null,
          tp('viewer.tree.delegatedOne', 'viewer.tree.delegatedOther', subagents.length),
        ),
        h('div', { class: 'tip-sub-list' }, ...rows),
        subagents.length > shown.length &&
          h('span', null, t('viewer.tree.tip.more', { n: subagents.length - shown.length })),
        h('span', { class: 'tip-sub-foot' }, t('viewer.tree.tip.foot')),
      ];
    });
    return chip;
  }

  /**
   * Glues `user-mark` (`👤`) to the final word (or final code point for CJK / long tokens)
   * inside a `nowrap` span so the tiny icon never wraps onto a second line by itself.
   */
  private renderTitle(node: GoalNode): HTMLElement {
    const mark = this.userMark(node);
    if (!mark) return h('span', { class: 'title' }, node.title);
    const trimmed = node.title.trimEnd();
    if (!trimmed) return h('span', { class: 'title' }, mark);
    const ws = trimmed.search(/\S+$/);
    const wordTail = ws > 0 ? trimmed.slice(ws) : '';
    if (wordTail && wordTail.length <= 16) {
      return h(
        'span',
        { class: 'title' },
        trimmed.slice(0, ws),
        h('span', { class: 'title-tail' }, wordTail, mark),
      );
    }
    const chars = Array.from(trimmed);
    const last = chars.pop()!;
    return h(
      'span',
      { class: 'title' },
      chars.join(''),
      h('span', { class: 'title-tail' }, last, mark),
    );
  }

  private userMark(node: GoalNode) {
    const count = node.users.length;
    if (!count) return null;
    return h(
      'button',
      {
        class: 'user-mark iconic',
        'data-act': 'users',
        'data-key': node.key,
        title: t('viewer.tree.usersTitle'),
      },
      iconic('person', tp('viewer.tree.usersOne', 'viewer.tree.usersOther', count)),
      count > 1 && h('span', { class: 'n', 'aria-hidden': 'true' }, String(count)),
    );
  }

  private constraint(r: TreeRender, node: ConstraintNode, parent: string | undefined) {
    const c = node.constraint;
    const element = h(
      'button',
      {
        class: [
          'pill',
          `st-${c.status}`,
          r.selected === node.key ? 'sel' : '',
          r.matches ? (r.matches.has(node.key) ? 'match' : 'dim') : '',
          this.mark(r, node.key),
        ]
          .filter(Boolean)
          .join(' '),
        'data-act': 'select',
        'data-key': node.key,
        title: `${
          c.status === 'unknown'
            ? t('viewer.tree.constraint')
            : t('viewer.tree.statusConstraint', { status: STATUS_LABEL[c.status] })
        }${node.result ? ` — ${node.result}` : ''}`,
      },
      c.status !== 'unknown' && h('span', { class: 'st' }, STATUS_ICON[c.status] ?? ''),
      h('span', { class: 'title' }, node.title),
    );
    this.register(node.key, element, parent);
    return element;
  }

  private children(r: TreeRender, node: GoalNode, depth: number): HTMLElement {
    const { list, units } = this.plannedChildren.get(node.key) ?? this.computePlan(r, node);
    const horizontal = this.rowGoals.has(node.key);
    const container = h('div', { class: horizontal ? 'kids columns' : 'kids stack' });
    if (!list.length) return container;

    const slotEls = list.map((slot) =>
      'stub' in slot
        ? this.stub(r, node.key, slot.stub)
        : this.goal(r, slot.key, depth + 1, node.key),
    );

    if (horizontal) {
      for (const unit of units) {
        if (!unit.edges.length) {
          container.append(slotEls[unit.slots[0]!]!);
        } else if (!unit.branched) {
          const chainEl = h('div', { class: 'flow-unit flow-chain' });
          unit.slots.forEach((s, idx) => {
            if (idx > 0)
              chainEl.append(h('span', { class: 'seq', title: t('viewer.tree.ordered') }));
            chainEl.append(slotEls[s]!);
          });
          container.append(chainEl);
        } else {
          const svg = document.createElementNS(SVG_NS, 'svg');
          svg.setAttribute('class', 'flow-wires');
          svg.setAttribute('aria-hidden', 'true');
          const unitEl = h(
            'div',
            { class: 'flow-unit flow-branched' },
            svg,
            unit.slots.map((s) => slotEls[s]!),
          );
          this.pendingWires.push({ unit, unitEl, svg, slotEls });
          container.append(unitEl);
        }
      }
      return container;
    }

    // Vertical stacks rely on top-to-bottom topological order alone; arrows and fork wires
    // belong to horizontal rows where sequential and parallel axes are orthogonal.
    for (const unit of units) {
      for (const s of unit.slots) {
        container.append(slotEls[s]!);
      }
    }
    return container;
  }

  private stub(r: TreeRender, parent: string, keys: readonly string[]) {
    const actions = keys.reduce((n, k) => n + (r.model.goals.get(k)?.total ?? 0), 0);
    const subagents = keys.reduce((n, k) => n + (r.model.goals.get(k)?.totalSubagents ?? 0), 0);
    return h(
      'button',
      { class: 'stub', 'data-act': 'list', 'data-key': parent, title: t('viewer.tree.showSteps') },
      h('span', { class: 'stub-dots' }, '⋯'),
      h(
        'span',
        { class: 'stub-label' },
        `${tp('viewer.tree.moreStepsOne', 'viewer.tree.moreStepsOther', keys.length)}${actions ? ` · ${tp('viewer.tl.actionsOne', 'viewer.tl.actionsOther', actions)}` : ''}`,
      ),
      subagents > 0 &&
        h(
          'span',
          {
            class: 'fold-subagents',
            title: tp('viewer.tree.delegatedOne', 'viewer.tree.delegatedOther', subagents),
          },
          icon('robot'),
          String(subagents),
        ),
      this.strip(r, keys, 10),
    );
  }

  private strip(r: TreeRender, keys: readonly string[], maxItems = 14) {
    const shown = keys.slice(0, maxItems);
    return h(
      'span',
      { class: 'strip', 'aria-hidden': 'true' },
      shown.map((k) => h('i', { class: `st-${r.model.goals.get(k)?.goal.status ?? 'unknown'}` })),
      keys.length > shown.length && h('i', { class: 'more' }),
    );
  }

  private fold(r: TreeRender, node: GoalNode) {
    const subgoals = node.descendants;
    const hiddenSubagents = node.totalSubagents - node.subagents.length;
    return h(
      'button',
      { class: 'fold', 'data-act': 'open', 'data-key': node.key, title: t('viewer.tree.unfold') },
      h(
        'span',
        { class: 'fold-label' },
        tp('viewer.tree.subgoalsOne', 'viewer.tree.subgoalsOther', subgoals),
      ),
      hiddenSubagents > 0 &&
        h(
          'span',
          {
            class: 'fold-subagents',
            title: t('viewer.tree.subagentsInside', {
              agents: tp('viewer.tree.delegatedOne', 'viewer.tree.delegatedOther', hiddenSubagents),
            }),
          },
          icon('robot'),
          String(hiddenSubagents),
        ),
      this.strip(r, node.children),
    );
  }

  /** Changes inside folded blocks are counted on the nearest visible ancestor. */
  private badges(r: TreeRender) {
    const counts = new Map<string, { added: number; changed: number; removed: number }>();
    for (const [key, change] of r.changes) {
      if (!notable(change) || this.elements.has(key)) continue;
      // A removed block is located through the frame it was last in.
      const model = change.kind === 'removed' ? r.previous : r.model;
      if (!model) continue;
      let holder = model.goals.has(key) ? model.goals.get(key)!.parent : anchor(model, key);
      while (holder && !this.elements.has(holder)) holder = model.goals.get(holder)?.parent ?? null;
      if (!holder) continue;
      const count = counts.get(holder) ?? { added: 0, changed: 0, removed: 0 };
      if (change.kind === 'added') count.added++;
      else if (change.kind === 'removed') count.removed++;
      else count.changed++;
      counts.set(holder, count);
    }
    for (const [key, count] of counts) {
      const element = this.elements.get(key)!;
      const target =
        element.querySelector(':scope > .fold') ?? element.querySelector(':scope > .head');
      if (!target) continue;
      const text = [
        count.added && t('viewer.tree.hot.new', { n: count.added }),
        count.changed && t('viewer.tree.hot.changed', { n: count.changed }),
        count.removed && t('viewer.tree.hot.removed', { n: count.removed }),
      ]
        .filter(Boolean)
        .join(' · ');
      target.append(h('span', { class: 'hot-badge', title: t('viewer.tree.hotTitle') }, text));
    }
  }

  private play(
    r: TreeRender,
    before: Map<string, Box>,
    previous: Map<string, HTMLElement>,
    previousParents: Map<string, string | undefined>,
  ) {
    const after = this.measure();
    const many = r.changes.size > 80;

    // Removed blocks leave a fading ghost where they were; nested ones fade with their parent.
    this.overlay.replaceChildren();
    for (const [key, change] of r.changes) {
      if (change.kind !== 'removed' || many || !r.effects) continue;
      const box = before.get(key);
      const old = previous.get(key);
      if (!box || !old) continue;
      let parent = previousParents.get(key);
      let nested = false;
      while (parent) {
        if (r.changes.get(parent)?.kind === 'removed' && before.has(parent)) nested = true;
        parent = previousParents.get(parent);
      }
      if (nested) continue;
      const ghost = old.cloneNode(true) as HTMLElement;
      ghost.classList.remove('sel');
      ghost.classList.add('ghost');
      Object.assign(ghost.style, {
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.w}px`,
        height: `${box.h}px`,
      });
      this.overlay.append(ghost);
      setTimeout(() => ghost.remove(), 1100);
    }

    // FLIP: each moved block starts at its old place relative to its moving ancestor.
    const visual = new Map<string, { x: number; y: number }>();
    const moved: [HTMLElement, number, number][] = [];
    for (const [key, element] of this.elements) {
      const parent = this.parents.get(key);
      const inherited = (parent && visual.get(parent)) || { x: 0, y: 0 };
      const was = before.get(key);
      const now = after.get(key);
      if (!was || !now) {
        visual.set(key, inherited);
        continue;
      }
      const raw = { x: was.x - now.x, y: was.y - now.y };
      visual.set(key, raw);
      const dx = raw.x - inherited.x;
      const dy = raw.y - inherited.y;
      if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) moved.push([element, dx, dy]);
    }
    if (moved.length && moved.length < 600) {
      for (const [element, dx, dy] of moved) {
        element.style.transition = 'none';
        element.style.transform = `translate(${dx}px, ${dy}px)`;
      }
      void this.layer.offsetWidth;
      requestAnimationFrame(() => {
        for (const [element] of moved) {
          element.style.transition = '';
          element.classList.add('flip');
          element.style.transform = '';
        }
        setTimeout(() => moved.forEach(([e]) => e.classList.remove('flip')), 600);
      });
    }

    const effect = (element: Element, name: string, ms = 1600) => {
      element.classList.add(name);
      setTimeout(() => element.classList.remove(name), ms);
    };
    for (const [key, element] of this.elements) {
      const change = r.effects ? r.changes.get(key) : undefined;
      if (!change) {
        if (!before.has(key) && !many) effect(element, 'fx-show', 400);
        continue;
      }
      if (change.kind === 'added') {
        effect(element, 'fx-add', 1300);
        continue;
      }
      if (change.kind !== 'updated') continue;
      const head = element.matches('.pill') ? element : element.querySelector(':scope > .head');
      if (!notable(change)) {
        const count = head?.querySelector('.count');
        if (count) effect(count, 'fx-tick', 900);
        continue;
      }
      effect(element, 'fx-upd', 1300);
      const f = change.fields;
      if (f.has('title')) {
        const title = head?.querySelector('.title');
        if (title) effect(title, 'fx-text', 1300);
      }
      if (f.has('result')) {
        const result = element.querySelector(':scope > .result');
        if (result) effect(result, 'fx-text', 1300);
      }
      if (f.has('status')) {
        const status = head?.querySelector('.st');
        if (status) effect(status, 'fx-pop', 900);
      }
      const label = f.has('status')
        ? (STATUS_LABEL[
            (r.model.goals.get(key)?.goal.status ??
              r.model.constraints.get(key)?.constraint.status)!
          ] ?? t('viewer.tree.fx.status'))
        : f.has('parent')
          ? t('viewer.tree.fx.moved')
          : f.has('title')
            ? t('viewer.tree.fx.renamed')
            : f.has('result')
              ? t('viewer.tree.fx.result')
              : t('viewer.tree.fx.updated');
      if (head && !many) {
        const badge = h('span', { class: 'fx-badge' }, label);
        head.append(badge);
        setTimeout(() => badge.remove(), 2600);
      }
    }
  }
}
