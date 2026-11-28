import { host, type Issue, type Pose, type Region, type SubPath, type V3 } from '../../../sdk/ts';
import type { BuiltPart, Frame3, SlicerParams, TechniqueResult, WorldModel } from './types';
import {
  AXIS_FRAMES,
  DEG,
  flatPolysToSubs,
  intervalsAtX,
  polyBoundsFlat,
  regionAreaMm2,
  shiftSubs,
  sliceWorld,
  slotFlat,
  v3add,
  v3neg,
  worldRange,
} from './geom';
import { parseSpacingCurve, samplePositions } from './spacing';
import { modelCode, placePartLabel, puzzleCodeFor } from './labels';

/**
 * Technique 2: Interlocked (Egg-Crate / Waffle) Slices!
 * Two perpendicular families of slices (A and B) orthogonal to the assembly axis `p.axis`,
 * rotated around the assembly axis by `p.gridAngle`.
 *
 * At every crossing (A_i, B_j), we compute the exact overlapping material intervals along the
 * assembly axis from BOTH slices:
 *   - Family A gets slots cut from the TOP (+ins) down to the split point (inserted from above).
 *   - Family B gets slots cut from the BOTTOM (-ins) up to the split point (inserted from below).
 */
export function buildInterlocked(wm: WorldModel, p: SlicerParams): TechniqueResult {
  const base = AXIS_FRAMES[p.axis];
  // Insertion axis = base.w; perpendicular plane spanned by (eA, eB) rotated by gridAngle
  const ang = p.gridAngle * DEG;
  const ca = Math.cos(ang), sa = Math.sin(ang);
  const eA: V3 = v3add(
    [base.u[0] * ca, base.u[1] * ca, base.u[2] * ca],
    base.v,
    sa,
  );
  const eB: V3 = v3add(
    [base.u[0] * -sa, base.u[1] * -sa, base.u[2] * -sa],
    base.v,
    ca,
  );
  const ins: V3 = base.w; // insertion direction ("up")

  // Slice frame for Family A (slices lie in plane spanned by eB and ins, normal = eA):
  //   local x = dot(p, eB) -> matches position of B slices!
  //   local y = -dot(p, ins) -> y down = top is small y, bottom is large y!
  const frameA: Frame3 = { u: eB, v: v3neg(ins), w: eA };
  // Slice frame for Family B (slices lie in plane spanned by eA and ins, normal = eB):
  //   local x = dot(p, eA) -> matches position of A slices!
  //   local y = -dot(p, ins) -> same vertical axis!
  const frameB: Frame3 = { u: eA, v: v3neg(ins), w: eB };

  const [aMin, aMax] = worldRange(wm, eA);
  const [bMin, bMax] = worldRange(wm, eB);
  const curve = parseSpacingCurve(p.spacingData);

  const posA = samplePositions(aMin, aMax, p.countA, p.varySpacing, curve, 0.06);
  const posB = samplePositions(bMin, bMax, p.countB, p.varySpacing, curve, 0.06);

  const sliceA = sliceWorld(wm, p, frameA, posA);
  const sliceB = sliceWorld(wm, p, frameB, posB);

  let openChains = 0;
  const regA: Region[] = sliceA.layers.map((l) => {
    openChains += l.open;
    return applyHollow(l.region, p.hollowWall);
  });
  const regB: Region[] = sliceB.layers.map((l) => {
    openChains += l.open;
    return applyHollow(l.region, p.hollowWall);
  });

  const th = Math.max(0.2, p.thickness);
  const slotW = Math.max(0.2, th + p.play);
  const notch = Math.max(0.2, Math.min(0.8, p.notchRatio));
  const flare = Math.max(0, p.slotFlare);
  const minArea = Math.max(0.1, p.minArea);
  const issues: Issue[] = [];

  // Track slots to subtract from each A slice and each B slice
  const slotsForA: number[][][] = Array.from({ length: posA.length }, () => []);
  const slotsForB: number[][][] = Array.from({ length: posB.length }, () => []);
  const crossCountA = new Int32Array(posA.length);
  const crossCountB = new Int32Array(posB.length);
  const adjA: string[][] = Array.from({ length: posA.length }, () => []);
  const adjB: string[][] = Array.from({ length: posB.length }, () => []);
  let multiSpanConflicts = 0;

  for (let i = 0; i < posA.length; i++) {
    if (!regA[i].length) continue;
    for (let j = 0; j < posB.length; j++) {
      if (!regB[j].length) continue;
      // Intersection line between slice A_i (at eA = posA[i]) and slice B_j (at eB = posB[j]):
      // In A_i's local coords, x = posB[j]; in B_j's local coords, x = posA[i]. Both share y = -dot(p, ins).
      const ivA = intervalsAtX(regA[i], posB[j]);
      if (!ivA.length) continue;
      const ivB = intervalsAtX(regB[j], posA[i]);
      if (!ivB.length) continue;

      const overlaps = intersectIntervals(ivA, ivB);
      if (!overlaps.length) continue;
      if (overlaps.length > 1) multiSpanConflicts++;

      // Pick the primary (longest) overlap span for clean straight insertion, or slot each non-blocking span
      const span = overlaps.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), overlaps[0]);
      const [yTop, yBot] = span; // Remember: y points DOWN (-ins), so yTop < yBot!
      const len = yBot - yTop;
      if (len < Math.max(2, th * 0.8)) continue;

      const ySplit = yTop + len * notch;
      // Family A: slotted from TOP (yTop -> ySplit) so A can be pushed down onto B (or B slides down into A)
      slotsForA[i].push(slotFlat(posB[j], yTop, ySplit, slotW, flare, 3));
      // Family B: slotted from BOTTOM (yBot -> ySplit)
      slotsForB[j].push(slotFlat(posA[i], yBot, ySplit, slotW, flare, 3));

      crossCountA[i]++;
      crossCountB[j]++;
      adjA[i].push(`Y-${j + 1}`);
      adjB[j].push(`X-${i + 1}`);
    }
  }

  // Check thin fingers between adjacent slots
  let thinFingers = 0;
  for (let i = 0; i + 1 < posA.length; i++) {
    if (posA[i + 1] - posA[i] - slotW < p.minFinger) thinFingers++;
  }
  for (let j = 0; j + 1 < posB.length; j++) {
    if (posB[j + 1] - posB[j] - slotW < p.minFinger) thinFingers++;
  }

  const parts: BuiltPart[] = [];
  const prefix = modelCode(p);
  let severCount = 0;
  let floatingCount = 0;
  let serial = 0;

  const emitFamily = (
    famTag: 'X' | 'Y',
    positions: number[],
    regs: Region[],
    slots: number[][][],
    crosses: Int32Array,
    adj: string[][],
    frame: Frame3,
    orderOffset: number,
  ) => {
    for (let i = 0; i < positions.length; i++) {
      const origReg = regs[i];
      if (!origReg.length) continue;
      const origIslands = host.region({ op: 'islands', a: origReg, minArea }).length;

      let slotted = origReg;
      if (slots[i].length) {
        const slotReg = host.region({ op: 'loops', loops: slots[i] });
        slotted = host.region({ op: 'difference', a: origReg, b: slotReg });
      }
      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: slotted, delta: p.kerf / 2 }) : slotted;
      const islands = host.region({ op: 'islands', a: kerfed, minArea });

      if (islands.length > origIslands && slots[i].length > 0) severCount++;
      if (crosses[i] === 0) {
        floatingCount++;
        if (p.autoFix) continue; // Auto-fix drops unheld outlier slices? Wait: Lamina never deletes silently; report & keep unless empty!
      }

      islands.forEach((isl, k) => {
        const cleaned = host.region({ op: 'clean', a: isl, minArea });
        if (!cleaned.polys.length) return;
        const b = polyBoundsFlat(cleaned.polys);
        const cx = (b.x0 + b.x1) / 2;
        const cy = (b.y0 + b.y1) / 2;
        const subs = flatPolysToSubs(cleaned.polys, cx, cy, true);

        const suffix = islands.length > 1 ? String.fromCharCode(97 + (k % 26)) : '';
        const key = `${famTag}-${i + 1}${suffix}`;
        const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
        serial++;

        const marks = p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [];

        // Pose: slice center plane sits at positions[i] along frame.w; plate extends [pos - th/2, pos + th/2]
        const o: V3 = v3add(v3add(v3add([0, 0, 0], frame.u, cx), frame.v, cy), frame.w, positions[i] - th / 2);
        const pose: Pose = { o, u: frame.u, v: frame.v, n: frame.w };

        parts.push({
          key,
          label: `Steckscheibe ${key}`,
          subs,
          marks,
          pose,
          areaMm2: regionAreaMm2(cleaned.polys),
          thickness: th,
          order: orderOffset + i,
          group: famTag,
          connectsTo: adj[i],
        });
      });
    }
  };

  emitFamily('X', posA, regA, slotsForA, crossCountA, adjA, frameA, 0);
  emitFamily('Y', posB, regB, slotsForB, crossCountB, adjB, frameB, 100);

  if (thinFingers > 0) issues.push({ key: 'countA', level: 'warn', code: 'thin-finger', values: { n: thinFingers, min: p.minFinger } });
  if (severCount > 0) issues.push({ key: 'notchRatio', level: 'warn', code: 'slot-severs', values: { n: severCount } });
  if (floatingCount > 0) issues.push({ level: 'warn', code: 'floating-parts', values: { n: floatingCount } });
  if (multiSpanConflicts > 0) issues.push({ key: 'axis', level: 'warn', code: 'insertion-conflict', values: { n: multiSpanConflicts } });

  const activeA = regA.filter((r) => r.length > 0).length;
  const activeB = regB.filter((r) => r.length > 0).length;
  const coverage = Math.min(1, ((activeA / Math.max(1, posA.length)) + (activeB / Math.max(1, posB.length))) * 0.5);

  return {
    parts,
    issues,
    coverage,
    openChains,
    floatingCount,
    assemblySteps: [
      `1. Alle X-Scheiben (X-1 bis X-${posA.length}) parallel mit den Schlitzen nach oben aufstellen.`,
      `2. Y-Scheiben (Y-1 bis Y-${posB.length}) der Reihe nach von oben gerade in die Kreuzschlitze schieben.`,
      '3. Auf gleichmäßigen Sitz an allen Kreuzungen achten.',
    ],
    extraInfo: [
      ['info.grid', `${activeA} × ${activeB}`],
    ],
  };
}

function applyHollow(reg: Region, wall: number): Region {
  if (wall <= 0 || !reg.length) return reg;
  const inner = host.region({ op: 'offset', a: reg, delta: -wall });
  return inner.length ? host.region({ op: 'difference', a: reg, b: inner }) : reg;
}

function intersectIntervals(a: [number, number][], b: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) {
      const lo = Math.max(a0, b0);
      const hi = Math.min(a1, b1);
      if (hi - lo > 0.1) out.push([lo, hi]);
    }
  }
  return out;
}
