import type { Node, Pt } from '../../../sdk/ts';
import type { ConcreteTabShape, InternalEdge, TabNode, TabShapeParam, V } from './types';

export const pt = ([x, y]: V): Pt => ({ x, y });

export const MIXED_SHAPES: ConcreteTabShape[] = ['classic', 'round', 'pear', 'bell'];

export function pickTabShape(param: TabShapeParam, rnd: () => number): ConcreteTabShape {
  if (param === 'mixed') {
    return MIXED_SHAPES[Math.floor(rnd() * MIXED_SHAPES.length) % MIXED_SHAPES.length];
  }
  return param;
}

/**
 * Compute safe, collision-free tab dimensions (c, w, h, skew) for an edge of length L.
 * Enforces the Voronoi-wedge invariant so two inward tabs at a corner of angle `cornerAngle`
 * can never intersect each other.
 */
export function resolveTabParams(e: InternalEdge): { c: number; w: number; h: number; skew: number } {
  const L = e.length;
  const margin = Math.max(0.12, e.endMargin) * L;
  // Cap width so the tab comfortably fits with margin on both ends
  const maxW = Math.min(0.54 * L, Math.max(0.1 * L, L - 2 * margin));
  const w = Math.max(0.12 * L, Math.min(e.baseTabW * e.wScale, maxW));
  // Clamp center position so the tab stays strictly inside [margin + w/2, L - margin - w/2]
  const minC = Math.min(L * 0.5, margin + w * 0.5);
  const maxC = Math.max(L * 0.5, L - margin - w * 0.5);
  const c = Math.max(minC, Math.min(maxC, e.pos * L));
  // Voronoi-wedge height cap: distance to the nearest endpoint minus half tab width, times tan(cornerAngle/2)
  const distToCorner = Math.max(0.05 * L, Math.min(c, L - c) - w * 0.45);
  const wedgeMaxH = distToCorner * Math.tan(Math.max(0.25, Math.min(Math.PI * 0.85, e.cornerAngle)) * 0.5) * 0.86;
  const rawH = e.baseTabW * 0.8 * e.hScale;
  const h = Math.max(0.08 * L, Math.min(rawH, 0.44 * L, wedgeMaxH));
  // Clamp skew so head stays within the margin
  const maxSkew = Math.min(0.15, Math.max(0, (Math.min(c, L - c) - w * 0.55) / Math.max(w, 1e-6)));
  const skew = Math.max(-maxSkew, Math.min(maxSkew, e.skew));
  return { c, w, h, skew };
}

/**
 * Tab outline from u = c - w/2 … c + w/2 on an edge, height h, as nodes in edge coordinates (v > 0 = tab side).
 * When skew === 0 and shape is classic/round/square, geometry matches the original v1 jigsaw generator exactly.
 */
export function tabNodes(shape: ConcreteTabShape, c: number, w: number, h: number, skew = 0): TabNode[] {
  const sk = w * skew;
  if (shape === 'square') {
    const n = w * 0.3;
    const s = w * 0.5;
    return [
      { p: [c - n, 0] },
      { p: [c - n, h * 0.35] },
      { p: [c - s + sk, h * 0.35] },
      { p: [c - s + sk, h] },
      { p: [c + s + sk, h] },
      { p: [c + s + sk, h * 0.35] },
      { p: [c + n, h * 0.35] },
      { p: [c + n, 0] },
    ];
  }
  if (shape === 'round') {
    const r = Math.min(w * 0.45, h * 0.5);
    const n = r * 0.55;
    const cy = h - r;
    const k = r * 0.5523;
    const rsk = r * skew * 0.8;
    return [
      { p: [c - n, 0], cout: [c - n + rsk * 0.2, cy * 0.5] },
      { p: [c - r + rsk, cy], cin: [c - r + rsk, cy - k], cout: [c - r + rsk, cy + k] },
      { p: [c + rsk, cy + r], cin: [c - k + rsk, cy + r], cout: [c + k + rsk, cy + r] },
      { p: [c + r + rsk, cy], cin: [c + r + rsk, cy + k], cout: [c + r + rsk, cy - k] },
      { p: [c + n, 0], cin: [c + n + rsk * 0.2, cy * 0.5] },
    ];
  }
  if (shape === 'pear') {
    return [
      { p: [c - w * 0.22, 0], cout: [c - w * 0.12 + sk * 0.3, h * 0.24] },
      { p: [c - w * 0.52 + sk, h * 0.5], cin: [c - w * 0.56 + sk * 0.75, h * 0.24], cout: [c - w * 0.46 + sk, h * 0.82] },
      { p: [c + sk, h], cin: [c - w * 0.2 + sk, h], cout: [c + w * 0.2 + sk, h] },
      { p: [c + w * 0.52 + sk, h * 0.5], cin: [c + w * 0.46 + sk, h * 0.82], cout: [c + w * 0.56 + sk * 0.75, h * 0.24] },
      { p: [c + w * 0.22, 0], cin: [c + w * 0.12 + sk * 0.3, h * 0.24] },
    ];
  }
  if (shape === 'bell') {
    return [
      { p: [c - w * 0.28, 0], cout: [c - w * 0.18 + sk * 0.2, h * 0.32] },
      { p: [c - w * 0.5 + sk, h * 0.68], cin: [c - w * 0.54 + sk * 0.7, h * 0.42], cout: [c - w * 0.46 + sk, h * 0.98] },
      { p: [c + sk, h], cin: [c - w * 0.36 + sk, h], cout: [c + w * 0.36 + sk, h] },
      { p: [c + w * 0.5 + sk, h * 0.68], cin: [c + w * 0.46 + sk, h * 0.98], cout: [c + w * 0.54 + sk * 0.7, h * 0.42] },
      { p: [c + w * 0.28, 0], cin: [c + w * 0.18 + sk * 0.2, h * 0.32] },
    ];
  }
  // classic: narrow neck, wide head
  return [
    { p: [c - w * 0.25, 0], cout: [c - w * 0.15 + sk * 0.3, h * 0.3] },
    { p: [c - w * 0.5 + sk, h * 0.6], cin: [c - w * 0.6 + sk * 0.8, h * 0.3], cout: [c - w * 0.4 + sk, h * 0.95] },
    { p: [c + sk, h], cin: [c - w * 0.3 + sk, h], cout: [c + w * 0.3 + sk, h] },
    { p: [c + w * 0.5 + sk, h * 0.6], cin: [c + w * 0.4 + sk, h * 0.95], cout: [c + w * 0.6 + sk * 0.8, h * 0.3] },
    { p: [c + w * 0.25, 0], cin: [c + w * 0.15 + sk * 0.3, h * 0.3] },
  ];
}

/**
 * Render an InternalEdge into a sequence of Bézier nodes from e.a to e.b (inclusive of BOTH endpoints).
 */
export function buildEdgeNodes(e: InternalEdge): Node[] {
  if (e.buildNodes) return e.buildNodes(e);
  if (!e.hasTab || e.length < 1e-6) {
    return [pt(e.a), pt(e.b)];
  }
  const ex = e.b[0] - e.a[0];
  const ey = e.b[1] - e.a[1];
  const L = Math.hypot(ex, ey);
  if (L < 1e-6) return [pt(e.a), pt(e.b)];
  const ux = ex / L;
  const uy = ey / L;
  const { c, w, h, skew } = resolveTabParams(e);
  const side = e.side;
  const map = ([u, v]: V): V => [e.a[0] + ux * u - uy * v * side, e.a[1] + uy * u + ux * v * side];
  const nodes: Node[] = [pt(e.a)];
  for (const n of tabNodes(e.tabShape, c, w, h, skew)) {
    const node: Node = pt(map(n.p));
    if (n.cin) node.cin = pt(map(n.cin));
    if (n.cout) node.cout = pt(map(n.cout));
    nodes.push(node);
  }
  nodes.push(pt(e.b));
  return nodes;
}

/**
 * Render an InternalEdge using legacy v1 formulas (exact backwards compatibility for v1 rect projects).
 */
export function buildLegacyEdgeNodes(a: V, b: V, shape: ConcreteTabShape, side: 1 | -1, c: number, w: number, h: number): Node[] {
  const ex = b[0] - a[0];
  const ey = b[1] - a[1];
  const L = Math.hypot(ex, ey);
  const ux = ex / L;
  const uy = ey / L;
  const map = ([u, v]: V): V => [a[0] + ux * u - uy * v * side, a[1] + uy * u + ux * v * side];
  const nodes: Node[] = [pt(a)];
  for (const n of tabNodes(shape, c, w, h, 0)) {
    const node: Node = pt(map(n.p));
    if (n.cin) node.cin = pt(map(n.cin));
    if (n.cout) node.cout = pt(map(n.cout));
    nodes.push(node);
  }
  nodes.push(pt(b));
  return nodes;
}

/**
 * Sample an exact cubic Bézier arc along an ellipse (rx * cos(t), ry * sin(t)) from t0 to t1.
 * Splits angles larger than 60° so error is < 0.001 mm.
 */
export function ellipseArcNodes(rx: number, ry: number, t0: number, t1: number): Node[] {
  const span = t1 - t0;
  if (Math.abs(span) < 1e-7) {
    return [{ x: rx * Math.cos(t0), y: ry * Math.sin(t0) }];
  }
  const segs = Math.max(1, Math.ceil(Math.abs(span) / (Math.PI / 3)));
  const dt = span / segs;
  const alpha = (4 / 3) * Math.tan(dt / 4);
  const nodes: Node[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = t0 + i * dt;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    const x = rx * ct;
    const y = ry * st;
    // Derivative d/dt = (-rx * sin(t), ry * cos(t))
    const dx = -rx * st * alpha;
    const dy = ry * ct * alpha;
    const node: Node = { x, y };
    if (i > 0) node.cin = { x: x - dx, y: y - dy };
    if (i < segs) node.cout = { x: x + dx, y: y + dy };
    nodes.push(node);
  }
  return nodes;
}

/**
 * Build a curved elliptical-arc edge from angle t0 to t1 (t1 > t0) with a true Euclidean tab
 * seamlessly joined to the arc on both sides.
 */
export function buildEllipticalArcEdge(rx: number, ry: number, t0: number, t1: number, e: InternalEdge): Node[] {
  if (!e.hasTab) return ellipseArcNodes(rx, ry, t0, t1);
  // Build arc-length lookup table along [t0, t1]
  const N = 32;
  const ts = new Float64Array(N + 1);
  const ss = new Float64Array(N + 1);
  let prevX = rx * Math.cos(t0);
  let prevY = ry * Math.sin(t0);
  ts[0] = t0;
  ss[0] = 0;
  for (let i = 1; i <= N; i++) {
    const t = t0 + ((t1 - t0) * i) / N;
    const x = rx * Math.cos(t);
    const y = ry * Math.sin(t);
    ts[i] = t;
    ss[i] = ss[i - 1] + Math.hypot(x - prevX, y - prevY);
    prevX = x;
    prevY = y;
  }
  const totalL = ss[N];
  if (totalL < 1e-6) return ellipseArcNodes(rx, ry, t0, t1);

  const angleAtS = (s: number): number => {
    const clamped = Math.max(0, Math.min(totalL, s));
    let lo = 0;
    let hi = N;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (ss[mid] <= clamped) lo = mid;
      else hi = mid;
    }
    const ds = ss[hi] - ss[lo];
    const frac = ds > 1e-9 ? (clamped - ss[lo]) / ds : 0;
    return ts[lo] + frac * (ts[hi] - ts[lo]);
  };

  // Evaluate point and outward normal at arc length u
  const evalUV = (u: number, v: number): V => {
    const t = angleAtS(u);
    const ct = Math.cos(t);
    const st = Math.sin(t);
    const px = rx * ct;
    const py = ry * st;
    // Tangent along increasing t: (-rx*st, ry*ct)
    const tx = -rx * st;
    const ty = ry * ct;
    const tl = Math.hypot(tx, ty) || 1;
    // Outward normal for CCW ellipse (t increasing in y-down coords): (ty/tl, -tx/tl) = (ry*ct/tl, rx*st/tl)
    const nx = ty / tl;
    const ny = -tx / tl;
    return [px + nx * v, py + ny * v];
  };

  const { c, w, h, skew } = resolveTabParams(e);
  const rawTab = tabNodes(e.tabShape, c, w, h, skew);
  const uStart = rawTab[0].p[0];
  const uEnd = rawTab[rawTab.length - 1].p[0];
  const tStart = angleAtS(uStart);
  const tEnd = angleAtS(uEnd);

  // Use local tangent/normal frame at tab center for crisp undistorted tab geometry, anchored exactly at (tStart, tEnd)
  const tc = angleAtS(c);
  const tx0 = -rx * Math.sin(tc);
  const ty0 = ry * Math.cos(tc);
  const tl0 = Math.hypot(tx0, ty0) || 1;
  const ux = tx0 / tl0;
  const uy = ty0 / tl0;
  // Outward normal (rx*cos, ry*sin direction)
  const nx0 = uy;
  const ny0 = -ux;
  const cx0 = rx * Math.cos(tc);
  const cy0 = ry * Math.sin(tc);
  const side = e.side;

  // Map tab interior points smoothly: curvilinear along u for small v, blending cleanly to true Euclidean frame for head
  const mapTab = ([u, v]: V): V => {
    const du = u - c;
    // Curvilinear base on ellipse at u (exact for v = 0), plus Euclidean head offset along local normal
    const [bx, by] = evalUV(u, 0);
    // Blend base normal with center normal so the head doesn't pinch on small inner rings
    const t = angleAtS(u);
    const etx = -rx * Math.sin(t);
    const ety = ry * Math.cos(t);
    const etl = Math.hypot(etx, ety) || 1;
    const enx = ety / etl;
    const eny = -etx / etl;
    const blend = Math.min(1, Math.abs(v) / Math.max(h * 0.4, 1e-6));
    // At v = 0, point is exact (bx, by). At v > 0, point moves cleanly along blended normal
    const px = bx * (1 - blend) + (cx0 + ux * du) * blend;
    const py = by * (1 - blend) + (cy0 + uy * du) * blend;
    const mx = enx * (1 - blend) + nx0 * blend;
    const my = eny * (1 - blend) + ny0 * blend;
    const ml = Math.hypot(mx, my) || 1;
    return [px + (mx / ml) * v * side, py + (my / ml) * v * side];
  };

  const arc1 = ellipseArcNodes(rx, ry, t0, tStart);
  const arc2 = ellipseArcNodes(rx, ry, tEnd, t1);

  const nodes: Node[] = arc1.slice(0, -1);
  // First tab node merges cin from arc1's last node
  const firstTab = rawTab[0];
  const nFirst: Node = pt(mapTab(firstTab.p));
  if (arc1[arc1.length - 1].cin) nFirst.cin = arc1[arc1.length - 1].cin;
  if (firstTab.cout) nFirst.cout = pt(mapTab(firstTab.cout));
  nodes.push(nFirst);

  for (let i = 1; i < rawTab.length - 1; i++) {
    const tn = rawTab[i];
    const node: Node = pt(mapTab(tn.p));
    if (tn.cin) node.cin = pt(mapTab(tn.cin));
    if (tn.cout) node.cout = pt(mapTab(tn.cout));
    nodes.push(node);
  }

  // Last tab node merges cout from arc2's first node
  const lastTab = rawTab[rawTab.length - 1];
  const nLast: Node = pt(mapTab(lastTab.p));
  if (lastTab.cin) nLast.cin = pt(mapTab(lastTab.cin));
  if (arc2[0].cout) nLast.cout = arc2[0].cout;
  nodes.push(nLast);

  for (let i = 1; i < arc2.length; i++) nodes.push(arc2[i]);
  return nodes;
}
