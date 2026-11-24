import { ancestors, type TreeModel } from './model.js';

/** `0` folds every block; `n` unfolds `n` levels below the top. */
export type Level = 'auto' | 0 | 1 | 2 | 3 | 'all';

export interface FoldInput {
  readonly model: TreeModel;
  readonly level: Level;
  /** Blocks the canvas can show at once in automatic mode. */
  readonly budget: number;
  /** User choices by goal key: true keeps a block open, false keeps it folded. */
  readonly overrides: ReadonlyMap<string, boolean>;
  /** Goals that just changed; their ancestors open so the change is visible. */
  readonly hot: ReadonlySet<string>;
  readonly selected?: string | undefined;
  readonly focus?: string | undefined;
  /** Search matches; their ancestors open regardless of the budget. */
  readonly matches?: ReadonlySet<string> | undefined;
}

/** Sibling lists longer than this show their ends and important members only. */
export const LONG_LIST = 8;

/** Number of blocks an open goal adds to the canvas, counting a trimmed list's stubs. */
function cost(model: TreeModel, key: string): number {
  const children = model.goals.get(key)?.children ?? [];
  if (children.length <= LONG_LIST) return children.length;
  let branchedKept = 0;
  for (let i = 2; i < children.length - 3; i++) {
    if (model.branchedUnitMembers.has(children[i]!)) branchedKept++;
  }
  return Math.min(children.length, 7 + branchedKept);
}

/**
 * Decides which goals show their children. Automatic mode spends a block budget best-first:
 * large, troubled, active and recently changed subtrees open before quiet ones, and depth
 * costs priority. Explicit user choices always win.
 */
export function openGoals(input: FoldInput): Set<string> {
  const { model, level } = input;
  const open = new Set<string>();
  const scope =
    input.focus && model.goals.has(input.focus) ? [input.focus] : [...model.roots, ...model.side];
  const base = input.focus ? (model.goals.get(input.focus)?.depth ?? 0) : 0;
  const within = (key: string) =>
    !input.focus || key === input.focus || ancestors(model, key).includes(input.focus);

  if (level === 'all') {
    for (const [key, node] of model.goals) if (node.children.length && within(key)) open.add(key);
  } else if (level !== 'auto') {
    for (const [key, node] of model.goals)
      if (node.children.length && within(key) && node.depth - base < level) open.add(key);
  } else {
    const required = new Set<string>();
    const reveal = (key: string | undefined) => {
      if (!key || !model.goals.has(key)) return;
      for (const a of ancestors(model, key)) required.add(a);
    };
    for (const key of input.hot) reveal(key);
    reveal(input.selected);
    const path = new Set(input.selected ? ancestors(model, input.selected) : []);

    let visible = scope.length + model.global.length;
    const queue: { key: string; score: number }[] = [];
    const score = (key: string) => {
      const node = model.goals.get(key)!;
      return (
        Math.log2(1 + node.total) * 2 +
        Math.log2(1 + node.descendants) +
        (node.trouble ? 3 : 0) +
        (node.goal.status === 'active' ? 2 : 0) +
        (input.hot.has(key) ? 4 : 0) +
        (path.has(key) ? 8 : 0) -
        (node.depth - base) * 1.75
      );
    };
    const openOne = (key: string) => {
      if (open.has(key)) return;
      open.add(key);
      visible += cost(model, key);
      for (const child of model.goals.get(key)!.children)
        if (model.goals.get(child)!.children.length)
          queue.push({ key: child, score: score(child) });
    };
    for (const key of scope) if (model.goals.get(key)?.children.length) openOne(key);
    for (const key of required) if (within(key)) openOne(key);
    while (queue.length) {
      queue.sort((a, b) => b.score - a.score);
      const { key } = queue.shift()!;
      if (open.has(key)) continue;
      if (visible + cost(model, key) > input.budget) continue;
      openOne(key);
    }
  }

  for (const key of input.matches ?? [])
    for (const a of ancestors(model, key)) if (within(a)) open.add(a);
  for (const [key, value] of input.overrides) {
    if (!model.goals.has(key)) continue;
    if (value) open.add(key);
    else open.delete(key);
  }
  return open;
}

export type Slot = { readonly key: string } | { readonly stub: readonly string[] };

/**
 * Children to draw for an open goal. A long list keeps its first two and last three members
 * plus any that matter now, and collapses each gap into one stub.
 */
export function slots(
  model: TreeModel,
  key: string,
  important: (child: string) => boolean,
  full: boolean,
): Slot[] {
  const children = model.goals.get(key)?.children ?? [];
  if (full || children.length <= LONG_LIST) return children.map((k) => ({ key: k }));
  const keep = children.map(
    (child, i) =>
      i < 2 || i >= children.length - 3 || model.branchedUnitMembers.has(child) || important(child),
  );
  const result: Slot[] = [];
  let gap: string[] = [];
  let gapGroup: string | undefined;
  const flush = () => {
    if (!gap.length) return;
    result.push(gap.length === 1 ? { key: gap[0]! } : { stub: gap });
    gap = [];
    gapGroup = undefined;
  };
  children.forEach((child, i) => {
    if (keep[i]) {
      flush();
      result.push({ key: child });
    } else {
      const grp = model.unitGroup.get(child);
      if (gap.length && grp !== gapGroup) flush();
      gapGroup = grp;
      gap.push(child);
    }
  });
  flush();
  return result;
}

export function budgetFor(width: number, height: number): number {
  return Math.max(24, Math.min(150, Math.floor((width * height) / (250 * 92))));
}
