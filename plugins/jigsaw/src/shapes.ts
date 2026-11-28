import { circle, K, polygon, rect, roundedRect, type Node, type SubPath } from '../../../sdk/ts';
import type { BoardShape, P, V } from './types';

/** Build a closed convex polygon with circular corner fillets of radius r (0 = sharp) */
export function roundedPolygon(pts: V[], r: number): SubPath {
  if (r <= 1e-6 || pts.length < 3) return polygon(pts);
  const n = pts.length;
  const nodes: Node[] = [];
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const dx1 = prev[0] - curr[0];
    const dy1 = prev[1] - curr[1];
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const l1 = Math.hypot(dx1, dy1);
    const l2 = Math.hypot(dx2, dy2);
    if (l1 < 1e-6 || l2 < 1e-6) {
      nodes.push({ x: curr[0], y: curr[1] });
      continue;
    }
    const u1x = dx1 / l1;
    const u1y = dy1 / l1;
    const u2x = dx2 / l2;
    const u2y = dy2 / l2;
    const dot = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y));
    const alpha = Math.acos(dot); // interior angle
    const tanHalf = Math.tan(alpha / 2);
    if (tanHalf < 1e-4) {
      nodes.push({ x: curr[0], y: curr[1] });
      continue;
    }
    const maxD = Math.min(l1, l2) * 0.48;
    const d = Math.min(r / tanHalf, maxD);
    const reff = d * tanHalf;
    const sweep = Math.PI - alpha;
    const k = (4 / 3) * Math.tan(sweep / 4) * reff;
    const t1x = curr[0] + u1x * d;
    const t1y = curr[1] + u1y * d;
    const t2x = curr[0] + u2x * d;
    const t2y = curr[1] + u2y * d;
    nodes.push({
      x: t1x,
      y: t1y,
      cout: { x: t1x - u1x * k, y: t1y - u1y * k },
    });
    nodes.push({
      x: t2x,
      y: t2y,
      cin: { x: t2x - u2x * k, y: t2y - u2y * k },
    });
  }
  return { closed: true, nodes };
}

/** Vertices of a flat-top regular hexagon centered at (0, 0) with given apothem (half flat-to-flat height) */
export function flatHexVertices(apothem: number): V[] {
  const R = (2 * apothem) / Math.sqrt(3);
  const pts: V[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    pts.push([R * Math.cos(a), R * Math.sin(a)]);
  }
  return pts;
}

/** Vertices of a flat-top/flat-sides regular octagon centered at (0, 0) with given apothem (half flat-to-flat width) */
export function regularOctagonVertices(apothem: number): V[] {
  const R = apothem / Math.cos(Math.PI / 8);
  const pts: V[] = [];
  for (let i = 0; i < 8; i++) {
    const a = Math.PI / 8 + (i * Math.PI) / 4;
    pts.push([R * Math.cos(a), R * Math.sin(a)]);
  }
  return pts;
}

/**
 * Vertices of an equilateral triangle with base width W, height H = W * sqrt(3)/2,
 * centered in its bounding box around (0, 0) (centroid at (0, H/6)).
 * Offset outward by delta moves every side outward by delta (concentric around the incenter!).
 */
export function equilateralTriangleVertices(baseW: number, delta = 0): V[] {
  const H = (baseW * Math.sqrt(3)) / 2;
  // Incenter of the base triangle (top at (0, -H/2), base at y = +H/2) is at y = H/2 - r_in = H/6
  const rIn = (baseW * Math.sqrt(3)) / 6;
  const cy = H / 2 - rIn; // = H/6
  const R = 2 * (rIn + delta); // circumradius from incenter
  // Top vertex at -90 deg, bottom-right at +30 deg, bottom-left at +150 deg
  return [
    [0, cy - R],
    [R * Math.cos(Math.PI / 6), cy + R * Math.sin(Math.PI / 6)],
    [-R * Math.cos(Math.PI / 6), cy + R * Math.sin(Math.PI / 6)],
  ];
}

/**
 * Vertices of a 6-pointed hexagram (Star of David) centered at (0, 0) with outer circumradius R
 * (point-to-point width = 2*R when tips lie on horizontal axis, or flat-oriented).
 * Here tips are at angles -90, -30, 30, 90, 150, 210 deg so point-to-point height = 2*R and width = sqrt(3)*R,
 * OR tips at 0, 60, 120, 180, 240, 300 deg so width = 2*R and height = sqrt(3)*R.
 * We orient tips at 0, 60, 120, 180, 240, 300 deg so horizontal width = 2*R = p.width!
 * Outward parallel offset by delta is an exact concentric hexagram of radius R + 2*delta!
 */
export function hexagramVertices(outerR: number, delta = 0): V[] {
  const R = outerR + 2 * delta;
  const r = R / Math.sqrt(3);
  const pts: V[] = [];
  for (let i = 0; i < 12; i++) {
    const a = (i * Math.PI) / 6;
    const rad = i % 2 === 0 ? R : r;
    pts.push([rad * Math.cos(a), rad * Math.sin(a)]);
  }
  return pts;
}

/** Smooth closed cubic Bézier ellipse centered at (0, 0) with radii rx, ry */
export function ellipsePath(rx: number, ry: number): SubPath {
  const kx = rx * K;
  const ky = ry * K;
  const n = (x: number, y: number, ix: number, iy: number, ox: number, oy: number): Node => ({
    x,
    y,
    cin: { x: ix, y: iy },
    cout: { x: ox, y: oy },
  });
  return {
    closed: true,
    nodes: [
      n(rx, 0, rx, -ky, rx, ky),
      n(0, ry, kx, ry, -kx, ry),
      n(-rx, 0, -rx, ky, -rx, -ky),
      n(0, -ry, -kx, -ry, kx, -ry),
    ],
  };
}

/**
 * Exact uniform-width outward parallel offset of an ellipse (rx, ry) by delta >= 0,
 * returned as a smooth closed cubic Bézier SubPath.
 */
export function offsetEllipsePath(rx: number, ry: number, delta: number): SubPath {
  if (Math.abs(delta) < 1e-6) return ellipsePath(rx, ry);
  if (Math.abs(rx - ry) < 1e-4) return circle(0, 0, rx + delta);
  const N = 32;
  const pts: V[] = [];
  const tangents: V[] = [];
  for (let i = 0; i < N; i++) {
    const t = (2 * Math.PI * i) / N;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    const x = rx * ct;
    const y = ry * st;
    const dx = -rx * st;
    const dy = ry * ct;
    const speed = Math.hypot(dx, dy);
    const nx = dy / speed;
    const ny = -dx / speed;
    pts.push([x + nx * delta, y + ny * delta]);
    // Parallel offset curve has the exact same unit tangent as the base ellipse
    tangents.push([dx / speed, dy / speed]);
  }
  return smoothClosedFromPointsAndTangents(pts, tangents);
}

/** Smooth symmetric cubic Bézier heart of width W (height 0.92*W), centered at (0, 0).
 * Both right-half segments have strictly convex control polygons (90° -> 135° -> 158°),
 * guaranteeing the right and left halves are 100% convex for exact clipping & offsetting. */
export function heartRightSegments(W: number): [V, V, V, V][] {
  return [
    [
      [0, -0.24 * W],
      [0.12 * W, -0.58 * W],
      [0.5 * W, -0.52 * W],
      [0.5 * W, -0.14 * W],
    ],
    [
      [0.5 * W, -0.14 * W],
      [0.5 * W, 0.14 * W],
      [0.3 * W, 0.34 * W],
      [0, 0.46 * W],
    ],
  ];
}

export function heartPath(W: number): SubPath {
  const [s1, s2] = heartRightSegments(W);
  const p0 = s1[0];
  const p1 = s1[3];
  const p2 = s2[3];
  const mirror = ([x, y]: V): { x: number; y: number } => ({ x: -x, y });
  const toPt = ([x, y]: V): { x: number; y: number } => ({ x, y });
  return {
    closed: true,
    nodes: [
      { ...toPt(p0), cin: mirror(s1[1]), cout: toPt(s1[1]) },
      { ...toPt(p1), cin: toPt(s1[2]), cout: toPt(s2[1]) },
      { ...toPt(p2), cin: toPt(s2[2]), cout: mirror(s2[2]) },
      { ...mirror(p1), cin: mirror(s2[1]), cout: mirror(s1[2]) },
    ],
  };
}

function evalCubic(s: [V, V, V, V], t: number): { p: V; d: V } {
  const mt = 1 - t;
  const x = mt * mt * mt * s[0][0] + 3 * mt * mt * t * s[1][0] + 3 * mt * t * t * s[2][0] + t * t * t * s[3][0];
  const y = mt * mt * mt * s[0][1] + 3 * mt * mt * t * s[1][1] + 3 * mt * t * t * s[2][1] + t * t * t * s[3][1];
  const dx = 3 * mt * mt * (s[1][0] - s[0][0]) + 6 * mt * t * (s[2][0] - s[1][0]) + 3 * t * t * (s[3][0] - s[2][0]);
  const dy = 3 * mt * mt * (s[1][1] - s[0][1]) + 6 * mt * t * (s[2][1] - s[1][1]) + 3 * t * t * (s[3][1] - s[2][1]);
  return { p: [x, y], d: [dx, dy] };
}

/** Sample the right half of the heart (including the vertical center axis) as a convex polygon for exact clipping */
export function sampleHeartHalfPoly(W: number, stepsPerSeg = 48): V[] {
  const segs = heartRightSegments(W);
  const pts: V[] = [];
  for (let si = 0; si < segs.length; si++) {
    const start = si === 0 ? 0 : 1;
    for (let i = start; i <= stepsPerSeg; i++) {
      pts.push(evalCubic(segs[si], i / stepsPerSeg).p);
    }
  }
  return pts;
}

/**
 * Exact outward parallel offset of the smooth heart by delta >= 0.
 * Trims the concave top cleft cleanly at x = 0 and rounds the convex bottom tip with a circular arc of radius delta.
 */
export function offsetHeartPath(W: number, delta: number): SubPath {
  if (Math.abs(delta) < 1e-6) return heartPath(W);
  const segs = heartRightSegments(W);
  const steps = 36;
  const raw: { p: V; t: V }[] = [];
  for (let si = 0; si < segs.length; si++) {
    const start = si === 0 ? 0 : 1;
    for (let i = start; i <= steps; i++) {
      const { p, d } = evalCubic(segs[si], i / steps);
      const len = Math.hypot(d[0], d[1]) || 1;
      const nx = d[1] / len;
      const ny = -d[0] / len;
      raw.push({
        p: [p[0] + nx * delta, p[1] + ny * delta],
        t: [d[0] / len, d[1] / len],
      });
    }
  }
  // Find the last crossing from x <= 0 to x > 0 near the top cleft
  let crossIdx = -1;
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i].p[0] <= 0 && raw[i + 1].p[0] > 0) crossIdx = i;
  }
  const rightPts: V[] = [];
  if (crossIdx >= 0) {
    const a = raw[crossIdx].p;
    const b = raw[crossIdx + 1].p;
    const f = Math.abs(b[0] - a[0]) > 1e-9 ? (0 - a[0]) / (b[0] - a[0]) : 0.5;
    rightPts.push([0, a[1] + f * (b[1] - a[1])]);
    for (let i = crossIdx + 1; i < raw.length; i++) {
      if (raw[i].p[0] > 1e-4) rightPts.push(raw[i].p);
    }
  } else {
    rightPts.push([0, raw[0].p[1]]);
    for (let i = 1; i < raw.length; i++) rightPts.push(raw[i].p);
  }
  // Add circular arc around bottom tip (0, 0.46*W) from end normal down to +90 deg
  const tip: V = [0, 0.46 * W];
  const last = rightPts[rightPts.length - 1];
  const a0 = Math.atan2(last[1] - tip[1], last[0] - tip[0]);
  const a1 = Math.PI / 2;
  const arcSteps = 6;
  for (let i = 1; i <= arcSteps; i++) {
    const a = a0 + ((a1 - a0) * i) / arcSteps;
    const x = i === arcSteps ? 0 : tip[0] + delta * Math.cos(a);
    const y = tip[1] + delta * Math.sin(a);
    rightPts.push([x, y]);
  }

  // Mirror cleanly to form closed polygon (skip duplicate axis endpoints)
  const full: V[] = [...rightPts];
  for (let i = rightPts.length - 2; i >= 1; i--) {
    full.push([-rightPts[i][0], rightPts[i][1]]);
  }
  return smoothClosedPoly(full, new Set([0, rightPts.length - 1]));
}

/** Build a smooth closed Bézier path from points and exact unit tangents */
function smoothClosedFromPointsAndTangents(pts: V[], tangents: V[]): SubPath {
  const n = pts.length;
  const nodes: Node[] = [];
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const dPrev = Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
    const dNext = Math.hypot(next[0] - curr[0], next[1] - curr[1]);
    const [tx, ty] = tangents[i];
    nodes.push({
      x: curr[0],
      y: curr[1],
      cin: { x: curr[0] - tx * (dPrev / 3), y: curr[1] - ty * (dPrev / 3) },
      cout: { x: curr[0] + tx * (dNext / 3), y: curr[1] + ty * (dNext / 3) },
    });
  }
  return { closed: true, nodes };
}

/** Smooth closed polyline using Catmull-Rom tangents except at sharp corner indices */
function smoothClosedPoly(pts: V[], sharpIndices: Set<number>): SubPath {
  const n = pts.length;
  const nodes: Node[] = [];
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    if (sharpIndices.has(i)) {
      nodes.push({ x: curr[0], y: curr[1] });
      continue;
    }
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const dl = Math.hypot(dx, dy) || 1;
    const tx = dx / dl;
    const ty = dy / dl;
    const dPrev = Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
    const dNext = Math.hypot(next[0] - curr[0], next[1] - curr[1]);
    nodes.push({
      x: curr[0],
      y: curr[1],
      cin: { x: curr[0] - tx * (dPrev * 0.33), y: curr[1] - ty * (dPrev * 0.33) },
      cout: { x: curr[0] + tx * (dNext * 0.33), y: curr[1] + ty * (dNext * 0.33) },
    });
  }
  return { closed: true, nodes };
}

/** Compute exact outer dimensions (width, height) for a given shape & parameters */
export function shapeDimensions(p: P): { w: number; h: number } {
  const W = p.width;
  switch (p.boardShape as BoardShape) {
    case 'rect':
    case 'oval':
      return { w: W, h: p.height };
    case 'hexagon':
      return { w: W, h: (W * Math.sqrt(3)) / 2 };
    case 'circle':
    case 'octagon':
      return { w: W, h: W };
    case 'triangle':
      return { w: W, h: (W * Math.sqrt(3)) / 2 };
    case 'star':
      return { w: W, h: (W * Math.sqrt(3)) / 2 };
    case 'heart':
      return { w: W, h: W * 0.92 };
  }
}

/**
 * Build the outer contour of any supported board shape, optionally offset outward by `delta` mm.
 * Used for the puzzle perimeter (delta = 0), frame inner cutout (delta = frameClearance),
 * frame outer border (delta = frameWidth), and solid backing tray (delta = frameWidth).
 */
export function buildShapeContour(p: P, delta = 0): SubPath {
  const W = p.width;
  const c = p.corner > 0 ? p.corner + Math.max(0, delta) : 0;
  switch (p.boardShape as BoardShape) {
    case 'rect': {
      const w = W + 2 * delta;
      const h = p.height + 2 * delta;
      return c > 0 ? roundedRect(w, h, c) : rect(w, h);
    }
    case 'hexagon': {
      const apothem = (W * Math.sqrt(3)) / 4 + delta;
      return roundedPolygon(flatHexVertices(apothem), c);
    }
    case 'circle': {
      return circle(0, 0, W / 2 + delta);
    }
    case 'oval': {
      return offsetEllipsePath(W / 2, p.height / 2, delta);
    }
    case 'triangle': {
      return roundedPolygon(equilateralTriangleVertices(W, delta), c);
    }
    case 'octagon': {
      const apothem = W / 2 + delta;
      return roundedPolygon(regularOctagonVertices(apothem), c);
    }
    case 'star': {
      return polygon(hexagramVertices(W / 2, delta));
    }
    case 'heart': {
      return offsetHeartPath(W, delta);
    }
  }
}
