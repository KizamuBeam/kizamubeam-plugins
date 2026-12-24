// Outlines from corner points: straight edges with rounded corners and circular arcs between two points (given by
// their sagitta), dashed lines for perforated folds, and a heart. Coordinates mm, y down.
import type { Node, SubPath } from '../../../sdk/ts';

/** A corner point: r rounds the corner (between two straight edges), sag makes the edge to the next point an arc */
export interface V {
  x: number;
  y: number;
  /** Corner radius (mm) */
  r?: number;
  /**
   * Sagitta of a circular arc to the next point (mm): positive bulges to the left of the direction of travel, which
   * on the screen (y down) is outwards for an outline that runs clockwise; negative bulges the other way
   */
  sag?: number;
}

type Pt = { x: number; y: number };

/** Bézier nodes of a circular arc from a to b with sagitta sag (see V.sag), a and b included */
export function arcNodes(a: Pt, b: Pt, sag: number): Node[] {
  const dx = b.x - a.x, dy = b.y - a.y;
  const c = Math.hypot(dx, dy);
  if (c < 1e-9 || Math.abs(sag) < 1e-9) return [{ x: a.x, y: a.y }, { x: b.x, y: b.y }];
  // Normal to the left of the direction of travel on the screen (y down): (dy, -dx)
  const nx = dy / c, ny = -dx / c;
  const s = Math.abs(sag), sign = Math.sign(sag);
  const R = (c * c) / 4 / (2 * s) + s / 2;
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const cx = mx + nx * sign * (s - R), cy = my + ny * sign * (s - R);
  const a0 = Math.atan2(a.y - cy, a.x - cx);
  const sweep = 4 * Math.atan((2 * s) / c);
  // Turn towards the bulge: try both directions, keep the one whose middle lies on the bulge
  const bx = mx + nx * sag, by = my + ny * sag;
  const mid = (d: number) => Math.hypot(cx + R * Math.cos(a0 + d / 2) - bx, cy + R * Math.sin(a0 + d / 2) - by);
  const total = mid(sweep) < mid(-sweep) ? sweep : -sweep;
  const n = Math.max(1, Math.ceil(Math.abs(total) / (Math.PI / 2) - 1e-9));
  const step = total / n;
  const k = (4 / 3) * Math.tan(step / 4);
  const out: Node[] = [];
  for (let i = 0; i <= n; i++) {
    const t = a0 + i * step;
    const x = i === 0 ? a.x : i === n ? b.x : cx + R * Math.cos(t);
    const y = i === 0 ? a.y : i === n ? b.y : cy + R * Math.sin(t);
    const tx = -R * Math.sin(t) * k, ty = R * Math.cos(t) * k;
    const node: Node = { x, y };
    if (i > 0) node.cin = { x: x - tx, y: y - ty };
    if (i < n) node.cout = { x: x + tx, y: y + ty };
    out.push(node);
  }
  return out;
}

/** A path through the points; corners rounded by their r, edges with sag drawn as arcs */
export function path(vs: V[], closed: boolean): SubPath {
  const n = vs.length;
  const nodes: Node[] = [];
  const push = (list: Node[]) => {
    for (const q of list) {
      const last = nodes[nodes.length - 1];
      if (last && Math.abs(last.x - q.x) < 1e-9 && Math.abs(last.y - q.y) < 1e-9) {
        if (q.cout) last.cout = q.cout;
        continue;
      }
      nodes.push({ ...q });
    }
  };
  // Where each corner starts and ends after rounding (on its two edges)
  const ends = vs.map((v, i) => {
    const prev = vs[(i - 1 + n) % n], next = vs[(i + 1) % n];
    const inner = closed || (i > 0 && i < n - 1);
    if (!v.r || !inner || prev.sag || v.sag) return null;
    const l1 = Math.hypot(prev.x - v.x, prev.y - v.y), l2 = Math.hypot(next.x - v.x, next.y - v.y);
    const ux = (prev.x - v.x) / l1, uy = (prev.y - v.y) / l1, wx = (next.x - v.x) / l2, wy = (next.y - v.y) / l2;
    const turn = Math.acos(Math.max(-1, Math.min(1, ux * wx + uy * wy)));
    if (turn < 1e-3 || Math.PI - turn < 1e-3) return null;
    const d = Math.min(v.r / Math.tan(turn / 2), l1 / 2, l2 / 2);
    const r = d * Math.tan(turn / 2);
    const k = (4 / 3) * Math.tan((Math.PI - turn) / 4) * r;
    const A = { x: v.x + ux * d, y: v.y + uy * d }, B = { x: v.x + wx * d, y: v.y + wy * d };
    return [
      { x: A.x, y: A.y, cout: { x: A.x - ux * k, y: A.y - uy * k } },
      { x: B.x, y: B.y, cin: { x: B.x - wx * k, y: B.y - wy * k } },
    ] as Node[];
  });
  for (let i = 0; i < n; i++) {
    const v = vs[i];
    push(ends[i] ?? [{ x: v.x, y: v.y }]);
    if (!closed && i === n - 1) break;
    if (v.sag) push(arcNodes(v, vs[(i + 1) % n], v.sag));
  }
  if (closed && nodes.length > 1) {
    const a = nodes[0], b = nodes[nodes.length - 1];
    if (Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9) {
      if (b.cin) a.cin = b.cin;
      nodes.pop();
    }
  }
  return { closed, nodes };
}

/** Points along a sub-path, curves sampled every ~0.25 mm */
export function sample(s: SubPath): Pt[] {
  const out: Pt[] = [];
  const n = s.nodes.length;
  for (let i = 0; i < n; i++) {
    const a = s.nodes[i];
    out.push({ x: a.x, y: a.y });
    if (i === n - 1 && !s.closed) break;
    const b = s.nodes[(i + 1) % n];
    if (!a.cout && !b.cin) continue;
    const c1 = a.cout ?? a, c2 = b.cin ?? b;
    const len = Math.hypot(c1.x - a.x, c1.y - a.y) + Math.hypot(c2.x - c1.x, c2.y - c1.y) + Math.hypot(b.x - c2.x, b.y - c2.y);
    const steps = Math.max(4, Math.min(200, Math.ceil(len / 0.25)));
    for (let k = 1; k < steps; k++) {
      const t = k / steps, u = 1 - t;
      out.push({
        x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
        y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
      });
    }
  }
  if (s.closed && out.length) out.push({ ...out[0] });
  return out;
}

/** Length of a sub-path */
export function length(s: SubPath): number {
  const p = sample(s);
  let l = 0;
  for (let i = 1; i < p.length; i++) l += Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y);
  return l;
}

/**
 * A fold line as a perforation: cuts `dash` long with `gap` uncut between them, centred on the line so both ends
 * keep a bridge of at least half a gap
 */
export function dashed(s: SubPath, dash: number, gap: number): SubPath[] {
  const p = sample(s);
  const cum = [0];
  for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y));
  const L = cum[cum.length - 1];
  const pitch = dash + gap;
  const count = Math.floor((L - gap) / pitch + 1e-9);
  if (count < 1) return [];
  const start = (L - (count * pitch - gap)) / 2;
  const at = (d: number): Pt => {
    let i = 1;
    while (i < cum.length - 1 && cum[i] < d) i++;
    const t = (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
    return { x: p[i - 1].x + (p[i].x - p[i - 1].x) * t, y: p[i - 1].y + (p[i].y - p[i - 1].y) * t };
  };
  const out: SubPath[] = [];
  for (let k = 0; k < count; k++) {
    const d0 = start + k * pitch, d1 = d0 + dash;
    const pts: Pt[] = [at(d0)];
    for (let i = 0; i < cum.length; i++) if (cum[i] > d0 && cum[i] < d1) pts.push(p[i]);
    pts.push(at(d1));
    // Keep only the corners of straight runs
    const nodes = pts.filter((q, i) => {
      if (i === 0 || i === pts.length - 1) return true;
      const a = pts[i - 1], b = pts[i + 1];
      return Math.abs((q.x - a.x) * (b.y - a.y) - (q.y - a.y) * (b.x - a.x)) > 1e-6;
    });
    out.push({ closed: false, nodes: nodes.map((q) => ({ x: q.x, y: q.y })) });
  }
  return out;
}

/** A heart `size` wide around (cx, cy), point down */
export function heart(cx: number, cy: number, size: number): SubPath {
  const s = size / 2;
  const P = (x: number, y: number) => ({ x: cx + x * s, y: cy + y * s });
  const N = (p: Pt, cin: Pt | null, cout: Pt | null): Node => ({ ...p, ...(cin ? { cin } : {}), ...(cout ? { cout } : {}) });
  return {
    closed: true,
    nodes: [
      N(P(0, -0.45), P(-0.1, -0.85), P(0.1, -0.85)),
      N(P(1, -0.35), P(0.95, -0.9), P(1.05, 0.15)),
      N(P(0, 0.95), P(0.45, 0.45), P(-0.45, 0.45)),
      N(P(-1, -0.35), P(-1.05, 0.15), P(-0.95, -0.9)),
    ],
  };
}
