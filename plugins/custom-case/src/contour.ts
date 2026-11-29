// Outer contour extraction, normalization, polygon utilities and automatic freeform fastener placement.
import { host, polygon, type Pt, type Selected } from '../../../sdk/ts';
import type { FastenerKind, FastenerPoint, FastenerSize, NutMode } from './types';

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Signed area of a closed polygon (positive = CW in Y-down coordinates) */
export function signedArea(pts: readonly [number, number][]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % pts.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
}

/** Bounding box of a polygon */
export function polyBounds(pts: readonly [number, number][]): { minX: number; minY: number; maxX: number; maxY: number; w: number; h: number } {
  if (!pts.length) return { minX: 0, minY: 0, maxX: 0, maxY: 0, w: 0, h: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

/** Ramer-Douglas-Peucker simplification for a closed polygon */
function simplifyClosed(pts: [number, number][], eps: number): [number, number][] {
  if (pts.length <= 6) return pts;
  const distSeg = (p: [number, number], a: [number, number], b: [number, number]) => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  };
  const rdp = (arr: [number, number][], lo: number, hi: number, out: [number, number][]) => {
    let best = -1;
    let bestD = eps;
    for (let i = lo + 1; i < hi; i++) {
      const d = distSeg(arr[i], arr[lo], arr[hi]);
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) {
      rdp(arr, lo, best, out);
      out.push(arr[best]);
      rdp(arr, best, hi, out);
    }
  };
  // Split at the two farthest vertices
  let i0 = 0;
  let i1 = Math.floor(pts.length / 2);
  let maxD = 0;
  for (let i = 0; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]);
    if (d > maxD) {
      maxD = d;
      i1 = i;
    }
  }
  const half1 = pts.slice(i0, i1 + 1);
  const half2 = [...pts.slice(i1), pts[0]];
  const res1: [number, number][] = [half1[0]];
  rdp(half1, 0, half1.length - 1, res1);
  const res2: [number, number][] = [half2[0]];
  rdp(half2, 0, half2.length - 1, res2);
  const combined = [...res1, ...res2];
  return combined.length >= 3 ? combined : pts;
}

/** Deduplicate consecutive points closer than eps and ensure CW winding */
export function cleanPolygon(raw: [number, number][], maxPts = 220): [number, number][] {
  const dedup: [number, number][] = [];
  for (const p of raw) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.02) dedup.push([round2(p[0]), round2(p[1])]);
  }
  while (dedup.length > 1 && Math.hypot(dedup[0][0] - dedup[dedup.length - 1][0], dedup[0][1] - dedup[dedup.length - 1][1]) <= 0.02) {
    dedup.pop();
  }
  if (dedup.length < 3) return [];
  let pts = dedup;
  let eps = 0.05;
  while (pts.length > maxPts && eps < 4) {
    pts = simplifyClosed(pts, eps);
    eps *= 1.6;
  }
  if (signedArea(pts) < 0) pts = [...pts].reverse();
  return pts.map(([x, y]) => [round2(x), round2(y)]);
}

/** Extract the largest closed outer contour from a canvas selection, centred on (0, 0) */
export function contourFromSelection(selection?: Selected[]): { pts: [number, number][]; name: string } | null {
  if (!selection?.length) return null;
  let bestPoly: Pt[] | null = null;
  let bestArea = 0;
  let bestName = '';
  for (const obj of selection) {
    for (const poly of obj.polys) {
      if (poly.length < 3) continue;
      const tuples: [number, number][] = poly.map((q) => [q.x, q.y]);
      const a = Math.abs(signedArea(tuples));
      if (a > bestArea) {
        bestArea = a;
        bestPoly = poly;
        bestName = obj.name || '';
      }
    }
  }
  if (!bestPoly || bestArea < 25) return null;
  const raw: [number, number][] = bestPoly.map((q) => [q.x, q.y]);
  const b = polyBounds(raw);
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  const centred: [number, number][] = raw.map(([x, y]) => [x - cx, y - cy]);
  const cleaned = cleanPolygon(centred);
  if (cleaned.length < 3) return null;
  return { pts: cleaned, name: bestName };
}

export function readContour(raw: string, scalePct = 100): [number, number][] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || arr.length < 3) return [];
    const k = Math.max(10, Math.min(1000, Number.isFinite(scalePct) ? scalePct : 100)) / 100;
    const out: [number, number][] = [];
    for (const pt of arr) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const x = Number(pt[0]);
      const y = Number(pt[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) out.push([round2(x * k), round2(y * k)]);
    }
    return out.length >= 3 ? out : [];
  } catch {
    return [];
  }
}

export function writeContour(pts: [number, number][]): string {
  return JSON.stringify(pts.map(([x, y]) => [round2(x), round2(y)]));
}

/** Ray-casting point-in-polygon test */
export function pointInPoly(x: number, y: number, poly: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Minimum unsigned distance from (x, y) to the edges of a closed polygon */
export function distToPolyEdges(x: number, y: number, poly: readonly [number, number][]): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[(i + 1) % poly.length];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
    const d = Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
    if (d < best) best = d;
  }
  return best;
}

/** Signed distance: positive inside polygon, negative outside */
export function signedDistToPoly(x: number, y: number, poly: readonly [number, number][]): number {
  const d = distToPolyEdges(x, y, poly);
  return pointInPoly(x, y, poly) ? d : -d;
}

/** Sample N evenly spaced points along a closed polygon perimeter */
function samplePerimeter(poly: readonly [number, number][], n: number): [number, number][] {
  if (poly.length < 3 || n < 1) return [];
  const cum: number[] = [0];
  let total = 0;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[(i + 1) % poly.length];
    total += Math.hypot(bx - ax, by - ay);
    cum.push(total);
  }
  if (total < 1e-6) return [];
  const out: [number, number][] = [];
  for (let k = 0; k < n; k++) {
    const target = (total * k) / n;
    let seg = 0;
    while (seg < poly.length - 1 && cum[seg + 1] < target) seg++;
    const segLen = cum[seg + 1] - cum[seg];
    const t = segLen > 1e-9 ? (target - cum[seg]) / segLen : 0;
    const [ax, ay] = poly[seg];
    const [bx, by] = poly[(seg + 1) % poly.length];
    out.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
  }
  return out;
}

/**
 * Automatically place `count` fasteners inside an arbitrary closed contour by offsetting inward
 * and picking well-spaced points near the contour's corners/extremities.
 */
export function autoPlaceFasteners(
  contour: [number, number][],
  insetMm: number,
  count: number,
  kind: FastenerKind,
  size: FastenerSize,
  nut: NutMode,
): FastenerPoint[] {
  if (contour.length < 3 || count < 1) return [];
  let insetPoly: [number, number][] = [];
  try {
    const subs = host.offset({ subs: [polygon(contour)], delta: -Math.max(2, insetMm), join: 'miter' });
    if (subs.length) {
      // Pick the largest resulting inset loop
      let best: [number, number][] = [];
      let bestA = 0;
      for (const sp of subs) {
        const pts: [number, number][] = sp.nodes.map((n) => [n.x, n.y]);
        const a = Math.abs(signedArea(pts));
        if (a > bestA) {
          bestA = a;
          best = pts;
        }
      }
      insetPoly = best;
    }
  } catch {
    insetPoly = [];
  }

  if (insetPoly.length < 3) {
    // Geometric centroid-shrink fallback
    const b = polyBounds(contour);
    const scale = Math.max(0.35, 1 - (2 * insetMm) / Math.max(10, Math.min(b.w, b.h)));
    insetPoly = contour.map(([x, y]) => [x * scale, y * scale]);
  }

  // Candidate points: all vertices of insetPoly plus evenly sampled perimeter points
  const candidates = [...insetPoly, ...samplePerimeter(insetPoly, Math.max(24, count * 8))];
  if (!candidates.length) return [];

  // Target ideal directions around the centre (for 4: diagonal corners; for N: regular angular spread)
  const startAngle = count === 4 ? -Math.PI * 0.75 : -Math.PI / 2;
  const chosen: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    const targetA = startAngle + (2 * Math.PI * i) / count;
    const tx = Math.cos(targetA);
    const ty = Math.sin(targetA);
    let bestPt = candidates[0];
    let bestScore = -Infinity;
    for (const c of candidates) {
      // Projection onto target ray + reward distance from already chosen points
      const proj = c[0] * tx + c[1] * ty;
      const minSep = chosen.length ? Math.min(...chosen.map((o) => Math.hypot(c[0] - o[0], c[1] - o[1]))) : 50;
      if (chosen.length && minSep < 6) continue;
      const score = proj + Math.min(minSep, 25) * 0.25;
      if (score > bestScore) {
        bestScore = score;
        bestPt = c;
      }
    }
    chosen.push([round2(bestPt[0]), round2(bestPt[1])]);
  }

  return chosen.map(([x, y], i) => ({
    name: `S${i + 1}`,
    kind,
    size,
    x,
    y,
    nut,
  }));
}

export interface ContourEdgeHit {
  /** Closest point on the contour edge */
  x: number;
  y: number;
  /** Outward unit normal pointing outside the CW contour */
  nx: number;
  ny: number;
  /** Edge tangent angle in degrees (0..360, CW in Y-down) */
  tangentDeg: number;
  /** Outward normal angle in degrees (0..360, CW in Y-down) */
  normalDeg: number;
  /** Unsigned distance from query point to the edge */
  dist: number;
}

/**
 * Find the closest edge segment of a closed CW contour to (px, py) along with its exact
 * outward unit normal and tangent/normal angles (for aligning ports/components to slanted edges).
 */
export function nearestContourEdge(px: number, py: number, contour: readonly [number, number][]): ContourEdgeHit | null {
  if (contour.length < 3) return null;
  const cw = signedArea(contour) >= 0;
  let best: ContourEdgeHit | null = null;
  for (let i = 0; i < contour.length; i++) {
    const [ax, ay] = contour[i];
    const [bx, by] = contour[(i + 1) % contour.length];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (len * len)));
    const qx = ax + t * dx;
    const qy = ay + t * dy;
    const dist = Math.hypot(px - qx, py - qy);
    if (!best || dist < best.dist) {
      // In Y-down coordinates, CW edge tangent (dx, dy) has outward normal (dy, -dx)
      const sign = cw ? 1 : -1;
      const nx = (sign * dy) / len;
      const ny = (-sign * dx) / len;
      const tangentDeg = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
      const normalDeg = ((Math.atan2(ny, nx) * 180) / Math.PI + 360) % 360;
      best = { x: round2(qx), y: round2(qy), nx, ny, tangentDeg: round2(tangentDeg), normalDeg: round2(normalDeg), dist };
    }
  }
  return best;
}

/**
 * Find the point on the outer contour furthest along a cardinal direction (for back-plate pry notch).
 */
export function contourEdgeByDir(
  contour: readonly [number, number][],
  dir: 'bottom' | 'top' | 'left' | 'right',
): { x: number; y: number; nx: number; ny: number } | null {
  if (contour.length < 3) return null;
  const dx = dir === 'right' ? 1 : dir === 'left' ? -1 : 0;
  const dy = dir === 'bottom' ? 1 : dir === 'top' ? -1 : 0;
  const samples = [...contour, ...samplePerimeter(contour, 96)];
  let best = samples[0];
  let bestScore = -Infinity;
  for (const pt of samples) {
    // Reward projection along dir while preferring centrality on the perpendicular axis
    const along = pt[0] * dx + pt[1] * dy;
    const perp = Math.abs(pt[0] * dy - pt[1] * dx);
    const score = along - perp * 0.12;
    if (score > bestScore) {
      bestScore = score;
      best = pt;
    }
  }
  const hit = nearestContourEdge(best[0], best[1], contour);
  return hit ? { x: hit.x, y: hit.y, nx: hit.nx, ny: hit.ny } : { x: round2(best[0]), y: round2(best[1]), nx: dx, ny: dy };
}

/**
 * Compute an inset lanyard/keychain eyelet point at a chosen corner of an arbitrary freeform contour,
 * plus the outward normal toward the closest contour edge (for the internal cord slot).
 */
export function contourLanyardPoint(
  contour: [number, number][],
  pos: 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right' | 'top_center',
  insetMm: number,
): { x: number; y: number; nx: number; ny: number } | null {
  if (contour.length < 3) return null;
  let insetPoly: [number, number][] = [];
  try {
    const subs = host.offset({ subs: [polygon(contour)], delta: -Math.max(2.5, insetMm), join: 'round' });
    let bestA = 0;
    for (const sp of subs) {
      const pts: [number, number][] = sp.nodes.map((n) => [n.x, n.y]);
      const a = Math.abs(signedArea(pts));
      if (a > bestA) {
        bestA = a;
        insetPoly = pts;
      }
    }
  } catch {
    insetPoly = [];
  }
  if (insetPoly.length < 3) {
    const b = polyBounds(contour);
    const s = Math.max(0.4, 1 - (2 * insetMm) / Math.max(10, Math.min(b.w, b.h)));
    insetPoly = contour.map(([x, y]) => [x * s, y * s]);
  }
  const dirMap: Record<typeof pos, [number, number]> = {
    top_left: [-0.707, -0.707],
    top_right: [0.707, -0.707],
    bottom_left: [-0.707, 0.707],
    bottom_right: [0.707, 0.707],
    top_center: [0, -1],
  };
  const [tx, ty] = dirMap[pos];
  const candidates = [...insetPoly, ...samplePerimeter(insetPoly, 48)];
  let best = candidates[0];
  let bestScore = -Infinity;
  for (const c of candidates) {
    const proj = c[0] * tx + c[1] * ty - (pos === 'top_center' ? Math.abs(c[0]) * 0.4 : 0);
    if (proj > bestScore) {
      bestScore = proj;
      best = c;
    }
  }
  const hit = nearestContourEdge(best[0], best[1], contour);
  return {
    x: round2(best[0]),
    y: round2(best[1]),
    nx: hit ? hit.nx : tx,
    ny: hit ? hit.ny : ty,
  };
}

export interface BridgeObstacle {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Cast a ray from (ox, oy) in unit direction (dx, dy) against a closed contour polygon
 * and return the closest positive intersection point and distance.
 */
export function rayContourHit(
  contour: [number, number][],
  ox: number,
  oy: number,
  dx: number,
  dy: number,
): { x: number; y: number; dist: number } | null {
  const n = contour.length;
  if (n < 3) return null;
  let bestT = Infinity;
  let hitX = 0;
  let hitY = 0;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = contour[i];
    const [bx, by] = contour[(i + 1) % n];
    const ex = bx - ax;
    const ey = by - ay;
    const denom = dx * ey - dy * ex;
    if (Math.abs(denom) < 1e-9) continue;
    const rx = ax - ox;
    const ry = ay - oy;
    const t = (rx * ey - ry * ex) / denom;
    const u = (rx * dy - ry * dx) / denom;
    if (t > 0.05 && u >= -1e-6 && u <= 1 + 1e-6 && t < bestT) {
      bestT = t;
      hitX = ox + t * dx;
      hitY = oy + t * dy;
    }
  }
  return bestT < Infinity ? { x: round2(hitX), y: round2(hitY), dist: round2(bestT) } : null;
}

/** Liang-Barsky test: does segment A->B intersect the axis-aligned box? */
export function segmentHitsBox(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  box: BridgeObstacle,
): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, ax - box.minX) &&
    clip(dx, box.maxX - ax) &&
    clip(-dy, ay - box.minY) &&
    clip(dy, box.maxY - ay) &&
    t0 <= t1
  );
}

/**
 * Pick the shortest bridge from anchor (px, py) to the outer contour that avoids active obstacle
 * cavities on the same layer. Falls back to the shortest overall ray if every direction crosses an obstacle.
 */
export function chooseBridgeTarget(
  contour: [number, number][],
  px: number,
  py: number,
  obstacles: BridgeObstacle[],
  preferredAngles: number[] = [],
  pad = 0.5,
): { hx: number; hy: number; dist: number; angle: number; clear: boolean } | null {
  if (contour.length < 3) return null;
  const angles: number[] = [];
  const near = nearestContourEdge(px, py, contour);
  if (near) {
    const d = Math.hypot(near.x - px, near.y - py);
    if (d > 0.05) angles.push(Math.atan2(near.y - py, near.x - px));
  }
  for (const a of preferredAngles) angles.push(a);
  for (let i = 0; i < 16; i++) angles.push((i * Math.PI) / 8);

  let bestClear: { hx: number; hy: number; dist: number; angle: number; clear: boolean } | null = null;
  let bestAny: { hx: number; hy: number; dist: number; angle: number; clear: boolean } | null = null;

  for (const a of angles) {
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const hit = rayContourHit(contour, px, py, dx, dy);
    if (!hit) continue;
    // Start obstacle check slightly past anchor so touching our own boundary doesn't false-trigger
    const sx = px + dx * Math.min(pad, hit.dist * 0.25);
    const sy = py + dy * Math.min(pad, hit.dist * 0.25);
    const blocked = obstacles.some((ob) => segmentHitsBox(sx, sy, hit.x, hit.y, ob));
    const cand = { hx: hit.x, hy: hit.y, dist: hit.dist, angle: a, clear: !blocked };
    if (!blocked && (!bestClear || cand.dist < bestClear.dist)) bestClear = cand;
    if (!bestAny || cand.dist < bestAny.dist) bestAny = cand;
  }
  return bestClear ?? bestAny;
}

