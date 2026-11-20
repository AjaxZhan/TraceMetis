import { h, plural, reducedMotion } from '../dom.js';
import { iconic } from '../icons.js';
import { notable, type Change } from './diff.js';
import { slots } from './fold.js';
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

export class TreeView {
  readonly element: HTMLElement;
  private readonly sizer: HTMLElement;
  private readonly content: HTMLElement;
  private readonly layer: HTMLElement;
  private readonly overlay: HTMLElement;
  private elements = new Map<string, HTMLElement>();
  private parents = new Map<string, string | undefined>();
  private last: TreeRender | undefined;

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
    new ResizeObserver(() => this.fitSizer()).observe(this.content);
    new ResizeObserver(() => this.fitSizer()).observe(this.element);
  }

  private click(event: MouseEvent) {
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
    this.elements = new Map();
    this.parents = new Map();
    this.last = render;
    this.layer.replaceChildren(...this.sections(render));
    this.badges(render);
    this.fitSizer();
    if (animate && before) this.play(render, before, previous, previousParents);
    else this.overlay.replaceChildren();
  }

  private sections(r: TreeRender): HTMLElement[] {
    const { model } = r;
    if (!model.goals.size)
      return [h('div', { class: 'tree-empty' }, 'No goals in this frame yet.')];
    if (r.focus && model.goals.has(r.focus)) return [this.goal(r, r.focus, 0, undefined)];
    const out: HTMLElement[] = [];
    if (model.global.length)
      out.push(
        h(
          'div',
          { class: 'run-constraints' },
          h('span', { class: 'band-label' }, 'Run constraints'),
          model.global.map((key) => this.constraint(r, model.constraints.get(key)!, undefined)),
        ),
      );
    for (const key of model.roots) out.push(this.goal(r, key, 0, undefined));
    if (model.side.length)
      out.push(
        h(
          'section',
          { class: 'side-band' },
          h('div', { class: 'band-label' }, 'Side work'),
          h(
            'div',
            { class: 'kids columns' },
            model.side.map((key) => this.goal(r, key, 1, undefined)),
          ),
        ),
      );
    return out;
  }

  /** Blocks the shown frame added or changed stay marked until the next frame. */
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
    const level = depth === 0 ? 'd0' : depth === 1 ? 'd1' : 'dn';
    const classes = [
      'node',
      level,
      `st-${goal.status}`,
      `k-${goal.kind}`,
      goal.track === 'side' ? 'side' : '',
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
            'aria-label': 'Fold or unfold',
            title: 'Fold or unfold this block',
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
      h('span', { class: 'title' }, node.title, this.userMark(node)),
      h(
        'span',
        { class: 'chips' },
        goal.kind !== 'goal' && h('span', { class: `chip kind ${goal.kind}` }, goal.kind),
        versions > 0 &&
          h('span', { class: 'chip ver', title: `${versions} versions` }, `v${versions}`),
        goal.incidents.length > 0 &&
          h(
            'span',
            { class: 'chip incident', title: plural(goal.incidents.length, 'incident') },
            `⚠ ${goal.incidents.length}`,
          ),
        node.total > 0 &&
          h(
            'span',
            {
              class: 'chip count',
              title: `${plural(node.total, 'action')} in this block${
                node.direct.length !== node.total ? `, ${node.direct.length} directly` : ''
              }`,
            },
            String(node.total),
          ),
      ),
      zoomable &&
        node.children.length > 0 &&
        h(
          'button',
          {
            class: 'zoom-in iconic',
            'data-act': 'focus',
            'data-key': node.key,
            title: 'Show only this block and what is inside it (double-click or F)',
          },
          iconic('move-diagonal', 'Focus on this block'),
        ),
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
        title: 'Read them in the details',
      },
      iconic('person', plural(count, 'user message')),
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
        title: `${c.status === 'unknown' ? 'Constraint' : STATUS_LABEL[c.status] + ' constraint'}${
          node.result ? ` — ${node.result}` : ''
        }`,
      },
      c.status !== 'unknown' && h('span', { class: 'st' }, STATUS_ICON[c.status] ?? ''),
      h('span', { class: 'title' }, node.title),
    );
    this.register(node.key, element, parent);
    return element;
  }

  private children(r: TreeRender, node: GoalNode, depth: number): HTMLElement {
    const important = (child: string) => {
      const n = r.model.goals.get(child)!;
      return (
        r.hot.has(child) ||
        n.trouble ||
        n.goal.status === 'active' ||
        r.selected === child ||
        !!r.matches?.has(child) ||
        (!!r.selected && r.model.goals.get(r.selected)?.parent === child)
      );
    };
    const list = slots(r.model, node.key, important, r.fullLists.has(node.key));
    const container = h('div', { class: depth === 0 ? 'kids columns' : 'kids stack' });
    let previous: string | undefined;
    for (const slot of list) {
      if ('stub' in slot) {
        container.append(this.stub(r, node.key, slot.stub));
        previous = undefined;
        continue;
      }
      if (previous) {
        const a = r.model.goals.get(previous)!.id;
        const b = r.model.goals.get(slot.key)!.id;
        if (r.model.ordered.has(`${a}>${b}`))
          container.append(h('span', { class: 'seq', title: 'Explicitly ordered' }));
      }
      container.append(this.goal(r, slot.key, depth + 1, node.key));
      previous = slot.key;
    }
    return container;
  }

  private stub(r: TreeRender, parent: string, keys: readonly string[]) {
    const actions = keys.reduce((n, k) => n + (r.model.goals.get(k)?.total ?? 0), 0);
    return h(
      'button',
      { class: 'stub', 'data-act': 'list', 'data-key': parent, title: 'Show every step' },
      h('span', { class: 'stub-dots' }, '⋯'),
      h(
        'span',
        null,
        `${plural(keys.length, 'more step')}${actions ? ` · ${plural(actions, 'action')}` : ''}`,
      ),
      this.strip(r, keys),
    );
  }

  private strip(r: TreeRender, keys: readonly string[]) {
    const shown = keys.slice(0, 18);
    return h(
      'span',
      { class: 'strip', 'aria-hidden': 'true' },
      shown.map((k) => h('i', { class: `st-${r.model.goals.get(k)?.goal.status ?? 'unknown'}` })),
      keys.length > shown.length && h('i', { class: 'more' }),
    );
  }

  private fold(r: TreeRender, node: GoalNode) {
    const subgoals = node.descendants;
    return h(
      'button',
      { class: 'fold', 'data-act': 'open', 'data-key': node.key, title: 'Unfold' },
      h('span', { class: 'fold-label' }, `${plural(subgoals, 'sub-goal')}`),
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
        count.added && `+${count.added} new`,
        count.changed && `${count.changed} changed`,
        count.removed && `${count.removed} removed`,
      ]
        .filter(Boolean)
        .join(' · ');
      target.append(
        h('span', { class: 'hot-badge', title: 'Changes inside this folded block' }, text),
      );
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
          ] ?? 'status')
        : f.has('parent')
          ? 'moved'
          : f.has('title')
            ? 'renamed'
            : f.has('result')
              ? 'new result'
              : 'updated';
      if (head && !many) {
        const badge = h('span', { class: 'fx-badge' }, label);
        head.append(badge);
        setTimeout(() => badge.remove(), 2600);
      }
    }
  }
}
