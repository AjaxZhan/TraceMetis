import { layoutFlowUnit, type FlowUnit } from './flow.js';

export type ChildDirection = 'row' | 'col';

export interface OrientSlotGoal {
  readonly kind: 'goal';
  readonly key: string;
}

export interface OrientSlotStub {
  readonly kind: 'stub';
}

export type OrientSlot = OrientSlotGoal | OrientSlotStub;

export interface OrientNodeInput {
  readonly key: string;
  readonly hasChildren: boolean;
  readonly open: boolean;
  readonly title: string;
  readonly hasResult: boolean;
  readonly constraintCount: number;
  readonly slots: readonly OrientSlot[];
  readonly units: readonly FlowUnit[];
}

export interface OrientTreeInput {
  readonly roots: readonly string[];
  readonly side?: readonly string[] | undefined;
  readonly nodes: ReadonlyMap<string, OrientNodeInput>;
}

export interface BoxSize {
  readonly w: number;
  readonly h: number;
}

export interface OrientLayoutResult {
  /** Keys of open goals whose children should render horizontally (`.kids.columns`). */
  readonly rowGoals: ReadonlySet<string>;
  /** Estimated rendered box size for every reachable goal. */
  readonly boxes: ReadonlyMap<string, BoxSize>;
}

/** Maximum render depth allowed to lay out children horizontally (`0 = d0`, `1 = d1`, `2 = d2`). */
const MAX_ROW_DEPTH = 2;
/** Minimum / maximum rendered child slots for a non-root horizontal container. */
const MIN_ROW_SLOTS = 2;
const MAX_ROW_SLOTS = 8;
/** Required aspect-distortion reduction factor (`<= 0.78` means >= 22% closer to balanced). */
const MAX_DISTORTION_FACTOR = 0.78;
/** Minimum vertical column height (`px`) before a non-root node is even considered for widening. */
const MIN_COL_HEIGHT_TO_FLIP = 480;
/** Absolute skyscraper height (`px`) that triggers widening even without shorter siblings. */
const SKYSCRAPER_COL_HEIGHT = 640;
/** Sibling-outlier ("一枝独秀") ratio and delta over the median height of peer siblings. */
const OUTLIER_PEER_RATIO = 2.0;
const OUTLIER_PEER_DELTA = 220;
/** Minimum own height saved (`H_col - H_row`) for a candidate flip to be worthwhile. */
const MIN_OWN_HEIGHT_GAIN = 160;
/** Minimum parent-row height reduction (`px`) required to keep flips inside a parent row. */
const MIN_PARENT_HEIGHT_GAIN = 140;
/** Minimum marginal parent-row height increase when reverting a single flipped child (`px`). */
const MIN_MARGINAL_ROW_SAVING = 80;

const STUB_HEIGHT = 28;

interface LayoutMetrics {
  readonly d1ColWidth: number;
  readonly dnColWidth: number;
  readonly rowStubWidth: number;
  /** Maximum estimated pixel width for a non-root horizontal container. */
  readonly maxSubRowWidth: number;
  /** Maximum width-to-height aspect ratio for a non-root horizontal container. */
  readonly maxRowAspect: number;
  /** Target aspect ratio (`w / h`) for balanced visual containers. */
  readonly idealAspect: number;
  readonly titleUnitsPerLine: number;
}

const LATIN_METRICS: LayoutMetrics = {
  d1ColWidth: 332,
  dnColWidth: 316,
  rowStubWidth: 200,
  maxSubRowWidth: 2740,
  maxRowAspect: 7.8,
  idealAspect: 2.1,
  titleUnitsPerLine: 16,
};

const CJK_METRICS: LayoutMetrics = {
  d1ColWidth: 292,
  dnColWidth: 280,
  rowStubWidth: 178,
  maxSubRowWidth: 2440,
  maxRowAspect: 6.8,
  idealAspect: 1.85,
  titleUnitsPerLine: 14.5,
};

/**
 * Returns true when CJK characters carry at least as much semantic weight as Latin words
 * across the given goal titles (roughly 1 CJK ideograph ~= 3 Latin letters).
 */
export function isCjkPredominant(titles: Iterable<string>): boolean {
  let cjk = 0;
  let latin = 0;
  for (const title of titles) {
    for (let i = 0; i < title.length; i++) {
      const code = title.charCodeAt(i);
      if (code >= 0x2e80) cjk++;
      else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) latin++;
    }
  }
  return cjk > 0 && cjk * 3 >= latin;
}

function colWidth(renderDepth: number, m: LayoutMetrics): number {
  return renderDepth <= 1 ? m.d1ColWidth : m.dnColWidth;
}

function visualTextUnits(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    units += text.charCodeAt(i) >= 0x2e80 ? 1 : 0.52;
  }
  return units;
}

function titleExtraHeight(title: string, m: LayoutMetrics): number {
  const lines = Math.min(2, Math.max(1, Math.ceil(visualTextUnits(title) / m.titleUnitsPerLine)));
  return (lines - 1) * 18;
}

function closedBox(node: OrientNodeInput, renderDepth: number, m: LayoutMetrics): BoxSize {
  const w = colWidth(renderDepth, m);
  const base = renderDepth <= 1 ? 41 : 35;
  const resultH = node.hasResult ? 19 : 0;
  const constraintH = node.constraintCount > 0 ? 26 : 0;
  const foldH = node.hasChildren ? (renderDepth <= 1 ? 34 : 33) : 0;
  return {
    w,
    h: base + titleExtraHeight(node.title, m) + resultH + constraintH + foldH,
  };
}

function openHeaderOverhead(node: OrientNodeInput, renderDepth: number, m: LayoutMetrics): number {
  const base = renderDepth === 0 ? 68 : renderDepth === 1 ? 49 : 42;
  const resultH = node.hasResult ? 19 : 0;
  const constraintH = node.constraintCount > 0 ? 26 : 0;
  return base + titleExtraHeight(node.title, m) + resultH + constraintH;
}

function evalColBox(
  node: OrientNodeInput,
  renderDepth: number,
  colBoxes: ReadonlyMap<string, BoxSize>,
  m: LayoutMetrics,
): BoxSize {
  if (!node.open || node.slots.length === 0) {
    return closedBox(node, renderDepth, m);
  }
  let slotSumH = 0;
  for (const slot of node.slots) {
    if (slot.kind === 'stub') {
      slotSumH += STUB_HEIGHT;
    } else {
      slotSumH += colBoxes.get(slot.key)?.h ?? 54;
    }
  }
  const stackGaps = Math.max(0, node.slots.length - 1) * 8;
  return {
    w: colWidth(renderDepth, m),
    h: openHeaderOverhead(node, renderDepth, m) + slotSumH + stackGaps,
  };
}

function evalUnitsRowInner(
  units: readonly FlowUnit[],
  slotBoxes: readonly BoxSize[],
  unitGap: number,
  m: LayoutMetrics,
): BoxSize {
  if (units.length === 0) {
    let w = 0;
    let h = 0;
    for (let i = 0; i < slotBoxes.length; i++) {
      const b = slotBoxes[i]!;
      w += b.w;
      if (i > 0) w += unitGap;
      if (b.h > h) h = b.h;
    }
    return { w, h };
  }
  let w = 0;
  let h = 0;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    const layout = layoutFlowUnit(unit, (s) => slotBoxes[s] ?? { w: m.dnColWidth, h: 54 });
    w += layout.width;
    if (i > 0) w += unitGap;
    if (layout.height > h) h = layout.height;
  }
  return { w, h };
}

function evalRowBox(
  node: OrientNodeInput,
  renderDepth: number,
  childBoxFor: (key: string) => BoxSize,
  m: LayoutMetrics,
): BoxSize {
  if (!node.open || node.slots.length === 0) {
    return closedBox(node, renderDepth, m);
  }
  const slotBoxes: BoxSize[] = node.slots.map((slot) =>
    slot.kind === 'stub' ? { w: m.rowStubWidth, h: STUB_HEIGHT } : childBoxFor(slot.key),
  );
  const unitGap = renderDepth === 0 ? 36 : 24;
  const padX = renderDepth === 0 ? 30 : 24;
  const inner = evalUnitsRowInner(node.units, slotBoxes, unitGap, m);
  return {
    w: Math.max(colWidth(renderDepth, m), inner.w + padX),
    h: openHeaderOverhead(node, renderDepth, m) + inner.h,
  };
}

function aspectDistortion(box: BoxSize, idealAspect: number): number {
  const ratio = box.w / Math.max(1, box.h);
  return Math.max(ratio / idealAspect, idealAspect / Math.max(0.01, ratio));
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function goalChildKeys(node: OrientNodeInput): string[] {
  const keys: string[] = [];
  for (const slot of node.slots) {
    if (slot.kind === 'goal') keys.push(slot.key);
  }
  return keys;
}

function isViableFlipCandidate(
  node: OrientNodeInput,
  col: BoxSize,
  row: BoxSize,
  peerColHeights: readonly number[],
  m: LayoutMetrics,
): boolean {
  if (!node.open) return false;
  if (node.slots.length < MIN_ROW_SLOTS || node.slots.length > MAX_ROW_SLOTS) return false;
  if (col.h < MIN_COL_HEIGHT_TO_FLIP) return false;
  if (row.w > m.maxSubRowWidth) return false;
  if (col.h - row.h < MIN_OWN_HEIGHT_GAIN) return false;
  if (row.w / Math.max(1, row.h) > m.maxRowAspect) return false;
  if (
    aspectDistortion(row, m.idealAspect) >
    aspectDistortion(col, m.idealAspect) * MAX_DISTORTION_FACTOR
  ) {
    return false;
  }

  const peerMed = median(peerColHeights);
  const isSiblingOutlier =
    peerColHeights.length >= 1 &&
    col.h >= peerMed * OUTLIER_PEER_RATIO &&
    col.h - peerMed >= OUTLIER_PEER_DELTA;
  const isSkyscraper = col.h >= SKYSCRAPER_COL_HEIGHT;
  return isSiblingOutlier || isSkyscraper;
}

/**
 * Given a horizontal container's child goal keys and a parent-height evaluator,
 * choose the subset of children that should flip from `'col'` to `'row'`, pruning
 * dominated flips that do not meaningfully reduce the container's row height.
 */
function selectGroupFlips(
  childKeys: readonly string[],
  nodes: ReadonlyMap<string, OrientNodeInput>,
  colBoxes: ReadonlyMap<string, BoxSize>,
  candidateRowBoxes: ReadonlyMap<string, BoxSize>,
  evalContainerHeight: (flipped: ReadonlySet<string>) => number,
  m: LayoutMetrics,
): Set<string> {
  const flipped = new Set<string>();
  for (const key of childKeys) {
    const node = nodes.get(key);
    const col = colBoxes.get(key);
    const row = candidateRowBoxes.get(key);
    if (!node || !col || !row) continue;
    const peers: number[] = [];
    for (const other of childKeys) {
      if (other !== key) {
        const otherCol = colBoxes.get(other);
        if (otherCol) peers.push(otherCol.h);
      }
    }
    if (isViableFlipCandidate(node, col, row, peers, m)) {
      flipped.add(key);
    }
  }
  if (flipped.size === 0) return flipped;

  const origH = evalContainerHeight(new Set());
  // Prune any flip whose removal barely changes the container's height (e.g. a shorter
  // runner-up next to an un-flippable taller sibling that already sets the row height).
  let changed = true;
  while (changed && flipped.size > 0) {
    changed = false;
    const currentH = evalContainerHeight(flipped);
    for (const key of [...flipped]) {
      const without = new Set(flipped);
      without.delete(key);
      const withoutH = evalContainerHeight(without);
      if (withoutH - currentH < MIN_MARGINAL_ROW_SAVING) {
        flipped.delete(key);
        changed = true;
      }
    }
  }
  if (flipped.size === 0) return flipped;

  const finalH = evalContainerHeight(flipped);
  if (origH - finalH < MIN_PARENT_HEIGHT_GAIN) {
    flipped.clear();
  }
  return flipped;
}

export function solveOrientLayout(input: OrientTreeInput): OrientLayoutResult {
  const { nodes, roots, side = [] } = input;
  const renderDepths = new Map<string, number>();
  const postOrder: string[] = [];

  const visit = (key: string, depth: number) => {
    if (renderDepths.has(key)) return;
    const node = nodes.get(key);
    if (!node) return;
    renderDepths.set(key, depth);
    if (node.open) {
      for (const childKey of goalChildKeys(node)) {
        visit(childKey, depth + 1);
      }
    }
    postOrder.push(key);
  };

  for (const r of roots) visit(r, 0);
  for (const s of side) visit(s, 1);

  const m = isCjkPredominant(postOrder.map((k) => nodes.get(k)!.title))
    ? CJK_METRICS
    : LATIN_METRICS;

  // 1. Bottom-up baseline vertical (`col`) boxes for all reachable nodes.
  const colBoxes = new Map<string, BoxSize>();
  for (const key of postOrder) {
    const node = nodes.get(key)!;
    const depth = renderDepths.get(key)!;
    colBoxes.set(key, evalColBox(node, depth, colBoxes, m));
  }

  // 2. For every node at `1 <= depth <= MAX_ROW_DEPTH`, compute its best candidate
  //    horizontal (`row`) box and any nested child flips it would activate if chosen.
  const candidateRowBoxes = new Map<string, BoxSize>();
  const nestedFlips = new Map<string, Set<string>>();

  // Process deeper levels first (`depth = MAX_ROW_DEPTH` down to `1`).
  for (let targetDepth = MAX_ROW_DEPTH; targetDepth >= 1; targetDepth--) {
    for (const key of postOrder) {
      if (renderDepths.get(key) !== targetDepth) continue;
      const node = nodes.get(key)!;
      if (!node.open || node.slots.length === 0) continue;

      const children = goalChildKeys(node);
      let chosenChildren = new Set<string>();

      if (targetDepth < MAX_ROW_DEPTH && children.length > 0) {
        const evalH = (subFlipped: ReadonlySet<string>) =>
          evalRowBox(
            node,
            targetDepth,
            (ck) =>
              subFlipped.has(ck)
                ? (candidateRowBoxes.get(ck) ?? colBoxes.get(ck)!)
                : colBoxes.get(ck)!,
            m,
          ).h;

        chosenChildren = selectGroupFlips(children, nodes, colBoxes, candidateRowBoxes, evalH, m);

        // If nested horizontal children push `node` past `m.maxSubRowWidth`, greedily
        // revert the widest nested child back to `'col'` so `node` itself stays viable.
        let trimmedForWidth = false;
        while (chosenChildren.size > 0) {
          const box = evalRowBox(
            node,
            targetDepth,
            (ck) =>
              chosenChildren.has(ck)
                ? (candidateRowBoxes.get(ck) ?? colBoxes.get(ck)!)
                : colBoxes.get(ck)!,
            m,
          );
          if (box.w <= m.maxSubRowWidth) break;
          let widestKey: string | undefined;
          let widestDelta = -1;
          for (const ck of chosenChildren) {
            const delta = (candidateRowBoxes.get(ck)?.w ?? 0) - (colBoxes.get(ck)?.w ?? 0);
            if (delta > widestDelta) {
              widestDelta = delta;
              widestKey = ck;
            }
          }
          if (!widestKey) break;
          chosenChildren.delete(widestKey);
          trimmedForWidth = true;
        }
        if (trimmedForWidth && chosenChildren.size > 0) {
          const origH = evalH(new Set());
          let changed = true;
          while (changed && chosenChildren.size > 0) {
            changed = false;
            const currentH = evalH(chosenChildren);
            for (const ck of [...chosenChildren]) {
              const without = new Set(chosenChildren);
              without.delete(ck);
              if (evalH(without) - currentH < MIN_MARGINAL_ROW_SAVING) {
                chosenChildren.delete(ck);
                changed = true;
              }
            }
          }
          if (chosenChildren.size > 0 && origH - evalH(chosenChildren) < MIN_PARENT_HEIGHT_GAIN) {
            chosenChildren.clear();
          }
        }
      }

      nestedFlips.set(key, chosenChildren);
      candidateRowBoxes.set(
        key,
        evalRowBox(
          node,
          targetDepth,
          (ck) =>
            chosenChildren.has(ck)
              ? (candidateRowBoxes.get(ck) ?? colBoxes.get(ck)!)
              : colBoxes.get(ck)!,
          m,
        ),
      );
    }
  }

  // 3. Commit top-down starting from `roots` (`renderDepth = 0` is ALWAYS `'row'`)
  //    and the horizontal `side` band (`renderDepth = 1` children).
  const rowGoals = new Set<string>();

  const commitSubtreeFlips = (key: string) => {
    rowGoals.add(key);
    const sub = nestedFlips.get(key);
    if (!sub) return;
    for (const childKey of sub) {
      commitSubtreeFlips(childKey);
    }
  };

  for (const rootKey of roots) {
    const rootNode = nodes.get(rootKey);
    if (!rootNode || !rootNode.open) continue;
    // Invariant: top-level (`renderDepth === 0`) open goals are ALWAYS horizontal.
    rowGoals.add(rootKey);
    const children = goalChildKeys(rootNode);
    const evalRootH = (subFlipped: ReadonlySet<string>) =>
      evalRowBox(
        rootNode,
        0,
        (ck) =>
          subFlipped.has(ck) ? (candidateRowBoxes.get(ck) ?? colBoxes.get(ck)!) : colBoxes.get(ck)!,
        m,
      ).h;
    const rootChosen = selectGroupFlips(children, nodes, colBoxes, candidateRowBoxes, evalRootH, m);
    for (const ck of rootChosen) {
      commitSubtreeFlips(ck);
    }
  }

  if (side.length > 0) {
    const evalSideH = (subFlipped: ReadonlySet<string>) => {
      let maxH = 0;
      for (const sk of side) {
        const b = subFlipped.has(sk)
          ? (candidateRowBoxes.get(sk) ?? colBoxes.get(sk))
          : colBoxes.get(sk);
        if (b && b.h > maxH) maxH = b.h;
      }
      return maxH;
    };
    const sideChosen = selectGroupFlips(side, nodes, colBoxes, candidateRowBoxes, evalSideH, m);
    for (const sk of sideChosen) {
      commitSubtreeFlips(sk);
    }
  }

  // 4. Compute final committed boxes bottom-up for reporting / diagnostics.
  const boxes = new Map<string, BoxSize>();
  for (const key of postOrder) {
    const node = nodes.get(key)!;
    const depth = renderDepths.get(key)!;
    if (rowGoals.has(key)) {
      boxes.set(
        key,
        evalRowBox(node, depth, (ck) => boxes.get(ck) ?? colBoxes.get(ck)!, m),
      );
    } else {
      boxes.set(key, colBoxes.get(key)!);
    }
  }

  return { rowGoals, boxes };
}

export function solveChildDirections(input: OrientTreeInput): ReadonlySet<string> {
  return solveOrientLayout(input).rowGoals;
}
