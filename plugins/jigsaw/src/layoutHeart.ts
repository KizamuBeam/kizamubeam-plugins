import { mm } from '../../../sdk/ts';
import { buildShapeContour, sampleHeartHalfPoly } from './shapes';
import { pickTabShape, resolveTabParams, tabNodes } from './tabs';
import type { InternalEdge, P, PieceDef, PieceEdgeRef, PuzzleLayout, V } from './types';

const SQRT3 = Math.sqrt(3);

const HEX_DIRS: [number, number][] = [
  [0, 1],
  [-1, 1],
  [-1, 0],
  [0, -1],
  [1, -1],
  [1, 0],
];

/** Unsigned area of a polygon */
function polyArea(pts: V[]): number {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
  }
  return Math.abs(a) * 0.5;
}

/** Centroid of a simple polygon */
function polyCentroid(pts: V[]): V {
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const cross = pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
    area2 += cross;
    cx += (pts[j][0] + pts[i][0]) * cross;
    cy += (pts[j][1] + pts[i][1]) * cross;
  }
  if (Math.abs(area2) < 1e-8) {
    let sx = 0;
    let sy = 0;
    for (const pt of pts) {
      sx += pt[0];
      sy += pt[1];
    }
    return [sx / Math.max(1, pts.length), sy / Math.max(1, pts.length)];
  }
  return [cx / (3 * area2), cy / (3 * area2)];
}

/** Sutherland-Hodgman clip of subject polygon against a CW convex clip polygon (screen y-down) */
function clipPolyConvex(subject: V[], clip: V[]): V[] {
  let out = subject;
  const n = clip.length;
  for (let i = 0; i < n; i++) {
    if (out.length === 0) return [];
    const a = clip[i];
    const b = clip[(i + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const inside = (p: V) => ex * (p[1] - a[1]) - ey * (p[0] - a[0]) >= -1e-9;
    const intersect = (p1: V, p2: V): V => {
      const dx = p2[0] - p1[0];
      const dy = p2[1] - p1[1];
      const denom = ex * dy - ey * dx;
      if (Math.abs(denom) < 1e-12) return p1;
      const t = ((a[0] - p1[0]) * ey - (a[1] - p1[1]) * ex) / -denom;
      const tc = Math.max(0, Math.min(1, t));
      return [p1[0] + dx * tc, p1[1] + dy * tc];
    };
    const next: V[] = [];
    for (let j = 0; j < out.length; j++) {
      const cur = out[j];
      const prev = out[(j + out.length - 1) % out.length];
      const curIn = inside(cur);
      const prevIn = inside(prev);
      if (curIn) {
        if (!prevIn) next.push(intersect(prev, cur));
        next.push(cur);
      } else if (prevIn) {
        next.push(intersect(prev, cur));
      }
    }
    out = next;
  }
  return out;
}

/** Clip line segment a -> b against a CW convex polygon; returns [t0, t1] subset of [0, 1] or null */
function clipSegmentConvex(a: V, b: V, clip: V[]): [number, number] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const n = clip.length;
  for (let i = 0; i < n; i++) {
    const c1 = clip[i];
    const c2 = clip[(i + 1) % n];
    const ex = c2[0] - c1[0];
    const ey = c2[1] - c1[1];
    const num = ex * (a[1] - c1[1]) - ey * (a[0] - c1[0]);
    const denom = ex * dy - ey * dx;
    if (Math.abs(denom) < 1e-12) {
      if (num < -1e-9) return null;
    } else {
      const t = -num / denom;
      if (denom > 0) {
        if (t > t0) t0 = t;
      } else {
        if (t < t1) t1 = t;
      }
      if (t0 > t1 + 1e-9) return null;
    }
  }
  if (t1 <= t0 + 1e-6) return null;
  return [Math.max(0, t0), Math.min(1, t1)];
}

/** Clip segment a -> b against the union of two convex heart halves (merging contiguous intervals across x = 0) */
function clipSegmentHeart(a: V, b: V, rightHalf: V[], leftHalf: V[]): [number, number][] {
  const ivs: [number, number][] = [];
  const r = clipSegmentConvex(a, b, rightHalf);
  if (r) ivs.push(r);
  const l = clipSegmentConvex(a, b, leftHalf);
  if (l) ivs.push(l);
  if (ivs.length <= 1) return ivs;
  ivs.sort((x, y) => x[0] - y[0]);
  if (ivs[1][0] <= ivs[0][1] + 1e-4) {
    return [[ivs[0][0], Math.max(ivs[0][1], ivs[1][1])]];
  }
  return ivs;
}

/** Signed distance (> 0 inside, < 0 outside) of point p to CW convex polygon */
function distInsideConvex(p: V, clip: V[]): number {
  let minD = Infinity;
  const n = clip.length;
  for (let i = 0; i < n; i++) {
    const a = clip[i];
    const b = clip[(i + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const el = Math.hypot(ex, ey) || 1;
    const d = (ex * (p[1] - a[1]) - ey * (p[0] - a[0])) / el;
    if (d < minD) minD = d;
  }
  return minD;
}

/** Distance of point p inside the heart to the actual outer heart curve (< 0 if outside) */
function distInsideHeart(p: V, rightHalf: V[], leftHalf: V[], cleftY: number): number {
  const dR = distInsideConvex(p, rightHalf);
  const dL = distInsideConvex(p, leftHalf);
  const best = Math.max(dR, dL);
  if (best < 0) return best;
  let minOuter = Infinity;
  const checkCurve = (half: V[]) => {
    for (let i = 0; i < half.length - 1; i++) {
      const a = half[i];
      const b = half[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
      const d = Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
      if (d < minOuter) minOuter = d;
    }
  };
  checkCurve(rightHalf);
  checkCurve(leftHalf);
  if (p[1] < cleftY && Math.abs(p[0]) < 1e-6) return -1;
  return minOuter;
}

/** Length of overlap between a hex polygon and the interior vertical seam x = 0, y >= cleftY */
function seamOverlapAtX0(hexPoly: V[], cleftY: number): number {
  let yMin = Infinity;
  let yMax = -Infinity;
  for (let i = 0; i < hexPoly.length; i++) {
    const a = hexPoly[i];
    const b = hexPoly[(i + 1) % hexPoly.length];
    if ((a[0] <= 0 && b[0] >= 0) || (a[0] >= 0 && b[0] <= 0)) {
      const dx = b[0] - a[0];
      if (Math.abs(dx) < 1e-9) {
        yMin = Math.min(yMin, a[1], b[1]);
        yMax = Math.max(yMax, a[1], b[1]);
      } else {
        const t = -a[0] / dx;
        if (t >= -1e-6 && t <= 1 + 1e-6) {
          const y = a[1] + t * (b[1] - a[1]);
          if (y < yMin) yMin = y;
          if (y > yMax) yMax = y;
        }
      }
    }
  }
  if (yMax <= cleftY) return 0;
  return yMax - Math.max(yMin, cleftY);
}

/**
 * Smooth Bézier Heart puzzle layout filled with a hexagonal cell grid and sliver-free owner merging.
 * Every intersecting cell (even tiny boundary triangles) is tracked and merged into an adjacent piece
 * so ZERO internal cuts can ever dead-end inside the heart, and cleft-straddling cells are cleanly
 * split across x = 0 so no piece ever bridges the top cleft.
 */
export function buildHeartLayout(p: P, rnd: () => number): PuzzleLayout {
  const W = p.width;
  const H = W * 0.92;
  const cols = p.cols;
  const j = p.jitter / 100;

  const rightHalf = sampleHeartHalfPoly(W, 48);
  const leftHalf: V[] = rightHalf.map(([x, y]): V => [-x, y]).reverse();
  const cleftY = -0.24 * W;

  const cellFlat = W / cols;
  const r = cellFlat / SQRT3;
  const fullHexArea = (3 * SQRT3 * r * r) / 2;

  const yOff = -0.02 * W;
  const maxS = Math.ceil((H * 0.65) / (1.5 * r)) + 3;
  const maxQ = Math.ceil((W * 0.7) / cellFlat) + 3;

  // sideMask: 0 = full/connected cell, 1 = right-only half of a cleft-split cell, -1 = left-only half
  interface CellRec {
    id: number;
    q: number;
    s: number;
    sideMask: -1 | 0 | 1;
    cx: number;
    cy: number;
    area: number;
    clippedCenter: V;
    owner: number;
    isBorder: boolean;
  }

  const cells: CellRec[] = [];
  // Map (q, s) -> list of 1 or 2 cell IDs (2 only if split across top cleft)
  const cellsByQS = new Map<string, number[]>();
  const addCell = (rec: Omit<CellRec, 'id'>) => {
    const id = cells.length;
    cells.push({ ...rec, id });
    const key = `${rec.q},${rec.s}`;
    let list = cellsByQS.get(key);
    if (!list) {
      list = [];
      cellsByQS.set(key, list);
    }
    list.push(id);
  };

  for (let s = -maxS; s <= maxS; s++) {
    for (let q = -maxQ; q <= maxQ; q++) {
      const cx = SQRT3 * r * (q + s / 2);
      const cy = 1.5 * r * s + yOff;
      if (Math.abs(cx) > W * 0.56 + r || cy < -0.52 * W - r || cy > 0.52 * W + r) continue;

      const hexPoly: V[] = [];
      for (let k = 0; k < 6; k++) {
        const a = Math.PI / 6 + (k * Math.PI) / 3;
        hexPoly.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
      const clipR = clipPolyConvex(hexPoly, rightHalf);
      const clipL = clipPolyConvex(hexPoly, leftHalf);
      const aR = clipR.length >= 3 ? polyArea(clipR) : 0;
      const aL = clipL.length >= 3 ? polyArea(clipL) : 0;
      const area = aR + aL;
      // Keep EVERY cell with non-zero intersection so no interior vertex can ever lose an adjacent cell!
      if (area <= 1e-4) continue;

      // If a cell touches BOTH lobes near the top cleft with insufficient interior bridge across x = 0,
      // split it into two independent lobe regions so no piece bridges the cleft!
      const bridge = aR > 1e-4 && aL > 1e-4 ? seamOverlapAtX0(hexPoly, cleftY) : 0;
      if (aR > 1e-4 && aL > 1e-4 && bridge < r * 0.35) {
        addCell({
          q,
          s,
          sideMask: 1,
          cx,
          cy,
          area: aR,
          clippedCenter: polyCentroid(clipR),
          owner: -1,
          isBorder: true,
        });
        addCell({
          q,
          s,
          sideMask: -1,
          cx,
          cy,
          area: aL,
          clippedCenter: polyCentroid(clipL),
          owner: -1,
          isBorder: true,
        });
      } else {
        let clippedCenter: V;
        if (aR > 1e-4 && aL > 1e-4) {
          const cR = polyCentroid(clipR);
          const cL = polyCentroid(clipL);
          clippedCenter = [(cR[0] * aR + cL[0] * aL) / area, (cR[1] * aR + cL[1] * aL) / area];
        } else if (aR > 1e-4) {
          clippedCenter = polyCentroid(clipR);
        } else {
          clippedCenter = polyCentroid(clipL);
        }
        addCell({
          q,
          s,
          sideMask: 0,
          cx,
          cy,
          area,
          clippedCenter,
          owner: -1,
          isBorder: area < fullHexArea * 0.995,
        });
      }
    }
  }

  /** Clip an edge segment according to the half-mask of the two cells sharing it */
  const clipSharedEdge = (p1: V, p2: V, maskA: -1 | 0 | 1, maskB: -1 | 0 | 1): [number, number][] => {
    if (maskA === 1 && maskB === -1) return [];
    if (maskA === -1 && maskB === 1) return [];
    const mask = maskA !== 0 ? maskA : maskB;
    if (mask === 1) {
      const iv = clipSegmentConvex(p1, p2, rightHalf);
      return iv ? [iv] : [];
    }
    if (mask === -1) {
      const iv = clipSegmentConvex(p1, p2, leftHalf);
      return iv ? [iv] : [];
    }
    return clipSegmentHeart(p1, p2, rightHalf, leftHalf);
  };

  // Classify substantial cells as piece owners (area >= 48% of full hex); merge all slivers cleanly
  const minKeepArea = fullHexArea * 0.48;
  for (const c of cells) {
    if (c.area >= minKeepArea) c.owner = c.id;
  }
  if (!cells.some((c) => c.owner >= 0) && cells.length > 0) {
    let best = cells[0];
    for (const c of cells) if (c.area > best.area) best = c;
    best.owner = best.id;
  }

  // Iteratively merge slivers into the owned neighbor with longest inside shared edge
  for (let pass = 0; pass < 20; pass++) {
    let changed = false;
    const slivers = cells.filter((c) => c.owner === -1).sort((a, b) => b.area - a.area);
    if (slivers.length === 0) break;
    for (const c of slivers) {
      let bestOwner = -1;
      let bestScore = 0;
      for (let k = 0; k < 6; k++) {
        const [dq, ds] = HEX_DIRS[k];
        const nbIds = cellsByQS.get(`${c.q + dq},${c.s + ds}`);
        if (!nbIds) continue;
        const a1 = Math.PI / 6 + (k * Math.PI) / 3;
        const a2 = Math.PI / 6 + (((k + 1) % 6) * Math.PI) / 3;
        const p1: V = [c.cx + r * Math.cos(a1), c.cy + r * Math.sin(a1)];
        const p2: V = [c.cx + r * Math.cos(a2), c.cy + r * Math.sin(a2)];
        const fullL = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
        for (const nbId of nbIds) {
          const nb = cells[nbId];
          if (nb.owner === -1) continue;
          const ivs = clipSharedEdge(p1, p2, c.sideMask, nb.sideMask);
          let sl = 0;
          for (const [t0, t1] of ivs) sl += (t1 - t0) * fullL;
          if (sl > bestScore) {
            bestScore = sl;
            bestOwner = nb.owner;
          }
        }
      }
      if (bestOwner >= 0) {
        c.owner = bestOwner;
        changed = true;
      }
    }
    if (!changed) break;
  }

  for (const c of cells) {
    if (c.owner === -1) c.owner = c.id;
  }

  // Group cells by final owner and sort pieces top-to-bottom, left-to-right
  const ownerCells = new Map<number, CellRec[]>();
  for (const c of cells) {
    let list = ownerCells.get(c.owner);
    if (!list) {
      list = [];
      ownerCells.set(c.owner, list);
    }
    list.push(c);
  }

  const ownerList = Array.from(ownerCells.entries()).map(([origOwner, list]) => {
    let totA = 0;
    let sx = 0;
    let sy = 0;
    let hasBorder = false;
    for (const c of list) {
      totA += c.area;
      sx += c.clippedCenter[0] * c.area;
      sy += c.clippedCenter[1] * c.area;
      if (c.isBorder) hasBorder = true;
    }
    return { origOwner, center: [sx / totA, sy / totA] as V, hasBorder };
  });

  ownerList.sort((a, b) => {
    if (Math.abs(a.center[1] - b.center[1]) > r * 0.5) return a.center[1] - b.center[1];
    return a.center[0] - b.center[0];
  });

  const pieceIdByOwner = new Map<number, number>();
  ownerList.forEach((o, idx) => pieceIdByOwner.set(o.origOwner, idx));

  // Deduplicate vertices; jitter strictly interior vertices far enough from the heart contour
  const quantScale = 1000 / Math.max(r, 1);
  const vertKeyMap = new Map<string, number>();
  const vertCoords: V[] = [];
  const getVert = (pt: V, allowJitter: boolean): number => {
    const key = `${Math.round(pt[0] * quantScale)},${Math.round(pt[1] * quantScale)}`;
    let id = vertKeyMap.get(key);
    if (id === undefined) {
      id = vertCoords.length;
      if (allowJitter && distInsideHeart(pt, rightHalf, leftHalf, cleftY) > r * 0.45) {
        const dx = (rnd() - 0.5) * j * 0.18 * r;
        const dy = (rnd() - 0.5) * j * 0.18 * r;
        vertCoords.push([pt[0] + dx, pt[1] + dy]);
      } else {
        vertCoords.push([pt[0], pt[1]]);
      }
      vertKeyMap.set(key, id);
    }
    return id;
  };

  const baseTabW = (cellFlat * 0.85 * p.tab) / 100;
  const edges: InternalEdge[] = [];
  const pieceBoundary: PieceEdgeRef[][] = ownerList.map(() => []);

  const tabFitsInsideHeart = (e: InternalEdge): boolean => {
    const { c, w, h, skew } = resolveTabParams(e);
    const ex = e.b[0] - e.a[0];
    const ey = e.b[1] - e.a[1];
    const L = Math.hypot(ex, ey) || 1;
    const ux = ex / L;
    const uy = ey / L;
    const map = ([u, v]: V): V => [e.a[0] + ux * u - uy * v * e.side, e.a[1] + uy * u + ux * v * e.side];
    const tns = tabNodes(e.tabShape, c, w, h, skew);
    const minClearance = Math.max(1.2, r * 0.08);
    for (const tn of tns) {
      const ptsToCheck: V[] = [map(tn.p)];
      if (tn.cin) ptsToCheck.push(map(tn.cin));
      if (tn.cout) ptsToCheck.push(map(tn.cout));
      for (const ptCheck of ptsToCheck) {
        if (distInsideHeart(ptCheck, rightHalf, leftHalf, cleftY) < minClearance) {
          return false;
        }
      }
    }
    return true;
  };

  // Emit every shared edge between distinct owned cells (including tiny clipped boundary extensions!)
  for (const c of cells) {
    const pA = pieceIdByOwner.get(c.owner)!;
    for (let k = 0; k < 6; k++) {
      const [dq, ds] = HEX_DIRS[k];
      const nbIds = cellsByQS.get(`${c.q + dq},${c.s + ds}`);
      if (!nbIds) continue;
      const a1 = Math.PI / 6 + (k * Math.PI) / 3;
      const a2 = Math.PI / 6 + (((k + 1) % 6) * Math.PI) / 3;
      const rawA: V = [c.cx + r * Math.cos(a1), c.cy + r * Math.sin(a1)];
      const rawB: V = [c.cx + r * Math.cos(a2), c.cy + r * Math.sin(a2)];

      for (const nbId of nbIds) {
        if (nbId < c.id) continue;
        const nb = cells[nbId];
        const pB = pieceIdByOwner.get(nb.owner)!;
        if (pA === pB) continue;

        const ivs = clipSharedEdge(rawA, rawB, c.sideMask, nb.sideMask);
        for (const [t0, t1] of ivs) {
          const onStart = t0 <= 1e-4;
          const onEnd = t1 >= 1 - 1e-4;
          const pStart: V = [rawA[0] + (rawB[0] - rawA[0]) * t0, rawA[1] + (rawB[1] - rawA[1]) * t0];
          const pEnd: V = [rawA[0] + (rawB[0] - rawA[0]) * t1, rawA[1] + (rawB[1] - rawA[1]) * t1];
          const vA = getVert(pStart, onStart);
          const vB = getVert(pEnd, onEnd);
          if (vA === vB) continue;
          const a = vertCoords[vA];
          const b = vertCoords[vB];
          const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (L < 0.05) continue;

          const eid = edges.length;
          const canTab = L >= r * 0.58;
          const e: InternalEdge = {
            id: eid,
            vA,
            vB,
            a,
            b,
            length: L,
            pieceA: pA,
            pieceB: pB,
            side: rnd() < 0.5 ? 1 : -1,
            pos: 0.5 + (rnd() - 0.5) * j * 0.24,
            wScale: 1 + (rnd() - 0.5) * j * 0.26,
            hScale: 1 + (rnd() - 0.5) * j * 0.26,
            skew: (rnd() - 0.5) * j * 0.14,
            tabShape: pickTabShape(p.shape, rnd),
            hasTab: canTab,
            cornerAngle: !onStart || !onEnd ? Math.PI / 2 : (2 * Math.PI) / 3,
            baseTabW,
            endMargin: !onStart || !onEnd ? 0.2 : 0.14,
          };

          if (e.hasTab && !tabFitsInsideHeart(e)) {
            e.side = e.side === 1 ? -1 : 1;
            if (!tabFitsInsideHeart(e)) {
              e.wScale = 0.72;
              e.hScale = 0.72;
              e.pos = 0.5;
              if (!tabFitsInsideHeart(e)) {
                e.side = e.side === 1 ? -1 : 1;
                if (!tabFitsInsideHeart(e)) {
                  e.hasTab = false;
                }
              }
            }
          }

          if (e.hasTab) {
            e.validateEdge = tabFitsInsideHeart;
          }

          edges.push(e);
          pieceBoundary[pA].push({ border: false, edgeId: eid, forward: true, length: L });
          pieceBoundary[pB].push({ border: false, edgeId: eid, forward: false, length: L });
        }
      }
    }
  }

  let perimeterPieces = 0;
  const pieces: PieceDef[] = ownerList.map((o, idx) => {
    const [cx, cy] = o.center;
    pieceBoundary[idx].sort((r1, r2) => {
      if (r1.border || r2.border) return 0;
      const e1 = edges[r1.edgeId];
      const e2 = edges[r2.edgeId];
      const a1 = Math.atan2((e1.a[1] + e1.b[1]) * 0.5 - cy, (e1.a[0] + e1.b[0]) * 0.5 - cx);
      const a2 = Math.atan2((e2.a[1] + e2.b[1]) * 0.5 - cy, (e2.a[0] + e2.b[0]) * 0.5 - cx);
      return a1 - a2;
    });
    if (o.hasBorder) {
      perimeterPieces++;
      pieceBoundary[idx].push({ border: true, length: cellFlat });
    }
    return { id: idx, center: o.center, boundary: pieceBoundary[idx] };
  });

  return {
    outer: buildShapeContour(p, 0),
    outerW: W,
    outerH: H,
    edges,
    pieces,
    pieceSizeLabel: `${mm(cellFlat)} mm`,
    minCell: cellFlat,
    perimeterPieces,
  };
}
