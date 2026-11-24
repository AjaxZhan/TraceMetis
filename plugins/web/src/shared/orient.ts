import { layoutFlowUnit, type FlowExpr, type FlowUnit } from './flow.js';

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
/** Minimum own vertical height relief (`col.h - row.h`) for a horizontal flip to be non-trivial. */
const MIN_HEIGHT_RELIEF = 90;
/** Exact subset-enumeration cutoff (`2^10 = 1024` states) before prefix-seeded local search. */
const EXACT_SEARCH_LIMIT = 10;

const STUB_HEIGHT = 28;

/**
 * Energy weights (all normalized to `px²` area-equivalent units) governing the unified trade-off
 * between vertical comfort, empty-void elimination, and balanced card proportions:
 *
 *   E(F) = interVoid(F)
 *        + PARALLEL_L_ASYMMETRY_WEIGHT * lVoid(F)
 *        + SIDE_BAND_VOID_WEIGHT * sideVoid(F)
 *        + H_LINEAR_WEIGHT * H + H_OVER_LINEAR_WEIGHT * overH + H_OVER_QUAD_WEIGHT * overH²
 *        + W_LINEAR_WEIGHT * W
 *        + sum_{k in F} P_flip(k)
 */
const PARALLEL_L_ASYMMETRY_WEIGHT = 0.35;
const SIDE_BAND_VOID_WEIGHT = 0.8;
const H_LINEAR_WEIGHT = 180;
const H_OVER_LINEAR_WEIGHT = 750;
const H_OVER_QUAD_WEIGHT = 0.95;
const W_LINEAR_WEIGHT = 105;

const BASE_FLIP_COST = 95_000;
const RIBBON_FREE_ASPECT = 4.0;
const RIBBON_QUAD_WEIGHT = 18_000;
const UNSTRUCTURED_LEAF_LIST_COST = 280_000;
const CHILD_INNER_VOID_WEIGHT = 0.65;

interface LayoutMetrics {
  readonly d1ColWidth: number;
  readonly dnColWidth: number;
  readonly rowStubWidth: number;
  /** Maximum estimated pixel width for a non-root horizontal container. */
  readonly maxSubRowWidth: number;
  /** Hard upper bound on width-to-height aspect ratio for a non-root horizontal container. */
  readonly maxRowAspect: number;
  /** Fixed viewport-independent reference band width (`px`) for top-level (`d0`) containers. */
  readonly refBandD0: number;
  /** Fixed viewport-independent reference band width (`px`) for nested (`d1`) containers. */
  readonly refBandD1: number;
  /** Target comfortable container height (`px`) before convex excess-height penalties engage. */
  readonly comfortH: number;
  readonly titleUnitsPerLine: number;
}

const LATIN_METRICS: LayoutMetrics = {
  d1ColWidth: 332,
  dnColWidth: 316,
  rowStubWidth: 200,
  maxSubRowWidth: 2740,
  maxRowAspect: 9.2,
  refBandD0: 1120,
  refBandD1: 860,
  comfortH: 480,
  titleUnitsPerLine: 16,
};

const CJK_METRICS: LayoutMetrics = {
  d1ColWidth: 292,
  dnColWidth: 280,
  rowStubWidth: 178,
  maxSubRowWidth: 2440,
  maxRowAspect: 8.2,
  refBandD0: 980,
  refBandD1: 760,
  comfortH: 460,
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

interface RowEvalMetrics {
  readonly w: number;
  readonly h: number;
  /** Empty background area (`px²`) between/around rendered child boxes inside this container. */
  readonly interVoid: number;
  /** Local L-shaped width-mismatch area (`px²`) across stacked `parallel` branches. */
  readonly lVoid: number;
}

/**
 * Measures local L-shaped width-mismatch void `(maxBranchW - branchW) * branchH` inside any
 * `parallel` stacks of a `FlowExpr`. When one parallel sibling flips wide while its buddy stays
 * narrow, this captures the exact L-shaped notch that co-flipping the buddy eliminates.
 */
function measureParallelLVoid(
  expr: FlowExpr,
  slotBoxFor: (slotIndex: number) => BoxSize,
  seriesGap = 28,
): { readonly w: number; readonly h: number; readonly voidArea: number } {
  if (expr.kind === 'slot') {
    const b = slotBoxFor(expr.slotIndex);
    return { w: b.w, h: b.h, voidArea: 0 };
  }
  if (expr.kind === 'series') {
    let w = 0;
    let h = 0;
    let voidArea = 0;
    for (let i = 0; i < expr.items.length; i++) {
      const sub = measureParallelLVoid(expr.items[i]!, slotBoxFor, seriesGap);
      w += sub.w + (i > 0 ? seriesGap : 0);
      if (sub.h > h) h = sub.h;
      voidArea += sub.voidArea;
    }
    return { w, h, voidArea };
  }
  const branches = expr.branches.map((br) => measureParallelLVoid(br, slotBoxFor, seriesGap));
  let maxW = 0;
  let sumH = 0;
  let voidArea = 0;
  for (let i = 0; i < branches.length; i++) {
    const br = branches[i]!;
    if (br.w > maxW) maxW = br.w;
    sumH += br.h + (i > 0 ? 10 : 0);
    voidArea += br.voidArea;
  }
  for (const br of branches) {
    voidArea += (maxW - br.w) * br.h;
  }
  return { w: maxW, h: sumH, voidArea };
}

function evalRowMetrics(
  node: OrientNodeInput,
  renderDepth: number,
  childBoxFor: (key: string) => BoxSize,
  m: LayoutMetrics,
): RowEvalMetrics {
  if (!node.open || node.slots.length === 0) {
    const box = closedBox(node, renderDepth, m);
    return { w: box.w, h: box.h, interVoid: 0, lVoid: 0 };
  }
  const slotBoxes: BoxSize[] = node.slots.map((slot) =>
    slot.kind === 'stub' ? { w: m.rowStubWidth, h: STUB_HEIGHT } : childBoxFor(slot.key),
  );
  let cardsArea = 0;
  for (const b of slotBoxes) {
    cardsArea += b.w * b.h;
  }

  const unitGap = renderDepth === 0 ? 36 : 24;
  const padX = renderDepth === 0 ? 30 : 24;
  let innerW = 0;
  let innerH = 0;
  let lVoid = 0;

  if (node.units.length === 0) {
    for (let i = 0; i < slotBoxes.length; i++) {
      const b = slotBoxes[i]!;
      innerW += b.w + (i > 0 ? unitGap : 0);
      if (b.h > innerH) innerH = b.h;
    }
  } else {
    for (let i = 0; i < node.units.length; i++) {
      const unit = node.units[i]!;
      const boxAt = (s: number) => slotBoxes[s] ?? { w: m.dnColWidth, h: 54 };
      const layout = layoutFlowUnit(unit, boxAt);
      innerW += layout.width + (i > 0 ? unitGap : 0);
      if (layout.height > innerH) innerH = layout.height;
      if (unit.branched) {
        lVoid += measureParallelLVoid(unit.root, boxAt).voidArea;
      }
    }
  }

  const interVoid = Math.max(0, innerW * innerH - cardsArea);
  return {
    w: Math.max(colWidth(renderDepth, m), innerW + padX),
    h: openHeaderOverhead(node, renderDepth, m) + innerH,
    interVoid,
    lVoid,
  };
}

function goalChildKeys(node: OrientNodeInput): string[] {
  const keys: string[] = [];
  for (const slot of node.slots) {
    if (slot.kind === 'goal') keys.push(slot.key);
  }
  return keys;
}

function nodeIntrinsicFlipCost(
  node: OrientNodeInput,
  nodes: ReadonlyMap<string, OrientNodeInput>,
  row: BoxSize,
  childInnerVoid: number,
): number {
  const aspect = row.w / Math.max(1, row.h);
  const overAspect = Math.max(0, aspect - RIBBON_FREE_ASPECT);
  const ribbonPenalty = overAspect * overAspect * RIBBON_QUAD_WEIGHT;

  const hasOrderedEdges = node.units.some((u) => u.edges.length > 0);
  const hasOpenSubgoal = node.slots.some(
    (sl) => sl.kind === 'goal' && Boolean(nodes.get(sl.key)?.open),
  );
  const unstructuredLeafListCost =
    !hasOrderedEdges && !hasOpenSubgoal ? UNSTRUCTURED_LEAF_LIST_COST : 0;

  return (
    BASE_FLIP_COST +
    ribbonPenalty +
    unstructuredLeafListCost +
    childInnerVoid * CHILD_INNER_VOID_WEIGHT
  );
}

/**
 * Jointly selects the subset `F` of `childKeys` to flip from `'col'` to `'row'` inside a
 * horizontal container by minimizing the unified layout energy `E(F)`:
 *
 * 1. Keep height comfortable (`H <= comfortH` needs zero flips; `H > comfortH` incurs steep
 *    linear + quadratic excess-height cost).
 * 2. Minimize empty space (`interVoid` beneath shorter sequential peers and inside branched units,
 *    `sideVoid` beside narrow single-pillar towers, and `lVoid` across stacked parallel branches).
 * 3. Preserve balanced card proportions (`nodeIntrinsicFlipCost` discourages flat ribbons,
 *    hollow child interiors, and flattening small unstructured leaf checklists).
 */
function optimizeContainerFlips(
  childKeys: readonly string[],
  nodes: ReadonlyMap<string, OrientNodeInput>,
  colBoxes: ReadonlyMap<string, BoxSize>,
  candidateRowBoxes: ReadonlyMap<string, BoxSize>,
  candidateInnerVoids: ReadonlyMap<string, number>,
  evalState: (flipped: ReadonlySet<string>) => RowEvalMetrics,
  baseColArea: number,
  refBand: number,
  maxWidthLimit: number,
  m: LayoutMetrics,
): Set<string> {
  const baseMetrics = evalState(new Set());
  // Goal 1: if keeping all children vertical already sits within the comfortable height band,
  // no child is towering and no horizontal widening is needed.
  if (baseMetrics.h <= m.comfortH) {
    return new Set();
  }

  const flippable = childKeys.filter((key) => {
    const node = nodes.get(key);
    const col = colBoxes.get(key);
    const row = candidateRowBoxes.get(key);
    if (!node || !col || !row || !node.open) return false;
    if (node.slots.length < MIN_ROW_SLOTS || node.slots.length > MAX_ROW_SLOTS) return false;
    if (row.w > m.maxSubRowWidth) return false;
    if (row.w / Math.max(1, row.h) > m.maxRowAspect) return false;
    if (col.h - row.h < MIN_HEIGHT_RELIEF) return false;
    return true;
  });
  if (flippable.length === 0) return new Set();

  const intrinsicCost = new Map<string, number>();
  for (const key of flippable) {
    intrinsicCost.set(
      key,
      nodeIntrinsicFlipCost(
        nodes.get(key)!,
        nodes,
        candidateRowBoxes.get(key)!,
        candidateInnerVoids.get(key) ?? 0,
      ),
    );
  }

  // Scale the reference band down only for genuinely small trees so compact containers do not
  // fabricate artificial side-band pressure, while tall pillars feel full canvas-band emptiness.
  const effRefBand =
    baseColArea >= 120_000
      ? refBand
      : Math.min(refBand, Math.max(m.d1ColWidth, Math.round(baseColArea / 240)));

  const energy = (flipped: ReadonlySet<string>): number => {
    const { w: W, h: H, interVoid, lVoid } = evalState(flipped);
    if (maxWidthLimit > 0 && W > maxWidthLimit) return Number.POSITIVE_INFINITY;

    const sideVoid = Math.max(0, effRefBand - W) * H;
    const overH = Math.max(0, H - m.comfortH);
    const heightCost =
      H * H_LINEAR_WEIGHT + overH * H_OVER_LINEAR_WEIGHT + overH * overH * H_OVER_QUAD_WEIGHT;
    const widthCost = W * W_LINEAR_WEIGHT;

    let flipCost = 0;
    for (const key of flipped) {
      flipCost += intrinsicCost.get(key) ?? 0;
    }

    return (
      interVoid +
      lVoid * PARALLEL_L_ASYMMETRY_WEIGHT +
      sideVoid * SIDE_BAND_VOID_WEIGHT +
      heightCost +
      widthCost +
      flipCost
    );
  };

  if (flippable.length <= EXACT_SEARCH_LIMIT) {
    let bestSet = new Set<string>();
    let bestE = energy(bestSet);
    const totalMasks = 1 << flippable.length;
    for (let mask = 1; mask < totalMasks; mask++) {
      const candidate = new Set<string>();
      for (let bit = 0; bit < flippable.length; bit++) {
        if ((mask & (1 << bit)) !== 0) {
          candidate.add(flippable[bit]!);
        }
      }
      const e = energy(candidate);
      if (e < bestE - 1e-6) {
        bestE = e;
        bestSet = candidate;
      }
    }
    return bestSet;
  }

  // For wide containers with > 10 flippable children, evaluate tall-first prefixes first so
  // multi-pillar height plateaus are crossed in one jump, then polish via coordinate descent.
  const byTallest = [...flippable].sort(
    (a, b) => (colBoxes.get(b)?.h ?? 0) - (colBoxes.get(a)?.h ?? 0),
  );
  let bestSet = new Set<string>();
  let bestE = energy(bestSet);
  const prefix = new Set<string>();
  for (const key of byTallest) {
    prefix.add(key);
    const e = energy(prefix);
    if (e < bestE - 1e-6) {
      bestE = e;
      bestSet = new Set(prefix);
    }
  }

  let improved = true;
  while (improved) {
    improved = false;
    for (const key of byTallest) {
      const next = new Set(bestSet);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      const e = energy(next);
      if (e < bestE - 1e-6) {
        bestE = e;
        bestSet = next;
        improved = true;
      }
    }
  }
  return bestSet;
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

  // 2. Bottom-up dynamic programming (`depth = MAX_ROW_DEPTH` down to `1`):
  //    for each node, solve the optimal nested child flips if that node itself renders as `'row'`.
  const candidateRowBoxes = new Map<string, BoxSize>();
  const candidateInnerVoids = new Map<string, number>();
  const nestedFlips = new Map<string, Set<string>>();

  for (let targetDepth = MAX_ROW_DEPTH; targetDepth >= 1; targetDepth--) {
    for (const key of postOrder) {
      if (renderDepths.get(key) !== targetDepth) continue;
      const node = nodes.get(key)!;
      if (!node.open || node.slots.length === 0) continue;

      const children = goalChildKeys(node);
      let chosenChildren = new Set<string>();

      if (targetDepth < MAX_ROW_DEPTH && children.length > 0) {
        const colBox = colBoxes.get(key)!;
        chosenChildren = optimizeContainerFlips(
          children,
          nodes,
          colBoxes,
          candidateRowBoxes,
          candidateInnerVoids,
          (subFlipped) =>
            evalRowMetrics(
              node,
              targetDepth,
              (ck) =>
                subFlipped.has(ck)
                  ? (candidateRowBoxes.get(ck) ?? colBoxes.get(ck)!)
                  : colBoxes.get(ck)!,
              m,
            ),
          colBox.w * colBox.h,
          m.refBandD1,
          m.maxSubRowWidth,
          m,
        );
      }

      nestedFlips.set(key, chosenChildren);
      const rowMetrics = evalRowMetrics(
        node,
        targetDepth,
        (ck) =>
          chosenChildren.has(ck)
            ? (candidateRowBoxes.get(ck) ?? colBoxes.get(ck)!)
            : colBoxes.get(ck)!,
        m,
      );
      candidateRowBoxes.set(key, { w: rowMetrics.w, h: rowMetrics.h });
      candidateInnerVoids.set(
        key,
        rowMetrics.interVoid + rowMetrics.lVoid * PARALLEL_L_ASYMMETRY_WEIGHT,
      );
    }
  }

  // 3. Top-down commitment starting from `roots` (`renderDepth === 0` is always `'row'`)
  //    and the horizontal `side` band (`renderDepth === 1`).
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
    rowGoals.add(rootKey);
    const children = goalChildKeys(rootNode);
    const rootCol = colBoxes.get(rootKey)!;
    const rootChosen = optimizeContainerFlips(
      children,
      nodes,
      colBoxes,
      candidateRowBoxes,
      candidateInnerVoids,
      (subFlipped) =>
        evalRowMetrics(
          rootNode,
          0,
          (ck) =>
            subFlipped.has(ck)
              ? (candidateRowBoxes.get(ck) ?? colBoxes.get(ck)!)
              : colBoxes.get(ck)!,
          m,
        ),
      rootCol.w * rootCol.h,
      m.refBandD0,
      0,
      m,
    );
    for (const ck of rootChosen) {
      commitSubtreeFlips(ck);
    }
  }

  if (side.length > 0) {
    let sideColArea = 0;
    for (const sk of side) {
      const b = colBoxes.get(sk);
      if (b) sideColArea += b.w * b.h;
    }
    const sideChosen = optimizeContainerFlips(
      side,
      nodes,
      colBoxes,
      candidateRowBoxes,
      candidateInnerVoids,
      (subFlipped) => {
        let w = 0;
        let h = 0;
        let cardsArea = 0;
        side.forEach((sk, idx) => {
          const b = subFlipped.has(sk)
            ? (candidateRowBoxes.get(sk) ?? colBoxes.get(sk))
            : colBoxes.get(sk);
          if (b) {
            w += b.w + (idx > 0 ? 24 : 0);
            if (b.h > h) h = b.h;
            cardsArea += b.w * b.h;
          }
        });
        return {
          w,
          h,
          interVoid: Math.max(0, w * h - cardsArea),
          lVoid: 0,
        };
      },
      sideColArea,
      m.refBandD0,
      0,
      m,
    );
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
      const rm = evalRowMetrics(node, depth, (ck) => boxes.get(ck) ?? colBoxes.get(ck)!, m);
      boxes.set(key, { w: rm.w, h: rm.h });
    } else {
      boxes.set(key, colBoxes.get(key)!);
    }
  }

  return { rowGoals, boxes };
}

export function solveChildDirections(input: OrientTreeInput): ReadonlySet<string> {
  return solveOrientLayout(input).rowGoals;
}
