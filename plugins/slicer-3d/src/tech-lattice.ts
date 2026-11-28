import { host, type Issue, type Pose, type Region, type SubPath, type V3 } from '../../../sdk/ts';
import type { Axis3, BuiltPart, Frame3, SlicerParams, TechniqueResult, WorldModel } from './types';
import {
  AXIS_FRAMES,
  flatPolysToSubs,
  intervalsAtX,
  intervalsAtY,
  polyBoundsFlat,
  rectFlat,
  regionAreaMm2,
  shiftSubs,
  sliceWorld,
  slotFlat,
  splitRegionByLength,
  v3add,
  v3dot,
  worldRange,
} from './geom';
import { parseSpacingCurve, samplePositions } from './spacing';
import { modelCode, placePartLabel, puzzleCodeFor } from './labels';

/**
 * Technique 7: Band Lattice!
 * Hollow ring bands across X, Y, and/or Z, half-lapped where bands cross.
 * First family goes in whole; later families are split into slide-in arc halves with straight tongues
 * so every piece has a clear insertion path!
 */
export function buildBandLattice(wm: WorldModel, p: SlicerParams): TechniqueResult {
  const axes: Axis3[] =
    p.latticeAxes === 'xy' ? ['x', 'y'] : p.latticeAxes === 'xz' ? ['x', 'z'] : p.latticeAxes === 'yz' ? ['y', 'z'] : ['x', 'y', 'z'];

  const th = Math.max(0.2, p.thickness);
  const slotW = Math.max(0.2, th + p.play);
  const wall = Math.max(3, p.latticeWall);
  const minArea = Math.max(0.1, p.minArea);
  const curve = parseSpacingCurve(p.spacingData);
  const prefix = modelCode(p);

  const issues: Issue[] = [];
  const parts: BuiltPart[] = [];
  let openChains = 0;
  let serial = 0;

  interface FamilyData {
    axis: Axis3;
    frame: Frame3;
    positions: number[];
    regs: Region[];
    slots: number[][][];
  }

  const families: FamilyData[] = axes.map((ax) => {
    const frame = AXIS_FRAMES[ax];
    const [lo, hi] = worldRange(wm, frame.w);
    const positions = samplePositions(lo, hi, p.latticeCount, p.varySpacing, curve, 0.14);
    const sl = sliceWorld(wm, p, frame, positions);
    const regs = sl.layers.map((l) => {
      openChains += l.open;
      if (!l.region.length) return [];
      const inner = host.region({ op: 'offset', a: l.region, delta: -wall });
      return inner.length ? host.region({ op: 'difference', a: l.region, b: inner }) : l.region;
    });
    return {
      axis: ax,
      frame,
      positions,
      regs,
      slots: Array.from({ length: positions.length }, () => []),
    };
  });

  // Compute pairwise half-lap crossings between every pair of orthogonal families (fA assembled before fB)
  for (let fa = 0; fa < families.length; fa++) {
    for (let fb = fa + 1; fb < families.length; fb++) {
      const A = families[fa];
      const B = families[fb];
      // Shared coordinate axis between A and B is the remaining 3rd axis!
      // A has normal A.frame.w, B has normal B.frame.w
      const uA_has_wB = Math.abs(v3dot(A.frame.u, B.frame.w)) > 0.9;
      const sA_wB = uA_has_wB ? Math.sign(v3dot(A.frame.u, B.frame.w)) : Math.sign(v3dot(A.frame.v, B.frame.w));
      const uB_has_wA = Math.abs(v3dot(B.frame.u, A.frame.w)) > 0.9;
      const sB_wA = uB_has_wA ? Math.sign(v3dot(B.frame.u, A.frame.w)) : Math.sign(v3dot(B.frame.v, A.frame.w));

      for (let i = 0; i < A.positions.length; i++) {
        if (!A.regs[i].length) continue;
        for (let j = 0; j < B.positions.length; j++) {
          if (!B.regs[j].length) continue;

          // Position of B_j in A's 2D plane
          const posBinA = B.positions[j] * sA_wB;
          const ivA = uA_has_wB ? intervalsAtX(A.regs[i], posBinA) : intervalsAtY(A.regs[i], posBinA);
          // Position of A_i in B's 2D plane
          const posAinB = A.positions[i] * sB_wA;
          const ivB = uB_has_wA ? intervalsAtX(B.regs[j], posAinB) : intervalsAtY(B.regs[j], posAinB);
          if (!ivA.length || !ivB.length) continue;

          // Match overlapping crossing spans (each hollow ring typically crosses in 2 wall spans: top & bottom!)
          for (const [a0, a1] of ivA) {
            for (const [b0, b1] of ivB) {
              const lo = Math.max(a0, b0);
              const hi = Math.min(a1, b1);
              const len = hi - lo;
              if (len < Math.max(2, th * 0.8)) continue;
              const mid = (lo + hi) / 2;

              // Half-lap: A slotted from outer side (lo -> mid), B slotted from inner side (hi -> mid)
              if (uA_has_wB) {
                A.slots[i].push(slotFlat(posBinA, lo, mid, slotW, 0.2, 2));
              } else {
                A.slots[i].push(rectFlat(lo - 2, posBinA - slotW / 2, mid, posBinA + slotW / 2));
              }
              if (uB_has_wA) {
                B.slots[j].push(slotFlat(posAinB, hi, mid, slotW, 0.2, 2));
              } else {
                B.slots[j].push(rectFlat(mid, posAinB - slotW / 2, hi + 2, posAinB + slotW / 2));
              }
            }
          }
        }
      }
    }
  }

  // Emit parts: family 0 stays whole (unless > maxPiece), later families are cut into 2 slide-in arc halves with straight tongue!
  families.forEach((F, fIdx) => {
    const tag = F.axis.toUpperCase();
    for (let i = 0; i < F.positions.length; i++) {
      let reg = F.regs[i];
      if (!reg.length) continue;
      if (F.slots[i].length) {
        reg = host.region({ op: 'difference', a: reg, b: host.region({ op: 'loops', loops: F.slots[i] }) });
      }
      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: reg, delta: p.kerf / 2 }) : reg;

      // Split locked bands (family >= 1) into 2 slide-in halves, or split by maxPiece
      let subPieces: Region[];
      if (fIdx >= 1) {
        const b = polyBoundsFlat(kerfed);
        const span = Math.max(b.x1 - b.x0, b.y1 - b.y0);
        const splitLim = p.maxPiece > 0 ? Math.min(p.maxPiece, span * 0.55) : span * 0.55;
        subPieces = splitRegionByLength(kerfed, Math.max(12, splitLim), p.play, minArea);
      } else if (p.maxPiece > 0) {
        subPieces = splitRegionByLength(kerfed, p.maxPiece, p.play, minArea);
      } else {
        subPieces = [kerfed];
      }

      subPieces.forEach((pieceReg, pk) => {
        const cleaned = host.region({ op: 'clean', a: pieceReg, minArea });
        if (!cleaned.polys.length) return;
        const b = polyBoundsFlat(cleaned.polys);
        const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
        const suffix = subPieces.length > 1 ? String.fromCharCode(97 + (pk % 26)) : '';
        const key = `B${tag}-${i + 1}${suffix}`;
        const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
        serial++;
        const marks = p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [];

        const o: V3 = v3add(v3add(v3add([0, 0, 0], F.frame.u, cx), F.frame.v, cy), F.frame.w, F.positions[i] - th / 2);
        parts.push({
          key,
          label: `Band ${key}`,
          subs: flatPolysToSubs(cleaned.polys, cx, cy, true),
          marks,
          pose: { o, u: F.frame.u, v: F.frame.v, n: F.frame.w },
          areaMm2: regionAreaMm2(cleaned.polys),
          thickness: th,
          order: fIdx * 100 + i * 4 + pk,
          group: tag,
        });
      });
    }
  });

  if (parts.length === 0) issues.push({ level: 'error', code: 'empty-result' });

  return {
    parts,
    issues,
    coverage: parts.length > 0 ? 0.88 : 0,
    openChains,
    floatingCount: 0,
    assemblySteps: [
      `1. Erste Bandfamilie (B${axes[0].toUpperCase()}-1 …) als geschlossene Ringe bereitlegen.`,
      axes.length > 1
        ? `2. Teilbögen der Familie B${axes[1].toUpperCase()} von beiden Seiten gerade in die Überblattungen schieben und an den Zungen zusammenfügen.`
        : '2. Bänder ausrichten.',
      axes.length > 2
        ? `3. Zuletzt Teilbögen der dritten Familie (B${axes[2].toUpperCase()}) einsetzen.`
        : '3. Alle Überblattungen auf bündigen Sitz prüfen.',
    ],
    extraInfo: [
      ['info.latticeAxes', p.latticeAxes.toUpperCase()],
      ['info.ringWall', `${wall} mm`],
    ],
  };
}
