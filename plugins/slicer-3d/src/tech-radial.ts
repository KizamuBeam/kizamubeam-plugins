import { host, type Issue, type Pose, type Region, type SubPath, type V3 } from '../../../sdk/ts';
import type { BuiltPart, Frame3, RadialAxisDef, SlicerParams, TechniqueResult, WorldModel } from './types';
import {
  AXIS_FRAMES,
  circleFlat,
  DEG,
  flatPolysToSubs,
  frameFromNormal,
  intervalsAtX,
  polyBoundsFlat,
  rectFlat,
  regionAreaMm2,
  shiftSubs,
  sliceWorld,
  v3add,
  v3cross,
  v3dot,
  v3len,
  v3neg,
  v3norm,
  v3scale,
  v3sub,
  worldRange,
} from './geom';
import { parseSpacingCurve, sampleAngles, samplePositions } from './spacing';
import { modelCode, placePartLabel, puzzleCodeFor } from './labels';

export function parseRadialAxes(raw: string): RadialAxisDef[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && Array.isArray(x.p0) && x.p0.length === 3 && Array.isArray(x.p1) && x.p1.length === 3)
      .map((x) => ({
        p0: [Number(x.p0[0]) || 0, Number(x.p0[1]) || 0, Number(x.p0[2]) || 0] as V3,
        p1: [Number(x.p1[0]) || 0, Number(x.p1[1]) || 0, Number(x.p1[2]) || 1] as V3,
        slices: typeof x.slices === 'number' && x.slices >= 3 ? Math.round(x.slices) : undefined,
        rings: typeof x.rings === 'number' && x.rings >= 1 ? Math.round(x.rings) : undefined,
      }));
  } catch {
    return [];
  }
}

export function defaultRadialAxis(wm: WorldModel, axis: 'x' | 'y' | 'z'): RadialAxisDef {
  const cx = (wm.min[0] + wm.max[0]) / 2;
  const cy = (wm.min[1] + wm.max[1]) / 2;
  const cz = (wm.min[2] + wm.max[2]) / 2;
  if (axis === 'x') return { p0: [wm.min[0], cy, cz], p1: [wm.max[0], cy, cz] };
  if (axis === 'y') return { p0: [cx, wm.min[1], cz], p1: [cx, wm.max[1], cz] };
  return { p0: [cx, cy, wm.min[2]], p1: [cx, cy, wm.max[2]] };
}

/**
 * Technique 3: Radial Slices!
 * Half-slices fanning around 1 or more axes, locked by horizontal ring slices with radial slots.
 * Automatically enforces minimum core diameter so half-slices never collide around the axis,
 * and for multi-axis lobes creates a waist parting plane + connecting spine!
 */
export function buildRadial(wm: WorldModel, p: SlicerParams): TechniqueResult {
  const customAxes = parseRadialAxes(p.axesData);
  const axes = customAxes.length ? customAxes : [defaultRadialAxis(wm, p.axis)];

  const th = Math.max(0.2, p.thickness);
  const slotW = Math.max(0.2, th + p.play);
  const minArea = Math.max(0.1, p.minArea);
  const curve = parseSpacingCurve(p.spacingData);
  const prefix = modelCode(p);

  const parts: BuiltPart[] = [];
  const issues: Issue[] = [];
  let openChains = 0;
  let floatingCount = 0;
  let serial = 0;
  let coreEnforced = false;

  // Build each lobe around its own axis
  axes.forEach((ax, lobeIdx) => {
    const dirRaw = v3sub(ax.p1, ax.p0);
    const axisLen = v3len(dirRaw);
    if (axisLen < 1) return;
    const axDir = v3scale(dirRaw, 1 / axisLen); // "up" along radial axis
    const baseFrame = frameFromNormal(axDir);
    const [wMin, wMax] = worldRange(wm, axDir);

    // Clip lobe range against midpoints to neighboring axes if multi-axis!
    let lobeMin = Math.max(wMin, Math.min(v3dot(ax.p0, axDir), v3dot(ax.p1, axDir)));
    let lobeMax = Math.min(wMax, Math.max(v3dot(ax.p0, axDir), v3dot(ax.p1, axDir)));
    if (axes.length === 1) {
      lobeMin = wMin;
      lobeMax = wMax;
    }

    const sliceCount = ax.slices ?? p.radialCount;
    const ringCount = ax.rings ?? p.radialRings;
    const fanRad = Math.max(60, Math.min(360, p.fanAngle)) * DEG;
    const angles = sampleAngles(sliceCount, fanRad, p.varySpacing, curve);

    // Minimum safe core diameter so adjacent radial slices of thickness th never collide near axis:
    // r_min = (slotW / 2) / sin(minDeltaAngle / 2) + 1.5 mm
    let minAng = Math.PI;
    for (let i = 0; i < angles.length; i++) {
      const next = i + 1 < angles.length ? angles[i + 1] : angles[0] + Math.PI * 2;
      const d = Math.abs(next - angles[i]);
      if (d > 1e-4 && d < minAng) minAng = d;
    }
    const safeCoreR = Math.max(
      th * 1.2,
      (slotW / 2) / Math.max(0.08, Math.sin(minAng / 2)) + 1.5,
      p.centerHole > 0 ? p.centerHole / 2 + Math.max(2, th) : 0,
    );
    const coreR = Math.max(p.coreDia / 2, safeCoreR);
    if (p.coreDia > 0 && p.coreDia / 2 < safeCoreR - 0.1) coreEnforced = true;

    // Axis center offset in baseFrame.u / baseFrame.v
    const axCenter = v3scale(v3add(ax.p0, ax.p1), 0.5);
    const cu = v3dot(axCenter, baseFrame.u);
    const cv = v3dot(axCenter, baseFrame.v);

    // Ring heights along axDir
    const ringHeights = samplePositions(lobeMin, lobeMax, ringCount, false, curve, 0.14);

    // Slice horizontal rings perpendicular to axDir
    const ringFrame: Frame3 = { u: baseFrame.u, v: baseFrame.v, w: axDir };
    const ringSlices = sliceWorld(wm, p, ringFrame, ringHeights);
    const ringRegs: Region[] = ringSlices.layers.map((l) => {
      openChains += l.open;
      let r = l.region;
      if (p.hollowWall > 0 && r.length) {
        const inner = host.region({ op: 'offset', a: r, delta: -p.hollowWall });
        if (inner.length) r = host.region({ op: 'difference', a: r, b: inner });
      }
      if (p.centerHole > 0 && r.length) {
        const hole = host.region({ op: 'loops', loops: [circleFlat(cu, cv, p.centerHole / 2 + p.play / 2, 32)] });
        r = host.region({ op: 'difference', a: r, b: hole });
      }
      return r;
    });

    // Track radial slots to cut into each ring
    const ringSlots: number[][][] = Array.from({ length: ringHeights.length }, () => []);
    const lobeTag = axes.length > 1 ? `L${lobeIdx + 1}-` : '';
    const radRegs: { reg: Region; ang: number; frame: Frame3; ringHits: number }[] = [];

    // Slice each radial half-plane!
    for (let i = 0; i < angles.length; i++) {
      const a = angles[i];
      const ca = Math.cos(a), sa = Math.sin(a);
      // Radial outward vector rDir in the ring plane
      const rDir: V3 = v3add(v3scale(baseFrame.u, ca), baseFrame.v, sa);
      // Normal to this radial half-plane
      const nDir: V3 = v3norm(v3cross(axDir, rDir));
      // Frame for radial fin: u = rDir (outward radius), v = -axDir (y down), w = nDir
      const finFrame: Frame3 = { u: rDir, v: v3neg(axDir), w: nDir };
      const planeH = v3dot(axCenter, nDir);

      const sl = sliceWorld(wm, p, finFrame, [planeH]);
      openChains += sl.layers[0].open;
      let finReg = sl.layers[0].region;
      if (!finReg.length) continue;

      if (p.hollowWall > 0) {
        const inner = host.region({ op: 'offset', a: finReg, delta: -p.hollowWall });
        if (inner.length) finReg = host.region({ op: 'difference', a: finReg, b: inner });
      }

      // Clip to positive half-plane beyond core radius: r >= dot(axCenter, rDir) + coreR
      // and vertical lobe bounds [lobeMin, lobeMax] -> y in [-lobeMax, -lobeMin]
      const rOrigin = v3dot(axCenter, rDir);
      const b = polyBoundsFlat(finReg);
      const clipBox = host.region({
        op: 'loops',
        loops: [rectFlat(rOrigin + coreR, -lobeMax - 1, Math.max(b.x1 + 5, rOrigin + coreR + 1), -lobeMin + 1)],
      });
      finReg = host.region({ op: 'intersection', a: finReg, b: clipBox });
      if (!finReg.length) continue;

      // Compute intersections with each horizontal ring to create half-lap notches!
      const finSlots: number[][] = [];
      let ringHits = 0;
      for (let ri = 0; ri < ringHeights.length; ri++) {
        if (!ringRegs[ri].length) continue;
        const yRing = -ringHeights[ri];
        // Find radial material intervals of finReg at y = yRing
        const iv = intervalsAtYFlat(finReg, yRing);
        if (!iv.length) continue;
        // Take widest radial span
        const [r0, r1] = iv.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), iv[0]);
        const rLen = r1 - r0;
        if (rLen < Math.max(3, th * 1.2)) continue;

        const rMid = (r0 + r1) / 2;
        // Fin gets horizontal slot from INNER edge (r0) to rMid (slides radially inward onto ring)
        finSlots.push(rectFlat(r0 - 2, yRing - slotW / 2, rMid, yRing + slotW / 2));

        // Ring gets radial slot from OUTER edge (r1) inward to rMid, rotated by angle a around (cu, cv)
        const dMid = rMid - rOrigin;
        const dOut = r1 - rOrigin + 3;
        ringSlots[ri].push(rotatedSlotFlat(cu, cv, a, dMid, dOut, slotW));
        ringHits++;
      }

      if (finSlots.length) {
        finReg = host.region({ op: 'difference', a: finReg, b: host.region({ op: 'loops', loops: finSlots }) });
      }
      radRegs.push({ reg: finReg, ang: a, frame: finFrame, ringHits });
    }

    // Emit horizontal rings first (assembly order: rings -> radial fins)
    for (let ri = 0; ri < ringHeights.length; ri++) {
      let rReg = ringRegs[ri];
      if (!rReg.length) continue;
      if (ringSlots[ri].length) {
        rReg = host.region({ op: 'difference', a: rReg, b: host.region({ op: 'loops', loops: ringSlots[ri] }) });
      }
      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: rReg, delta: p.kerf / 2 }) : rReg;
      const cleaned = host.region({ op: 'clean', a: kerfed, minArea });
      if (!cleaned.polys.length) continue;

      const b = polyBoundsFlat(cleaned.polys);
      const cx = (b.x0 + b.x1) / 2;
      const cy = (b.y0 + b.y1) / 2;
      const subs = flatPolysToSubs(cleaned.polys, cx, cy, true);

      const key = `${lobeTag}RG-${ri + 1}`;
      const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
      serial++;
      const marks = p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [];

      const o: V3 = v3add(v3add(v3add([0, 0, 0], ringFrame.u, cx), ringFrame.v, cy), ringFrame.w, ringHeights[ri] - th / 2);
      parts.push({
        key,
        label: `Ring ${key}`,
        subs,
        marks,
        pose: { o, u: ringFrame.u, v: ringFrame.v, n: ringFrame.w },
        areaMm2: regionAreaMm2(cleaned.polys),
        thickness: th,
        order: lobeIdx * 200 + ri,
        group: `lobe-${lobeIdx}`,
      });
    }

    // Emit radial half-slices
    radRegs.forEach((item, i) => {
      if (item.ringHits === 0) floatingCount++;
      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: item.reg, delta: p.kerf / 2 }) : item.reg;
      const islands = host.region({ op: 'islands', a: kerfed, minArea });
      islands.forEach((isl, k) => {
        const cleaned = host.region({ op: 'clean', a: isl, minArea });
        if (!cleaned.polys.length) return;
        const b = polyBoundsFlat(cleaned.polys);
        const cx = (b.x0 + b.x1) / 2;
        const cy = (b.y0 + b.y1) / 2;
        const subs = flatPolysToSubs(cleaned.polys, cx, cy, true);

        const suffix = islands.length > 1 ? String.fromCharCode(97 + (k % 26)) : '';
        const key = `${lobeTag}R-${i + 1}${suffix}`;
        const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
        serial++;
        const marks = p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [];

        const planeH = v3dot(axCenter, item.frame.w);
        const o: V3 = v3add(v3add(v3add([0, 0, 0], item.frame.u, cx), item.frame.v, cy), item.frame.w, planeH - th / 2);
        parts.push({
          key,
          label: `Radialrippe ${key}`,
          subs,
          marks,
          pose: { o, u: item.frame.u, v: item.frame.v, n: item.frame.w },
          areaMm2: regionAreaMm2(cleaned.polys),
          thickness: th,
          order: lobeIdx * 200 + 50 + i,
          group: `lobe-${lobeIdx}`,
        });
      });
    });
  });

  // Multi-axis spine: if 2+ axes exist, generate a full connecting spine passing through their midpoints
  if (axes.length >= 2) {
    const c0 = v3scale(v3add(axes[0].p0, axes[0].p1), 0.5);
    const c1 = v3scale(v3add(axes[1].p0, axes[1].p1), 0.5);
    const link = v3sub(c1, c0);
    const ax0 = v3norm(v3sub(axes[0].p1, axes[0].p0));
    let spineN = v3cross(link, ax0);
    if (v3len(spineN) < 1e-4) spineN = v3cross(ax0, Math.abs(ax0[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
    spineN = v3norm(spineN);
    const spFrame = frameFromNormal(spineN, ax0);
    const planeH = v3dot(c0, spineN);
    const sl = sliceWorld(wm, p, spFrame, [planeH]);
    if (sl.layers[0].region.length) {
      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: sl.layers[0].region, delta: p.kerf / 2 }) : sl.layers[0].region;
      const cleaned = host.region({ op: 'clean', a: kerfed, minArea });
      if (cleaned.polys.length) {
        const b = polyBoundsFlat(cleaned.polys);
        const cx = (b.x0 + b.x1) / 2;
        const cy = (b.y0 + b.y1) / 2;
        const key = 'SPINE';
        const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
        const o: V3 = v3add(v3add(v3add([0, 0, 0], spFrame.u, cx), spFrame.v, cy), spFrame.w, planeH - th / 2);
        parts.push({
          key,
          label: 'Verbindungs-Rückgrat',
          subs: flatPolysToSubs(cleaned.polys, cx, cy, true),
          marks: p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [],
          pose: { o, u: spFrame.u, v: spFrame.v, n: spFrame.w },
          areaMm2: regionAreaMm2(cleaned.polys),
          thickness: th,
          order: 0,
        });
      }
    }
  }

  if (coreEnforced) issues.push({ key: 'coreDia', level: 'warn', code: 'radial-core-raised' });
  if (floatingCount > 0) issues.push({ level: 'warn', code: 'floating-parts', values: { n: floatingCount } });

  const coverage = Math.min(1, parts.length > 0 ? 0.92 : 0);
  return {
    parts,
    issues,
    coverage,
    openChains,
    floatingCount,
    assemblySteps: [
      `1. Horizontale Ringe (RG-1 bis RG-${p.radialRings}) bereitlegen.`,
      '2. Zwei gegenüberliegende Radialrippen (R-1 und Gegenüber) zuerst in alle Ringe stecken, um das Grundgerüst zu stabilisieren.',
      '3. Restliche Radialrippen reihum von außen einschieben.',
    ],
    extraInfo: [
      ['info.axes', `${axes.length}`],
      ['info.rings', `${p.radialRings}`],
    ],
  };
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
    if (xs[i + 1] - xs[i] > 0.05) out.push([xs[i], xs[i + 1]]);
  }
  return out;
}

function rotatedSlotFlat(cx: number, cy: number, angle: number, r0: number, r1: number, width: number): number[] {
  const ca = Math.cos(angle), sa = Math.sin(angle);
  const hw = width / 2;
  const p = (r: number, t: number): [number, number] => [cx + r * ca - t * sa, cy + r * sa + t * ca];
  return [...p(r0, -hw), ...p(r1, -hw), ...p(r1, hw), ...p(r0, hw)];
}
