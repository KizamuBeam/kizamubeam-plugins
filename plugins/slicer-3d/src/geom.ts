import { host, polygon, type Mesh, type Pt, type Region, type SubPath, type V3 } from '../../../sdk/ts';
import type { Axis3, DowelShape, Frame3, SlicerParams, WorldModel } from './types';

export const DEG = Math.PI / 180;

// ---- 3D Vector math ----

export const v3add = (a: V3, b: V3, k = 1): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
export const v3sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const v3scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
export const v3dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const v3cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const v3len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
export const v3norm = (a: V3): V3 => {
  const l = v3len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
export const v3neg = (a: V3): V3 => [-a[0], -a[1], -a[2]];

export function rotMatrix(rxDeg: number, ryDeg: number, rzDeg: number): [V3, V3, V3] {
  const cx = Math.cos(rxDeg * DEG), sx = Math.sin(rxDeg * DEG);
  const cy = Math.cos(ryDeg * DEG), sy = Math.sin(ryDeg * DEG);
  const cz = Math.cos(rzDeg * DEG), sz = Math.sin(rzDeg * DEG);
  // R = Rz * Ry * Rx
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

export function matMulV3(m: [V3, V3, V3], v: V3): V3 {
  return [v3dot(m[0], v), v3dot(m[1], v), v3dot(m[2], v)];
}

export function matTMulV3(m: [V3, V3, V3], v: V3): V3 {
  return [
    m[0][0] * v[0] + m[1][0] * v[1] + m[2][0] * v[2],
    m[0][1] * v[0] + m[1][1] * v[1] + m[2][1] * v[2],
    m[0][2] * v[0] + m[1][2] * v[1] + m[2][2] * v[2],
  ];
}

// ---- Standard axis frames ----

/** Frame where (u, v) is slice 2D plane (y down) and w is normal / stack direction */
export const AXIS_FRAMES: Record<Axis3, Frame3> = {
  z: { u: [1, 0, 0], v: [0, -1, 0], w: [0, 0, 1] },
  y: { u: [1, 0, 0], v: [0, 0, -1], w: [0, 1, 0] },
  x: { u: [0, 1, 0], v: [0, 0, -1], w: [1, 0, 0] },
};

/** Build orthonormal frame from normal w and preferred up/reference direction */
export function frameFromNormal(wRaw: V3, ref?: V3): Frame3 {
  const w = v3norm(wRaw);
  const up: V3 = ref && Math.abs(v3dot(v3norm(ref), w)) < 0.98 ? v3norm(ref) : Math.abs(w[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = v3norm(v3cross(up, w));
  const v = v3norm(v3cross(w, u));
  return { u, v, w };
}

// ---- World model construction (matches KizamuBeam's worldOf + optional user rotation) ----

export function buildWorldModel(
  id: string,
  m: Mesh,
  up: 'z' | 'y',
  size: number,
  rotX = 0,
  rotY = 0,
  rotZ = 0,
  isBuiltin = false,
): WorldModel {
  const n = m.pos.length / 3;
  // Step 1: upright (same convention as KizamuBeam src/model3d/world.ts)
  // up === 'y' maps (x, y, z) -> (x, -z, y)
  let lo0 = Infinity, lo1 = Infinity, lo2 = Infinity;
  let hi0 = -Infinity, hi1 = -Infinity, hi2 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = m.pos[i * 3], y = m.pos[i * 3 + 1], z = m.pos[i * 3 + 2];
    const wx = x;
    const wy = up === 'y' ? -z : y;
    const wz = up === 'y' ? y : z;
    if (wx < lo0) lo0 = wx;
    if (wy < lo1) lo1 = wy;
    if (wz < lo2) lo2 = wz;
    if (wx > hi0) hi0 = wx;
    if (wy > hi1) hi1 = wy;
    if (wz > hi2) hi2 = wz;
  }
  const span = Math.max(hi0 - lo0, hi1 - lo1, hi2 - lo2, 1e-6);
  const k = size / span;
  const cx = (lo0 + hi0) / 2;
  const cy = (lo1 + hi1) / 2;
  const baseH = (hi2 - lo2) * k;
  const baseCenter: V3 = [0, 0, baseH / 2];
  const rot = rotMatrix(rotX, rotY, rotZ);

  const pos = new Float32Array(n * 3);
  let rlo0 = Infinity, rlo1 = Infinity, rlo2 = Infinity;
  let rhi0 = -Infinity, rhi1 = -Infinity, rhi2 = -Infinity;
  const hasRot = rotX !== 0 || rotY !== 0 || rotZ !== 0;

  for (let i = 0; i < n; i++) {
    const x = m.pos[i * 3], y = m.pos[i * 3 + 1], z = m.pos[i * 3 + 2];
    const bx = (x - cx) * k;
    const by = ((up === 'y' ? -z : y) - cy) * k;
    const bz = ((up === 'y' ? y : z) - lo2) * k;
    let rx = bx, ry = by, rz = bz;
    if (hasRot) {
      const dx = bx - baseCenter[0], dy = by - baseCenter[1], dz = bz - baseCenter[2];
      rx = rot[0][0] * dx + rot[0][1] * dy + rot[0][2] * dz + baseCenter[0];
      ry = rot[1][0] * dx + rot[1][1] * dy + rot[1][2] * dz + baseCenter[1];
      rz = rot[2][0] * dx + rot[2][1] * dy + rot[2][2] * dz + baseCenter[2];
    }
    pos[i * 3] = rx;
    pos[i * 3 + 1] = ry;
    pos[i * 3 + 2] = rz;
    if (rx < rlo0) rlo0 = rx;
    if (ry < rlo1) rlo1 = ry;
    if (rz < rlo2) rlo2 = rz;
    if (rx > rhi0) rhi0 = rx;
    if (ry > rhi1) rhi1 = ry;
    if (rz > rhi2) rhi2 = rz;
  }

  // Shift vertically so bottom sits at Z = 0
  const zShift = -rlo2;
  if (Math.abs(zShift) > 1e-6) {
    for (let i = 0; i < n; i++) pos[i * 3 + 2] += zShift;
    rlo2 = 0;
    rhi2 += zShift;
  }

  // Signed mesh volume (mm³)
  let vol6 = 0;
  const T = m.tri;
  for (let i = 0; i < T.length; i += 3) {
    const a = T[i] * 3, b = T[i + 1] * 3, c = T[i + 2] * 3;
    const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
    const bx = pos[b], by = pos[b + 1], bz = pos[b + 2];
    const cx0 = pos[c], cy0 = pos[c + 1], cz0 = pos[c + 2];
    vol6 += ax * (by * cz0 - bz * cy0) - ay * (bx * cz0 - bz * cx0) + az * (bx * cy0 - by * cx0);
  }

  return {
    id,
    isBuiltin,
    pos,
    tri: m.tri,
    min: [rlo0, rlo1, rlo2],
    max: [rhi0, rhi1, rhi2],
    dims: [rhi0 - rlo0, rhi1 - rlo1, rhi2 - rlo2],
    baseCenter,
    rot,
    zShift,
    volumeMm3: Math.abs(vol6) / 6,
  };
}

/**
 * Exact in-plugin triangle-plane slicer for bundled procedural meshes (which are not registered in host.slice).
 * Uses Simulation of Simplicity (perturbing vertices strictly off the plane) and normalizes loops via host.region
 * so nested contours (like a torus cross-section) become exact holes.
 */
function sliceLocalMesh(
  wm: WorldModel,
  frame: Frame3,
  heights: number[],
  gap: number,
): { min: V3; max: V3; layers: { region: Region; open: number }[] } {
  const P = wm.pos;
  const T = wm.tri;
  const nv = P.length / 3;
  const nt = T.length / 3;
  const U = new Float64Array(nv);
  const V = new Float64Array(nv);
  const W = new Float64Array(nv);
  let u0 = Infinity, v0 = Infinity, w0 = Infinity;
  let u1 = -Infinity, v1 = -Infinity, w1 = -Infinity;

  const fu0 = frame.u[0], fu1 = frame.u[1], fu2 = frame.u[2];
  const fv0 = frame.v[0], fv1 = frame.v[1], fv2 = frame.v[2];
  const fw0 = frame.w[0], fw1 = frame.w[1], fw2 = frame.w[2];

  for (let i = 0; i < nv; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const u = x * fu0 + y * fu1 + z * fu2;
    const v = x * fv0 + y * fv1 + z * fv2;
    const w = x * fw0 + y * fw1 + z * fw2;
    U[i] = u;
    V[i] = v;
    W[i] = w;
    if (u < u0) u0 = u; if (u > u1) u1 = u;
    if (v < v0) v0 = v; if (v > v1) v1 = v;
    if (w < w0) w0 = w; if (w > w1) w1 = w;
  }

  const D = new Float64Array(nv);
  const layers = heights.map((h) => {
    for (let i = 0; i < nv; i++) {
      const d = W[i] - h;
      D[i] = Math.abs(d) < 1e-5 ? 1e-5 : d;
    }

    const segs: [number, number, number, number][] = [];
    for (let t = 0; t < nt; t++) {
      const i0 = T[t * 3], i1 = T[t * 3 + 1], i2 = T[t * 3 + 2];
      const d0 = D[i0], d1 = D[i1], d2 = D[i2];
      const b0 = d0 < 0, b1 = d1 < 0, b2 = d2 < 0;
      if (b0 === b1 && b1 === b2) continue;

      let hx0 = 0, hy0 = 0, hx1 = 0, hy1 = 0, cnt = 0;
      const checkEdge = (a: number, b: number, da: number, db: number) => {
        if ((da < 0) !== (db < 0)) {
          const f = da / (da - db);
          const px = U[a] + (U[b] - U[a]) * f;
          const py = V[a] + (V[b] - V[a]) * f;
          if (cnt === 0) { hx0 = px; hy0 = py; cnt = 1; }
          else { hx1 = px; hy1 = py; cnt = 2; }
        }
      };
      checkEdge(i0, i1, d0, d1);
      checkEdge(i1, i2, d1, d2);
      if (cnt < 2) checkEdge(i2, i0, d2, d0);
      if (cnt === 2 && Math.hypot(hx1 - hx0, hy1 - hy0) > 1e-6) {
        segs.push([hx0, hy0, hx1, hy1]);
      }
    }

    if (!segs.length) return { region: [] as Region, open: 0 };

    const used = new Uint8Array(segs.length);
    const loops: number[][] = [];
    let open = 0;
    const tol = Math.max(0.05, gap);

    for (let i = 0; i < segs.length; i++) {
      if (used[i]) continue;
      used[i] = 1;
      const chain: [number, number][] = [
        [segs[i][0], segs[i][1]],
        [segs[i][2], segs[i][3]],
      ];
      let grew = true;
      while (grew) {
        grew = false;
        const tail = chain[chain.length - 1];
        let bestJ = -1, bestFlip = false, bestD = tol;
        for (let j = 0; j < segs.length; j++) {
          if (used[j]) continue;
          const s = segs[j];
          const da = Math.hypot(s[0] - tail[0], s[1] - tail[1]);
          if (da < bestD) { bestD = da; bestJ = j; bestFlip = false; }
          const db = Math.hypot(s[2] - tail[0], s[3] - tail[1]);
          if (db < bestD) { bestD = db; bestJ = j; bestFlip = true; }
        }
        if (bestJ >= 0) {
          used[bestJ] = 1;
          const s = segs[bestJ];
          chain.push(bestFlip ? [s[0], s[1]] : [s[2], s[3]]);
          grew = true;
        }
      }
      const dClose = Math.hypot(chain[0][0] - chain[chain.length - 1][0], chain[0][1] - chain[chain.length - 1][1]);
      if (dClose <= tol && chain.length >= 4) {
        chain.pop();
        loops.push(chain.flat());
      } else if (chain.length >= 3) {
        open++;
        loops.push(chain.flat());
      }
    }

    const reg = loops.length ? host.region({ op: 'loops', loops }) : [];
    return { region: reg, open };
  });

  return { min: [u0, v0, w0], max: [u1, v1, w1], layers };
}

/**
 * Slice the rotated WorldModel using native-speed host.slice() (or exact local slicer for built-in models)
 * in any frame (u, v, w) defined in rotated world space!
 * Returns regions already translated into the rotated frame's (u, v) coordinates.
 */
export function sliceWorld(
  wm: WorldModel,
  p: Pick<SlicerParams, 'model' | 'up' | 'size'>,
  frame: Frame3,
  heights: number[],
  gap = 0.5,
): { min: V3; max: V3; layers: { region: Region; open: number }[] } {
  if (wm.isBuiltin) {
    return sliceLocalMesh(wm, frame, heights, gap);
  }

  // World relation: p_rot = R * (p_base - C) + C + (0, 0, zShift)
  // Let D = C + (0, 0, zShift) - R * C = [0, 0, zShift] + C - R * C
  // Then p_rot = R * p_base + D
  // For any axis e in rotated world:
  //   dot(p_rot, e) = dot(p_base, R^T e) + dot(D, e)
  const C = wm.baseCenter;
  const RC = matMulV3(wm.rot, C);
  const D: V3 = [C[0] - RC[0], C[1] - RC[1], C[2] + wm.zShift - RC[2]];

  const baseFrame: Frame3 = {
    u: matTMulV3(wm.rot, frame.u),
    v: matTMulV3(wm.rot, frame.v),
    w: matTMulV3(wm.rot, frame.w),
  };
  const du = v3dot(D, frame.u);
  const dv = v3dot(D, frame.v);
  const dw = v3dot(D, frame.w);

  const baseHeights = heights.map((h) => h - dw);
  const res = host.slice({
    model: p.model,
    up: p.up,
    size: p.size,
    frame: baseFrame,
    heights: baseHeights,
    gap,
  });

  const shiftRegion = (reg: Region): Region => {
    if (Math.abs(du) < 1e-6 && Math.abs(dv) < 1e-6) return reg;
    return reg.map((poly) => {
      const out = new Array<number>(poly.length);
      for (let i = 0; i < poly.length; i += 2) {
        out[i] = poly[i] + du;
        out[i + 1] = poly[i + 1] + dv;
      }
      return out;
    });
  };

  return {
    min: [res.min[0] + du, res.min[1] + dv, res.min[2] + dw],
    max: [res.max[0] + du, res.max[1] + dv, res.max[2] + dw],
    layers: res.layers.map((l) => ({ region: shiftRegion(l.region), open: l.open })),
  };
}

/** Range of rotated world model along an arbitrary unit axis */
export function worldRange(wm: WorldModel, axis: V3): [number, number] {
  let lo = Infinity, hi = -Infinity;
  const P = wm.pos;
  for (let i = 0; i < P.length; i += 3) {
    const d = P[i] * axis[0] + P[i + 1] * axis[1] + P[i + 2] * axis[2];
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  return [lo, hi];
}

// ---- Square-up detector (detects slightly tilted boxy meshes, like Lamina's "square it up") ----

export function detectTilt(wm: WorldModel): { angleDeg: number; rotX: number; rotY: number; rotZ: number } | null {
  // Find dominant face normals weighted by triangle area
  const P = wm.pos, T = wm.tri;
  const buckets: { n: V3; area: number }[] = [];
  for (let i = 0; i < T.length; i += 3) {
    const a = T[i] * 3, b = T[i + 1] * 3, c = T[i + 2] * 3;
    const e1: V3 = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]];
    const e2: V3 = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
    const cr = v3cross(e1, e2);
    const l = v3len(cr);
    if (l < 1e-6) continue;
    const n: V3 = [cr[0] / l, cr[1] / l, cr[2] / l];
    const area = l * 0.5;
    let merged = false;
    for (const bk of buckets) {
      if (Math.abs(v3dot(bk.n, n)) > 0.996) {
        const s = v3dot(bk.n, n) < 0 ? -1 : 1;
        bk.n = v3norm([bk.n[0] * bk.area + s * n[0] * area, bk.n[1] * bk.area + s * n[1] * area, bk.n[2] * bk.area + s * n[2] * area]);
        bk.area += area;
        merged = true;
        break;
      }
    }
    if (!merged && buckets.length < 32) buckets.push({ n, area });
  }
  buckets.sort((a, b) => b.area - a.area);
  if (!buckets.length) return null;
  const totalArea = buckets.reduce((s, b) => s + b.area, 0);
  const top = buckets[0];
  if (top.area / totalArea < 0.08) return null;

  // Check distance of top normal to nearest cardinal axis (±X, ±Y, ±Z)
  const cardinals: V3[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  let bestC = cardinals[4], bestDot = -1;
  for (const c of cardinals) {
    const d = v3dot(top.n, c);
    if (d > bestDot) {
      bestDot = d;
      bestC = c;
    }
  }
  const angleDeg = Math.acos(Math.min(1, Math.max(-1, bestDot))) / DEG;
  if (angleDeg < 0.8 || angleDeg > 25) return null;

  // Compute Euler correction to align top.n -> bestC
  const axis = v3cross(top.n, bestC);
  const al = v3len(axis);
  if (al < 1e-6) return null;
  const u = v3scale(axis, 1 / al);
  const rad = angleDeg * DEG;
  const c = Math.cos(rad), s = Math.sin(rad), t = 1 - c;
  // Rodrigues matrix
  const R: [V3, V3, V3] = [
    [t * u[0] * u[0] + c, t * u[0] * u[1] - s * u[2], t * u[0] * u[2] + s * u[1]],
    [t * u[0] * u[1] + s * u[2], t * u[1] * u[1] + c, t * u[1] * u[2] - s * u[0]],
    [t * u[0] * u[2] - s * u[1], t * u[1] * u[2] + s * u[0], t * u[2] * u[2] + c],
  ];
  const ry = Math.asin(Math.max(-1, Math.min(1, -R[2][0]))) / DEG;
  const rx = Math.atan2(R[2][1], R[2][2]) / DEG;
  const rz = Math.atan2(R[1][0], R[0][0]) / DEG;
  return {
    angleDeg: Math.round(angleDeg * 10) / 10,
    rotX: Math.round(rx * 10) / 10,
    rotY: Math.round(ry * 10) / 10,
    rotZ: Math.round(rz * 10) / 10,
  };
}

// ---- 2D Polygon & Region helpers ----

export function polySignedAreaFlat(poly: number[]): number {
  let a = 0;
  const n = poly.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    a += poly[i] * poly[j + 1] - poly[j] * poly[i + 1];
  }
  return a * 0.5;
}

export function regionAreaMm2(reg: Region): number {
  let a = 0;
  for (const p of reg) a += polySignedAreaFlat(p);
  return Math.abs(a);
}

export function polyBoundsFlat(polys: number[][]): { x0: number; y0: number; x1: number; y1: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of polys) {
    for (let i = 0; i < p.length; i += 2) {
      if (p[i] < x0) x0 = p[i];
      if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1];
      if (p[i + 1] > y1) y1 = p[i + 1];
    }
  }
  if (!Number.isFinite(x0)) return { x0: 0, y0: 0, x1: 0, y1: 0 };
  return { x0, y0, x1, y1 };
}

export function pointInPolyFlat(x: number, y: number, poly: number[]): boolean {
  let inside = false;
  const n = poly.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function pointInRegion(x: number, y: number, reg: Region): boolean {
  let count = 0;
  for (const poly of reg) if (pointInPolyFlat(x, y, poly)) count++;
  return count % 2 === 1;
}

/** Distance from point (px, py) to nearest edge of a region */
export function distToRegionEdges(px: number, py: number, reg: Region): number {
  let best = Infinity;
  for (const poly of reg) {
    const n = poly.length;
    for (let i = 0; i < n; i += 2) {
      const j = (i + 2) % n;
      const ax = poly[i], ay = poly[i + 1], bx = poly[j], by = poly[j + 1];
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
      const d = Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
      if (d < best) best = d;
    }
  }
  return best;
}

/** Intersect a vertical line x = x0 with a Region -> sorted merged [y0, y1] material intervals */
export function intervalsAtX(reg: Region, x0: number): [number, number][] {
  const ys: number[] = [];
  for (const poly of reg) {
    const n = poly.length;
    for (let i = 0; i < n; i += 2) {
      const j = (i + 2) % n;
      const ax = poly[i], ay = poly[i + 1], bx = poly[j], by = poly[j + 1];
      if ((ax <= x0 && bx > x0) || (bx <= x0 && ax > x0)) {
        ys.push(ay + ((x0 - ax) * (by - ay)) / (bx - ax));
      }
    }
  }
  ys.sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < ys.length; i += 2) {
    if (ys[i + 1] - ys[i] > 0.05) out.push([ys[i], ys[i + 1]]);
  }
  return out;
}

/** Intersect a horizontal line y = y0 with a Region -> sorted [x0, x1] intervals */
export function intervalsAtY(reg: Region, y0: number): [number, number][] {
  const xs: number[] = [];
  for (const poly of reg) {
    const n = poly.length;
    for (let i = 0; i < n; i += 2) {
      const j = (i + 2) % n;
      const ax = poly[i], ay = poly[i + 1], bx = poly[j], by = poly[j + 1];
      if ((ay <= y0 && by > y0) || (by <= y0 && ay > y0)) {
        xs.push(ax + ((y0 - ay) * (bx - ax)) / (by - ay));
      }
    }
  }
  xs.sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < xs.length; i += 2) {
    if (xs[i + 1] - xs[i] > 0.05) out.push([xs[i], xs[i + 1]]);
  }
  return out;
}

/** Convert flat polygons to SubPaths, optionally fitting Bézier curves via host.fit */
export function flatPolysToSubs(polys: number[][], shiftX = 0, shiftY = 0, useFit = false): SubPath[] {
  const out: SubPath[] = [];
  for (const poly of polys) {
    if (poly.length < 6) continue;
    const pts: [number, number][] = [];
    for (let i = 0; i < poly.length; i += 2) pts.push([poly[i] - shiftX, poly[i + 1] - shiftY]);
    if (useFit && pts.length > 8) {
      out.push(host.fit({ pts, closed: true, tolerance: 0.08 }));
    } else {
      out.push(polygon(pts));
    }
  }
  return out;
}

/** Shift all SubPaths by (dx, dy) */
export function shiftSubs(subs: SubPath[], dx: number, dy: number): SubPath[] {
  if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return subs;
  return subs.map((sp) => ({
    closed: sp.closed,
    nodes: sp.nodes.map((n) => ({
      x: n.x + dx,
      y: n.y + dy,
      ...(n.cin ? { cin: { x: n.cin.x + dx, y: n.cin.y + dy } } : {}),
      ...(n.cout ? { cout: { x: n.cout.x + dx, y: n.cout.y + dy } } : {}),
      ...(n.smooth ? { smooth: true } : {}),
    })),
  }));
}

/** Make a flat rectangle polygon [x0,y0, x1,y0, x1,y1, x0,y1] */
export function rectFlat(x0: number, y0: number, x1: number, y1: number): number[] {
  return [x0, y0, x1, y0, x1, y1, x0, y1];
}

/** Make a flared slot polygon (wider at mouth for easy assembly) */
export function slotFlat(
  xCenter: number,
  yMouth: number,
  yBottom: number,
  width: number,
  flare = 0,
  mouthOvershoot = 2,
): number[] {
  const hw = width / 2;
  const dir = yBottom >= yMouth ? 1 : -1;
  const yStart = yMouth - dir * mouthOvershoot;
  if (flare <= 0.02) {
    const y0 = Math.min(yStart, yBottom);
    const y1 = Math.max(yStart, yBottom);
    return rectFlat(xCenter - hw, y0, xCenter + hw, y1);
  }
  const fh = Math.min(Math.abs(yBottom - yMouth) * 0.25, flare * 2.2);
  const yFlareEnd = yMouth + dir * fh;
  const pts: [number, number][] = [
    [xCenter - hw - flare, yStart],
    [xCenter + hw + flare, yStart],
    [xCenter + hw + flare, yMouth],
    [xCenter + hw, yFlareEnd],
    [xCenter + hw, yBottom],
    [xCenter - hw, yBottom],
    [xCenter - hw, yFlareEnd],
    [xCenter - hw - flare, yMouth],
  ];
  return pts.flat();
}

/** Make a dowel hole polygon (flat coords) of any supported Lamina shape */
export function dowelHoleFlat(cx: number, cy: number, dia: number, shape: DowelShape, thickness: number): number[] {
  const r = Math.max(0.4, dia / 2);
  if (shape === 'square') return rectFlat(cx - r, cy - r, cx + r, cy + r);
  if (shape === 'slot') {
    const w = Math.max(0.4, thickness);
    const h = Math.max(w * 1.5, dia);
    return rectFlat(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2);
  }
  if (shape === 'hex') {
    const out: number[] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3;
      out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
    }
    return out;
  }
  if (shape === 'cross') {
    const arm = Math.max(0.35, Math.min(r * 0.45, thickness / 2));
    return [
      cx - arm, cy - r, cx + arm, cy - r,
      cx + arm, cy - arm, cx + r, cy - arm,
      cx + r, cy + arm, cx + arm, cy + arm,
      cx + arm, cy + r, cx - arm, cy + r,
      cx - arm, cy + arm, cx - r, cy + arm,
      cx - r, cy - arm, cx - arm, cy - arm,
    ];
  }
  // round (24 segments)
  const out: number[] = [];
  const segs = 24;
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  return out;
}

/** Make a circle polygon as flat coordinates */
export function circleFlat(cx: number, cy: number, r: number, segs = 36): number[] {
  const out: number[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  return out;
}

/**
 * Split a long Region along X into pieces no longer than maxLen using interlocking puzzle tabs / dovetails!
 * Used for long rings (ring-slices) and long spines/bands exceeding the laser bed.
 */
export function splitRegionByLength(
  reg: Region,
  maxLen: number,
  play: number,
  minArea: number,
): Region[] {
  if (maxLen <= 0) return [reg];
  const b = polyBoundsFlat(reg);
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  if (w <= maxLen && h <= maxLen) return [reg];

  const splitAlongX = w >= h;
  const span = splitAlongX ? w : h;
  const lo = splitAlongX ? b.x0 : b.y0;
  const count = Math.ceil(span / maxLen);
  const step = span / count;
  const pad = Math.max(w, h) + 20;
  const pieces: Region[] = [];

  for (let i = 0; i < count; i++) {
    const a0 = lo + i * step;
    const a1 = lo + (i + 1) * step;
    const midY = (b.y0 + b.y1) / 2;
    const midX = (b.x0 + b.x1) / 2;
    const tabD = Math.min(step * 0.14, 8);
    const tabW = Math.min((splitAlongX ? h : w) * 0.22, 10);

    let mask: Region;
    if (splitAlongX) {
      mask = host.region({ op: 'loops', loops: [rectFlat(i === 0 ? a0 - pad : a0, b.y0 - pad, i === count - 1 ? a1 + pad : a1, b.y1 + pad)] });
      if (i < count - 1) {
        // Add male dovetail tab on right seam
        const tab = host.region({
          op: 'loops',
          loops: [[
            a1 - 0.1, midY - tabW * 0.35,
            a1 + tabD, midY - tabW * 0.55,
            a1 + tabD, midY + tabW * 0.55,
            a1 - 0.1, midY + tabW * 0.35,
          ]],
        });
        mask = host.region({ op: 'union', a: mask, b: tab });
      }
      if (i > 0) {
        // Subtract female dovetail socket on left seam (widened by play)
        const p2 = Math.max(0, play / 2);
        const sock = host.region({
          op: 'loops',
          loops: [[
            a0 - 0.1, midY - tabW * 0.35 - p2,
            a0 + tabD + p2, midY - tabW * 0.55 - p2,
            a0 + tabD + p2, midY + tabW * 0.55 + p2,
            a0 - 0.1, midY + tabW * 0.35 + p2,
          ]],
        });
        mask = host.region({ op: 'difference', a: mask, b: sock });
      }
    } else {
      mask = host.region({ op: 'loops', loops: [rectFlat(b.x0 - pad, i === 0 ? a0 - pad : a0, b.x1 + pad, i === count - 1 ? a1 + pad : a1)] });
      if (i < count - 1) {
        const tab = host.region({
          op: 'loops',
          loops: [[
            midX - tabW * 0.35, a1 - 0.1,
            midX - tabW * 0.55, a1 + tabD,
            midX + tabW * 0.55, a1 + tabD,
            midX + tabW * 0.35, a1 - 0.1,
          ]],
        });
        mask = host.region({ op: 'union', a: mask, b: tab });
      }
      if (i > 0) {
        const p2 = Math.max(0, play / 2);
        const sock = host.region({
          op: 'loops',
          loops: [[
            midX - tabW * 0.35 - p2, a0 - 0.1,
            midX - tabW * 0.55 - p2, a0 + tabD + p2,
            midX + tabW * 0.55 + p2, a0 + tabD + p2,
            midX + tabW * 0.35 + p2, a0 - 0.1,
          ]],
        });
        mask = host.region({ op: 'difference', a: mask, b: sock });
      }
    }
    const piece = host.region({ op: 'intersection', a: reg, b: mask });
    const cleaned = host.region({ op: 'clean', a: piece, minArea });
    if (cleaned.polys.length) pieces.push(piece);
  }
  return pieces.length ? pieces : [reg];
}

/** Ray-mesh intersection returning sorted distances along ray o + t*d */
export function rayMeshHits(wm: WorldModel, o: V3, d: V3): number[] {
  const P = wm.pos, T = wm.tri;
  const hits: number[] = [];
  const eps = 1e-7;
  for (let i = 0; i < T.length; i += 3) {
    const a = T[i] * 3, b = T[i + 1] * 3, c = T[i + 2] * 3;
    const e1x = P[b] - P[a], e1y = P[b + 1] - P[a + 1], e1z = P[b + 2] - P[a + 2];
    const e2x = P[c] - P[a], e2y = P[c + 1] - P[a + 1], e2z = P[c + 2] - P[a + 2];
    const hx = d[1] * e2z - d[2] * e2y;
    const hy = d[2] * e2x - d[0] * e2z;
    const hz = d[0] * e2y - d[1] * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(det) < eps) continue;
    const inv = 1 / det;
    const sx = o[0] - P[a], sy = o[1] - P[a + 1], sz = o[2] - P[a + 2];
    const u = inv * (sx * hx + sy * hy + sz * hz);
    if (u < -eps || u > 1 + eps) continue;
    const qx = sy * e1z - sz * e1y;
    const qy = sz * e1x - sx * e1z;
    const qz = sx * e1y - sy * e1x;
    const v = inv * (d[0] * qx + d[1] * qy + d[2] * qz);
    if (v < -eps || u + v > 1 + eps) continue;
    const t = inv * (e2x * qx + e2y * qy + e2z * qz);
    if (Number.isFinite(t)) hits.push(t);
  }
  hits.sort((a, b) => a - b);
  return hits;
}

/** Bounds of SubPaths */
export function subsBounds(subs: SubPath[]): { x0: number; y0: number; x1: number; y1: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of subs) {
    for (const n of s.nodes) {
      if (n.x < x0) x0 = n.x;
      if (n.x > x1) x1 = n.x;
      if (n.y < y0) y0 = n.y;
      if (n.y > y1) y1 = n.y;
    }
  }
  return Number.isFinite(x0) ? { x0, y0, x1, y1 } : { x0: 0, y0: 0, x1: 0, y1: 0 };
}
