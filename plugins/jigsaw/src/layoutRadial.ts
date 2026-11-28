import { mm } from '../../../sdk/ts';
import { buildShapeContour, regularOctagonVertices } from './shapes';
import { buildEllipticalArcEdge, pickTabShape } from './tabs';
import type { InternalEdge, P, PieceDef, PieceEdgeRef, PuzzleLayout, V } from './types';

function ellipseArcLength(rx: number, ry: number, t0: number, t1: number): number {
  const N = 24;
  let sum = 0;
  let px = rx * Math.cos(t0);
  let py = ry * Math.sin(t0);
  for (let i = 1; i <= N; i++) {
    const t = t0 + ((t1 - t0) * i) / N;
    const x = rx * Math.cos(t);
    const y = ry * Math.sin(t);
    sum += Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  return sum;
}

/** Point on regular octagon of apothem `ap` at normalized perimeter parameter u in [0, 1) (8 sides) */
function octagonPointAtFraction(ap: number, frac: number): V {
  const verts = regularOctagonVertices(ap);
  const f = ((frac % 1) + 1) % 1;
  const scaled = f * 8;
  const sideIdx = Math.floor(scaled) % 8;
  const localT = scaled - Math.floor(scaled);
  const a = verts[sideIdx];
  const b = verts[(sideIdx + 1) % 8];
  return [a[0] + (b[0] - a[0]) * localT, a[1] + (b[1] - a[1]) * localT];
}

/**
 * Concentric radial puzzle layout supporting `circle`, `oval`, and `octagon`.
 * Uses power-of-two sector doubling (6, 12, 12, 24... for circle/oval; 8, 16, 16, 32... for octagon)
 * so every shared arc and spoke has clean proportions with zero sliver pieces.
 */
export function buildRadialLayout(p: P, rnd: () => number): PuzzleLayout {
  const isOct = p.boardShape === 'octagon';
  const isOval = p.boardShape === 'oval';
  const R = p.rings;
  const W = p.width;
  const H = isOval ? p.height : W;
  const rx = W / 2;
  const ry = H / 2;
  const j = p.jitter / 100;

  const baseSectors = isOct ? 8 : 6;
  const sectorCount = (ring: number): number => {
    if (ring === 0) return 1;
    // Double sector count whenever ring >= 2^k so arc widths stay in [1.05, 2.09] * dr
    const pow = Math.floor(Math.log2(ring));
    return baseSectors * Math.pow(2, pow);
  };

  // Normalized radii rho[0..R]: ring 0 is [0, rho[0]], ring k (1..R) is [rho[k-1], rho[k]], rho[R] = 1
  const rho: number[] = [];
  for (let k = 0; k <= R; k++) {
    rho.push((k + 1) / (R + 1));
  }

  // Assign piece IDs: 0 = center, then ring 1..R in angular order
  const ringStartPiece: number[] = [0];
  let totalPieces = 1;
  for (let k = 1; k <= R; k++) {
    ringStartPiece.push(totalPieces);
    totalPieces += sectorCount(k);
  }
  const pieceAt = (ring: number, sec: number): number => {
    if (ring === 0) return 0;
    const m = sectorCount(ring);
    return ringStartPiece[ring] + (((sec % m) + m) % m);
  };

  // Ring boundary k (k = 0..R-1) lies between ring k and ring k+1.
  // Its number of arc segments is sectorCount(k + 1) (which is always a multiple of sectorCount(k)!).
  // Outer perimeter is boundary k = R with sectorCount(R) vertices (for radial spokes to terminate on).
  const ringVertCount = (b: number): number => (b < R ? sectorCount(b + 1) : sectorCount(R));

  // Vertex indexing: vertex(b, i) for boundary b = 0..R, i = 0..ringVertCount(b)-1
  const vertBase: number[] = [];
  let nextVertId = 0;
  for (let b = 0; b <= R; b++) {
    vertBase.push(nextVertId);
    nextVertId += ringVertCount(b);
  }
  const vId = (b: number, i: number): number => {
    const m = ringVertCount(b);
    return vertBase[b] + (((i % m) + m) % m);
  };

  // Vertex positions (exact on circle/ellipse/octagon)
  const vPos = (b: number, i: number): V => {
    const m = ringVertCount(b);
    const frac = (((i % m) + m) % m) / m;
    const rad = rho[b];
    if (isOct) {
      return octagonPointAtFraction(rx * rad, frac);
    }
    const t = 2 * Math.PI * frac;
    return [rx * rad * Math.cos(t), ry * rad * Math.sin(t)];
  };

  const drMin = Math.min(rx, ry) / (R + 1);
  const baseTabW = (drMin * p.tab) / 100;
  const edges: InternalEdge[] = [];

  // Lookup tables so pieces can assemble their ordered CCW boundary references
  // ringArcEdge[b][i] = edgeId of arc i on boundary b (b = 0..R-1)
  const ringArcEdge: number[][] = [];
  // spokeEdge[k][s] = edgeId of radial spoke s in ring k (k = 1..R, s = 0..sectorCount(k)-1)
  const spokeEdge: number[][] = [[]];

  // 1) Concentric ring edges (b = 0..R-1, each ring forms a single continuous closed path via chainGroup)
  for (let b = 0; b < R; b++) {
    const mOut = sectorCount(b + 1);
    const mIn = sectorCount(b);
    const ratio = mOut / mIn; // 1, 2, or baseSectors (for b = 0)
    const rRx = rx * rho[b];
    const rRy = ry * rho[b];
    const rowEdges: number[] = [];

    for (let i = 0; i < mOut; i++) {
      const iNext = (i + 1) % mOut;
      const a = vPos(b, i);
      const bPt = vPos(b, iNext);
      const t0 = (2 * Math.PI * i) / mOut;
      const t1 = (2 * Math.PI * (i + 1)) / mOut;
      const L = isOct ? Math.hypot(bPt[0] - a[0], bPt[1] - a[1]) : ellipseArcLength(rRx, rRy, t0, t1);
      const innerPiece = b === 0 ? 0 : pieceAt(b, Math.floor(i / ratio));
      const outerPiece = pieceAt(b + 1, i);
      const eid = edges.length;

      const e: InternalEdge = {
        id: eid,
        vA: vId(b, i),
        vB: vId(b, iNext),
        a,
        b: bPt,
        length: L,
        pieceA: innerPiece,
        pieceB: outerPiece,
        side: rnd() < 0.5 ? 1 : -1,
        pos: 0.5 + (rnd() - 0.5) * j * 0.24,
        wScale: 1 + (rnd() - 0.5) * j * 0.28,
        hScale: 1 + (rnd() - 0.5) * j * 0.28,
        skew: (rnd() - 0.5) * j * 0.16,
        tabShape: pickTabShape(p.shape, rnd),
        hasTab: true,
        cornerAngle: isOct ? (3 * Math.PI) / 8 : Math.PI / 2,
        baseTabW,
        endMargin: 0.14,
        chainGroup: 1000 + b,
      };
      if (!isOct) {
        const d0x = -rRx * Math.sin(t0);
        const d0y = rRy * Math.cos(t0);
        const d0l = Math.hypot(d0x, d0y) || 1;
        const d1x = -rRx * Math.sin(t1);
        const d1y = rRy * Math.cos(t1);
        const d1l = Math.hypot(d1x, d1y) || 1;
        e.dirStart = [d0x / d0l, d0y / d0l];
        e.dirEnd = [d1x / d1l, d1y / d1l];
        e.buildNodes = (edge) => buildEllipticalArcEdge(rRx, rRy, t0, t1, edge);
      }
      edges.push(e);
      rowEdges.push(eid);
    }
    ringArcEdge.push(rowEdges);
  }

  // 2) Radial spoke edges (ring k = 1..R, spoke s = 0..sectorCount(k)-1)
  // Spoke s of ring k connects boundary k-1 (index s, since ringVertCount(k-1) == sectorCount(k))
  // to boundary k (index s * (ringVertCount(k) / sectorCount(k))).
  const maxSectors = sectorCount(R);
  for (let k = 1; k <= R; k++) {
    const mk = sectorCount(k);
    const mOuterBound = ringVertCount(k);
    const outMult = mOuterBound / mk;
    const rowSpokes: number[] = [];

    for (let s = 0; s < mk; s++) {
      const idxIn = s;
      const idxOut = s * outMult;
      const a = vPos(k - 1, idxIn);
      const bPt = vPos(k, idxOut);
      const L = Math.hypot(bPt[0] - a[0], bPt[1] - a[1]);
      // Spoke separates sector (s - 1) and sector s in ring k
      const leftPiece = pieceAt(k, s - 1);
      const rightPiece = pieceAt(k, s);
      const eid = edges.length;
      // Same angular ray gets the same chainGroup so continuous spokes chain straight from inner ring to outer edge
      const rayGroup = 2000 + Math.round((s * maxSectors) / mk);
      edges.push({
        id: eid,
        vA: vId(k - 1, idxIn),
        vB: vId(k, idxOut),
        a,
        b: bPt,
        length: L,
        pieceA: leftPiece,
        pieceB: rightPiece,
        side: rnd() < 0.5 ? 1 : -1,
        pos: 0.5 + (rnd() - 0.5) * j * 0.24,
        wScale: 1 + (rnd() - 0.5) * j * 0.28,
        hScale: 1 + (rnd() - 0.5) * j * 0.28,
        skew: (rnd() - 0.5) * j * 0.16,
        tabShape: pickTabShape(p.shape, rnd),
        hasTab: true,
        cornerAngle: isOct ? (3 * Math.PI) / 8 : Math.PI / 2,
        baseTabW,
        endMargin: 0.14,
        chainGroup: rayGroup,
      });
      rowSpokes.push(eid);
    }
    spokeEdge.push(rowSpokes);
  }

  // 3) Piece definitions (center + all ring sectors)
  const pieces: PieceDef[] = [];
  // Center piece (id = 0): bounded by all arcs of boundary 0
  const centerBoundary: PieceEdgeRef[] = ringArcEdge[0].map((eid) => ({
    border: false,
    edgeId: eid,
    forward: true,
    length: edges[eid].length,
  }));
  pieces.push({ id: 0, center: [0, 0], boundary: centerBoundary });

  for (let k = 1; k <= R; k++) {
    const mk = sectorCount(k);
    const outRatio = k < R ? sectorCount(k + 1) / mk : 1;
    const midRho = (rho[k - 1] + rho[k]) * 0.5;
    for (let s = 0; s < mk; s++) {
      const boundary: PieceEdgeRef[] = [];
      // Inner arc (on boundary k-1, traversed in reverse relative to outer piece)
      const innerArc = ringArcEdge[k - 1][s];
      boundary.push({ border: false, edgeId: innerArc, forward: false, length: edges[innerArc].length });
      // Start spoke (spoke s, from inner to outer)
      const spStart = spokeEdge[k][s];
      boundary.push({ border: false, edgeId: spStart, forward: true, length: edges[spStart].length });
      // Outer arc(s)
      if (k < R) {
        for (let sub = 0; sub < outRatio; sub++) {
          const oe = ringArcEdge[k][s * outRatio + sub];
          boundary.push({ border: false, edgeId: oe, forward: true, length: edges[oe].length });
        }
      } else {
        const a = vPos(R, s);
        const bPt = vPos(R, (s + 1) % mk);
        const t0 = (2 * Math.PI * s) / mk;
        const t1 = (2 * Math.PI * (s + 1)) / mk;
        const outerL = isOct ? Math.hypot(bPt[0] - a[0], bPt[1] - a[1]) : ellipseArcLength(rx, ry, t0, t1);
        boundary.push({ border: true, length: outerL });
      }
      // End spoke (spoke (s+1)%mk, from outer to inner -> reverse)
      const spEnd = spokeEdge[k][(s + 1) % mk];
      boundary.push({ border: false, edgeId: spEnd, forward: false, length: edges[spEnd].length });

      // Visual centroid at mid-radius and mid-angle
      const midFrac = (s + 0.5) / mk;
      let center: V;
      if (isOct) {
        center = octagonPointAtFraction(rx * midRho, midFrac);
      } else {
        const tMid = 2 * Math.PI * midFrac;
        center = [rx * midRho * Math.cos(tMid), ry * midRho * Math.sin(tMid)];
      }
      pieces.push({ id: pieceAt(k, s), center, boundary });
    }
  }

  // Minimum characteristic cell dimension (shortest arc or radial step)
  const minArc = isOct ? (2 * rx * rho[0] * Math.tan(Math.PI / 8)) : (2 * Math.PI * Math.min(rx, ry) * rho[0]) / baseSectors;
  const minCell = Math.min(drMin, minArc);

  return {
    outer: buildShapeContour(p, 0),
    outerW: W,
    outerH: H,
    edges,
    pieces,
    pieceSizeLabel: `${mm(drMin)} mm`,
    minCell,
    perimeterPieces: sectorCount(R),
  };
}
