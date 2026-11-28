import { mm } from '../../../sdk/ts';
import { buildShapeContour, equilateralTriangleVertices, hexagramVertices } from './shapes';
import { pickTabShape } from './tabs';
import type { InternalEdge, P, PieceDef, PieceEdgeRef, PuzzleLayout, V } from './types';

const SQRT3 = Math.sqrt(3);

interface TriCell {
  id: number;
  v: [number, number, number]; // vertex IDs in consistent orientation
}

/**
 * Shared triangular-lattice builder used for both Equilateral Triangle (N^2 pieces)
 * and 6-Pointed Star / Hexagram (12 * k^2 pieces).
 * Guarantees zero slivers, exact 3-axis continuous cut paths, and Voronoi-clamped 60° corner tabs.
 */
function buildFromTriMesh(
  p: P,
  rnd: () => number,
  outerW: number,
  outerH: number,
  sideLen: number,
  verts: V[],
  isBorderVert: Uint8Array,
  borderTangent: (V | null)[],
  tris: [number, number, number][],
): PuzzleLayout {
  const j = p.jitter / 100;
  // Slightly jitter vertices while keeping outer perimeter vertices on their straight edges
  // and keeping corners fixed
  const finalVerts: V[] = verts.map((pt, i) => {
    if (isBorderVert[i] === 2) return [pt[0], pt[1]]; // fixed outer corner
    if (isBorderVert[i] === 1) {
      const t = borderTangent[i];
      if (!t) return [pt[0], pt[1]];
      const s = (rnd() - 0.5) * j * 0.14 * sideLen;
      return [pt[0] + t[0] * s, pt[1] + t[1] * s];
    }
    // Interior vertex
    const dx = (rnd() - 0.5) * j * 0.14 * sideLen;
    const dy = (rnd() - 0.5) * j * 0.14 * sideLen;
    return [pt[0] + dx, pt[1] + dy];
  });

  // Map undirected edge key -> adjacent triangles (at most 2)
  interface EdgeAcc {
    vA: number;
    vB: number;
    triA: number;
    triB: number;
  }
  const edgeMap = new Map<string, EdgeAcc>();
  const triCells: TriCell[] = tris.map((v, id) => ({ id, v }));

  for (const tc of triCells) {
    for (let k = 0; k < 3; k++) {
      const a = tc.v[k];
      const b = tc.v[(k + 1) % 3];
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const key = `${lo},${hi}`;
      let acc = edgeMap.get(key);
      if (!acc) {
        acc = { vA: a, vB: b, triA: tc.id, triB: -1 };
        edgeMap.set(key, acc);
      } else {
        acc.triB = tc.id;
      }
    }
  }

  // Create InternalEdges only for shared edges (triB !== -1)
  // Scale tab width to triangle inradius so 60° corners never collide
  const inDia = (sideLen * SQRT3) / 3; // 2 * inradius (~0.577 * sideLen)
  const baseTabW = (inDia * 1.12 * p.tab) / 100;
  const edges: InternalEdge[] = [];
  const edgeIdByKey = new Map<string, number>();

  for (const [key, acc] of edgeMap.entries()) {
    if (acc.triB === -1) continue;
    const a = finalVerts[acc.vA];
    const b = finalVerts[acc.vB];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // Group collinear grid lines by quantized orientation + normal offset for straight continuous cuts
    const dx = verts[acc.vB][0] - verts[acc.vA][0];
    const dy = verts[acc.vB][1] - verts[acc.vA][1];
    const dl = Math.hypot(dx, dy) || 1;
    let ux = dx / dl;
    let uy = dy / dl;
    if (ux < -1e-4 || (Math.abs(ux) <= 1e-4 && uy < 0)) {
      ux = -ux;
      uy = -uy;
    }
    const angBucket = Math.round(((Math.atan2(uy, ux) + Math.PI) / Math.PI) * 6) % 6;
    const nx = -uy;
    const ny = ux;
    const lineOff = Math.round(((verts[acc.vA][0] * nx + verts[acc.vA][1] * ny) / Math.max(sideLen * 0.2, 1)) * 2);
    const chainGroup = angBucket * 10000 + lineOff + 5000;

    const id = edges.length;
    edges.push({
      id,
      vA: acc.vA,
      vB: acc.vB,
      a,
      b,
      length: L,
      pieceA: acc.triA,
      pieceB: acc.triB,
      side: rnd() < 0.5 ? 1 : -1,
      pos: 0.5 + (rnd() - 0.5) * j * 0.16,
      wScale: 1 + (rnd() - 0.5) * j * 0.24,
      hScale: 1 + (rnd() - 0.5) * j * 0.24,
      skew: (rnd() - 0.5) * j * 0.12,
      tabShape: pickTabShape(p.shape, rnd),
      hasTab: true,
      cornerAngle: Math.PI / 3, // exact 60° Voronoi wedge guard!
      baseTabW,
      endMargin: 0.18,
      chainGroup,
    });
    edgeIdByKey.set(key, id);
  }

  const pieces: PieceDef[] = [];
  let perimeterPieces = 0;
  for (const tc of triCells) {
    const [i0, i1, i2] = tc.v;
    const p0 = finalVerts[i0];
    const p1 = finalVerts[i1];
    const p2 = finalVerts[i2];
    const center: V = [(p0[0] + p1[0] + p2[0]) / 3, (p0[1] + p1[1] + p2[1]) / 3];
    const boundary: PieceEdgeRef[] = [];
    let hasBorder = false;
    for (let k = 0; k < 3; k++) {
      const a = tc.v[k];
      const b = tc.v[(k + 1) % 3];
      const key = `${Math.min(a, b)},${Math.max(a, b)}`;
      const eid = edgeIdByKey.get(key);
      if (eid === undefined) {
        hasBorder = true;
        boundary.push({ border: true, length: Math.hypot(finalVerts[b][0] - finalVerts[a][0], finalVerts[b][1] - finalVerts[a][1]) });
      } else {
        const e = edges[eid];
        boundary.push({ border: false, edgeId: eid, forward: e.vA === a, length: e.length });
      }
    }
    if (hasBorder) perimeterPieces++;
    pieces.push({ id: tc.id, center, boundary });
  }

  return {
    outer: buildShapeContour(p, 0),
    outerW,
    outerH,
    edges,
    pieces,
    pieceSizeLabel: `${mm(sideLen)} mm`,
    minCell: inDia,
    perimeterPieces,
  };
}

/** Equilateral triangle puzzle: N rows -> N^2 equilateral triangular pieces */
export function buildTriangleLayout(p: P, rnd: () => number): PuzzleLayout {
  const N = p.triRows;
  const W = p.width;
  const H = (W * SQRT3) / 2;
  const sideLen = W / N;
  const [top, botR, botL] = equilateralTriangleVertices(W, 0);

  // Lattice vertices V(r, c) for r = 0..N, c = 0..r
  const verts: V[] = [];
  const isBorder: number[] = [];
  const tangents: (V | null)[] = [];
  const idxGrid: number[][] = [];

  const leftDir: V = [(botL[0] - top[0]) / W, (botL[1] - top[1]) / W];
  const rightDir: V = [(botR[0] - top[0]) / W, (botR[1] - top[1]) / W];
  const botDir: V = [1, 0];

  for (let r = 0; r <= N; r++) {
    const row: number[] = [];
    for (let c = 0; c <= r; c++) {
      const id = verts.length;
      const fr = r / N;
      const fc = r === 0 ? 0 : c / r;
      const lx = top[0] + (botL[0] - top[0]) * fr;
      const ly = top[1] + (botL[1] - top[1]) * fr;
      const rx = top[0] + (botR[0] - top[0]) * fr;
      const ry = top[1] + (botR[1] - top[1]) * fr;
      verts.push([lx + (rx - lx) * fc, ly + (ry - ly) * fc]);
      const isCorner = (r === 0 && c === 0) || (r === N && (c === 0 || c === N));
      if (isCorner) {
        isBorder.push(2);
        tangents.push(null);
      } else if (c === 0) {
        isBorder.push(1);
        tangents.push(leftDir);
      } else if (c === r) {
        isBorder.push(1);
        tangents.push(rightDir);
      } else if (r === N) {
        isBorder.push(1);
        tangents.push(botDir);
      } else {
        isBorder.push(0);
        tangents.push(null);
      }
      row.push(id);
    }
    idxGrid.push(row);
  }

  const tris: [number, number, number][] = [];
  for (let r = 0; r < N; r++) {
    for (let c = 0; c <= r; c++) {
      // Upward triangle (CW in screen y-down: top -> botR -> botL)
      tris.push([idxGrid[r][c], idxGrid[r + 1][c + 1], idxGrid[r + 1][c]]);
      // Downward triangle between (r, c) and (r, c+1)
      if (c < r) {
        tris.push([idxGrid[r][c], idxGrid[r][c + 1], idxGrid[r + 1][c + 1]]);
      }
    }
  }

  return buildFromTriMesh(p, rnd, W, H, sideLen, verts, new Uint8Array(isBorder), tangents, tris);
}

/**
 * 6-Pointed Star (Hexagram) puzzle: starRings = k -> 12 * k^2 equilateral triangular pieces.
 * Exact union of two concentric equilateral triangles of side 3*k*s (tips at 0, 60, 120, 180, 240, 300 deg).
 */
export function buildStarLayout(p: P, rnd: () => number): PuzzleLayout {
  const k = p.starRings;
  const W = p.width;
  const outerR = W / 2;
  const H = (W * SQRT3) / 2;
  // In a hexagram of circumradius outerR with tips at 0, 60, ... deg:
  // Each of the 12 outer edges has length outerR / sqrt(3), subdivided into k triangle sides!
  const sideLen = outerR / (SQRT3 * k);

  // Triangular lattice basis aligned with the hexagram edges (angles 30 deg and 90 deg -> wait:
  // Let's check! Hexagram outer vertices are at 0, 60, 120, 180, 240, 300 deg (radius R),
  // inner valleys at 30, 90, 150, 210, 270, 330 deg (radius R/sqrt(3)).
  // Edge from (R, 0 deg) to (R/sqrt(3), 30 deg) has vector (-R/2, R/(2*sqrt(3))) = sideLen*k * (-sqrt(3)/2, 1/2) (angle 150 deg)!
  // The 3 lattice directions of the hexagram are therefore 30 deg, 90 deg (vertical), and 150 deg!
  // Basis vectors:
  //   e1 = sideLen * (sqrt(3)/2,  1/2)   (30 deg)
  //   e2 = sideLen * (0,          1)     (90 deg)
  // Note e1 - e2 = sideLen * (sqrt(3)/2, -1/2) (-30 deg), |e1| = |e2| = |e1 - e2| = sideLen!
  // Check a point P = i*e1 + j*e2:
  //   x = i * sideLen * sqrt(3)/2
  //   y = (i/2 + j) * sideLen
  // Check the 6 outer tips at radius R = k * sqrt(3) * sideLen:
  //   0 deg:   (k*sqrt(3), 0)*s      -> i = 2k, j = -k
  //   60 deg:  (k*sqrt(3)/2, 3k/2)*s -> i = k,  j = k
  //   120 deg: (-k*sqrt(3)/2, 3k/2)*s-> i = -k, j = 2k
  //   180 deg: (-k*sqrt(3), 0)*s     -> i = -2k, j = k
  //   240 deg: (-k*sqrt(3)/2,-3k/2)*s-> i = -k, j = -k
  //   300 deg: (k*sqrt(3)/2, -3k/2)*s-> i = k,  j = -2k
  // Check the 6 inner valleys at radius R/sqrt(3) = k * sideLen:
  //   30 deg:  i = k,  j = 0
  //   90 deg:  i = 0,  j = k
  //   150 deg: i = -k, j = k
  //   210 deg: i = -k, j = 0
  //   270 deg: i = 0,  j = -k
  //   330 deg: i = k,  j = -k
  // Exact! Now what is the exact integer condition for a point (i, j) to lie inside EITHER of the two big triangles?
  // Triangle A (tips 0, 120, 240 deg): bounded by i >= -k, j <= k - (-k)? Let's derive exact linear inequalities!
  // Let u = i, v = j, w = -(i + j)  (note u + v + w = 0!):
  // Wait: check (u, v, w) at the 3 tips of Triangle A (0, 120, 240 deg):
  //   0 deg:   (2k, -k, -k)
  //   120 deg: (-k, 2k, -k)
  //   240 deg: (-k, -k, 2k)
  // WHOA!! Triangle A is literally: u >= -k AND v >= -k AND w >= -k !!
  // Check the 3 tips of Triangle B (60, 180, 300 deg):
  //   60 deg:  (k, k, -2k)
  //   180 deg: (-2k, k, k)
  //   300 deg: (k, -2k, k)
  // WHOA!! Triangle B is literally: u <= k AND v <= k AND w <= k !!
  // A triangle cell lies inside the hexagram iff its centroid (u, v, w) lies inside Triangle A OR Triangle B!

  const toXY = (i: number, j: number): V => [i * sideLen * (SQRT3 / 2), (i * 0.5 + j) * sideLen];

  const inHexagramCentroid = (u3: number, v3: number, w3: number): boolean => {
    // u3 = 3*u, v3 = 3*v, w3 = 3*w (exact integers!)
    const inA = u3 >= -3 * k && v3 >= -3 * k && w3 >= -3 * k;
    const inB = u3 <= 3 * k && v3 <= 3 * k && w3 <= 3 * k;
    return inA || inB;
  };

  // Generate all candidate unit triangles in lattice coordinates:
  // Type 1: (i, j), (i+1, j), (i, j+1)     -> centroid * 3: u3 = 3i+1, v3 = 3j+1, w3 = -(3i+3j+2)
  // Type 2: (i+1, j), (i+1, j+1), (i, j+1) -> centroid * 3: u3 = 3i+2, v3 = 3j+2, w3 = -(3i+3j+4)
  // Wait: check if (i,j)-(i+1,j)-(i,j+1) is equilateral!
  // e1 = (sqrt(3)/2, 1/2), e2 = (0, 1), e1 - e2 = (sqrt(3)/2, -1/2) -> length = 1!
  // Wait: e1 + e2 = (sqrt(3)/2, 3/2) -> length = sqrt(3)! NOT 1!
  // The equilateral diagonal is from (i+1, j) to (i, j+1) (vector e2 - e1, length 1)!
  // Let's check BOTH triangles sharing that diagonal!
  //   Tri 1: (i, j), (i+1, j), (i, j+1) -> sides: e1 (1), e2 (1), e2-e1 (1). EQUILATERAL!
  //   Tri 2: (i+1, j), (i+1, j-1)? No, (i+1, j) -> (i, j+1) -> (i+1, j+1) has side (i, j+1)->(i+1, j+1)=e1 (1), (i+1, j)->(i+1, j+1)=e2 (1), (i+1, j)->(i, j+1)=e2-e1 (1). EQUILATERAL!
  // Check sum of u, v, w = -(i+j) for Tri 1:
  //   verts: (i, j, -i-j), (i+1, j, -i-j-1), (i, j+1, -i-j-1)
  //   sum: u3 = 3i+1, v3 = 3j+1, w3 = -3i-3j-2. Note u3+v3+w3 = 0!
  // Check Tri 2:
  //   verts: (i+1, j, -i-j-1), (i+1, j+1, -i-j-2), (i, j+1, -i-j-1)
  //   sum: u3 = 3i+2, v3 = 3j+2, w3 = -3i-3j-4. Note u3+v3+w3 = 0!
  // Check orientation in screen y-down (cross product > 0 for CW):
  //   Tri 1: (i,j) -> (i+1,j) -> (i,j+1):
  //     v1 = e1 = (0.866, 0.5), v2 = e2 = (0, 1), cross(v1, v2) = 0.866 > 0!
  //   Tri 2: (i+1,j) -> (i+1,j+1) -> (i,j+1):
  //     v1 = (0, 1), v2 = (-0.866, 0.5), cross(v1, v2) = 0.866 > 0!
  // BOTH have identical positive CW orientation!

  const vertMap = new Map<string, number>();
  const verts: V[] = [];
  const getV = (i: number, j: number): number => {
    const key = `${i},${j}`;
    let id = vertMap.get(key);
    if (id === undefined) {
      id = verts.length;
      verts.push(toXY(i, j));
      vertMap.set(key, id);
    }
    return id;
  };

  const rawTris: [number, number, number][] = [];
  const lim = 2 * k + 1;
  for (let i = -lim; i <= lim; i++) {
    for (let j = -lim; j <= lim; j++) {
      if (inHexagramCentroid(3 * i + 1, 3 * j + 1, -3 * i - 3 * j - 2)) {
        rawTris.push([getV(i, j), getV(i + 1, j), getV(i, j + 1)]);
      }
      if (inHexagramCentroid(3 * i + 2, 3 * j + 2, -3 * i - 3 * j - 4)) {
        rawTris.push([getV(i + 1, j), getV(i + 1, j + 1), getV(i, j + 1)]);
      }
    }
  }

  // Sort triangles nicely top-to-bottom, left-to-right for readable piece numbering
  rawTris.sort((a, b) => {
    const ay = (verts[a[0]][1] + verts[a[1]][1] + verts[a[2]][1]) / 3;
    const by = (verts[b[0]][1] + verts[b[1]][1] + verts[b[2]][1]) / 3;
    if (Math.abs(ay - by) > sideLen * 0.2) return ay - by;
    const ax = (verts[a[0]][0] + verts[a[1]][0] + verts[a[2]][0]) / 3;
    const bx = (verts[b[0]][0] + verts[b[1]][0] + verts[b[2]][0]) / 3;
    return ax - bx;
  });

  // Classify border vertices by checking which vertices lie on the 12 hexagram perimeter edges
  const starPts = hexagramVertices(outerR, 0);
  const isBorder = new Uint8Array(verts.length);
  const tangents: (V | null)[] = new Array(verts.length).fill(null);
  const eps = sideLen * 0.02;

  for (let vi = 0; vi < verts.length; vi++) {
    const pV = verts[vi];
    // Check if it is one of the 12 star corners (6 tips + 6 valleys)
    let corner = false;
    for (const sp of starPts) {
      if (Math.hypot(pV[0] - sp[0], pV[1] - sp[1]) < eps) {
        isBorder[vi] = 2;
        corner = true;
        break;
      }
    }
    if (corner) continue;
    // Check if it lies on one of the 12 straight star boundary segments
    for (let si = 0; si < 12; si++) {
      const a = starPts[si];
      const b = starPts[(si + 1) % 12];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const l = Math.hypot(dx, dy);
      const t = ((pV[0] - a[0]) * dx + (pV[1] - a[1]) * dy) / (l * l);
      if (t > 0.01 && t < 0.99) {
        const px = a[0] + dx * t;
        const py = a[1] + dy * t;
        if (Math.hypot(pV[0] - px, pV[1] - py) < eps) {
          isBorder[vi] = 1;
          tangents[vi] = [dx / l, dy / l];
          break;
        }
      }
    }
  }

  return buildFromTriMesh(p, rnd, W, H, sideLen, verts, isBorder, tangents, rawTris);
}
