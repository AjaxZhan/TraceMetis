export type FlowExpr =
  | { readonly kind: 'slot'; readonly slotIndex: number }
  | { readonly kind: 'series'; readonly items: readonly FlowExpr[] }
  | {
      readonly kind: 'parallel';
      readonly branches: readonly FlowExpr[];
      readonly align: 'start' | 'end';
    };

export interface FlowUnit {
  readonly slots: readonly number[];
  readonly edges: readonly (readonly [number, number])[];
  /** True when the unit contains a fork (outdegree > 1) or a merge (indegree > 1). */
  readonly branched: boolean;
  readonly root: FlowExpr;
}

export interface ReducedSiblingDag {
  readonly orderedIds: string[];
  readonly edges: [string, string][];
  /** Weakly connected component index for each id in `ids`. */
  readonly componentOf: Map<string, number>;
}

/**
 * Cleans sibling precedence edges (deduplicates, breaks cycles if any, removes redundant
 * transitive edges), groups connected steps into indivisible units ordered by unit start time,
 * and orders nodes within each unit by precedence then start time.
 */
export function reduceSiblingDag(
  ids: readonly string[],
  first: (id: string) => number,
  rawEdges: readonly (readonly [string, string])[],
): ReducedSiblingDag {
  const members = new Set(ids);
  const pos = new Map(ids.map((id, i) => [id, i]));
  const rank = (a: string, b: string) => first(a) - first(b) || pos.get(a)! - pos.get(b)!;

  const unique: [string, string][] = [];
  const seenPair = new Set<string>();
  for (const [u, v] of rawEdges) {
    if (!members.has(u) || !members.has(v) || u === v) continue;
    const key = `${u}\0${v}`;
    if (seenPair.has(key)) continue;
    seenPair.add(key);
    unique.push([u, v]);
  }

  // Keep all edges when acyclic; if a malformed snapshot has a cycle, drop back-edges deterministically.
  unique.sort(([u1, v1], [u2, v2]) => rank(u1, u2) || rank(v1, v2));
  const adj = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]));
  const reaches = (src: string, dst: string): boolean => {
    const q = [src];
    const visited = new Set([src]);
    while (q.length) {
      const cur = q.shift()!;
      for (const nxt of adj.get(cur) ?? []) {
        if (nxt === dst) return true;
        if (!visited.has(nxt)) {
          visited.add(nxt);
          q.push(nxt);
        }
      }
    }
    return false;
  };
  const dagEdges: [string, string][] = [];
  for (const [u, v] of unique) {
    if (reaches(v, u)) continue;
    adj.get(u)!.add(v);
    dagEdges.push([u, v]);
  }

  // Transitive reduction: drop u -> v if u reaches v via a path of length >= 2.
  const reachesViaTwo = (u: string, v: string): boolean => {
    const q: string[] = [];
    const visited = new Set<string>([u]);
    for (const mid of adj.get(u) ?? []) {
      if (mid === v) continue;
      visited.add(mid);
      q.push(mid);
    }
    while (q.length) {
      const cur = q.shift()!;
      for (const nxt of adj.get(cur) ?? []) {
        if (nxt === v) return true;
        if (!visited.has(nxt)) {
          visited.add(nxt);
          q.push(nxt);
        }
      }
    }
    return false;
  };
  const edges = dagEdges.filter(([u, v]) => !reachesViaTwo(u, v));

  const outMap = new Map<string, string[]>(ids.map((id) => [id, []]));
  const indeg = new Map<string, number>(ids.map((id) => [id, 0]));
  const undir = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]));
  for (const [u, v] of edges) {
    outMap.get(u)!.push(v);
    indeg.set(v, indeg.get(v)! + 1);
    undir.get(u)!.add(v);
    undir.get(v)!.add(u);
  }

  const topoSort = (comp: readonly string[]): string[] => {
    const compSet = new Set(comp);
    const leftDeg = new Map(comp.map((id) => [id, indeg.get(id)!]));
    const ready = comp.filter((id) => !leftDeg.get(id)).sort(rank);
    const out: string[] = [];
    while (ready.length) {
      const u = ready.shift()!;
      out.push(u);
      for (const v of outMap.get(u) ?? []) {
        if (!compSet.has(v)) continue;
        const nextDeg = leftDeg.get(v)! - 1;
        leftDeg.set(v, nextDeg);
        if (!nextDeg) {
          ready.push(v);
          ready.sort(rank);
        }
      }
    }
    if (out.length < comp.length) {
      out.push(...comp.filter((id) => !out.includes(id)).sort(rank));
    }
    return out;
  };

  const visited = new Set<string>();
  const units: { start: number; pos: number; items: string[] }[] = [];
  for (const id of ids) {
    if (visited.has(id)) continue;
    const comp: string[] = [];
    const q = [id];
    visited.add(id);
    while (q.length) {
      const cur = q.shift()!;
      comp.push(cur);
      for (const nb of undir.get(cur) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          q.push(nb);
        }
      }
    }
    units.push({
      start: Math.min(...comp.map(first)),
      pos: Math.min(...comp.map((x) => pos.get(x)!)),
      items: topoSort(comp),
    });
  }
  units.sort((a, b) => a.start - b.start || a.pos - b.pos);

  const componentOf = new Map<string, number>();
  units.forEach((u, idx) => {
    for (const id of u.items) componentOf.set(id, idx);
  });

  return {
    orderedIds: units.flatMap((u) => u.items),
    edges,
    componentOf,
  };
}

interface SpBlock {
  expr: FlowExpr;
  members: Set<number>;
  entries: Set<number>;
  exits: Set<number>;
  start: number;
  order: number;
}

function setEq(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function flattenSeries(a: FlowExpr, b: FlowExpr): FlowExpr {
  const left = a.kind === 'series' ? a.items : [a];
  const right = b.kind === 'series' ? b.items : [b];
  return { kind: 'series', items: [...left, ...right] };
}

/**
 * Computes individual slot columns for any branched DAG:
 * 1. Forward longest-path ranking places every predecessor strictly left of its successors.
 * 2. Backward sink-proximity pull (`inDeg === 0 -> minTargetRank - 1`) keeps independent entry
 *    roots right next to the first stage they feed instead of stretching multi-column wires.
 * 3. Forward source-proximity pull (`outDeg === 0 -> maxSourceRank + 1`) keeps terminal leaf
 *    branches right next to their parent fork.
 */
function assignDagRanks(
  topoSlots: readonly number[],
  compEdges: readonly (readonly [number, number])[],
): Map<number, number> {
  const outMap = new Map<number, number[]>(topoSlots.map((s) => [s, []]));
  const inMap = new Map<number, number[]>(topoSlots.map((s) => [s, []]));
  for (const [u, v] of compEdges) {
    outMap.get(u)!.push(v);
    inMap.get(v)!.push(u);
  }

  const ranks = new Map<number, number>();
  for (const s of topoSlots) {
    let r = 0;
    for (const u of inMap.get(s) ?? []) {
      const ru = (ranks.get(u) ?? 0) + 1;
      if (ru > r) r = ru;
    }
    ranks.set(s, r);
  }

  for (let i = topoSlots.length - 1; i >= 0; i--) {
    const s = topoSlots[i]!;
    const ins = inMap.get(s)!;
    const outs = outMap.get(s)!;
    if (ins.length === 0 && outs.length > 0) {
      let minSucc = Infinity;
      for (const v of outs) {
        const rv = ranks.get(v)!;
        if (rv < minSucc) minSucc = rv;
      }
      if (Number.isFinite(minSucc) && minSucc - 1 > ranks.get(s)!) {
        ranks.set(s, minSucc - 1);
      }
    }
  }

  for (const s of topoSlots) {
    const ins = inMap.get(s)!;
    const outs = outMap.get(s)!;
    if (outs.length === 0 && ins.length > 0) {
      let maxPred = 0;
      for (const u of ins) {
        const ru = ranks.get(u)!;
        if (ru > maxPred) maxPred = ru;
      }
      ranks.set(s, maxPred + 1);
    }
  }

  let minRank = Infinity;
  for (const r of ranks.values()) {
    if (r < minRank) minRank = r;
  }
  if (minRank > 0 && Number.isFinite(minRank)) {
    for (const [s, r] of ranks) ranks.set(s, r - minRank);
  }
  return ranks;
}

function decomposeComponent(
  topoSlots: readonly number[],
  compEdges: readonly (readonly [number, number])[],
  firstOf: (slot: number) => number,
): FlowUnit {
  if (!compEdges.length) {
    return {
      slots: topoSlots,
      edges: [],
      branched: false,
      root: { kind: 'slot', slotIndex: topoSlots[0]! },
    };
  }

  const slotOut = new Map<number, Set<number>>(topoSlots.map((s) => [s, new Set()]));
  const slotIn = new Map<number, Set<number>>(topoSlots.map((s) => [s, new Set()]));
  for (const [u, v] of compEdges) {
    slotOut.get(u)!.add(v);
    slotIn.get(v)!.add(u);
  }

  const branched = topoSlots.some(
    (s) => (slotOut.get(s)?.size ?? 0) > 1 || (slotIn.get(s)?.size ?? 0) > 1,
  );
  if (!branched) {
    return {
      slots: topoSlots,
      edges: compEdges,
      branched: false,
      root: {
        kind: 'series',
        items: topoSlots.map((s) => ({ kind: 'slot', slotIndex: s })),
      },
    };
  }

  let blocks: SpBlock[] = topoSlots.map((s, idx) => ({
    expr: { kind: 'slot', slotIndex: s },
    members: new Set([s]),
    entries: new Set([s]),
    exits: new Set([s]),
    start: firstOf(s),
    order: idx,
  }));

  const extOut = (b: SpBlock): Set<number> => {
    const out = new Set<number>();
    for (const m of b.members) {
      for (const y of slotOut.get(m) ?? []) if (!b.members.has(y)) out.add(y);
    }
    return out;
  };

  const extIn = (b: SpBlock): Set<number> => {
    const inp = new Set<number>();
    for (const m of b.members) {
      for (const x of slotIn.get(m) ?? []) if (!b.members.has(x)) inp.add(x);
    }
    return inp;
  };

  const validExit = (b: SpBlock, targetOut: ReadonlySet<number>): boolean => {
    for (const m of b.members) {
      const outs = [...(slotOut.get(m) ?? [])].filter((y) => !b.members.has(y));
      if (!b.exits.has(m)) {
        if (outs.length > 0) return false;
      } else if (!setEq(new Set(outs), targetOut)) {
        return false;
      }
    }
    return true;
  };

  const validEntry = (b: SpBlock, sourceIn: ReadonlySet<number>): boolean => {
    for (const m of b.members) {
      const ins = [...(slotIn.get(m) ?? [])].filter((x) => !b.members.has(x));
      if (!b.entries.has(m)) {
        if (ins.length > 0) return false;
      } else if (!setEq(new Set(ins), sourceIn)) {
        return false;
      }
    }
    return true;
  };

  for (let changed = true; changed && blocks.length > 1;) {
    changed = false;

    // 1. Series reduction: X followed exclusively and completely by Y.
    outer: for (let i = 0; i < blocks.length; i++) {
      const a = blocks[i]!;
      const outA = extOut(a);
      if (!outA.size || !validExit(a, outA)) continue;
      for (let j = 0; j < blocks.length; j++) {
        if (i === j) continue;
        const b = blocks[j]!;
        if (!setEq(outA, b.entries)) continue;
        const inB = extIn(b);
        if (!setEq(inB, a.exits) || !validEntry(b, inB)) continue;
        const merged: SpBlock = {
          expr: flattenSeries(a.expr, b.expr),
          members: new Set([...a.members, ...b.members]),
          entries: new Set(a.entries),
          exits: new Set(b.exits),
          start: Math.min(a.start, b.start),
          order: Math.min(a.order, b.order),
        };
        blocks = blocks.filter((_, idx) => idx !== i && idx !== j);
        blocks.push(merged);
        blocks.sort((x, y) => x.start - y.start || x.order - y.order);
        changed = true;
        break outer;
      }
    }
    if (changed) continue;

    // 2. Parallel reduction: 2+ blocks sharing identical external predecessors and successors.
    const buckets = new Map<
      string,
      { indices: number[]; inSet: Set<number>; outSet: Set<number> }
    >();
    blocks.forEach((b, idx) => {
      const inB = extIn(b);
      const outB = extOut(b);
      if (!validEntry(b, inB) || !validExit(b, outB)) return;
      const sig = `${[...inB].sort((x, y) => x - y).join(',')}|${[...outB].sort((x, y) => x - y).join(',')}`;
      const cur = buckets.get(sig) ?? { indices: [], inSet: inB, outSet: outB };
      cur.indices.push(idx);
      buckets.set(sig, cur);
    });
    for (const { indices, inSet, outSet } of buckets.values()) {
      if (indices.length < 2) continue;
      const picked = indices
        .map((idx) => blocks[idx]!)
        .sort((x, y) => x.start - y.start || x.order - y.order);
      const align: 'start' | 'end' = inSet.size === 0 && outSet.size > 0 ? 'end' : 'start';
      const branches = picked.flatMap((p) =>
        p.expr.kind === 'parallel' && p.expr.align === align ? p.expr.branches : [p.expr],
      );
      const merged: SpBlock = {
        expr: { kind: 'parallel', branches, align },
        members: new Set(picked.flatMap((p) => [...p.members])),
        entries: new Set(picked.flatMap((p) => [...p.entries])),
        exits: new Set(picked.flatMap((p) => [...p.exits])),
        start: Math.min(...picked.map((p) => p.start)),
        order: Math.min(...picked.map((p) => p.order)),
      };
      const drop = new Set(indices);
      blocks = blocks.filter((_, idx) => !drop.has(idx));
      blocks.push(merged);
      blocks.sort((x, y) => x.start - y.start || x.order - y.order);
      changed = true;
      break;
    }
  }

  let root: FlowExpr;
  if (blocks.length === 1) {
    root = blocks[0]!.expr;
  } else {
    // Non-series-parallel DAG: rank individual slots directly (not pre-merged multi-card chains)
    // so a long sequential tail never inflates an earlier parallel column's width.
    const ranks = assignDagRanks(topoSlots, compEdges);
    const maxRank = Math.max(0, ...ranks.values());
    const orderIdx = new Map(topoSlots.map((s, idx) => [s, idx]));
    const cols: FlowExpr[] = [];
    for (let r = 0; r <= maxRank; r++) {
      const colSlots = topoSlots
        .filter((s) => ranks.get(s) === r)
        .sort((a, b) => firstOf(a) - firstOf(b) || orderIdx.get(a)! - orderIdx.get(b)!);
      if (!colSlots.length) continue;
      cols.push(
        colSlots.length === 1
          ? { kind: 'slot', slotIndex: colSlots[0]! }
          : {
              kind: 'parallel',
              branches: colSlots.map((s) => ({ kind: 'slot' as const, slotIndex: s })),
              align: r === 0 && maxRank > 0 ? 'end' : 'start',
            },
      );
    }
    root = cols.length === 1 ? cols[0]! : { kind: 'series', items: cols };
  }

  return {
    slots: topoSlots,
    edges: compEdges,
    branched: true,
    root,
  };
}

/**
 * Builds structured flow units for `slotCount` rendered sibling slots (`0 .. slotCount - 1`).
 */
export function buildFlowUnits(
  slotCount: number,
  rawSlotEdges: readonly (readonly [number, number])[],
  firstOf: (slot: number) => number,
): FlowUnit[] {
  if (slotCount <= 0) return [];
  const ids = Array.from({ length: slotCount }, (_, i) => String(i));
  const strEdges = rawSlotEdges.map(([u, v]) => [String(u), String(v)] as const);
  const { orderedIds, edges, componentOf } = reduceSiblingDag(
    ids,
    (s) => firstOf(Number(s)),
    strEdges,
  );

  const compSlots = new Map<number, number[]>();
  for (const s of orderedIds) {
    const idx = Number(s);
    const comp = componentOf.get(s)!;
    compSlots.set(comp, [...(compSlots.get(comp) ?? []), idx]);
  }
  const compEdges = new Map<number, [number, number][]>();
  for (const [u, v] of edges) {
    const cu = componentOf.get(u)!;
    if (cu !== componentOf.get(v)) continue;
    compEdges.set(cu, [...(compEdges.get(cu) ?? []), [Number(u), Number(v)]]);
  }

  const out: FlowUnit[] = [];
  for (const [comp, slots] of compSlots) {
    out.push(decomposeComponent(slots, compEdges.get(comp) ?? [], firstOf));
  }
  return out;
}

export interface FlowSlotSize {
  readonly w: number;
  readonly h: number;
  readonly anchorY?: number | undefined;
}

export interface FlowUnitEdgeRoute {
  readonly u: number;
  readonly v: number;
  readonly xStart: number;
  readonly y1: number;
  readonly xRail: number;
  readonly y2: number;
  readonly xTip: number;
  /** Orthogonal polyline vertices `[[xStart, y1], ..., [xEnd, y2]]` up to the arrowhead base. */
  readonly points: readonly (readonly [number, number])[];
}

export interface FlowUnitLayout {
  readonly width: number;
  readonly height: number;
  readonly positions: ReadonlyMap<number, { readonly x: number; readonly y: number }>;
  readonly routes: readonly FlowUnitEdgeRoute[];
}

interface LayoutObstacle {
  readonly x1: number;
  readonly x2: number;
  readonly y1: number;
  readonly y2: number;
  readonly kind: 'card' | 'wire';
  readonly slot: number;
}

interface SubLayout {
  readonly relY: Map<number, number>;
  readonly obstacles: LayoutObstacle[];
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function isPureSpTree(expr: FlowExpr, edges: readonly (readonly [number, number])[]): boolean {
  if (edges.length <= 1) return true;
  const slotsOf = (e: FlowExpr): number[] => {
    if (e.kind === 'slot') return [e.slotIndex];
    if (e.kind === 'series') return e.items.flatMap(slotsOf);
    return e.branches.flatMap(slotsOf);
  };
  const all = slotsOf(expr);
  const reach = new Map<number, Set<number>>(all.map((s) => [s, new Set()]));
  for (const [u, v] of edges) reach.get(u)?.add(v);
  for (const k of all) {
    for (const i of all) {
      if (!reach.get(i)!.has(k)) continue;
      for (const j of all) {
        if (reach.get(k)!.has(j)) reach.get(i)!.add(j);
      }
    }
  }
  for (const a of all) {
    for (const b of all) {
      if (a === b || reach.get(a)!.has(b) || reach.get(b)!.has(a)) continue;
      for (const c of all) {
        if (!reach.get(a)!.has(c) || !reach.get(b)!.has(c)) continue;
        for (const d of all) {
          if (c === d || reach.get(c)!.has(d) || reach.get(d)!.has(c)) continue;
          if (reach.get(a)!.has(d) && !reach.get(b)!.has(d)) return false;
        }
      }
    }
  }
  return true;
}

/**
 * Counts the maximum number of distinct vertical routing lanes needed in any shared multi-target
 * gutter inside `unit`. A pure merge (`M -> 1`) converges cleanly onto one rail (`1` lane),
 * whereas an asymmetric bipartite fan-out/fan-in (`M -> N` with `N >= 2` targets and `M >= 2`
 * sources) reserves separate lanes so distinct sources never merge visually into one trunk.
 */
function maxChannelLanes(unit: FlowUnit): number {
  if (!unit.branched || unit.edges.length <= 1) return 1;
  const outTargets = new Map<number, Set<number>>();
  const inSources = new Map<number, Set<number>>();
  for (const [u, v] of unit.edges) {
    let outs = outTargets.get(u);
    if (!outs) {
      outs = new Set();
      outTargets.set(u, outs);
    }
    outs.add(v);
    let ins = inSources.get(v);
    if (!ins) {
      ins = new Set();
      inSources.set(v, ins);
    }
    ins.add(u);
  }
  let maxSources = 1;
  const visitedU = new Set<number>();
  for (const u of outTargets.keys()) {
    if (visitedU.has(u)) continue;
    const compU = new Set<number>([u]);
    const compV = new Set<number>();
    const q = [u];
    visitedU.add(u);
    while (q.length) {
      const curU = q.shift()!;
      for (const v of outTargets.get(curU) ?? []) {
        compV.add(v);
        for (const nextU of inSources.get(v) ?? []) {
          if (!visitedU.has(nextU)) {
            visitedU.add(nextU);
            compU.add(nextU);
            q.push(nextU);
          }
        }
      }
    }
    if (compV.size >= 2 && compU.size > maxSources) {
      maxSources = compU.size;
    }
  }
  return Math.min(4, maxSources);
}

interface DummySegment {
  readonly edgeIdx: number;
  readonly u: number;
  readonly v: number;
  readonly col: number;
}

interface LayeredNodeItem {
  readonly kind: 'slot' | 'dummy';
  readonly id: number;
  readonly col: number;
  y: number;
  readonly h: number;
}

/**
 * Places cards for pure Series-Parallel units via skyline packing + order-preserving barycenter
 * relaxation (preserving exact L-void compactness and swimlane alignment).
 */
function placeSeriesParallelPositions(
  unit: FlowUnit,
  sizeOf: (s: number) => { w: number; h: number; anchorY: number },
  seriesGap: number,
  branchGap: number,
): {
  width: number;
  slotX: Map<number, number>;
  slotY: Map<number, number>;
} {
  const exprWidths = new Map<FlowExpr, number>();
  const measureWidth = (expr: FlowExpr): number => {
    let w = 0;
    if (expr.kind === 'slot') {
      w = sizeOf(expr.slotIndex).w;
    } else if (expr.kind === 'series') {
      for (let i = 0; i < expr.items.length; i++) {
        w += measureWidth(expr.items[i]!);
        if (i > 0) w += seriesGap;
      }
    } else {
      for (const br of expr.branches) {
        const bw = measureWidth(br);
        if (bw > w) w = bw;
      }
    }
    exprWidths.set(expr, w);
    return w;
  };
  const totalWidth = measureWidth(unit.root);

  const slotX = new Map<number, number>();
  const assignX = (expr: FlowExpr, x: number): void => {
    if (expr.kind === 'slot') {
      slotX.set(expr.slotIndex, x);
      return;
    }
    if (expr.kind === 'series') {
      let cur = x;
      for (const item of expr.items) {
        assignX(item, cur);
        cur += (exprWidths.get(item) ?? 0) + seriesGap;
      }
      return;
    }
    const groupW = exprWidths.get(expr) ?? 0;
    const allSingleSlots = expr.branches.every((br) => br.kind === 'slot');
    const alignEnd = expr.align === 'end' && !allSingleSlots;
    for (const br of expr.branches) {
      const bw = exprWidths.get(br) ?? 0;
      assignX(br, alignEnd ? x + groupW - bw : x);
    }
  };
  assignX(unit.root, 0);

  const outDeg = new Map<number, number>();
  const inDeg = new Map<number, number>();
  const minTargetLeft = new Map<number, number>();
  const outList = new Map<number, number[]>();
  const inList = new Map<number, number[]>();
  for (const [u, v] of unit.edges) {
    outDeg.set(u, (outDeg.get(u) ?? 0) + 1);
    inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
    const vLeft = slotX.get(v) ?? 0;
    const prev = minTargetLeft.get(u);
    minTargetLeft.set(u, prev === undefined ? vLeft : Math.min(prev, vLeft));
    outList.set(u, [...(outList.get(u) ?? []), v]);
    inList.set(v, [...(inList.get(v) ?? []), u]);
  }

  const slotWires = new Map<number, { x1: number; x2: number }[]>();
  const pushWire = (s: number, x1: number, x2: number) => {
    if (x2 - x1 <= seriesGap) return;
    const list = slotWires.get(s) ?? [];
    list.push({ x1, x2 });
    slotWires.set(s, list);
  };
  for (const [u, v] of unit.edges) {
    const uRight = (slotX.get(u) ?? 0) + sizeOf(u).w;
    const vLeft = slotX.get(v) ?? 0;
    const hasMultiOut = (outDeg.get(u) ?? 0) > 1;
    const xRail = (hasMultiOut ? (minTargetLeft.get(u) ?? vLeft) : vLeft) - 14;
    pushWire(u, uRight, xRail);
    pushWire(v, xRail, vLeft);
  }

  const placeExpr = (expr: FlowExpr): SubLayout => {
    if (expr.kind === 'slot') {
      const s = expr.slotIndex;
      const sz = sizeOf(s);
      const x1 = slotX.get(s) ?? 0;
      const obstacles: LayoutObstacle[] = [
        { x1, x2: x1 + sz.w, y1: 0, y2: sz.h, kind: 'card', slot: s },
      ];
      for (const w of slotWires.get(s) ?? []) {
        obstacles.push({
          x1: w.x1,
          x2: w.x2,
          y1: sz.anchorY - 4,
          y2: sz.anchorY + 4,
          kind: 'wire',
          slot: s,
        });
      }
      return { relY: new Map([[s, 0]]), obstacles };
    }

    if (expr.kind === 'series') {
      const relY = new Map<number, number>();
      const obstacles: LayoutObstacle[] = [];
      for (const item of expr.items) {
        const sub = placeExpr(item);
        for (const [s, y] of sub.relY) relY.set(s, y);
        obstacles.push(...sub.obstacles);
      }
      return { relY, obstacles };
    }

    const relY = new Map<number, number>();
    const obstacles: LayoutObstacle[] = [];
    let prevShift = 0;
    for (let i = 0; i < expr.branches.length; i++) {
      const sub = placeExpr(expr.branches[i]!);
      let shiftY = i === 0 ? 0 : prevShift;
      if (i > 0) {
        for (const obs of sub.obstacles) {
          for (const prev of obstacles) {
            if (Math.min(obs.x2, prev.x2) - Math.max(obs.x1, prev.x1) <= 0.5) continue;
            const gap = obs.kind === 'card' && prev.kind === 'card' ? branchGap : 6;
            const needed = prev.y2 + gap - obs.y1;
            if (needed > shiftY) shiftY = needed;
          }
        }
      }
      prevShift = shiftY;
      for (const [s, y] of sub.relY) relY.set(s, y + shiftY);
      for (const obs of sub.obstacles) {
        obstacles.push({
          x1: obs.x1,
          x2: obs.x2,
          y1: obs.y1 + shiftY,
          y2: obs.y2 + shiftY,
          kind: obs.kind,
          slot: obs.slot,
        });
      }
    }
    return { relY, obstacles };
  };

  const placed = placeExpr(unit.root);
  const slotY = new Map<number, number>();
  let totalHeight = 0;
  for (const s of unit.slots) {
    const y = placed.relY.get(s) ?? 0;
    slotY.set(s, y);
    const bottom = y + sizeOf(s).h;
    if (bottom > totalHeight) totalHeight = bottom;
  }

  if (unit.branched && unit.edges.length > 0 && totalHeight > 0) {
    const baseObsBySlot = new Map<number, LayoutObstacle[]>();
    for (const s of unit.slots) {
      const sz = sizeOf(s);
      const x1 = slotX.get(s) ?? 0;
      const list: LayoutObstacle[] = [
        { x1, x2: x1 + sz.w, y1: 0, y2: sz.h, kind: 'card', slot: s },
      ];
      for (const w of slotWires.get(s) ?? []) {
        list.push({
          x1: w.x1,
          x2: w.x2,
          y1: sz.anchorY - 4,
          y2: sz.anchorY + 4,
          kind: 'wire',
          slot: s,
        });
      }
      baseObsBySlot.set(s, list);
    }

    const mustFollow = new Map<number, Map<number, number>>();
    const mustPrecede = new Map<number, Map<number, number>>();
    for (const s of unit.slots) {
      mustFollow.set(s, new Map());
      mustPrecede.set(s, new Map());
    }
    for (let i = 0; i < unit.slots.length; i++) {
      for (let j = i + 1; j < unit.slots.length; j++) {
        const a = unit.slots[i]!;
        const b = unit.slots[j]!;
        const ya = slotY.get(a)!;
        const yb = slotY.get(b)!;
        const obsA = baseObsBySlot.get(a)!;
        const obsB = baseObsBySlot.get(b)!;
        let minSepAB = -Infinity;
        let minSepBA = -Infinity;
        for (const oa of obsA) {
          for (const ob of obsB) {
            if (Math.min(oa.x2, ob.x2) - Math.max(oa.x1, ob.x1) <= 0.5) continue;
            const gap = oa.kind === 'card' && ob.kind === 'card' ? branchGap : 6;
            if (ya + oa.y1 <= yb + ob.y1) {
              const req = oa.y2 + gap - ob.y1;
              if (req > minSepAB) minSepAB = req;
            } else {
              const req = ob.y2 + gap - oa.y1;
              if (req > minSepBA) minSepBA = req;
            }
          }
        }
        if (minSepAB > -Infinity && ya + minSepAB <= yb + 0.5) {
          mustPrecede.get(a)!.set(b, minSepAB);
          mustFollow.get(b)!.set(a, minSepAB);
        } else if (minSepBA > -Infinity && yb + minSepBA <= ya + 0.5) {
          mustPrecede.get(b)!.set(a, minSepBA);
          mustFollow.get(a)!.set(b, minSepBA);
        }
      }
    }

    const parallelStackSlots = new Set<number>();
    const maxOverlappingWidth = new Map<number, number>();
    for (let i = 0; i < unit.slots.length; i++) {
      const a = unit.slots[i]!;
      const aw = sizeOf(a).w;
      const ax1 = slotX.get(a) ?? 0;
      const ax2 = ax1 + aw;
      for (let j = i + 1; j < unit.slots.length; j++) {
        const b = unit.slots[j]!;
        const bw = sizeOf(b).w;
        const bx1 = slotX.get(b) ?? 0;
        const bx2 = bx1 + bw;
        if (Math.min(ax2, bx2) - Math.max(ax1, bx1) > 0.5) {
          parallelStackSlots.add(a);
          parallelStackSlots.add(b);
          maxOverlappingWidth.set(a, Math.max(maxOverlappingWidth.get(a) ?? aw, bw));
          maxOverlappingWidth.set(b, Math.max(maxOverlappingWidth.get(b) ?? bw, aw));
        }
      }
    }

    const relaxOrder = [...unit.slots]
      .filter((s) => {
        if (!parallelStackSlots.has(s)) return false;
        const sz = sizeOf(s);
        if (sz.w > 400 || sz.h > 140) return false;
        return (maxOverlappingWidth.get(s) ?? sz.w) <= sz.w * 1.35;
      })
      .sort((a, b) => (slotY.get(a) ?? 0) - (slotY.get(b) ?? 0));
    for (let pass = 0; pass < 4; pass++) {
      const order = pass % 2 === 0 ? relaxOrder : [...relaxOrder].reverse();
      for (const s of order) {
        const sz = sizeOf(s);
        let lo = 0;
        for (const [pred, sep] of mustFollow.get(s)!) {
          const bound = slotY.get(pred)! + sep;
          if (bound > lo) lo = bound;
        }
        let hi = totalHeight - sz.h;
        for (const [succ, sep] of mustPrecede.get(s)!) {
          const bound = slotY.get(succ)! - sep;
          if (bound < hi) hi = bound;
        }
        if (hi - lo < 2) continue;

        const outs = outList.get(s) ?? [];
        const ins = inList.get(s) ?? [];
        if (outs.length === 0 && ins.length === 0) continue;

        const neighborAnchors: number[] = [];
        for (const v of outs) neighborAnchors.push(slotY.get(v)! + sizeOf(v).anchorY);
        for (const u of ins) neighborAnchors.push(slotY.get(u)! + sizeOf(u).anchorY);
        const targetAnchor =
          outs.length > 1 && ins.length === 0
            ? Math.min(...neighborAnchors)
            : neighborAnchors.reduce((acc, val) => acc + val, 0) / neighborAnchors.length;

        const desiredY = targetAnchor - sz.anchorY;
        const nextY = Math.round(clamp(desiredY, lo, hi));
        slotY.set(s, nextY);
      }
    }
  }

  return { width: totalWidth, slotX, slotY };
}

/**
 * Sugiyama layered layout with corridor dummy waypoints for non-Series-Parallel DAGs:
 * 1. Every multi-column edge (`col(v) - col(u) >= 2`) inserts explicit `12px`-tall corridor dummy
 *    items in each intermediate column so long edges travel cleanly between stacked cards instead
 *    of piercing behind card bodies.
 * 2. Two-sided barycenter crossing minimization orders cards and corridor dummies in each column
 *    to minimize wire crossings.
 * 3. Compact vertical stacking + order-preserving barycenter relaxation keeps columns tight.
 */
function placeLayeredDagPositions(
  unit: FlowUnit,
  sizeOf: (s: number) => { w: number; h: number; anchorY: number },
  seriesGap: number,
  branchGap: number,
): {
  width: number;
  slotX: Map<number, number>;
  slotY: Map<number, number>;
  edgeWaypoints: Map<string, { col: number; x1: number; x2: number; y: number }[]>;
} {
  const ranks = assignDagRanks(unit.slots, unit.edges);
  const maxCol = Math.max(0, ...ranks.values());

  const colWidth = new Array<number>(maxCol + 1).fill(0);
  for (const s of unit.slots) {
    const c = ranks.get(s) ?? 0;
    const w = sizeOf(s).w;
    if (w > colWidth[c]!) colWidth[c] = w;
  }

  const colX = new Array<number>(maxCol + 1).fill(0);
  let curX = 0;
  for (let c = 0; c <= maxCol; c++) {
    colX[c] = curX;
    curX += colWidth[c]! + (c < maxCol ? seriesGap : 0);
  }
  const totalWidth = curX;

  const dummies: DummySegment[] = [];
  const edgeDummies = new Map<string, number[]>();
  unit.edges.forEach(([u, v], edgeIdx) => {
    const cu = ranks.get(u)!;
    const cv = ranks.get(v)!;
    if (cv - cu <= 1) return;
    const ids: number[] = [];
    for (let c = cu + 1; c < cv; c++) {
      const dummyId = -1 - dummies.length;
      dummies.push({ edgeIdx, u, v, col: c });
      ids.push(dummyId);
    }
    edgeDummies.set(`${u}>${v}`, ids);
  });

  const DUMMY_H = 12;
  const itemsByCol: LayeredNodeItem[][] = Array.from({ length: maxCol + 1 }, () => []);
  const itemById = new Map<number, LayeredNodeItem>();
  const slotOrder = new Map(unit.slots.map((s, idx) => [s, idx]));

  for (const s of unit.slots) {
    const col = ranks.get(s)!;
    const item: LayeredNodeItem = { kind: 'slot', id: s, col, y: 0, h: sizeOf(s).h };
    itemsByCol[col]!.push(item);
    itemById.set(s, item);
  }
  dummies.forEach((d, idx) => {
    const id = -1 - idx;
    const item: LayeredNodeItem = { kind: 'dummy', id, col: d.col, y: 0, h: DUMMY_H };
    itemsByCol[d.col]!.push(item);
    itemById.set(id, item);
  });

  // Build unit-step adjacency across adjacent columns for crossing minimization.
  const leftNeighbors = new Map<number, number[]>();
  const rightNeighbors = new Map<number, number[]>();
  for (const id of itemById.keys()) {
    leftNeighbors.set(id, []);
    rightNeighbors.set(id, []);
  }
  for (const [u, v] of unit.edges) {
    const chain = [u, ...(edgeDummies.get(`${u}>${v}`) ?? []), v];
    for (let k = 0; k < chain.length - 1; k++) {
      const a = chain[k]!;
      const b = chain[k + 1]!;
      rightNeighbors.get(a)!.push(b);
      leftNeighbors.get(b)!.push(a);
    }
  }

  const baseOrder = (item: LayeredNodeItem): number => {
    if (item.kind === 'slot') return slotOrder.get(item.id) ?? 0;
    const d = dummies[-1 - item.id]!;
    return ((slotOrder.get(d.u) ?? 0) + (slotOrder.get(d.v) ?? 0)) * 0.5;
  };
  for (const colItems of itemsByCol) {
    colItems.sort((a, b) => baseOrder(a) - baseOrder(b));
  }

  const posRank = new Map<number, number>();
  const refreshPosRank = () => {
    for (const colItems of itemsByCol) {
      colItems.forEach((it, idx) => posRank.set(it.id, idx));
    }
  };
  refreshPosRank();

  for (let sweep = 0; sweep < 6; sweep++) {
    if (sweep % 2 === 0) {
      for (let c = 1; c <= maxCol; c++) {
        const list = itemsByCol[c]!;
        if (list.length <= 1) continue;
        const bary = new Map<number, number>();
        for (const it of list) {
          const nbs = leftNeighbors.get(it.id)!;
          bary.set(
            it.id,
            nbs.length
              ? nbs.reduce((acc, nb) => acc + (posRank.get(nb) ?? 0), 0) / nbs.length
              : (posRank.get(it.id) ?? 0),
          );
        }
        list.sort((a, b) => bary.get(a.id)! - bary.get(b.id)! || baseOrder(a) - baseOrder(b));
        list.forEach((it, idx) => posRank.set(it.id, idx));
      }
    } else {
      for (let c = maxCol - 1; c >= 0; c--) {
        const list = itemsByCol[c]!;
        if (list.length <= 1) continue;
        const bary = new Map<number, number>();
        for (const it of list) {
          const nbs = rightNeighbors.get(it.id)!;
          bary.set(
            it.id,
            nbs.length
              ? nbs.reduce((acc, nb) => acc + (posRank.get(nb) ?? 0), 0) / nbs.length
              : (posRank.get(it.id) ?? 0),
          );
        }
        list.sort((a, b) => bary.get(a.id)! - bary.get(b.id)! || baseOrder(a) - baseOrder(b));
        list.forEach((it, idx) => posRank.set(it.id, idx));
      }
    }
  }

  const gapBetween = (above: LayeredNodeItem, below: LayeredNodeItem): number => {
    if (above.kind === 'slot' && below.kind === 'slot') return branchGap;
    if (above.kind === 'dummy' && below.kind === 'dummy') return 6;
    return Math.max(8, Math.round(branchGap * 0.8));
  };

  let totalHeight = 0;
  for (const list of itemsByCol) {
    let y = 0;
    for (let i = 0; i < list.length; i++) {
      const it = list[i]!;
      if (i > 0) y += gapBetween(list[i - 1]!, it);
      it.y = y;
      y += it.h;
    }
    if (y > totalHeight) totalHeight = y;
  }

  const anchorOf = (it: LayeredNodeItem): number =>
    it.kind === 'slot' ? it.y + sizeOf(it.id).anchorY : it.y + Math.round(it.h / 2);

  const parallelStackSlots = new Set<number>();
  const maxOverlappingWidth = new Map<number, number>();
  for (let c = 0; c <= maxCol; c++) {
    const slotsInCol = itemsByCol[c]!.filter((it) => it.kind === 'slot');
    if (slotsInCol.length < 2) continue;
    let maxW = 0;
    for (const it of slotsInCol) {
      const w = sizeOf(it.id).w;
      if (w > maxW) maxW = w;
    }
    for (const it of slotsInCol) {
      parallelStackSlots.add(it.id);
      maxOverlappingWidth.set(it.id, maxW);
    }
  }

  for (let pass = 0; pass < 6; pass++) {
    const cols =
      pass % 2 === 0
        ? Array.from({ length: maxCol + 1 }, (_, i) => i)
        : Array.from({ length: maxCol + 1 }, (_, i) => maxCol - i);
    for (const c of cols) {
      const list = itemsByCol[c]!;
      for (let i = 0; i < list.length; i++) {
        const it = list[i]!;
        if (it.kind === 'slot') {
          if (!parallelStackSlots.has(it.id)) continue;
          const sz = sizeOf(it.id);
          if (sz.w > 400 || sz.h > 140) continue;
          if ((maxOverlappingWidth.get(it.id) ?? sz.w) > sz.w * 1.35) continue;
        }
        const lo = i === 0 ? 0 : list[i - 1]!.y + list[i - 1]!.h + gapBetween(list[i - 1]!, it);
        const hi =
          i === list.length - 1
            ? totalHeight - it.h
            : list[i + 1]!.y - gapBetween(it, list[i + 1]!) - it.h;
        if (hi - lo < 2) continue;

        const lefts = leftNeighbors.get(it.id)!;
        const rights = rightNeighbors.get(it.id)!;
        const nbs = [...lefts, ...rights];
        if (!nbs.length) continue;

        const anchors = nbs.map((nb) => anchorOf(itemById.get(nb)!));
        const targetAnchor =
          it.kind === 'slot' && rights.length > 1 && lefts.length === 0
            ? Math.min(...rights.map((nb) => anchorOf(itemById.get(nb)!)))
            : anchors.reduce((a, b) => a + b, 0) / anchors.length;
        const ownAnchorOffset = it.kind === 'slot' ? sizeOf(it.id).anchorY : Math.round(it.h / 2);
        let nextY = Math.round(clamp(targetAnchor - ownAnchorOffset, lo, hi));
        if (it.kind === 'dummy') {
          // Keep a dummy corridor's centerline `nextY + h / 2` off any neighboring column item's
          // anchor Y (cards or dummies in `c - 1`, `c`, `c + 1`) so corridor horizontal segments
          // never become colinear with another wire entering or leaving the adjacent gutter.
          const centerOffset = Math.round(it.h / 2);
          const avoidYs: number[] = [];
          for (const colCheck of [Math.max(0, c - 1), c, Math.min(maxCol, c + 1)]) {
            for (const peer of itemsByCol[colCheck]!) {
              if (peer.id === it.id) continue;
              if (peer.kind === 'dummy') {
                const pd = dummies[-1 - peer.id]!;
                const od = dummies[-1 - it.id]!;
                if (pd.u === od.u) continue;
              }
              avoidYs.push(anchorOf(peer));
            }
          }
          for (const ay of avoidYs) {
            if (Math.abs(nextY + centerOffset - ay) < 5) {
              const down = ay + 6 - centerOffset;
              const up = ay - 6 - centerOffset;
              if (down <= hi) nextY = down;
              else if (up >= lo) nextY = up;
            }
          }
        }
        it.y = nextY;
      }
    }
  }

  // Post-stacking corridor centerline separation: if two dummy corridors in neighboring columns
  // from different sources happen to sit on the exact same Y (e.g. both at column top `y = 0`),
  // shift the column downwards by 6px if needed so their horizontal segments never overlap.
  for (let c = 1; c <= maxCol; c++) {
    const list = itemsByCol[c]!;
    for (let i = 0; i < list.length; i++) {
      const it = list[i]!;
      if (it.kind !== 'dummy') continue;
      const od = dummies[-1 - it.id]!;
      const centerOffset = Math.round(it.h / 2);
      for (const peer of itemsByCol[c - 1]!) {
        if (peer.kind === 'dummy' && dummies[-1 - peer.id]!.u === od.u) continue;
        const ay = anchorOf(peer);
        if (Math.abs(it.y + centerOffset - ay) < 5) {
          const delta = ay + 6 - centerOffset - it.y;
          if (delta > 0) {
            it.y += delta;
            for (let k = i + 1; k < list.length; k++) {
              const prev = list[k - 1]!;
              const cur = list[k]!;
              const minCurY = prev.y + prev.h + gapBetween(prev, cur);
              if (cur.y < minCurY) cur.y = minCurY;
            }
          }
        }
      }
    }
  }

  const slotX = new Map<number, number>();
  const slotY = new Map<number, number>();
  for (const s of unit.slots) {
    const col = ranks.get(s)!;
    const it = itemById.get(s)!;
    slotX.set(s, colX[col]!);
    slotY.set(s, it.y);
  }

  const edgeWaypoints = new Map<string, { col: number; x1: number; x2: number; y: number }[]>();
  for (const [key, ids] of edgeDummies) {
    edgeWaypoints.set(
      key,
      ids.map((id) => {
        const it = itemById.get(id)!;
        const x1 = colX[it.col]!;
        const x2 = x1 + colWidth[it.col]!;
        return { col: it.col, x1, x2, y: Math.round(it.y + it.h / 2) };
      }),
    );
  }

  return { width: totalWidth, slotX, slotY, edgeWaypoints };
}

interface RawStepSegment {
  readonly u: number;
  readonly v: number;
  readonly isFirst: boolean;
  readonly isLast: boolean;
  readonly xStart: number;
  y1: number;
  readonly xEnd: number;
  y2: number;
  readonly xTip: number;
  readonly gutterRight: number;
  readonly preferLeftGutter: boolean;
}

function intervalsOverlap(a1: number, a2: number, b1: number, b2: number, pad = 0): boolean {
  const loA = Math.min(a1, a2) - pad;
  const hiA = Math.max(a1, a2) + pad;
  const loB = Math.min(b1, b2) - pad;
  const hiB = Math.max(b1, b2) + pad;
  return Math.min(hiA, hiB) >= Math.max(loA, loB);
}

/**
 * Routes all edges in `unit` with collision-free orthogonal polylines:
 * - Multi-column edges in non-SP graphs pass through reserved corridor waypoints between cards,
 *   and any single-step segment that would still touch an intermediate card detours cleanly
 *   through the nearest open horizontal corridor.
 * - Vertical rails stay anchored inside narrow column gutters (`gutterRight - 12 - lane * 8`),
 *   never floating in the middle of wide columns, and distinct sources with overlapping vertical
 *   spans receive strictly separate X lanes so reverse corners never touch into a false U-loop.
 * - Aligned horizontal peers keep straight zero-jog arrows (`dy === 0`) when clear.
 */
function routeUnitEdges(
  unit: FlowUnit,
  positions: ReadonlyMap<number, { readonly x: number; readonly y: number }>,
  sizeOf: (s: number) => { w: number; h: number; anchorY: number },
  lanesHint: number,
  edgeWaypoints?: ReadonlyMap<string, { col: number; x1: number; x2: number; y: number }[]>,
): FlowUnitEdgeRoute[] {
  if (unit.edges.length === 0) return [];

  const outList = new Map<number, number[]>();
  const inList = new Map<number, number[]>();
  const outDeg = new Map<number, number>();
  const inDeg = new Map<number, number>();
  const minTargetLeft = new Map<number, number>();
  for (const [u, v] of unit.edges) {
    outList.set(u, [...(outList.get(u) ?? []), v]);
    inList.set(v, [...(inList.get(v) ?? []), u]);
    outDeg.set(u, (outDeg.get(u) ?? 0) + 1);
    inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
    const vLeft = positions.get(v)!.x;
    const prev = minTargetLeft.get(u);
    minTargetLeft.set(u, prev === undefined ? vLeft : Math.min(prev, vLeft));
  }

  const firstTargetY = (u: number, v: number): number => {
    const wps = edgeWaypoints?.get(`${u}>${v}`);
    if (wps && wps.length > 0) return wps[0]!.y;
    return positions.get(v)!.y + sizeOf(v).anchorY;
  };

  const lastSourceY = (u: number, v: number, exitMap: ReadonlyMap<string, number>): number => {
    const wps = edgeWaypoints?.get(`${u}>${v}`);
    if (wps && wps.length > 0) return wps[wps.length - 1]!.y;
    return exitMap.get(`${u}>${v}`) ?? positions.get(u)!.y + sizeOf(u).anchorY;
  };

  // 1. Exit port Y for each source `u`.
  const edgeExitY = new Map<string, number>();
  for (const [u, outs] of outList) {
    const posU = positions.get(u)!;
    const szU = sizeOf(u);
    const minPortY = posU.y + szU.anchorY;
    const maxPortY = Math.max(minPortY, posU.y + szU.h - 22);

    if (outs.length > 1) {
      const targetYs = outs.map((v) => firstTargetY(u, v));
      const minTargetY = Math.min(...targetYs);
      const sharedY = szU.h >= 120 ? Math.round(clamp(minTargetY, minPortY, maxPortY)) : minPortY;
      for (const v of outs) edgeExitY.set(`${u}>${v}`, sharedY);
    } else if (szU.h >= 120) {
      const v = outs[0]!;
      const targetY = firstTargetY(u, v);
      edgeExitY.set(`${u}>${v}`, Math.round(clamp(targetY, minPortY, maxPortY)));
    } else {
      for (const v of outs) edgeExitY.set(`${u}>${v}`, minPortY);
    }
  }

  // 1b. Deconflict exit port Y against incoming port Y across the same gutter:
  //     If card `u` shares a gutter with an incoming port `v` (`yEntry = Y`) from another source
  //     `u2`, nudge `u`'s exit port by 6px inside its safe vertical range so two different sources
  //     never launch and land on the exact same horizontal line `Y` in one gutter (including pure
  //     X-crossings like `u1@top -> v1@bottom` + `u2@bottom -> v2@top`).
  for (const [u, outs] of outList) {
    const szU = sizeOf(u);
    if (szU.h < 44) continue;
    const posU = positions.get(u)!;
    const minPortY = posU.y + Math.min(12, szU.anchorY);
    const maxPortY = Math.max(posU.y + szU.anchorY, posU.y + szU.h - 14);
    const gutterU = minTargetLeft.get(u) ?? posU.x + szU.w + 28;
    const conflictYs = new Set<number>();
    for (const [u2, v2] of unit.edges) {
      if (u2 === u || outs.includes(v2)) continue;
      const v2Left = positions.get(v2)!.x;
      if (Math.abs(v2Left - gutterU) <= 16) {
        const y2Src = lastSourceY(u2, v2, edgeExitY);
        const y2Dst = positions.get(v2)!.y + sizeOf(v2).anchorY;
        if (Math.abs(y2Src - y2Dst) >= 1) {
          conflictYs.add(Math.round(y2Dst));
        }
      }
    }
    if (conflictYs.size === 0) continue;
    const firstCurY = edgeExitY.get(`${u}>${outs[0]!}`) ?? posU.y + szU.anchorY;
    if ([...conflictYs].some((cy) => Math.abs(firstCurY - cy) < 4)) {
      const avgTargetY =
        outs.reduce((acc, v) => acc + firstTargetY(u, v), 0) / Math.max(1, outs.length);
      const preferDown = avgTargetY >= firstCurY;
      const candidates = preferDown
        ? [firstCurY + 6, firstCurY - 6]
        : [firstCurY - 6, firstCurY + 6];
      for (const cand of candidates) {
        if (
          cand >= minPortY &&
          cand <= maxPortY &&
          ![...conflictYs].some((cy) => Math.abs(cand - cy) < 4)
        ) {
          for (const v of outs) edgeExitY.set(`${u}>${v}`, cand);
          break;
        }
      }
    }
  }

  // 2. Entry port Y per `(u, v)` edge.
  //    If one incoming source sits horizontally aligned with `v`'s anchor (`|ySource - baseEntryY| <= 2`),
  //    keep that source on `baseEntryY` (`dy === 0`) and offset the non-aligned incoming wires
  //    away from it so aligned peers never suffer an artificial 4px jog.
  const edgeEntryY = new Map<string, number>();
  for (const [v, ins] of inList) {
    const posV = positions.get(v)!;
    const szV = sizeOf(v);
    const baseEntryY = posV.y + szV.anchorY;
    const hasLongIncoming = ins.some((u) => (edgeWaypoints?.get(`${u}>${v}`)?.length ?? 0) > 0);
    if (ins.length <= 1 || (lanesHint <= 1 && !hasLongIncoming) || szV.h < 56) {
      for (const u of ins) edgeEntryY.set(`${u}>${v}`, baseEntryY);
      continue;
    }
    const sortedIns = [...ins].sort((a, b) => {
      const ya = lastSourceY(a, v, edgeExitY);
      const yb = lastSourceY(b, v, edgeExitY);
      return ya - yb || a - b;
    });
    const step = 8;
    const minEntry = posV.y + 12;
    const maxEntry = Math.max(minEntry, posV.y + szV.h - 12);

    const alignedIdx = sortedIns.findIndex(
      (u) => Math.abs(lastSourceY(u, v, edgeExitY) - baseEntryY) <= 1,
    );

    sortedIns.forEach((u, idx) => {
      const rawOffset =
        alignedIdx >= 0
          ? (idx - alignedIdx) * step
          : Math.round((idx - (sortedIns.length - 1) / 2) * step);
      const yEntry = clamp(baseEntryY + rawOffset, minEntry, maxEntry);
      edgeEntryY.set(`${u}>${v}`, yEntry);

      const wps = edgeWaypoints?.get(`${u}>${v}`);
      if (!wps || wps.length === 0) {
        const outsU = outList.get(u);
        const szU = sizeOf(u);
        if (outsU && outsU.length === 1 && szU.h >= 120) {
          const posU = positions.get(u)!;
          const minPortU = posU.y + szU.anchorY;
          const maxPortU = Math.max(minPortU, posU.y + szU.h - 22);
          edgeExitY.set(`${u}>${v}`, Math.round(clamp(yEntry, minPortU, maxPortU)));
        }
      }
    });
  }

  // Decompose each edge `(u, v)` into column-to-column step segments across any corridor waypoints.
  const edgeSegments = new Map<string, RawStepSegment[]>();
  const allSegments: RawStepSegment[] = [];
  for (const [u, v] of unit.edges) {
    const key = `${u}>${v}`;
    const posU = positions.get(u)!;
    const szU = sizeOf(u);
    const posV = positions.get(v)!;
    const xStart = posU.x + szU.w + 2;
    const xTip = posV.x - 1;
    const xFinalEnd = Math.max(xStart + 1, xTip - 4.5);
    const yStart = edgeExitY.get(key) ?? posU.y + szU.anchorY;
    const yFinal = edgeEntryY.get(key) ?? posV.y + sizeOf(v).anchorY;
    const wps = edgeWaypoints?.get(key) ?? [];
    const hasMultiOut = (outDeg.get(u) ?? 0) > 1;

    if (wps.length === 0) {
      const gutterRight = hasMultiOut ? (minTargetLeft.get(u) ?? posV.x) : posV.x;
      const seg: RawStepSegment = {
        u,
        v,
        isFirst: true,
        isLast: true,
        xStart,
        y1: yStart,
        xEnd: xFinalEnd,
        y2: yFinal,
        xTip,
        gutterRight,
        preferLeftGutter: hasMultiOut,
      };
      edgeSegments.set(key, [seg]);
      allSegments.push(seg);
    } else {
      const segs: RawStepSegment[] = [];
      const firstWp = wps[0]!;
      const firstGutter = hasMultiOut
        ? Math.min(minTargetLeft.get(u) ?? firstWp.x1, firstWp.x1)
        : firstWp.x1;
      segs.push({
        u,
        v,
        isFirst: true,
        isLast: false,
        xStart,
        y1: yStart,
        xEnd: firstWp.x2,
        y2: firstWp.y,
        xTip,
        gutterRight: firstGutter,
        preferLeftGutter: true,
      });
      for (let i = 1; i < wps.length; i++) {
        const prevWp = wps[i - 1]!;
        const curWp = wps[i]!;
        segs.push({
          u,
          v,
          isFirst: false,
          isLast: false,
          xStart: prevWp.x2,
          y1: prevWp.y,
          xEnd: curWp.x2,
          y2: curWp.y,
          xTip,
          gutterRight: curWp.x1,
          preferLeftGutter: true,
        });
      }
      const lastWp = wps[wps.length - 1]!;
      segs.push({
        u,
        v,
        isFirst: false,
        isLast: true,
        xStart: lastWp.x2,
        y1: lastWp.y,
        xEnd: xFinalEnd,
        y2: yFinal,
        xTip,
        gutterRight: posV.x,
        preferLeftGutter: false,
      });
      edgeSegments.set(key, segs);
      allSegments.push(...segs);
    }
  }

  // Group segments by quantized gutter X (`Math.round(gutterRight / 12) * 12`) and assign collision-free
  // vertical X rails anchored near `gutterRight` (never floating in mid-air across wide columns).
  const gutterGroups = new Map<number, RawStepSegment[]>();
  for (const seg of allSegments) {
    if (Math.abs(seg.y2 - seg.y1) < 1) continue;
    const bucket = Math.round(seg.gutterRight / 12) * 12;
    gutterGroups.set(bucket, [...(gutterGroups.get(bucket) ?? []), seg]);
  }

  const segRail = new Map<RawStepSegment, number>();
  for (const segs of gutterGroups.values()) {
    const bySource = new Map<
      number,
      {
        u: number;
        segs: RawStepSegment[];
        minY: number;
        maxY: number;
        minGutter: number;
        maxStart: number;
      }
    >();
    const targetsInGroup = new Set<string>();
    for (const seg of segs) {
      targetsInGroup.add(`${seg.v}:${Math.round(seg.y2)}`);
      const cur = bySource.get(seg.u);
      const lo = Math.min(seg.y1, seg.y2);
      const hi = Math.max(seg.y1, seg.y2);
      if (!cur) {
        bySource.set(seg.u, {
          u: seg.u,
          segs: [seg],
          minY: lo,
          maxY: hi,
          minGutter: seg.gutterRight,
          maxStart: seg.isFirst ? seg.xStart : -Infinity,
        });
      } else {
        cur.segs.push(seg);
        cur.minY = Math.min(cur.minY, lo);
        cur.maxY = Math.max(cur.maxY, hi);
        cur.minGutter = Math.min(cur.minGutter, seg.gutterRight);
        if (seg.isFirst) cur.maxStart = Math.max(cur.maxStart, seg.xStart);
      }
    }

    const sources = [...bySource.values()];
    if (sources.length === 1 && targetsInGroup.size <= 1) {
      const only = sources[0]!;
      const offset = lanesHint > 1 ? 16 : 14;
      for (const seg of only.segs) {
        segRail.set(seg, Math.round(only.minGutter - offset));
      }
      continue;
    }

    // Assign strictly ordered left-to-right rail indices so:
    // 1. Disjoint Y intervals share a lane ONLY when `targetsInGroup.size <= 1`.
    // 2. Whenever source A exits at `y = Y` (`[xStart, xRailA]`) and source B enters at `y = Y`
    //    (`[xRailB, xEnd]`), `lane(A) < lane(B)` (`xRailA < xRailB`) so their horizontal stubs
    //    never cross or overlap on `y = Y`.
    const mustPrecede = new Map<number, Set<number>>();
    const indegOrder = new Map<number, number>();
    for (const src of sources) {
      mustPrecede.set(src.u, new Set());
      indegOrder.set(src.u, 0);
    }
    for (const a of sources) {
      for (const b of sources) {
        if (a.u === b.u) continue;
        // `a` exits horizontally `[xStart, xRailA]` on `sa.y1`; `b` enters horizontally `[xRailB, xEnd]`
        // on `sb.y2`. Require `lane(a) < lane(b)` (`xRailA < xRailB`) so `[xStart, xRailA]` stops
        // before `[xRailB, xEnd]` begins!
        const stubTouch = a.segs.some((sa) => b.segs.some((sb) => Math.abs(sa.y1 - sb.y2) < 2));
        if (stubTouch && !mustPrecede.get(b.u)!.has(a.u)) {
          mustPrecede.get(a.u)!.add(b.u);
          indegOrder.set(b.u, (indegOrder.get(b.u) ?? 0) + 1);
        }
      }
    }

    const orderedSources: typeof sources = [];
    const remaining = new Map(sources.map((s) => [s.u, s]));
    while (remaining.size > 0) {
      const ready = [...remaining.values()]
        .filter((s) => (indegOrder.get(s.u) ?? 0) === 0)
        .sort((a, b) => b.maxY - b.minY - (a.maxY - a.minY) || a.minY - b.minY || a.u - b.u);
      const pick =
        ready[0] ??
        [...remaining.values()].sort(
          (a, b) => b.maxY - b.minY - (a.maxY - a.minY) || a.minY - b.minY || a.u - b.u,
        )[0]!;
      remaining.delete(pick.u);
      orderedSources.push(pick);
      for (const succ of mustPrecede.get(pick.u)!) {
        indegOrder.set(succ, Math.max(0, (indegOrder.get(succ) ?? 1) - 1));
      }
    }

    const lanes: { minY: number; maxY: number }[][] = [];
    const sourceLane = new Map<number, number>();
    for (const src of orderedSources) {
      let minAllowedLane = 0;
      for (const [predU, succs] of mustPrecede) {
        if (succs.has(src.u) && sourceLane.has(predU)) {
          minAllowedLane = Math.max(minAllowedLane, sourceLane.get(predU)! + 1);
        }
      }
      let placedLane = -1;
      if (targetsInGroup.size <= 1) {
        for (let l = minAllowedLane; l < lanes.length; l++) {
          const clash = lanes[l]!.some((iv) =>
            intervalsOverlap(src.minY, src.maxY, iv.minY, iv.maxY, 10),
          );
          if (!clash) {
            placedLane = l;
            lanes[l]!.push({ minY: src.minY, maxY: src.maxY });
            break;
          }
        }
      }
      if (placedLane < 0) {
        while (lanes.length < minAllowedLane) lanes.push([]);
        placedLane = lanes.length;
        lanes.push([{ minY: src.minY, maxY: src.maxY }]);
      }
      sourceLane.set(src.u, placedLane);
    }

    const laneCount = Math.max(1, lanes.length);
    const minGutterRight = Math.min(...sources.map((s) => s.minGutter));
    const adjacentStarts = sources
      .map((s) => s.maxStart)
      .filter((st) => Number.isFinite(st) && minGutterRight - st <= 90);
    const localLeftBound =
      adjacentStarts.length > 0 ? Math.max(...adjacentStarts) + 5 : minGutterRight - 44;
    const rightAnchor = minGutterRight - (laneCount > 2 ? 7 : lanesHint > 1 ? 10 : 14);
    const avail = Math.max(0, rightAnchor - localLeftBound);
    const step = laneCount > 1 ? Math.min(8, Math.max(3, avail / (laneCount - 1))) : 0;

    for (const src of sources) {
      const laneIdx = sourceLane.get(src.u) ?? 0;
      const xRail = Math.round((rightAnchor - (laneCount - 1 - laneIdx) * step) * 2) / 2;
      for (const seg of src.segs) {
        segRail.set(seg, xRail);
      }
    }
  }

  // Card-body obstacle safety check: verify no horizontal wire segment cuts across an unrelated
  // card; if a long horizontal segment in a pure-SP layout ever touches a card, route it through
  // the nearest open horizontal corridor above or below that card.
  const cardBoxes = unit.slots.map((s) => {
    const p = positions.get(s)!;
    const sz = sizeOf(s);
    return { slot: s, x1: p.x, x2: p.x + sz.w, y1: p.y, y2: p.y + sz.h };
  });

  const hitsCard = (x1: number, x2: number, y: number, u: number, v: number): boolean => {
    const lo = Math.min(x1, x2);
    const hi = Math.max(x1, x2);
    if (hi - lo < 1) return false;
    for (const c of cardBoxes) {
      if (c.slot === u || c.slot === v) continue;
      if (hi > c.x1 + 1 && lo < c.x2 - 1 && y >= c.y1 - 3 && y <= c.y2 + 3) {
        return true;
      }
    }
    return false;
  };

  const findClearY = (x1: number, x2: number, preferredY: number, u: number, v: number): number => {
    if (!hitsCard(x1, x2, preferredY, u, v)) return preferredY;
    const lo = Math.min(x1, x2);
    const hi = Math.max(x1, x2);
    const candidates = new Set<number>();
    for (const c of cardBoxes) {
      if (c.slot === u || c.slot === v) continue;
      if (hi > c.x1 + 1 && lo < c.x2 - 1) {
        candidates.add(c.y1 - 6);
        candidates.add(c.y2 + 6);
      }
    }
    const sorted = [...candidates].sort(
      (a, b) => Math.abs(a - preferredY) - Math.abs(b - preferredY) || a - b,
    );
    for (const cy of sorted) {
      if (cy >= 4 && !hitsCard(x1, x2, cy, u, v)) return cy;
    }
    return sorted[0] ?? preferredY;
  };

  const routes: FlowUnitEdgeRoute[] = [];
  for (const [u, v] of unit.edges) {
    const key = `${u}>${v}`;
    const segs = edgeSegments.get(key)!;
    const first = segs[0]!;
    const last = segs[segs.length - 1]!;
    const pts: [number, number][] = [[first.xStart, first.y1]];

    const pushPt = (x: number, y: number) => {
      const prev = pts[pts.length - 1]!;
      if (Math.abs(prev[0] - x) < 0.5 && Math.abs(prev[1] - y) < 0.5) return;
      if (pts.length >= 2) {
        const prev2 = pts[pts.length - 2]!;
        if (
          (Math.abs(prev2[0] - prev[0]) < 0.5 && Math.abs(prev[0] - x) < 0.5) ||
          (Math.abs(prev2[1] - prev[1]) < 0.5 && Math.abs(prev[1] - y) < 0.5)
        ) {
          pts[pts.length - 1] = [x, y];
          return;
        }
      }
      pts.push([x, y]);
    };

    let primaryRail = Math.round((first.xStart + last.xEnd) / 2);
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const curY = pts[pts.length - 1]![1];
      const rawRail = segRail.get(seg) ?? seg.gutterRight - 14;
      const xRail = Math.max(seg.xStart + 4, Math.min(seg.xEnd - 4, Math.round(rawRail)));
      if (i === 0) primaryRail = xRail;

      if (Math.abs(seg.y2 - curY) < 1 && !hitsCard(seg.xStart, seg.xEnd, curY, u, v)) {
        pushPt(seg.xEnd, seg.y2);
        continue;
      }

      const clearFirstH = !hitsCard(seg.xStart, xRail, curY, u, v);
      const clearSecondH = !hitsCard(xRail, seg.xEnd, seg.y2, u, v);
      if (clearFirstH && clearSecondH) {
        pushPt(xRail, curY);
        pushPt(xRail, seg.y2);
        pushPt(seg.xEnd, seg.y2);
      } else {
        // Two-rail corridor detour (`xRailLeft -> corridorY -> xRailRight`) around intermediate cards.
        const xRailLeft = Math.min(seg.xEnd - 8, seg.xStart + 12);
        const xRailRight = Math.max(xRailLeft + 8, Math.min(seg.xEnd - 5, seg.gutterRight - 12));
        const corridorY = findClearY(xRailLeft, xRailRight, (curY + seg.y2) / 2, u, v);
        if (i === 0) primaryRail = xRailLeft;
        pushPt(xRailLeft, curY);
        pushPt(xRailLeft, corridorY);
        pushPt(xRailRight, corridorY);
        pushPt(xRailRight, seg.y2);
        pushPt(seg.xEnd, seg.y2);
      }
    }

    routes.push({
      u,
      v,
      xStart: first.xStart,
      y1: first.y1,
      xRail: primaryRail,
      y2: last.y2,
      xTip: last.xTip,
      points: pts,
    });
  }

  return routes;
}

/**
 * Computes exact `(x, y)` coordinates and collision-free orthogonal wire routes for all slots in
 * a horizontal `FlowUnit`:
 * - Pure Series-Parallel graphs keep skyline packing + swimlane L-void preservation.
 * - Non-Series-Parallel DAGs switch to per-card Sugiyama column ranking + corridor dummy waypoints
 *   so multi-column edges never stretch intermediate columns or pierce behind unrelated cards.
 */
export function layoutFlowUnit(
  unit: FlowUnit,
  slotSize: (slotIndex: number) => FlowSlotSize,
  options?: { readonly seriesGap?: number; readonly branchGap?: number },
): FlowUnitLayout {
  const lanesHint = maxChannelLanes(unit);
  const defaultSeriesGap = unit.branched ? 28 + Math.max(0, lanesHint - 1) * 9 : 20;
  const seriesGap = options?.seriesGap ?? defaultSeriesGap;
  const branchGap = options?.branchGap ?? 10;

  const sizes = new Map<number, { w: number; h: number; anchorY: number }>();
  for (const s of unit.slots) {
    const raw = slotSize(s);
    sizes.set(s, { w: raw.w, h: raw.h, anchorY: raw.anchorY ?? 18 });
  }
  const sizeOf = (s: number) => sizes.get(s) ?? { w: 0, h: 0, anchorY: 18 };

  const pureSp = !unit.branched || isPureSpTree(unit.root, unit.edges);
  let totalWidth: number;
  let slotX: Map<number, number>;
  let slotY: Map<number, number>;
  let edgeWaypoints: Map<string, { col: number; x1: number; x2: number; y: number }[]> | undefined;

  if (pureSp) {
    const sp = placeSeriesParallelPositions(unit, sizeOf, seriesGap, branchGap);
    totalWidth = sp.width;
    slotX = sp.slotX;
    slotY = sp.slotY;
  } else {
    const dag = placeLayeredDagPositions(unit, sizeOf, seriesGap, branchGap);
    totalWidth = dag.width;
    slotX = dag.slotX;
    slotY = dag.slotY;
    edgeWaypoints = dag.edgeWaypoints;
  }

  const positions = new Map<number, { readonly x: number; readonly y: number }>();
  let finalHeight = 0;
  for (const s of unit.slots) {
    const x = slotX.get(s) ?? 0;
    const y = slotY.get(s) ?? 0;
    positions.set(s, { x, y });
    const bottom = y + sizeOf(s).h;
    if (bottom > finalHeight) finalHeight = bottom;
  }

  const routes = routeUnitEdges(unit, positions, sizeOf, lanesHint, edgeWaypoints);
  return { width: totalWidth, height: finalHeight, positions, routes };
}
