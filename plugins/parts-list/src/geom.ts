// Measuring sub-paths: Bézier segments are flattened into short lines (enough for areas and lengths to about
// 0.01 %), areas by the shoelace formula with holes by the even-odd rule. Coordinates are mm, y down.
import type { Pt, SubPath } from '../../../sdk/ts';

const STEPS = 32;

/** The sub-path as points along it; curves sampled in STEPS pieces. A closed path does not repeat its first point. */
export function flatten(s: SubPath): Pt[] {
  const out: Pt[] = [];
  const n = s.nodes.length;
  const segs = s.closed ? n : n - 1;
  if (n) out.push({ x: s.nodes[0].x, y: s.nodes[0].y });
  for (let i = 0; i < segs; i++) {
    const a = s.nodes[i], b = s.nodes[(i + 1) % n];
    if (a.cout || b.cin) {
      const c1 = a.cout ?? a, c2 = b.cin ?? b;
      for (let k = 1; k < STEPS; k++) {
        const t = k / STEPS, u = 1 - t;
        out.push({
          x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
          y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
        });
      }
    }
    if (i < n - 1) out.push({ x: b.x, y: b.y });
  }
  return out;
}

/** Unsigned area of a polygon (shoelace) */
export function polyArea(p: Pt[]): number {
  let s = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) s += p[j].x * p[i].y - p[i].x * p[j].y;
  return Math.abs(s / 2);
}

/** Length along the points; closed adds the closing segment */
export function polyLength(p: Pt[], closed: boolean): number {
  let s = 0;
  for (let i = 1; i < p.length; i++) s += Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y);
  if (closed && p.length > 1) s += Math.hypot(p[0].x - p[p.length - 1].x, p[0].y - p[p.length - 1].y);
  return s;
}

function inside(p: Pt[], q: Pt): boolean {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const a = p[j], b = p[i];
    if (a.y > q.y !== b.y > q.y && q.x < a.x + ((q.y - a.y) * (b.x - a.x)) / (b.y - a.y)) c = !c;
  }
  return c;
}

const isClosed = (s: SubPath) => s.closed && s.nodes.length >= 3;

/**
 * Area enclosed by the closed sub-paths (mm²), read by the even-odd rule: an outline inside an odd number of others
 * is a hole and subtracts, inside an even number it adds (an island in a hole). Containment is tested with the
 * first point of each outline, which is enough for outlines that do not cross.
 */
export function outlineArea(subs: SubPath[]): number {
  const polys = subs.filter(isClosed).map(flatten);
  let total = 0;
  polys.forEach((poly, i) => {
    const depth = polys.filter((q, j) => j !== i && inside(q, poly[0])).length;
    total += (depth % 2 ? -1 : 1) * polyArea(poly);
  });
  return Math.max(0, total);
}

/** Total length of all sub-paths (mm) */
export const pathLength = (subs: SubPath[]): number => subs.reduce((s, sub) => s + polyLength(flatten(sub), sub.closed), 0);

/** closed: every sub-path closed; open: none closed; mixed: both */
export function closedState(subs: SubPath[]): 'closed' | 'open' | 'mixed' {
  const c = subs.filter((s) => s.closed).length;
  return c === subs.length ? 'closed' : c === 0 ? 'open' : 'mixed';
}
