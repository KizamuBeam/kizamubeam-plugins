import type { Node, SubPath } from '../../../sdk/ts';
import { buildEdgeNodes } from './tabs';
import type { InternalEdge, V } from './types';

function reverseNodes(nodes: Node[]): Node[] {
  const out: Node[] = new Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    const src = nodes[nodes.length - 1 - i];
    const dst: Node = { x: src.x, y: src.y };
    if (src.cout) dst.cin = { x: src.cout.x, y: src.cout.y };
    if (src.cin) dst.cout = { x: src.cin.x, y: src.cin.y };
    out[i] = dst;
  }
  return out;
}

function appendSegment(chain: Node[], seg: Node[]) {
  if (chain.length === 0) {
    for (const n of seg) chain.push({ ...n });
    return;
  }
  const last = chain[chain.length - 1];
  const first = seg[0];
  if (first.cout) last.cout = { x: first.cout.x, y: first.cout.y };
  for (let i = 1; i < seg.length; i++) chain.push({ ...seg[i] });
}

function edgeDir(e: InternalEdge, fromA: boolean): V {
  if (fromA && e.dirStart) return e.dirStart;
  if (!fromA && e.dirEnd) return [-e.dirEnd[0], -e.dirEnd[1]];
  const dx = fromA ? e.b[0] - e.a[0] : e.a[0] - e.b[0];
  const dy = fromA ? e.b[1] - e.a[1] : e.a[1] - e.b[1];
  const l = Math.hypot(dx, dy) || 1;
  return [dx / l, dy / l];
}

function edgeArrivalDir(e: InternalEdge, fromA: boolean): V {
  if (fromA && e.dirEnd) return e.dirEnd;
  if (!fromA && e.dirStart) return [-e.dirStart[0], -e.dirStart[1]];
  return edgeDir(e, fromA);
}

/**
 * Chain all shared internal edges into maximal continuous laser cut paths.
 * Guarantees every InternalEdge is emitted strictly once (zero double cuts) while
 * preferring same-group continuations and straightest turns to minimize laser pierces.
 */
export function chainInternalEdges(edges: InternalEdge[]): SubPath[] {
  if (edges.length === 0) return [];
  const adj = new Map<number, number[]>();
  const addAdj = (v: number, idx: number) => {
    let list = adj.get(v);
    if (!list) {
      list = [];
      adj.set(v, list);
    }
    list.push(idx);
  };
  for (let i = 0; i < edges.length; i++) {
    addAdj(edges[i].vA, i);
    addAdj(edges[i].vB, i);
  }

  const used = new Uint8Array(edges.length);
  const rendered: (Node[] | null)[] = new Array(edges.length).fill(null);
  const getNodes = (idx: number, forward: boolean): Node[] => {
    let base = rendered[idx];
    if (!base) {
      base = buildEdgeNodes(edges[idx]);
      rendered[idx] = base;
    }
    return forward ? base : reverseNodes(base);
  };

  const subs: SubPath[] = [];

  const traceFrom = (startV: number, firstEdgeIdx: number) => {
    const chain: Node[] = [];
    let curV = startV;
    let curEdgeIdx = firstEdgeIdx;
    let startChainV = startV;

    while (curEdgeIdx !== -1) {
      used[curEdgeIdx] = 1;
      const e = edges[curEdgeIdx];
      const forward = e.vA === curV;
      const nextV = forward ? e.vB : e.vA;
      appendSegment(chain, getNodes(curEdgeIdx, forward));

      const arriveDir = edgeArrivalDir(e, forward);
      const prevGroup = e.chainGroup;
      curV = nextV;

      // Pick best unused outgoing edge at curV
      const inc = adj.get(curV) ?? [];
      let bestIdx = -1;
      let bestScore = -Infinity;
      for (const candIdx of inc) {
        if (used[candIdx]) continue;
        const ce = edges[candIdx];
        const cForward = ce.vA === curV;
        const outDir = edgeDir(ce, cForward);
        const dot = arriveDir[0] * outDir[0] + arriveDir[1] * outDir[1];
        const groupBonus = prevGroup !== undefined && ce.chainGroup === prevGroup ? 4 : 0;
        const score = groupBonus + dot;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = candIdx;
        }
      }
      curEdgeIdx = bestIdx;
    }

    if (chain.length < 2) return;
    // If the chain closed cleanly back onto its start vertex, emit a single closed SubPath
    if (curV === startChainV && chain.length > 2) {
      const last = chain.pop()!;
      if (last.cin) chain[0].cin = last.cin;
      subs.push({ closed: true, nodes: chain });
    } else {
      subs.push({ closed: false, nodes: chain });
    }
  };

  // Phase 1: Start from degree-1 (boundary) vertices first, then other odd-degree vertices
  const verts = Array.from(adj.keys()).sort((a, b) => {
    const da = adj.get(a)!.length;
    const db = adj.get(b)!.length;
    const oa = da % 2 === 1 ? 0 : 1;
    const ob = db % 2 === 1 ? 0 : 1;
    if (oa !== ob) return oa - ob;
    if (da !== db) return da - db;
    return a - b;
  });

  for (const v of verts) {
    const inc = adj.get(v)!;
    // Only pick vertices that currently have an odd number of remaining unused edges
    let rem = 0;
    for (const idx of inc) if (!used[idx]) rem++;
    while (rem % 2 === 1) {
      const first = inc.find((idx) => !used[idx]);
      if (first === undefined) break;
      traceFrom(v, first);
      rem = 0;
      for (const idx of inc) if (!used[idx]) rem++;
    }
  }

  // Phase 2: Trace any remaining closed loops (even-degree components, e.g. concentric circles)
  for (let i = 0; i < edges.length; i++) {
    if (!used[i]) {
      traceFrom(edges[i].vA, i);
    }
  }

  return subs;
}
