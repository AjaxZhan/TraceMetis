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
    // Non-series-parallel fallback: arrange remaining blocks into topological rank columns.
    const n = blocks.length;
    const preds = Array.from({ length: n }, () => new Set<number>());
    const indeg = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) {
      const outI = extOut(blocks[i]!);
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        for (const m of blocks[j]!.members) {
          if (outI.has(m)) {
            if (!preds[j]!.has(i)) {
              preds[j]!.add(i);
              indeg[j]!++;
            }
            break;
          }
        }
      }
    }
    const ranks = new Array<number>(n).fill(0);
    const q = blocks
      .map((_, i) => i)
      .filter((i) => indeg[i] === 0)
      .sort((i, j) => blocks[i]!.start - blocks[j]!.start || blocks[i]!.order - blocks[j]!.order);
    const seen = new Set(q);
    while (q.length) {
      const u = q.shift()!;
      for (let v = 0; v < n; v++) {
        if (!preds[v]!.has(u)) continue;
        ranks[v] = Math.max(ranks[v]!, ranks[u]! + 1);
        indeg[v]!--;
        if (indeg[v] === 0 && !seen.has(v)) {
          seen.add(v);
          q.push(v);
        }
      }
    }
    const maxRank = Math.max(0, ...ranks);
    const cols: FlowExpr[] = [];
    for (let r = 0; r <= maxRank; r++) {
      const colBlocks = blocks
        .filter((_, i) => ranks[i] === r)
        .sort((x, y) => x.start - y.start || x.order - y.order);
      if (!colBlocks.length) continue;
      cols.push(
        colBlocks.length === 1
          ? colBlocks[0]!.expr
          : {
              kind: 'parallel',
              branches: colBlocks.map((b) => b.expr),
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

/**
 * Counts the maximum number of distinct vertical routing rails needed in any shared multi-target
 * gutter inside `unit`. A pure merge (`M -> 1`) converges cleanly onto one rail (`1` lane),
 * whereas an asymmetric bipartite fan-out/fan-in (`M -> N` with `N >= 2` targets sharing a column
 * and `M >= 2` distinct sources) needs separate lanes so one source's wire never merges visually
 * into another source's fan-out trunk.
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

/**
 * Computes exact `(x, y)` coordinates and orthogonal multi-lane wire routes for all slots in a
 * horizontal `FlowUnit`:
 * 1. Skyline packing across parallel branches keeps non-overlapping columns compact while
 *    leaving horizontal wire corridors clear.
 * 2. Order-preserving vertical barycenter relaxation shifts shorter columns toward the vertical
 *    center of mass of their connected neighbors without increasing `totalHeight`.
 * 3. Distinct sources sharing a vertical gutter receive separate `xRail` lanes and tall source
 *    cards slide their side exit ports toward lower targets to eliminate false visual buses.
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

  // Identify horizontal wire segments that cross intermediate columns so skyline packing
  // never tucks a card across a wire or routes a wire across an earlier branch's card.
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
    const pureFork = (outDeg.get(u) ?? 0) > 1 && (inDeg.get(v) ?? 0) === 1;
    const xRail = pureFork ? (minTargetLeft.get(u) ?? vLeft) - 14 : vLeft - 14;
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

  // Order-preserving vertical barycenter relaxation: shift slots in shorter columns toward
  // the anchor center-of-mass of their connected neighbors while preserving all card & wire
  // vertical ordering constraints and never exceeding `totalHeight`.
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

    // Identify parallel-stack slots (`hasVerticalPeers`) and the widest overlapping card in each
    // slot's vertical stack. Only compact single-column cards (`w <= 400 && h <= 140`) whose stack
    // does not contain a wide horizontal swimlane (`maxPeerW <= w * 1.35`) relax away from top
    // skyline packing; unfolded containers and horizontal swimlanes stay tightly packed (`10px`
    // apart) so no empty vertical chasm opens in the middle between stacked containers.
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
        // For multi-target fan-outs (`outs.length > 1`), anchor toward the highest target so a
        // fan-out header stays level with the top of its fan-out group rather than sagging midway.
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

  const positions = new Map<number, { readonly x: number; readonly y: number }>();
  let finalHeight = 0;
  for (const s of unit.slots) {
    const x = slotX.get(s) ?? 0;
    const y = slotY.get(s) ?? 0;
    positions.set(s, { x, y });
    const bottom = y + sizeOf(s).h;
    if (bottom > finalHeight) finalHeight = bottom;
  }

  const routes: FlowUnitEdgeRoute[] = [];
  if (unit.edges.length > 0) {
    // 1. Exit port Y for each source `u`:
    //    - Every multi-target fan-out (`outs.length > 1`) shares a single trunk exit port from
    //      `u` (even when one of its targets also receives another edge `inDeg > 1`), clamped
    //      toward its topmost target so the trunk cleanly sweeps top-to-bottom across all targets.
    //    - Single-target tall source cards (`outs.length === 1 && h >= 120`) slide their side
    //      exit port toward the target's anchor inside `[top + anchorY, bottom - 22]` so bottom
    //      targets connect horizontally or with minimal vertical travel.
    const edgeExitY = new Map<string, number>();
    for (const [u, outs] of outList) {
      const posU = positions.get(u)!;
      const szU = sizeOf(u);
      const minPortY = posU.y + szU.anchorY;
      const maxPortY = Math.max(minPortY, posU.y + szU.h - 22);

      if (outs.length > 1) {
        const targetYs = outs.map((v) => positions.get(v)!.y + sizeOf(v).anchorY);
        const minTargetY = Math.min(...targetYs);
        const sharedY = szU.h >= 120 ? Math.round(clamp(minTargetY, minPortY, maxPortY)) : minPortY;
        for (const v of outs) edgeExitY.set(`${u}>${v}`, sharedY);
      } else if (szU.h >= 120) {
        const v = outs[0]!;
        const targetY = positions.get(v)!.y + sizeOf(v).anchorY;
        edgeExitY.set(`${u}>${v}`, Math.round(clamp(targetY, minPortY, maxPortY)));
      } else {
        for (const v of outs) edgeExitY.set(`${u}>${v}`, minPortY);
      }
    }

    // 2. Entry port Y per `(u, v)` edge:
    //    When multiple sources merge into `v` (`ins.length >= 2`) inside a multi-target bipartite
    //    unit (`lanesHint >= 2`) and `v`'s card is tall enough (`h >= 56`), stagger entry ports by
    //    `8px` in source-Y order so horizontal and vertical incoming arrows never overlap on top
    //    of each other. Standard single-target merges (`lanesHint === 1`) keep a single clean tip.
    const edgeEntryY = new Map<string, number>();
    for (const [v, ins] of inList) {
      const posV = positions.get(v)!;
      const szV = sizeOf(v);
      const baseEntryY = posV.y + szV.anchorY;
      if (ins.length <= 1 || lanesHint <= 1 || szV.h < 56) {
        for (const u of ins) edgeEntryY.set(`${u}>${v}`, baseEntryY);
        continue;
      }
      const sortedIns = [...ins].sort((a, b) => {
        const ya = edgeExitY.get(`${a}>${v}`) ?? positions.get(a)!.y + sizeOf(a).anchorY;
        const yb = edgeExitY.get(`${b}>${v}`) ?? positions.get(b)!.y + sizeOf(b).anchorY;
        return ya - yb || a - b;
      });
      const step = 8;
      const minEntry = posV.y + 14;
      const maxEntry = Math.max(minEntry, posV.y + szV.h - 14);
      sortedIns.forEach((u, idx) => {
        const offset = Math.round((idx - (sortedIns.length - 1) / 2) * step);
        const yEntry = clamp(baseEntryY + offset, minEntry, maxEntry);
        edgeEntryY.set(`${u}>${v}`, yEntry);
        // Re-snap a single-target tall source's side port to this exact entry Y so the wire
        // stays a clean straight horizontal arrow (`dy = 0`) instead of a tiny 4px micro-jog.
        const outsU = outList.get(u);
        const szU = sizeOf(u);
        if (outsU && outsU.length === 1 && szU.h >= 120) {
          const posU = positions.get(u)!;
          const minPortU = posU.y + szU.anchorY;
          const maxPortU = Math.max(minPortU, posU.y + szU.h - 22);
          edgeExitY.set(`${u}>${v}`, Math.round(clamp(yEntry, minPortU, maxPortU)));
        }
      });
    }

    interface PendingEdge {
      readonly u: number;
      readonly v: number;
      readonly xStart: number;
      readonly y1: number;
      readonly y2: number;
      readonly xTip: number;
      readonly channelX: number;
    }
    const pending: PendingEdge[] = unit.edges.map(([u, v]) => {
      const posU = positions.get(u)!;
      const szU = sizeOf(u);
      const posV = positions.get(v)!;
      const xStart = posU.x + szU.w + 2;
      const xTip = posV.x - 1;
      const y1 = edgeExitY.get(`${u}>${v}`) ?? posU.y + szU.anchorY;
      const y2 = edgeEntryY.get(`${u}>${v}`) ?? posV.y + sizeOf(v).anchorY;
      const hasMultiOut = (outDeg.get(u) ?? 0) > 1;
      const channelX = hasMultiOut ? (minTargetLeft.get(u) ?? posV.x) : posV.x;
      return { u, v, xStart, y1, y2, xTip, channelX };
    });

    const channelSources = new Map<number, number[]>();
    const channelTargets = new Map<number, Set<number>>();
    const sourceSpan = new Map<string, { minY: number; maxY: number; maxStart: number }>();
    for (const e of pending) {
      const ch = Math.round(e.channelX);
      let tset = channelTargets.get(ch);
      if (!tset) {
        tset = new Set();
        channelTargets.set(ch, tset);
      }
      tset.add(e.v);
      if (Math.abs(e.y2 - e.y1) < 1) continue;
      const key = `${ch}:${e.u}`;
      const lo = Math.min(e.y1, e.y2);
      const hi = Math.max(e.y1, e.y2);
      const prev = sourceSpan.get(key);
      if (!prev) {
        sourceSpan.set(key, { minY: lo, maxY: hi, maxStart: e.xStart });
        channelSources.set(ch, [...(channelSources.get(ch) ?? []), e.u]);
      } else {
        prev.minY = Math.min(prev.minY, lo);
        prev.maxY = Math.max(prev.maxY, hi);
        prev.maxStart = Math.max(prev.maxStart, e.xStart);
      }
    }

    const assignedRail = new Map<string, number>();
    for (const [ch, sources] of channelSources) {
      const targetsCount = channelTargets.get(ch)?.size ?? 0;
      if (sources.length <= 1 || targetsCount <= 1) {
        // When a channel also carries a horizontal direct wire from another source into one of
        // its targets, shift the single vertical trunk slightly left (`ch - 18`) so the trunk
        // stands clearly apart from the arrowhead tip.
        const railOffset = lanesHint > 1 ? 18 : 14;
        for (const u of sources) {
          assignedRail.set(`${ch}:${u}`, ch - railOffset);
        }
        continue;
      }
      const sorted = [...sources].sort((a, b) => {
        const sa = sourceSpan.get(`${ch}:${a}`)!;
        const sb = sourceSpan.get(`${ch}:${b}`)!;
        return sb.maxY - sb.minY - (sa.maxY - sa.minY) || sa.minY - sb.minY || a - b;
      });
      let maxStart = 0;
      for (const u of sorted) {
        const st = sourceSpan.get(`${ch}:${u}`)!.maxStart;
        if (st > maxStart) maxStart = st;
      }
      const gutterLeft = maxStart + 7;
      const gutterRight = ch - 11;
      const avail = Math.max(0, gutterRight - gutterLeft);
      const step = sorted.length > 1 ? Math.min(9, avail / (sorted.length - 1)) : 0;
      const totalSpan = step * (sorted.length - 1);
      const startRail = Math.round((gutterLeft + gutterRight - totalSpan) / 2);
      sorted.forEach((u, idx) => {
        assignedRail.set(`${ch}:${u}`, Math.round(startRail + idx * step));
      });
    }

    for (const e of pending) {
      const ch = Math.round(e.channelX);
      const xEnd = Math.max(e.xStart + 1, e.xTip - 4.5);
      const rawRail = assignedRail.get(`${ch}:${e.u}`) ?? ch - 14;
      const xRail = Math.max(e.xStart + 2, Math.min(xEnd - 2, Math.round(rawRail)));
      routes.push({
        u: e.u,
        v: e.v,
        xStart: e.xStart,
        y1: e.y1,
        xRail,
        y2: e.y2,
        xTip: e.xTip,
      });
    }
  }

  return { width: totalWidth, height: finalHeight, positions, routes };
}
