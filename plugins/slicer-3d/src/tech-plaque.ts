import { host, type Issue, type Pose, type Region, type SubPath, type V3 } from '../../../sdk/ts';
import type { BuiltPart, Face6, Frame3, PlaqueShape, SlicerParams, TechniqueResult, WorldModel } from './types';
import {
  circleFlat,
  DEG,
  flatPolysToSubs,
  intervalsAtX,
  polyBoundsFlat,
  rectFlat,
  regionAreaMm2,
  shiftSubs,
  sliceWorld,
  slotFlat,
  v3add,
  v3cross,
  v3dot,
  v3neg,
  v3norm,
  v3scale,
  worldRange,
} from './geom';
import { parseSpacingCurve, sampleAngles, samplePositions } from './spacing';
import { modelCode, placePartLabel, puzzleCodeFor, singleStrokeLabel } from './labels';

/** Back-plate frame where w points FROM the back plate OUTWARD through the relief */
export const FACE_FRAMES: Record<Face6, Frame3> = {
  bottom: { u: [1, 0, 0], v: [0, -1, 0], w: [0, 0, 1] },
  top: { u: [1, 0, 0], v: [0, 1, 0], w: [0, 0, -1] },
  front: { u: [1, 0, 0], v: [0, 0, -1], w: [0, 1, 0] },
  back: { u: [-1, 0, 0], v: [0, 0, -1], w: [0, -1, 0] },
  left: { u: [0, 1, 0], v: [0, 0, -1], w: [1, 0, 0] },
  right: { u: [0, -1, 0], v: [0, 0, -1], w: [-1, 0, 0] },
};

/**
 * Technique 6: Plaque (Wall Relief on a Back Plate)!
 * The model is cut off at a flat back plate (`plaqueBack`, sunk by `plaqueSink`).
 * Standing slices (parallel, radial, or crossed) carry through-tenon teeth that plug flush into
 * matching through-slots in the shaped back plate (circle, ellipse, rect, rounded, hex, shield, or model silhouette).
 */
export function buildPlaque(wm: WorldModel, p: SlicerParams): TechniqueResult {
  const bpFrame = FACE_FRAMES[p.plaqueBack];
  const [wMin, wMax] = worldRange(wm, bpFrame.w);
  const spanW = Math.max(1, wMax - wMin);
  const sink = Math.max(0, Math.min(spanW * 0.85, p.plaqueSink));
  const plateW = wMin + sink; // Position of the front face of the back plate along bpFrame.w

  const th = Math.max(0.2, p.thickness);
  const plateTh = p.plaqueThickness > 0 ? p.plaqueThickness : th;
  const slotW = Math.max(0.2, th + p.play);
  const toothW = Math.max(3, p.toothWidth);
  const minArea = Math.max(0.1, p.minArea);
  const curve = parseSpacingCurve(p.spacingData);
  const prefix = modelCode(p);

  const [uMin, uMax] = worldRange(wm, bpFrame.u);
  const [vMin, vMax] = worldRange(wm, bpFrame.v);
  const cu = (uMin + uMax) / 2;
  const cv = (vMin + vMax) / 2;

  const issues: Issue[] = [];
  const parts: BuiltPart[] = [];
  let openChains = 0;
  let floatingCount = 0;
  let serial = 0;

  // Slice model at plate plane to get silhouette (for silhouette plate shape & footprint)
  const plateSlice = sliceWorld(wm, p, bpFrame, [Math.min(wMax - 0.1, plateW + 0.5)]);
  openChains += plateSlice.layers[0].open;

  // Build back plate outline in bpFrame (u, v)
  let backReg = buildBackPlateRegion(p.plaqueShape, uMin, uMax, vMin, vMax, p.plaqueMargin, plateSlice.layers[0].region);
  const backSlots: number[][] = [];
  const backSlotLabels: { x: number; y: number; text: string }[] = [];

  // Standing slice helper: cuts slice in `sFrame` (where sFrame.v = -bpFrame.w, so y = -w; front of plate is at y = -plateW)
  // Clips to relief in front of plate (w >= plateW => y <= -plateW), adds through-tenon teeth extending to y = -plateW + plateTh,
  // and records matching through-slots in `backSlots`!
  const makeTeethAndSlots = (
    sliceReg: Region,
    sliceTag: string,
    toBackUV: (xLocal: number) => [number, number],
    backDir: [number, number],
  ): { withTeeth: Region; toothCount: number } => {
    // Clip slice to in front of plate (y <= -plateW)
    const b = polyBoundsFlat(sliceReg);
    const clip = host.region({
      op: 'loops',
      loops: [rectFlat(b.x0 - 5, b.y0 - 5, b.x1 + 5, -plateW)],
    });
    let clipped = host.region({ op: 'intersection', a: sliceReg, b: clip });
    if (!clipped.length) return { withTeeth: [], toothCount: 0 };

    // Find contact spans right in front of the plate (y = -plateW - 0.5)
    const contactSpans = intervalsAtYFlat(clipped, -plateW - 0.5);
    if (!contactSpans.length) return { withTeeth: clipped, toothCount: 0 };

    const toothLoops: number[][] = [];
    let toothCount = 0;
    const dx = backDir[0], dy = backDir[1];
    const nx = -dy, ny = dx;

    for (const [x0, x1] of contactSpans) {
      const span = x1 - x0;
      if (span < toothW + 2) continue;
      // Place 1 to 4 evenly distributed teeth along contact span
      const nTeeth = Math.max(1, Math.min(4, Math.floor((span - 4) / (toothW * 2.2))));
      for (let t = 0; t < nTeeth; t++) {
        const cx = x0 + ((t + 1) / (nTeeth + 1)) * span;
        const tw = Math.min(toothW, span * 0.45);
        // Tenon tooth extends into the back plate from y = -plateW - 0.2 to y = -plateW + plateTh
        toothLoops.push(rectFlat(cx - tw / 2, -plateW - 0.2, cx + tw / 2, -plateW + plateTh));

        // Matching through-slot on the back plate (length = tw + play, width = slotW)
        const [bu, bv] = toBackUV(cx);
        const hl = (tw + p.play) / 2;
        const hw = slotW / 2;
        backSlots.push([
          bu - dx * hl - nx * hw, bv - dy * hl - ny * hw,
          bu + dx * hl - nx * hw, bv + dy * hl - ny * hw,
          bu + dx * hl + nx * hw, bv + dy * hl + ny * hw,
          bu - dx * hl + nx * hw, bv - dy * hl + ny * hw,
        ]);
        if (t === 0) backSlotLabels.push({ x: bu + nx * (hw + 3.2), y: bv + ny * (hw + 3.2), text: sliceTag });
        toothCount++;
      }
    }

    if (toothLoops.length) {
      clipped = host.region({ op: 'union', a: clipped, b: host.region({ op: 'loops', loops: toothLoops }) });
    }
    return { withTeeth: clipped, toothCount };
  };

  if (p.plaqueLayout === 'parallel' || p.plaqueLayout === 'crossed') {
    // Primary slices along bpFrame.u (standing perpendicular to u, spanning v × w)
    const frameA: Frame3 = { u: bpFrame.v, v: v3neg(bpFrame.w), w: bpFrame.u };
    const posA = samplePositions(uMin, uMax, p.plaqueCount, p.varySpacing, curve, 0.08);
    const slA = sliceWorld(wm, p, frameA, posA);

    // Optional crossing slices along bpFrame.v for 'crossed' layout
    const frameB: Frame3 = { u: bpFrame.u, v: v3neg(bpFrame.w), w: bpFrame.v };
    const posB = p.plaqueLayout === 'crossed' ? samplePositions(vMin, vMax, p.plaqueCountB, false, curve, 0.12) : [];
    const slB = posB.length ? sliceWorld(wm, p, frameB, posB) : { layers: [] };

    const regsA = slA.layers.map((l) => {
      openChains += l.open;
      return l.region;
    });
    const regsB = slB.layers.map((l) => {
      openChains += l.open;
      return l.region;
    });

    // Crossed half-lap slots between A and B if crossed layout!
    const slotsA: number[][][] = Array.from({ length: posA.length }, () => []);
    const slotsB: number[][][] = Array.from({ length: posB.length }, () => []);
    if (p.plaqueLayout === 'crossed') {
      for (let i = 0; i < posA.length; i++) {
        if (!regsA[i].length) continue;
        for (let j = 0; j < posB.length; j++) {
          if (!regsB[j].length) continue;
          const ivA = intervalsAtX(regsA[i], posB[j]).map(([y0, y1]): [number, number] => [y0, Math.min(y1, -plateW)]).filter(([y0, y1]) => y1 - y0 > 2);
          const ivB = intervalsAtX(regsB[j], posA[i]).map(([y0, y1]): [number, number] => [y0, Math.min(y1, -plateW)]).filter(([y0, y1]) => y1 - y0 > 2);
          if (!ivA.length || !ivB.length) continue;
          const yTop = Math.max(ivA[0][0], ivB[0][0]);
          const yBot = Math.min(ivA[0][1], ivB[0][1]);
          if (yBot - yTop < Math.max(2, th)) continue;
          const yMid = (yTop + yBot) / 2;
          // A goes into plate first (slotted from top); B slides onto A (slotted from bottom)
          slotsA[i].push(slotFlat(posB[j], yTop, yMid, slotW, 0.25, 2));
          slotsB[j].push(slotFlat(posA[i], yBot, yMid, slotW, 0.25, 2));
        }
      }
    }

    // Emit family A
    posA.forEach((uPos, i) => {
      let r = regsA[i];
      if (!r.length) return;
      if (slotsA[i].length) r = host.region({ op: 'difference', a: r, b: host.region({ op: 'loops', loops: slotsA[i] }) });
      const key = `Q-${i + 1}`;
      const { withTeeth, toothCount } = makeTeethAndSlots(r, key, (vLocal) => [uPos, vLocal], [0, 1]);
      if (!withTeeth.length) return;
      if (toothCount === 0) floatingCount++;
      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: withTeeth, delta: p.kerf / 2 }) : withTeeth;
      const cleaned = host.region({ op: 'clean', a: kerfed, minArea });
      if (!cleaned.polys.length) return;
      const b = polyBoundsFlat(cleaned.polys);
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
      const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
      serial++;
      const o: V3 = v3add(v3add(v3add([0, 0, 0], frameA.u, cx), frameA.v, cy), frameA.w, uPos - th / 2);
      parts.push({
        key,
        label: `Plaketten-Scheibe ${key}`,
        subs: flatPolysToSubs(cleaned.polys, cx, cy, true),
        marks: p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [],
        pose: { o, u: frameA.u, v: frameA.v, n: frameA.w },
        areaMm2: regionAreaMm2(cleaned.polys),
        thickness: th,
        order: 10 + i,
        connectsTo: ['BACK'],
      });
    });

    // Emit family B (crossed)
    posB.forEach((vPos, j) => {
      let r = regsB[j];
      if (!r.length) return;
      if (slotsB[j].length) r = host.region({ op: 'difference', a: r, b: host.region({ op: 'loops', loops: slotsB[j] }) });
      const key = `QC-${j + 1}`;
      const { withTeeth, toothCount } = makeTeethAndSlots(r, key, (uLocal) => [uLocal, vPos], [1, 0]);
      if (!withTeeth.length) return;
      if (toothCount === 0 && slotsB[j].length === 0) floatingCount++;
      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: withTeeth, delta: p.kerf / 2 }) : withTeeth;
      const cleaned = host.region({ op: 'clean', a: kerfed, minArea });
      if (!cleaned.polys.length) return;
      const b = polyBoundsFlat(cleaned.polys);
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
      const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
      serial++;
      const o: V3 = v3add(v3add(v3add([0, 0, 0], frameB.u, cx), frameB.v, cy), frameB.w, vPos - th / 2);
      parts.push({
        key,
        label: `Quer-Scheibe ${key}`,
        subs: flatPolysToSubs(cleaned.polys, cx, cy, true),
        marks: p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [],
        pose: { o, u: frameB.u, v: frameB.v, n: frameB.w },
        areaMm2: regionAreaMm2(cleaned.polys),
        thickness: th,
        order: 100 + j,
        connectsTo: ['BACK'],
      });
    });
  } else {
    // Radial plaque layout: half-slices fanning out from center (cu, cv)
    const angles = sampleAngles(p.plaqueCount, Math.PI * 2, p.varySpacing, curve);
    const center3 = v3add(v3scale(bpFrame.u, cu), bpFrame.v, cv);
    const coreR = Math.max(th * 1.5, (slotW / 2) / Math.max(0.1, Math.sin(Math.PI / Math.max(3, p.plaqueCount))) + 1.5);

    angles.forEach((a, i) => {
      const ca = Math.cos(a), sa = Math.sin(a);
      const rDir = v3add(v3scale(bpFrame.u, ca), bpFrame.v, sa);
      const nDir = v3norm(v3cross(bpFrame.w, rDir));
      const finFrame: Frame3 = { u: rDir, v: v3neg(bpFrame.w), w: nDir };
      const planeH = v3dot(center3, nDir);
      const sl = sliceWorld(wm, p, finFrame, [planeH]);
      openChains += sl.layers[0].open;
      let r = sl.layers[0].region;
      if (!r.length) return;
      const rOrig = v3dot(center3, rDir);
      const b0 = polyBoundsFlat(r);
      r = host.region({
        op: 'intersection',
        a: r,
        b: host.region({ op: 'loops', loops: [rectFlat(rOrig + coreR, b0.y0 - 2, Math.max(b0.x1 + 5, rOrig + coreR + 1), -plateW)] }),
      });
      if (!r.length) return;

      const key = `QR-${i + 1}`;
      const { withTeeth, toothCount } = makeTeethAndSlots(
        r,
        key,
        (rLocal) => [cu + (rLocal - rOrig) * ca, cv + (rLocal - rOrig) * sa],
        [ca, sa],
      );
      if (!withTeeth.length) return;
      if (toothCount === 0) floatingCount++;
      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: withTeeth, delta: p.kerf / 2 }) : withTeeth;
      const cleaned = host.region({ op: 'clean', a: kerfed, minArea });
      if (!cleaned.polys.length) return;
      const b = polyBoundsFlat(cleaned.polys);
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
      const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
      serial++;
      const o: V3 = v3add(v3add(v3add([0, 0, 0], finFrame.u, cx), finFrame.v, cy), finFrame.w, planeH - th / 2);
      parts.push({
        key,
        label: `Radial-Plakette ${key}`,
        subs: flatPolysToSubs(cleaned.polys, cx, cy, true),
        marks: p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [],
        pose: { o, u: finFrame.u, v: finFrame.v, n: finFrame.w },
        areaMm2: regionAreaMm2(cleaned.polys),
        thickness: th,
        order: 10 + i,
        connectsTo: ['BACK'],
      });
    });
  }

  // Subtract through-slots from back plate & emit BACK part (on page 1 if different thickness!)
  if (backSlots.length) {
    backReg = host.region({ op: 'difference', a: backReg, b: host.region({ op: 'loops', loops: backSlots }) });
  }
  const backKerfed = p.kerf > 0 ? host.region({ op: 'offset', a: backReg, delta: p.kerf / 2 }) : backReg;
  const backClean = host.region({ op: 'clean', a: backKerfed, minArea });
  if (backClean.polys.length) {
    const b = polyBoundsFlat(backClean.polys);
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    const marks: SubPath[] = [];
    if (p.labels) {
      for (const lbl of backSlotLabels) {
        marks.push(...singleStrokeLabel(lbl.text, lbl.x - cx, lbl.y - cy, Math.min(3.2, p.labelSize * 0.65)));
      }
    }
    const o: V3 = v3add(v3add(v3add([0, 0, 0], bpFrame.u, cx), bpFrame.v, cy), bpFrame.w, plateW - plateTh);
    parts.unshift({
      key: 'BACK',
      label: 'Rückwand',
      subs: flatPolysToSubs(backClean.polys, cx, cy, true),
      marks,
      pose: { o, u: bpFrame.u, v: bpFrame.v, n: bpFrame.w },
      page: p.plaqueThickness > 0 && Math.abs(p.plaqueThickness - th) > 0.05 ? 1 : 0,
      areaMm2: regionAreaMm2(backClean.polys),
      thickness: plateTh,
      order: 0,
    });
  }

  if (floatingCount > 0) issues.push({ level: 'warn', code: 'floating-parts', values: { n: floatingCount } });

  return {
    parts,
    issues,
    coverage: Math.max(0.1, (spanW - sink) / spanW),
    openChains,
    floatingCount,
    assemblySteps: [
      '1. Rückwand (BACK) flach mit den gravierten Schlitznummern nach oben hinlegen.',
      p.plaqueLayout === 'crossed'
        ? '2. Zuerst alle Q-Scheiben in die Rückwand stecken, danach die QC-Querscheiben von oben aufschieben.'
        : '2. Scheiben anhand der Nummern mit den Zähnen bündig in die Rückwand stecken und bei Bedarf von hinten verleimen.',
    ],
    extraInfo: [
      ['info.plateShape', p.plaqueShape],
      ...(p.plaqueThickness > 0 && Math.abs(p.plaqueThickness - th) > 0.05 ? [['info.plateThick', `${plateTh} mm`] as [string, string]] : []),
    ],
  };
}

function buildBackPlateRegion(
  shape: PlaqueShape,
  uMin: number,
  uMax: number,
  vMin: number,
  vMax: number,
  margin: number,
  silhouette: Region,
): Region {
  const cu = (uMin + uMax) / 2, cv = (vMin + vMax) / 2;
  const hw = (uMax - uMin) / 2 + margin;
  const hh = (vMax - vMin) / 2 + margin;

  if (shape === 'silhouette' && silhouette.length) {
    const expanded = host.region({ op: 'offset', a: silhouette, delta: margin });
    if (expanded.length) return expanded;
  }
  if (shape === 'circle') {
    const r = Math.hypot(hw, hh) * 0.85;
    return host.region({ op: 'loops', loops: [circleFlat(cu, cv, Math.max(hw, hh, r), 48)] });
  }
  if (shape === 'ellipse') {
    const pts: number[] = [];
    for (let i = 0; i < 48; i++) {
      const a = (i * 2 * Math.PI) / 48;
      pts.push(cu + hw * 1.15 * Math.cos(a), cv + hh * 1.15 * Math.sin(a));
    }
    return host.region({ op: 'loops', loops: [pts] });
  }
  if (shape === 'hex') {
    const r = Math.max(hw, hh) * 1.15;
    const pts: number[] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i * 60 - 30) * DEG;
      pts.push(cu + r * Math.cos(a), cv + r * Math.sin(a));
    }
    return host.region({ op: 'loops', loops: [pts] });
  }
  if (shape === 'shield') {
    const pts: number[] = [
      cu - hw, cv - hh,
      cu + hw, cv - hh,
      cu + hw, cv + hh * 0.15,
      cu + hw * 0.72, cv + hh * 0.72,
      cu, cv + hh * 1.18,
      cu - hw * 0.72, cv + hh * 0.72,
      cu - hw, cv + hh * 0.15,
    ];
    return host.region({ op: 'loops', loops: [pts] });
  }
  if (shape === 'rounded') {
    const r = Math.min(hw, hh) * 0.25;
    const inner = host.region({ op: 'loops', loops: [rectFlat(cu - hw + r, cv - hh + r, cu + hw - r, cv + hh - r)] });
    return host.region({ op: 'offset', a: inner, delta: r });
  }
  return host.region({ op: 'loops', loops: [rectFlat(cu - hw, cv - hh, cu + hw, cv + hh)] });
}

function intervalsAtYFlat(reg: Region, y0: number): [number, number][] {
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
    if (xs[i + 1] - xs[i] > 0.1) out.push([xs[i], xs[i + 1]]);
  }
  return out;
}
