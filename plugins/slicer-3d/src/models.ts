import type { Mesh } from '../../../sdk/ts';
import type { BuiltinModel } from './types';

const cache = new Map<BuiltinModel, Mesh>();

/**
 * Watertight procedural 3D meshes bundled directly in the plugin (normalized to unit scale, Z up, outward normals):
 * cube (Würfel), cylinder (Zylinder), torus (Torus), pyramid (Pyramide), cone (Kreispyramide / Kegel).
 */
export function getBuiltinMesh(kind: BuiltinModel): Mesh {
  let m = cache.get(kind);
  if (m) return m;
  switch (kind) {
    case 'cube':
      m = makeCube();
      break;
    case 'cylinder':
      m = makeCylinder(32);
      break;
    case 'torus':
      m = makeTorus(28, 16, 0.34, 0.16);
      break;
    case 'pyramid':
      m = makeSquarePyramid();
      break;
    case 'cone':
      m = makeCone(32);
      break;
  }
  cache.set(kind, m);
  return m;
}

/** Short 4-letter laser label code for each built-in model */
export function builtinShortCode(kind: BuiltinModel): string {
  switch (kind) {
    case 'cube':
      return 'CUBE';
    case 'cylinder':
      return 'CYLI';
    case 'torus':
      return 'TORU';
    case 'pyramid':
      return 'PYRA';
    case 'cone':
      return 'CONE';
  }
}

function makeCube(): Mesh {
  const h = 0.5;
  const pos = new Float32Array([
    -h, -h, -h,  h, -h, -h,  h,  h, -h, -h,  h, -h,
    -h, -h,  h,  h, -h,  h,  h,  h,  h, -h,  h,  h,
  ]);
  const tri = new Uint32Array([
    0, 2, 1, 0, 3, 2, // bottom (-Z)
    4, 5, 6, 4, 6, 7, // top (+Z)
    0, 1, 5, 0, 5, 4, // front (-Y)
    2, 3, 7, 2, 7, 6, // back (+Y)
    0, 4, 7, 0, 7, 3, // left (-X)
    1, 2, 6, 1, 6, 5, // right (+X)
  ]);
  return { pos, tri };
}

function makeCylinder(segs: number): Mesh {
  const r = 0.5;
  const h = 0.5;
  // Vertices: 0 = bottom center, 1 = top center, 2..2+segs-1 = bottom ring, 2+segs..2+2*segs-1 = top ring
  const pos: number[] = [0, 0, -h, 0, 0, h];
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    pos.push(r * Math.cos(a), r * Math.sin(a), -h);
  }
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    pos.push(r * Math.cos(a), r * Math.sin(a), h);
  }
  const tri: number[] = [];
  const b0 = 2;
  const t0 = 2 + segs;
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    // Bottom cap (outward normal -Z)
    tri.push(0, b0 + j, b0 + i);
    // Top cap (outward normal +Z)
    tri.push(1, t0 + i, t0 + j);
    // Side wall
    tri.push(b0 + i, b0 + j, t0 + j, b0 + i, t0 + j, t0 + i);
  }
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri) };
}

function makeTorus(majorSegs: number, minorSegs: number, R: number, r: number): Mesh {
  const pos: number[] = [];
  for (let i = 0; i < majorSegs; i++) {
    const u = (i * 2 * Math.PI) / majorSegs;
    const cu = Math.cos(u), su = Math.sin(u);
    for (let j = 0; j < minorSegs; j++) {
      const v = (j * 2 * Math.PI) / minorSegs;
      const cv = Math.cos(v), sv = Math.sin(v);
      const rad = R + r * cv;
      pos.push(rad * cu, rad * su, r * sv);
    }
  }
  const tri: number[] = [];
  const idx = (i: number, j: number) => (i % majorSegs) * minorSegs + (j % minorSegs);
  for (let i = 0; i < majorSegs; i++) {
    for (let j = 0; j < minorSegs; j++) {
      const a = idx(i, j);
      const b = idx(i + 1, j);
      const c = idx(i + 1, j + 1);
      const d = idx(i, j + 1);
      tri.push(a, b, c, a, c, d);
    }
  }
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri) };
}

function makeSquarePyramid(): Mesh {
  const h = 0.5;
  const pos = new Float32Array([
    -h, -h, 0, // 0
     h, -h, 0, // 1
     h,  h, 0, // 2
    -h,  h, 0, // 3
     0,  0, 0.9, // 4 apex
  ]);
  const tri = new Uint32Array([
    0, 2, 1, 0, 3, 2, // base (-Z)
    0, 1, 4,
    1, 2, 4,
    2, 3, 4,
    3, 0, 4,
  ]);
  return { pos, tri };
}

/** Circular pyramid / cone (Kreispyramide) */
function makeCone(segs: number): Mesh {
  const r = 0.5;
  // 0 = base center, 1 = apex, 2..2+segs-1 = base circle
  const pos: number[] = [0, 0, 0, 0, 0, 1.0];
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    pos.push(r * Math.cos(a), r * Math.sin(a), 0);
  }
  const tri: number[] = [];
  const b0 = 2;
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    // Base cap (outward normal -Z)
    tri.push(0, b0 + j, b0 + i);
    // Conical side face
    tri.push(b0 + i, b0 + j, 1);
  }
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri) };
}
