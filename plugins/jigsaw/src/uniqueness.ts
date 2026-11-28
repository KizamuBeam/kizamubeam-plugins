import { MIXED_SHAPES, resolveTabParams } from './tabs';
import type { ConcreteTabShape, InternalEdge, PieceDef, TabShapeParam } from './types';

interface EdgeSig {
  border: boolean;
  hasTab: boolean;
  dir: number; // +1 or -1 or 0
  shape: string;
  len: number;
  u: number; // tab center in mm from start of edge in piece's CCW direction
  w: number; // tab width in mm
  h: number; // tab depth in mm
  skew: number;
}

/** Build the cyclic edge signature of a piece from its CCW boundary references */
function pieceSignature(piece: PieceDef, edges: InternalEdge[]): EdgeSig[] {
  return piece.boundary.map((ref) => {
    if (ref.border) {
      return { border: true, hasTab: false, dir: 0, shape: 'B', len: ref.length, u: 0, w: 0, h: 0, skew: 0 };
    }
    const e = edges[ref.edgeId];
    if (!e.hasTab) {
      return { border: false, hasTab: false, dir: 0, shape: 'S', len: e.length, u: 0, w: 0, h: 0, skew: 0 };
    }
    const { c, w, h, skew } = resolveTabParams(e);
    return {
      border: false,
      hasTab: true,
      dir: ref.forward ? e.side : -e.side,
      shape: e.tabShape,
      len: e.length,
      u: ref.forward ? c : e.length - c,
      w,
      h,
      skew: ref.forward ? skew : -skew,
    };
  });
}

/** Rotation-canonical discrete key (border / tab-slot / shape) to bucket pieces in O(1) */
function canonicalDiscreteKey(sig: EdgeSig[]): string {
  const k = sig.length;
  const tok = sig.map((s) => (s.border ? 'B' : !s.hasTab ? 'S' : `${s.dir > 0 ? '+' : '-'}${s.shape[0]}`));
  let best = '';
  for (let r = 0; r < k; r++) {
    let cur = '';
    for (let i = 0; i < k; i++) cur += tok[(i + r) % k];
    if (r === 0 || cur < best) best = cur;
  }
  return `${k}:${best}`;
}

/**
 * Normalized physical mismatch distance between two edge signatures.
 * Returns >= 1.0 when the two edges are physically distinguishable (won't false-fit on wood).
 */
function edgeDistance(a: EdgeSig, b: EdgeSig): number {
  if (a.border !== b.border || a.hasTab !== b.hasTab || a.dir !== b.dir || a.shape !== b.shape) {
    return Infinity;
  }
  const avgL = Math.max(4, (a.len + b.len) * 0.5);
  const tolL = Math.max(0.9, avgL * 0.05);
  let d = Math.abs(a.len - b.len) / tolL;
  if (!a.hasTab) return d;
  const tolU = Math.max(0.7, avgL * 0.045);
  const tolW = Math.max(0.55, avgL * 0.04);
  const tolH = Math.max(0.45, avgL * 0.035);
  const tolSkew = 0.06;
  d = Math.max(
    d,
    Math.abs(a.u - b.u) / tolU,
    Math.abs(a.w - b.w) / tolW,
    Math.abs(a.h - b.h) / tolH,
    Math.abs(a.skew - b.skew) / tolSkew,
  );
  return d;
}

/** Minimum distance between two pieces over all cyclic rotations */
export function piecesCongruenceDistance(sigA: EdgeSig[], sigB: EdgeSig[]): number {
  const k = sigA.length;
  if (k !== sigB.length) return Infinity;
  let minRot = Infinity;
  for (let r = 0; r < k; r++) {
    let maxEdgeDiff = 0;
    for (let i = 0; i < k; i++) {
      const d = edgeDistance(sigA[i], sigB[(i + r) % k]);
      if (d > maxEdgeDiff) maxEdgeDiff = d;
      if (maxEdgeDiff >= minRot) break;
    }
    if (maxEdgeDiff < minRot) minRot = maxEdgeDiff;
  }
  return minRot;
}

/** Minimum non-trivial self-rotation distance of a piece (detects rotational self-symmetry) */
function selfSymmetryDistance(sig: EdgeSig[]): number {
  const k = sig.length;
  if (k <= 1) return Infinity;
  // Pieces without any tabbed edges cannot be differentiated by tab mutations
  if (!sig.some((s) => s.hasTab)) return Infinity;
  let minRot = Infinity;
  for (let r = 1; r < k; r++) {
    let maxEdgeDiff = 0;
    for (let i = 0; i < k; i++) {
      const d = edgeDistance(sig[i], sig[(i + r) % k]);
      if (d > maxEdgeDiff) maxEdgeDiff = d;
      if (maxEdgeDiff >= minRot) break;
    }
    if (maxEdgeDiff < minRot) minRot = maxEdgeDiff;
  }
  return minRot;
}

export interface UniquenessReport {
  total: number;
  unique: number;
  duplicatePairs: number;
  selfSymmetric: number;
}

/** Evaluate how many pieces are strictly unique across all rotations */
export function evaluateUniqueness(pieces: PieceDef[], edges: InternalEdge[]): UniquenessReport {
  const sigs = pieces.map((p) => pieceSignature(p, edges));
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < pieces.length; i++) {
    const key = canonicalDiscreteKey(sigs[i]);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(i);
  }
  const hasDup = new Uint8Array(pieces.length);
  let duplicatePairs = 0;
  for (const list of buckets.values()) {
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const i = list[a];
        const j = list[b];
        if (piecesCongruenceDistance(sigs[i], sigs[j]) < 1.0) {
          hasDup[i] = 1;
          hasDup[j] = 1;
          duplicatePairs++;
        }
      }
    }
  }
  let selfSymmetric = 0;
  for (let i = 0; i < pieces.length; i++) {
    if (selfSymmetryDistance(sigs[i]) < 1.0) selfSymmetric++;
  }
  let unique = 0;
  for (let i = 0; i < pieces.length; i++) if (!hasDup[i]) unique++;
  return { total: pieces.length, unique, duplicatePairs, selfSymmetric };
}

/**
 * Deterministically ensure every puzzle piece has unique geometry across all rotations
 * (and avoids rotational self-symmetry) by adjusting tab polarity, position, width, depth,
 * skew, and (in mixed mode) tab style.
 */
export function ensureUniquePieces(
  pieces: PieceDef[],
  edges: InternalEdge[],
  tabShapeParam: TabShapeParam,
  jitterPct: number,
  rnd: () => number,
): UniquenessReport {
  if (pieces.length <= 1 || edges.length === 0) {
    return evaluateUniqueness(pieces, edges);
  }
  // Ensure enough parameter range for physical distinguishability even when user sets jitter low
  const varAmt = Math.max(0.4, jitterPct / 100);
  const sigs = pieces.map((p) => pieceSignature(p, edges));
  const keys = sigs.map((s) => canonicalDiscreteKey(s));

  const bucketMap = new Map<string, Set<number>>();
  const addToBucket = (idx: number, key: string) => {
    let set = bucketMap.get(key);
    if (!set) {
      set = new Set();
      bucketMap.set(key, set);
    }
    set.add(idx);
  };
  for (let i = 0; i < pieces.length; i++) addToBucket(i, keys[i]);

  const updatePieceCache = (pi: number) => {
    if (pi < 0 || pi >= pieces.length) return;
    const oldKey = keys[pi];
    bucketMap.get(oldKey)?.delete(pi);
    sigs[pi] = pieceSignature(pieces[pi], edges);
    keys[pi] = canonicalDiscreteKey(sigs[pi]);
    addToBucket(pi, keys[pi]);
  };

  const pieceConflictScore = (pi: number): number => {
    if (pi < 0 || pi >= pieces.length) return 0;
    let score = 0;
    const bucket = bucketMap.get(keys[pi]);
    if (bucket) {
      for (const other of bucket) {
        if (other === pi) continue;
        const d = piecesCongruenceDistance(sigs[pi], sigs[other]);
        if (d < 1.0) score += 2.0 - d;
      }
    }
    const sd = selfSymmetryDistance(sigs[pi]);
    if (sd < 1.0) score += 0.6 * (1.0 - sd);
    return score;
  };

  const maxPasses = 36;
  for (let pass = 0; pass < maxPasses; pass++) {
    // Collect conflicting pieces
    const bad: number[] = [];
    for (let i = 0; i < pieces.length; i++) {
      if (pieceConflictScore(i) > 0) bad.push(i);
    }
    if (bad.length === 0) break;

    for (const pi of bad) {
      if (pieceConflictScore(pi) <= 0) continue;
      // Gather mutable tabbed edges of this piece
      const candEdges: number[] = [];
      for (const ref of pieces[pi].boundary) {
        if (!ref.border && edges[ref.edgeId].hasTab) candEdges.push(ref.edgeId);
      }
      if (candEdges.length === 0) continue;

      // Pick an edge (cycled with PRNG) and test several mutations; keep the lowest-conflict one
      const edgeId = candEdges[(pass + Math.floor(rnd() * candEdges.length)) % candEdges.length];
      const e = edges[edgeId];
      const orig = { side: e.side, pos: e.pos, wScale: e.wScale, hScale: e.hScale, skew: e.skew, tabShape: e.tabShape };
      const scoreNow = () => pieceConflictScore(e.pieceA) + (e.pieceB !== e.pieceA ? pieceConflictScore(e.pieceB) : 0);

      let bestScore = scoreNow();
      let bestState = { ...orig };

      // Try 6 deterministic candidates (including flipping polarity, shifting position, varying w/h/skew/shape)
      for (let t = 0; t < 6; t++) {
        e.side = t % 2 === 0 ? (orig.side === 1 ? -1 : 1) : orig.side;
        e.pos = 0.5 + (rnd() - 0.5) * 0.28 * varAmt;
        e.wScale = 1 + (rnd() - 0.5) * 0.34 * varAmt;
        e.hScale = 1 + (rnd() - 0.5) * 0.34 * varAmt;
        e.skew = (rnd() - 0.5) * 0.26 * varAmt;
        if (tabShapeParam === 'mixed') {
          e.tabShape = MIXED_SHAPES[Math.floor(rnd() * MIXED_SHAPES.length) % MIXED_SHAPES.length] as ConcreteTabShape;
        }
        if (e.validateEdge && !e.validateEdge(e)) continue;
        updatePieceCache(e.pieceA);
        updatePieceCache(e.pieceB);
        const s = scoreNow();
        if (s < bestScore) {
          bestScore = s;
          bestState = { side: e.side, pos: e.pos, wScale: e.wScale, hScale: e.hScale, skew: e.skew, tabShape: e.tabShape };
          if (bestScore === 0) break;
        }
      }

      // Apply best state found
      Object.assign(e, bestState);
      updatePieceCache(e.pieceA);
      updatePieceCache(e.pieceB);
    }
  }

  return evaluateUniqueness(pieces, edges);
}
