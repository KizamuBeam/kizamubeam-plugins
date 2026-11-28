import { mm } from '../../../sdk/ts';
import { buildShapeContour } from './shapes';
import { pickTabShape } from './tabs';
import type { InternalEdge, P, PieceDef, PieceEdgeRef, PuzzleLayout, V } from './types';

const SQRT3 = Math.sqrt(3);

// Six axial neighbor directions matching pointy-top hex edges k -> (k+1)%6 (angles 30, 90, 150, 210, 270, 330 deg)
const HEX_DIRS: [number, number][] = [
  [0, 1],   // k=0: bottom-right (60 deg)
  [-1, 1],  // k=1: bottom-left (120 deg)
  [-1, 0],  // k=2: left (180 deg)
  [0, -1],  // k=3: top-left (240 deg)
  [1, -1],  // k=4: top-right (300 deg)
  [1, 0],   // k=5: right (0 deg)
];

/**
 * Centered hexagonal wooden puzzle layout (N = 3*R*(R+1) + 1 pieces; R = 4 -> 61 pieces with 24 perimeter pieces).
 * Perimeter shared edges extend cleanly at 90° to the straight flat-top outer hexagon frame so there are
 * zero sawtooth gaps and every piece has equal area (~100% interior, ~100% side, ~96% corner).
 */
export function buildHexLayout(p: P, rnd: () => number): PuzzleLayout {
  const R = p.rings;
  const W = p.width;
  const apothem = (W * SQRT3) / 4; // half flat-to-flat height
  const H = 2 * apothem;
  // Equal-area cell circumradius: A = 3/4 * (2R + 1) * r
  const r = (4 * apothem) / (3 * (2 * R + 1));
  const cellFlat = SQRT3 * r;
  const j = p.jitter / 100;

  // Generate all axial cells in top-to-bottom, left-to-right reading order
  const cells: { id: number; q: number; s: number; cx: number; cy: number; ring: number }[] = [];
  const cellByKey = new Map<string, number>();
  for (let s = -R; s <= R; s++) {
    const qMin = Math.max(-R, -R - s);
    const qMax = Math.min(R, R - s);
    for (let q = qMin; q <= qMax; q++) {
      const id = cells.length;
      const cx = SQRT3 * r * (q + s / 2);
      const cy = 1.5 * r * s;
      const ring = Math.max(Math.abs(q), Math.abs(s), Math.abs(q + s));
      cells.push({ id, q, s, cx, cy, ring });
      cellByKey.set(`${q},${s}`, id);
    }
  }

  // Deduplicate hex vertices and track how many cluster cells touch each vertex
  const vertCoords: V[] = [];
  const vertCount: number[] = [];
  const vertKeyMap = new Map<string, number>();
  const quantScale = 1000 / Math.max(r, 1);

  const getVert = (x: number, y: number): number => {
    const key = `${Math.round(x * quantScale)},${Math.round(y * quantScale)}`;
    let idx = vertKeyMap.get(key);
    if (idx === undefined) {
      idx = vertCoords.length;
      vertCoords.push([x, y]);
      vertCount.push(0);
      vertKeyMap.set(key, idx);
    }
    return idx;
  };

  // Precompute the 6 vertex IDs for every hex cell
  const cellVerts: number[][] = [];
  for (const c of cells) {
    const vs: number[] = [];
    for (let k = 0; k < 6; k++) {
      const a = Math.PI / 6 + (k * Math.PI) / 3;
      const vid = getVert(c.cx + r * Math.cos(a), c.cy + r * Math.sin(a));
      vs.push(vid);
      vertCount[vid]++;
    }
    cellVerts.push(vs);
  }

  // Compute jittered coordinates:
  // - count === 3 (interior vertices): jitter in 2D
  // - count === 2 (perimeter valley vertices): extend straight to the flat outer hexagon side at 90°, jitter along side
  const finalCoords: V[] = vertCoords.map((v) => [v[0], v[1]]);
  const extendedVert = new Uint8Array(vertCoords.length);

  // First jitter interior vertices
  for (let i = 0; i < vertCoords.length; i++) {
    if (vertCount[i] === 3) {
      const dx = (rnd() - 0.5) * j * 0.24 * r;
      const dy = (rnd() - 0.5) * j * 0.24 * r;
      finalCoords[i] = [vertCoords[i][0] + dx, vertCoords[i][1] + dy];
    }
  }

  // Collect unique shared edges between adjacent cluster cells
  interface RawHexEdge {
    vA: number;
    vB: number;
    cellA: number;
    cellB: number;
  }
  const rawEdges: RawHexEdge[] = [];
  const edgeByPair = new Map<string, number>();

  for (const c of cells) {
    const vs = cellVerts[c.id];
    for (let k = 0; k < 6; k++) {
      const [dq, ds] = HEX_DIRS[k];
      const nb = cellByKey.get(`${c.q + dq},${c.s + ds}`);
      if (nb === undefined || nb < c.id) continue;
      const vA = vs[k];
      const vB = vs[(k + 1) % 6];
      const idx = rawEdges.length;
      rawEdges.push({ vA, vB, cellA: c.id, cellB: nb });
      edgeByPair.set(`${c.id},${nb}`, idx);
      edgeByPair.set(`${nb},${c.id}`, idx);
    }
  }

  // Extend every perimeter valley vertex (vertCount === 2) cleanly onto the outer flat-top hexagon side
  for (const re of rawEdges) {
    const cA = vertCount[re.vA];
    const cB = vertCount[re.vB];
    if ((cA === 2 && cB === 3) || (cA === 3 && cB === 2)) {
      const vVal = cA === 2 ? re.vA : re.vB;
      const vIn = cA === 2 ? re.vB : re.vA;
      if (!extendedVert[vVal]) {
        extendedVert[vVal] = 1;
        // Exact outward normal of this outer hexagon side is unit(vertCoords[vVal] - vertCoords[vIn])
        const vx = vertCoords[vVal][0] - vertCoords[vIn][0];
        const vy = vertCoords[vVal][1] - vertCoords[vIn][1];
        const vl = Math.hypot(vx, vy) || 1;
        const nx = vx / vl;
        const ny = vy / vl;
        // Project onto the outer hexagon side line p · n = apothem
        const curDot = vertCoords[vVal][0] * nx + vertCoords[vVal][1] * ny;
        const ext = apothem - curDot;
        // Slide slightly along the side tangent with jitter (stays strictly on the outer hexagon contour)
        const tx = -ny;
        const ty = nx;
        const slide = (rnd() - 0.5) * j * 0.22 * r;
        finalCoords[vVal] = [
          vertCoords[vVal][0] + nx * ext + tx * slide,
          vertCoords[vVal][1] + ny * ext + ty * slide,
        ];
      }
    }
  }

  // Build InternalEdge objects
  const baseTabW = (cellFlat * 0.88 * p.tab) / 100;
  const edges: InternalEdge[] = [];
  for (let i = 0; i < rawEdges.length; i++) {
    const re = rawEdges[i];
    const a = finalCoords[re.vA];
    const b = finalCoords[re.vB];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const isExt = extendedVert[re.vA] === 1 || extendedVert[re.vB] === 1;
    edges.push({
      id: i,
      vA: re.vA,
      vB: re.vB,
      a,
      b,
      length: L,
      pieceA: re.cellA,
      pieceB: re.cellB,
      side: rnd() < 0.5 ? 1 : -1,
      pos: 0.5 + (rnd() - 0.5) * j * 0.28,
      wScale: 1 + (rnd() - 0.5) * j * 0.3,
      hScale: 1 + (rnd() - 0.5) * j * 0.3,
      skew: (rnd() - 0.5) * j * 0.18,
      tabShape: pickTabShape(p.shape, rnd),
      hasTab: true,
      // Interior hex angles are 120°; perimeter extended edges meet the flat outer border at 90°
      cornerAngle: isExt ? Math.PI / 2 : (2 * Math.PI) / 3,
      baseTabW,
      endMargin: 0.14,
    });
  }

  // Build PieceDef with exact ordered boundary topology for rotation-invariant uniqueness checking
  const pieces: PieceDef[] = [];
  let perimeterPieces = 0;
  for (const c of cells) {
    const boundary: PieceEdgeRef[] = [];
    let borderSides = 0;
    for (let k = 0; k < 6; k++) {
      const [dq, ds] = HEX_DIRS[k];
      const nb = cellByKey.get(`${c.q + dq},${c.s + ds}`);
      if (nb !== undefined) {
        const eid = edgeByPair.get(`${c.id},${nb}`)!;
        const e = edges[eid];
        // Edge stored with cellA -> cellB along cellA's k -> k+1 direction
        const forward = e.pieceA === c.id;
        boundary.push({ border: false, edgeId: eid, forward, length: e.length });
      } else {
        borderSides++;
      }
    }
    // Perimeter pieces have either 1 straight outer border (side piece, 1 missing neighbor? Wait:
    // a side piece has 2 missing neighbors forming 1 flat border edge of length cellFlat;
    // a corner piece has 3 missing neighbors forming 2 flat border edges meeting at a 120° corner!)
    if (borderSides > 0) {
      perimeterPieces++;
      // Insert the straight outer border segment(s) in the exact cyclic gap where missing neighbors occur
      const ordered: PieceEdgeRef[] = [];
      let inGap = false;
      let gapLen = 0;
      // Find first internal edge index so the gap is contiguous
      let firstInt = 0;
      for (let k = 0; k < 6; k++) {
        const [dq, ds] = HEX_DIRS[k];
        if (cellByKey.has(`${c.q + dq},${c.s + ds}`)) {
          firstInt = k;
          break;
        }
      }
      for (let step = 0; step < 6; step++) {
        const k = (firstInt + step) % 6;
        const [dq, ds] = HEX_DIRS[k];
        const nb = cellByKey.get(`${c.q + dq},${c.s + ds}`);
        if (nb !== undefined) {
          if (inGap) {
            if (gapLen === 3) {
              // Corner piece: two straight outer edges meeting at 120°
              ordered.push({ border: true, length: cellFlat * 0.75 });
              ordered.push({ border: true, length: cellFlat * 0.75 });
            } else {
              // Side piece: one straight outer edge
              ordered.push({ border: true, length: cellFlat });
            }
            inGap = false;
            gapLen = 0;
          }
          const eid = edgeByPair.get(`${c.id},${nb}`)!;
          const e = edges[eid];
          ordered.push({ border: false, edgeId: eid, forward: e.pieceA === c.id, length: e.length });
        } else {
          inGap = true;
          gapLen++;
        }
      }
      if (inGap) {
        if (gapLen === 3) {
          ordered.push({ border: true, length: cellFlat * 0.75 });
          ordered.push({ border: true, length: cellFlat * 0.75 });
        } else {
          ordered.push({ border: true, length: cellFlat });
        }
      }
      pieces.push({ id: c.id, center: [c.cx, c.cy], boundary: ordered });
    } else {
      // Interior hex piece: average of its 6 jittered vertices for exact visual center
      const vs = cellVerts[c.id];
      let sx = 0;
      let sy = 0;
      for (const vid of vs) {
        sx += finalCoords[vid][0];
        sy += finalCoords[vid][1];
      }
      pieces.push({ id: c.id, center: [sx / 6, sy / 6], boundary });
    }
  }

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
