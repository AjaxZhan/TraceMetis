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

export interface FlowUnitLayout {
  readonly width: number;
  readonly height: number;
  readonly positions: ReadonlyMap<number, { readonly x: number; readonly y: number }>;
}

interface LayoutObstacle {
  readonly x1: number;
  readonly x2: number;
  readonly y1: number;
  readonly y2: number;
  readonly kind: 'card' | 'wire';
}

interface SubLayout {
  readonly relY: Map<number, number>;
  readonly obstacles: LayoutObstacle[];
}

/**
 * Computes exact `(x, y)` coordinates for all slots in a horizontal `FlowUnit` using
 * per-column skyline packing across parallel branches so a tall card in an non-overlapping
 * column never opens an empty vertical void above a shorter column's parallel branch, while
 * keeping horizontal wire corridors clear of cards.
 */
export function layoutFlowUnit(
  unit: FlowUnit,
  slotSize: (slotIndex: number) => FlowSlotSize,
  options?: { readonly seriesGap?: number; readonly branchGap?: number },
): FlowUnitLayout {
  const seriesGap = options?.seriesGap ?? (unit.branched ? 28 : 20);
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
    for (const br of expr.branches) {
      const bw = exprWidths.get(br) ?? 0;
      assignX(br, expr.align === 'end' ? x + groupW - bw : x);
    }
  };
  assignX(unit.root, 0);

  // Identify horizontal wire segments that cross intermediate columns so skyline packing
  // never tucks a card across a wire or routes a wire across an earlier branch's card.
  const outDeg = new Map<number, number>();
  const inDeg = new Map<number, number>();
  const minTargetLeft = new Map<number, number>();
  for (const [u, v] of unit.edges) {
    outDeg.set(u, (outDeg.get(u) ?? 0) + 1);
    inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
    const vLeft = slotX.get(v) ?? 0;
    const prev = minTargetLeft.get(u);
    minTargetLeft.set(u, prev === undefined ? vLeft : Math.min(prev, vLeft));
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
      const obstacles: LayoutObstacle[] = [{ x1, x2: x1 + sz.w, y1: 0, y2: sz.h, kind: 'card' }];
      for (const w of slotWires.get(s) ?? []) {
        obstacles.push({
          x1: w.x1,
          x2: w.x2,
          y1: sz.anchorY - 4,
          y2: sz.anchorY + 4,
          kind: 'wire',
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
        });
      }
    }
    return { relY, obstacles };
  };

  const placed = placeExpr(unit.root);
  const positions = new Map<number, { readonly x: number; readonly y: number }>();
  let totalHeight = 0;
  for (const s of unit.slots) {
    const x = slotX.get(s) ?? 0;
    const y = placed.relY.get(s) ?? 0;
    positions.set(s, { x, y });
    const bottom = y + sizeOf(s).h;
    if (bottom > totalHeight) totalHeight = bottom;
  }

  return { width: totalWidth, height: totalHeight, positions };
}
