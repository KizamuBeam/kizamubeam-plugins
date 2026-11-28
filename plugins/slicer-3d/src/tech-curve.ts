import { host, type Issue, type Pose, type Region, type SubPath, type V3 } from '../../../sdk/ts';
import type { BuiltPart, CurveSectionDef, Frame3, SlicerParams, TechniqueResult, WorldModel } from './types';
import {
  flatPolysToSubs,
  intervalsAtX,
  polyBoundsFlat,
  regionAreaMm2,
  shiftSubs,
  sliceWorld,
  slotFlat,
  splitRegionByLength,
  v3add,
  v3cross,
  v3dot,
  v3len,
  v3neg,
  v3norm,
  v3scale,
  v3sub,
} from './geom';
import { parseSpacingCurve, samplePositions } from './spacing';
import { modelCode, placePartLabel, puzzleCodeFor, singleStrokeLabel } from './labels';

export const VIEW_BASIS: Record<'xz' | 'yz' | 'xy', { e1: V3; e2: V3; n: V3 }> = {
  xz: { e1: [1, 0, 0], e2: [0, 0, 1], n: [0, 1, 0] },
  yz: { e1: [0, 1, 0], e2: [0, 0, 1], n: [1, 0, 0] },
  xy: { e1: [1, 0, 0], e2: [0, 1, 0], n: [0, 0, 1] },
};

export function parseCurveSections(raw: string): CurveSectionDef[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && Array.isArray(x.pts) && x.pts.length >= 2)
      .map((x, idx): CurveSectionDef => ({
        id: typeof x.id === 'string' && x.id ? x.id : `C${idx + 1}`,
        role: x.role === 'branch' ? 'branch' : 'body',
        view: x.view === 'yz' || x.view === 'xy' ? x.view : 'xz',
        pts: (x.pts as unknown[])
          .filter((q): q is [number, number] => Array.isArray(q) && q.length === 2 && Number.isFinite(q[0]) && Number.isFinite(q[1]))
          .map((q) => [q[0], q[1]] as [number, number]),
        offset: Number.isFinite(x.offset) ? x.offset : 0,
        ribs: Number.isFinite(x.ribs) && x.ribs >= 2 ? Math.round(x.ribs) : 0,
        radius: Number.isFinite(x.radius) && x.radius > 0 ? x.radius : 0,
        extend: Number.isFinite(x.extend) && x.extend >= 0 ? x.extend : 8,
      }))
      .filter((x) => x.pts.length >= 2);
  } catch {
    return [];
  }
}

/** Suggest a sensible spine curve along the model's longest horizontal axis (plus optional curved centerline) */
export function suggestCurveSections(wm: WorldModel): CurveSectionDef[] {
  // Choose view containing the longest horizontal span and Z height
  const useXZ = wm.dims[0] >= wm.dims[1];
  const view: 'xz' | 'yz' = useXZ ? 'xz' : 'yz';
  const V = VIEW_BASIS[view];
  const aMin = useXZ ? wm.min[0] : wm.min[1];
  const aMax = useXZ ? wm.max[0] : wm.max[1];
  const midOff = useXZ ? (wm.min[1] + wm.max[1]) / 2 : (wm.min[0] + wm.max[0]) / 2;

  // Sample average vertical center at 5 stations along the body axis to follow curved silhouettes!
  const STATIONS = 5;
  const pts: [number, number][] = [];
  const P = wm.pos;
  const span = Math.max(1e-3, aMax - aMin);
  const zSum = new Float64Array(STATIONS);
  const zCnt = new Int32Array(STATIONS);

  for (let i = 0; i < P.length; i += 3) {
    const a = P[i] * V.e1[0] + P[i + 1] * V.e1[1] + P[i + 2] * V.e1[2];
    const b = P[i] * V.e2[0] + P[i + 1] * V.e2[1] + P[i + 2] * V.e2[2];
    const bin = Math.max(0, Math.min(STATIONS - 1, Math.floor(((a - aMin) / span) * STATIONS)));
    zSum[bin] += b;
    zCnt[bin]++;
  }
  const midZ = (wm.min[2] + wm.max[2]) / 2;
  for (let k = 0; k < STATIONS; k++) {
    const a = aMin + ((k + 0.5) / STATIONS) * span;
    const z = zCnt[k] > 0 ? zSum[k] / zCnt[k] : midZ;
    pts.push([Math.round(a * 10) / 10, Math.round(z * 10) / 10]);
  }
  // Extend first and last points to near bounding ends
  pts[0][0] = Math.round((aMin + span * 0.05) * 10) / 10;
  pts[pts.length - 1][0] = Math.round((aMax - span * 0.05) * 10) / 10;

  return [
    {
      id: 'B1',
      role: 'body',
      view,
      pts,
      offset: Math.round(midOff * 10) / 10,
      ribs: 0,
      radius: 0,
      extend: 0,
    },
  ];
}

/**
 * Technique 4: Curve – Ribs + Branches!
 * Ribs stand perpendicular to a 2D/3D polyline curve (e.g. animal spine, hull, arch),
 * locked by spine slices in each curve's plane, plus optional branches (legs/arms/tail)
 * whose spine extends back into the body.
 */
export function buildCurveRibs(wm: WorldModel, p: SlicerParams): TechniqueResult {
  const userSecs = parseCurveSections(p.curvesData);
  const sections = userSecs.length ? userSecs : suggestCurveSections(wm);

  const th = Math.max(0.2, p.thickness);
  const slotW = Math.max(0.2, th + p.play);
  const minArea = Math.max(0.1, p.minArea);
  const curve = parseSpacingCurve(p.spacingData);
  const prefix = modelCode(p);

  const parts: BuiltPart[] = [];
  const issues: Issue[] = [];
  let openChains = 0;
  let floatingCount = 0;
  let tightTurns = 0;
  let serial = 0;

  sections.forEach((sec, sIdx) => {
    const V = VIEW_BASIS[sec.view];
    // Convert 2D polyline in view to 3D world points
    const pts3: V3[] = sec.pts.map(([a, b]) =>
      v3add(v3add(v3scale(V.e1, a), V.e2, b), V.n, sec.offset),
    );
    // Cumulative arc length along curve
    const cum: number[] = [0];
    for (let i = 1; i < pts3.length; i++) {
      cum.push(cum[i - 1] + v3len(v3sub(pts3[i], pts3[i - 1])));
    }
    const totalLen = cum[cum.length - 1];
    if (totalLen < 2) return;

    // Sample rib stations along arc length using spacing curve
    const ribCount = sec.ribs >= 2 ? sec.ribs : sec.role === 'branch' ? Math.max(3, Math.round(p.curveRibs * 0.4)) : p.curveRibs;
    const stations = samplePositions(0, totalLen, ribCount, p.varySpacing, curve, 0.06);

    // Slice spine in the section's plane (u = V.e1, v = -V.e2, w = V.n) at height = sec.offset
    const spineFrame: Frame3 = { u: V.e1, v: v3neg(V.e2), w: V.n };
    const spSlice = sliceWorld(wm, p, spineFrame, [sec.offset]);
    openChains += spSlice.layers[0].open;
    let spineReg = spSlice.layers[0].region;
    if (!spineReg.length) {
      floatingCount++;
      return;
    }

    // Clip spine to capsule around curve if branch or radius > 0
    if (sec.radius > 0 || sec.role === 'branch') {
      const r = sec.radius > 0 ? sec.radius : Math.max(12, totalLen * 0.35);
      // Extend endpoints by sec.extend so branch spine reaches back into body
      const extPts: number[] = [];
      const firstDir = v3norm(v3sub(pts3[1], pts3[0]));
      const lastDir = v3norm(v3sub(pts3[pts3.length - 1], pts3[pts3.length - 2]));
      const startExt = v3add(pts3[0], firstDir, -sec.extend);
      const endExt = v3add(pts3[pts3.length - 1], lastDir, sec.extend);
      const all3 = [startExt, ...pts3, endExt];
      for (const q of all3) extPts.push(v3dot(q, spineFrame.u), v3dot(q, spineFrame.v));
      const band = host.region({ op: 'band', line: extPts, radius: r });
      spineReg = host.region({ op: 'intersection', a: spineReg, b: band });
    }
    if (p.spineInset > 0 && spineReg.length) {
      const inset = host.region({ op: 'offset', a: spineReg, delta: -p.spineInset });
      if (inset.length) spineReg = inset;
    }

    const spineSlots: number[][] = [];
    const spineSlotLabels: { x: number; y: number; text: string }[] = [];
    const secTag = sections.length > 1 ? `${sec.id}-` : '';

    // Sample each rib perpendicular to local curve tangent T
    let prevT: V3 | null = null;
    for (let ri = 0; ri < stations.length; ri++) {
      const s = stations[ri];
      const { pos: pt3, tang: T } = evalPolyline3(pts3, cum, s);
      if (prevT && v3dot(prevT, T) < Math.cos(35 * Math.PI / 180)) tightTurns++;
      prevT = T;

      // D = V.n × T lies in the spine plane, perpendicular to curve tangent T
      const D = v3norm(v3cross(V.n, T));
      // Rib frame: u = V.n (across spine), v = -D (along spine height, y down), w = T (curve tangent)
      const ribFrame: Frame3 = { u: V.n, v: v3neg(D), w: T };
      const ribH = v3dot(pt3, T);

      const rSlice = sliceWorld(wm, p, ribFrame, [ribH]);
      openChains += rSlice.layers[0].open;
      let ribReg = rSlice.layers[0].region;
      if (!ribReg.length) continue;

      if (sec.radius > 0 || sec.role === 'branch') {
        const r = sec.radius > 0 ? sec.radius : Math.max(12, totalLen * 0.35);
        const cu = v3dot(pt3, ribFrame.u);
        const cv = v3dot(pt3, ribFrame.v);
        const cap = host.region({ op: 'band', line: [cu, cv, cu + 0.01, cv], radius: r });
        ribReg = host.region({ op: 'intersection', a: ribReg, b: cap });
      }
      if (!ribReg.length) continue;

      // Intersection line between rib and spine is at rib local x = sec.offset (along V.n)
      const ivRib = intervalsAtX(ribReg, sec.offset);
      if (!ivRib.length) {
        floatingCount++;
        continue;
      }
      const [yTop, yBot] = ivRib.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), ivRib[0]);
      const spanLen = yBot - yTop;
      if (spanLen < Math.max(2, th)) continue;
      const yMid = (yTop + yBot) / 2;

      // Cut rib slot from bottom (yBot -> yMid) so rib slides down onto spine
      const ribSlot = slotFlat(sec.offset, yBot, yMid, slotW, 0.25, 3);
      ribReg = host.region({ op: 'difference', a: ribReg, b: host.region({ op: 'loops', loops: [ribSlot] }) });

      // Cut matching slot in spine from top (yTop -> yMid) transformed into spineFrame (u, v)
      // A point on the rib intersection line at local y is:
      //   P(y) = ribH*T + sec.offset*V.n + y*(-D)
      const pTop3 = v3add(v3add(v3scale(T, ribH), V.n, sec.offset), D, -yTop);
      const pMid3 = v3add(v3add(v3scale(T, ribH), V.n, sec.offset), D, -yMid);
      const sx0 = v3dot(pTop3, spineFrame.u), sy0 = v3dot(pTop3, spineFrame.v);
      const sx1 = v3dot(pMid3, spineFrame.u), sy1 = v3dot(pMid3, spineFrame.v);
      const tx = v3dot(T, spineFrame.u), ty = v3dot(T, spineFrame.v);
      const dx = sx1 - sx0, dy = sy1 - sy0;
      const dl = Math.hypot(dx, dy) || 1;
      const ox = sx0 - (dx / dl) * 3, oy = sy0 - (dy / dl) * 3;
      const hw = slotW / 2;
      spineSlots.push([
        ox - tx * hw, oy - ty * hw,
        ox + tx * hw, oy + ty * hw,
        sx1 + tx * hw, sy1 + ty * hw,
        sx1 - tx * hw, sy1 - ty * hw,
      ]);
      spineSlotLabels.push({ x: sx1 + (dx / dl) * 4, y: sy1 + (dy / dl) * 4, text: `${ri + 1}` });

      const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: ribReg, delta: p.kerf / 2 }) : ribReg;
      const cleaned = host.region({ op: 'clean', a: kerfed, minArea });
      if (!cleaned.polys.length) continue;

      const b = polyBoundsFlat(cleaned.polys);
      const cx = (b.x0 + b.x1) / 2;
      const cy = (b.y0 + b.y1) / 2;
      const key = `${secTag}C-${ri + 1}`;
      const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
      serial++;
      const marks = p.labels ? shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy) : [];

      const o: V3 = v3add(v3add(v3add([0, 0, 0], ribFrame.u, cx), ribFrame.v, cy), ribFrame.w, ribH - th / 2);
      parts.push({
        key,
        label: `Kurvenrippe ${key}`,
        subs: flatPolysToSubs(cleaned.polys, cx, cy, true),
        marks,
        pose: { o, u: ribFrame.u, v: ribFrame.v, n: ribFrame.w },
        areaMm2: regionAreaMm2(cleaned.polys),
        thickness: th,
        order: 50 + sIdx * 100 + ri,
        group: sec.id,
        connectsTo: [`${secTag}SP`],
      });
    }

    // Subtract slots from spine & optionally split if longer than maxPiece
    if (spineSlots.length) {
      spineReg = host.region({ op: 'difference', a: spineReg, b: host.region({ op: 'loops', loops: spineSlots }) });
    }
    const spKerfed = p.kerf > 0 ? host.region({ op: 'offset', a: spineReg, delta: p.kerf / 2 }) : spineReg;
    const spPieces = p.maxPiece > 0 ? splitRegionByLength(spKerfed, p.maxPiece, p.play, minArea) : [spKerfed];

    spPieces.forEach((spPiece, pk) => {
      const cleaned = host.region({ op: 'clean', a: spPiece, minArea });
      if (!cleaned.polys.length) return;
      const b = polyBoundsFlat(cleaned.polys);
      const cx = (b.x0 + b.x1) / 2;
      const cy = (b.y0 + b.y1) / 2;
      const key = `${secTag}SP${spPieces.length > 1 ? `-${pk + 1}` : ''}`;
      const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
      serial++;
      const marks: SubPath[] = [];
      if (p.labels) {
        marks.push(...shiftSubs(placePartLabel(cleaned.polys, code, p.labelSize, p.arrows), -cx, -cy));
        for (const slbl of spineSlotLabels) {
          if (slbl.x >= b.x0 && slbl.x <= b.x1 && slbl.y >= b.y0 && slbl.y <= b.y1) {
            marks.push(...singleStrokeLabel(slbl.text, slbl.x - cx, slbl.y - cy, Math.min(3.5, p.labelSize * 0.75)));
          }
        }
      }

      const o: V3 = v3add(v3add(v3add([0, 0, 0], spineFrame.u, cx), spineFrame.v, cy), spineFrame.w, sec.offset - th / 2);
      parts.push({
        key,
        label: `Rückgrat ${key}`,
        subs: flatPolysToSubs(cleaned.polys, cx, cy, true),
        marks,
        pose: { o, u: spineFrame.u, v: spineFrame.v, n: spineFrame.w },
        areaMm2: regionAreaMm2(cleaned.polys),
        thickness: th,
        order: sIdx * 10 + pk,
        group: sec.id,
      });
    });
  });

  if (tightTurns > 0) issues.push({ key: 'curveRibs', level: 'warn', code: 'curve-tight-turn', values: { n: tightTurns } });
  if (floatingCount > 0) issues.push({ level: 'warn', code: 'floating-parts', values: { n: floatingCount } });

  return {
    parts,
    issues,
    coverage: parts.length > 0 ? 0.9 : 0,
    openChains,
    floatingCount,
    assemblySteps: [
      '1. Rückgrat(e) (SP) bereitlegen; bei geteilten Rückgraten zuerst die Schwalbenschwanz-Segmente zusammenstecken.',
      '2. Kurvenrippen (C-1, C-2 …) anhand der gravierten Schlitznummern von oben auf das Rückgrat stecken.',
      '3. Falls Zweige (Beine/Arme/Schwanz) vorhanden sind, diese zuletzt einstecken.',
    ],
    extraInfo: [['info.sections', `${sections.length}`]],
  };
}

function evalPolyline3(pts: V3[], cum: number[], s: number): { pos: V3; tang: V3 } {
  const n = pts.length;
  for (let i = 0; i < n - 1; i++) {
    if (s <= cum[i + 1] || i === n - 2) {
      const seg = Math.max(1e-6, cum[i + 1] - cum[i]);
      const f = Math.max(0, Math.min(1, (s - cum[i]) / seg));
      const d = v3sub(pts[i + 1], pts[i]);
      return {
        pos: v3add(pts[i], d, f),
        tang: v3norm(d),
      };
    }
  }
  return { pos: pts[0], tang: [1, 0, 0] };
}
