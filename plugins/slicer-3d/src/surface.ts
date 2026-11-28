import type { Drawing, EventResult, Item, Pointer, Surface, V3 } from '../../../sdk/ts';
import type { CurveSectionDef, DowelPoint, RadialAxisDef, SlicerParams, SpacingPoint, SurfaceView, WorldModel } from './types';
import { AXIS_FRAMES, v3dot, worldRange } from './geom';
import {
  evalSpacingCurve,
  modelProfileStrip,
  parseSpacingCurve,
  samplePositions,
  serializeSpacingCurve,
} from './spacing';
import { parseDowels } from './tech-stacked';
import { defaultRadialAxis, parseRadialAxes } from './tech-radial';
import { parseCurveSections, suggestCurveSections, VIEW_BASIS } from './tech-curve';

const r1 = (v: number) => Math.round(v * 10) / 10;

interface SurfaceState {
  /** Currently selected interactive element id (e.g. "sp:2", "dw:0", "ax:0:p1", "cv:0:2") */
  sel?: string;
  /** Active drag info */
  drag?: {
    kind: 'spacing' | 'dowel' | 'axis-end' | 'axis-mid' | 'curve-pt' | 'plaque';
    idx: number;
    sub?: number;
    end?: 0 | 1;
    orig?: unknown;
  };
}

const stateOf = (s: Surface): SurfaceState => (s.state && typeof s.state === 'object' ? (s.state as SurfaceState) : {});
const asView = (v: string): SurfaceView => (v === 'yz' || v === 'xy' || v === 'spacing' ? v : 'xz');

// ---- Spacing graph coordinate mapping (100 × 70 mm logical frame) ----
// x in [0, 100] -> t in [0, 1]
// y in [0, 50] -> w in [3.0 (top = y=0), 0.2 (bottom = y=50)]
// y in [54, 70] -> model profile strip underneath!
const SG_W = 100;
const SG_H = 50;
const SG_W_MIN = 0.2;
const SG_W_MAX = 3.0;

const tToX = (t: number) => Math.max(0, Math.min(1, t)) * SG_W;
const xToT = (x: number) => Math.max(0, Math.min(1, x / SG_W));
const wToY = (w: number) => ((SG_W_MAX - Math.max(SG_W_MIN, Math.min(SG_W_MAX, w))) / (SG_W_MAX - SG_W_MIN)) * SG_H;
const yToW = (y: number) => SG_W_MAX - Math.max(0, Math.min(1, y / SG_H)) * (SG_W_MAX - SG_W_MIN);

// ---- Orthographic 3D projection helpers ----
const proj3 = (view: 'xz' | 'yz' | 'xy', q: V3): [number, number] => {
  const V = VIEW_BASIS[view];
  return [r1(v3dot(q, V.e1)), r1(-v3dot(q, V.e2))];
};

export function drawSurface(
  req: Surface & { have: string[]; size?: { width: number; height: number }; params: SlicerParams },
  wm: WorldModel | null,
): Drawing {
  const view = asView(req.view);
  const p = req.params;
  const st = stateOf(req);

  if (view === 'spacing') return drawSpacingView(wm, p, st);
  if (!wm) {
    return {
      frame: { x0: -60, y0: -60, x1: 60, y1: 60 },
      items: [{ type: 'text', x: 0, y: 0, text: { code: 'no-model' }, style: 'muted', align: 'center' }],
    };
  }
  return drawOrthoView(view, wm, p, st, req.have);
}

/** Draw Lamina-style interactive spacing curve editor with model profile strip and live slice markers */
function drawSpacingView(wm: WorldModel | null, p: SlicerParams, st: SurfaceState): Drawing {
  const curve = parseSpacingCurve(p.spacingData);
  const items: Item[] = [];

  // Background grid frame
  items.push({
    type: 'line',
    pts: [[0, 0], [SG_W, 0], [SG_W, SG_H], [0, SG_H]],
    closed: true,
    style: 'muted',
    width: 1,
  });

  // Reference horizontal lines: w = 1.0 (normal spacing), w = 2.0 (wide), w = 0.5 (dense)
  for (const wRef of [0.5, 1.0, 2.0]) {
    const y = wToY(wRef);
    items.push({
      type: 'line',
      pts: [[0, y], [SG_W, y]],
      style: 'muted',
      dash: wRef !== 1.0,
      alpha: wRef === 1.0 ? 0.55 : 0.3,
    });
    items.push({
      type: 'text',
      x: -2,
      y,
      text: `${wRef.toFixed(1)}×`,
      style: 'muted',
      align: 'center',
    });
  }

  // Vertical slice position ticks showing where slices actually land!
  const previewCount =
    p.technique === 'stacked'
      ? Math.max(2, Math.min(40, wm ? Math.round((worldRange(wm, AXIS_FRAMES[p.axis].w)[1] - worldRange(wm, AXIS_FRAMES[p.axis].w)[0]) / Math.max(0.5, p.thickness + p.stackGap)) : 12))
      : p.technique === 'interlocked'
      ? p.countA
      : p.technique === 'radial'
      ? p.radialCount
      : p.technique === 'curve'
      ? p.curveRibs
      : p.technique === 'plaque'
      ? p.plaqueCount
      : p.latticeCount;

  const sliceTs = samplePositions(0, 1, Math.max(2, Math.min(45, previewCount)), p.varySpacing, curve, 0.04);
  for (const t of sliceTs) {
    const x = tToX(t);
    items.push({
      type: 'line',
      pts: [[x, 0], [x, SG_H]],
      style: p.varySpacing ? 'accent' : 'muted',
      alpha: p.varySpacing ? 0.25 : 0.15,
    });
  }

  // Smooth monotone curve polyline
  const curvePts: [number, number][] = [];
  for (let i = 0; i <= 80; i++) {
    const t = i / 80;
    curvePts.push([tToX(t), wToY(evalSpacingCurve(curve, t))]);
  }
  items.push({
    type: 'line',
    pts: curvePts,
    style: p.varySpacing ? 'accent' : 'normal',
    width: 2.2,
    id: 'sp-curve',
  });

  // Draggable control point handles
  let selIdx = -1;
  if (st.sel?.startsWith('sp:')) selIdx = Number(st.sel.slice(3));
  curve.forEach((pt, idx) => {
    items.push({
      type: 'handle',
      x: tToX(pt.t),
      y: wToY(pt.w),
      id: `sp:${idx}`,
      style: idx === selIdx ? 'warn' : 'accent',
      size: idx === selIdx ? 7 : 5.5,
    });
  });

  // Model profile strip underneath the graph (y in [54, 70])
  if (wm) {
    const prof = modelProfileStrip(wm, p.axis, 40);
    const yMid = 62;
    const halfH = 7;
    const stripPts: [number, number][] = [];
    for (let i = 0; i < prof.length; i++) {
      const x = (i / (prof.length - 1)) * SG_W;
      stripPts.push([x, yMid - prof[i] * halfH]);
    }
    for (let i = prof.length - 1; i >= 0; i--) {
      const x = (i / (prof.length - 1)) * SG_W;
      stripPts.push([x, yMid + prof[i] * halfH]);
    }
    items.push({
      type: 'line',
      pts: stripPts,
      closed: true,
      style: 'normal',
      alpha: 0.45,
    });
    // Slice ticks inside profile strip
    for (const t of sliceTs) {
      const x = tToX(t);
      items.push({ type: 'line', pts: [[x, yMid - halfH], [x, yMid + halfH]], style: 'accent', alpha: 0.35 });
    }
  }

  items.push({ type: 'text', x: 50, y: -3.5, text: { code: 'surface.spacingTitle' }, style: 'normal', align: 'center' });
  items.push({ type: 'text', x: 2, y: 4, text: { code: 'surface.wider' }, style: 'muted' });
  items.push({ type: 'text', x: 2, y: SG_H - 3, text: { code: 'surface.denser' }, style: 'muted' });

  const fields: Drawing['fields'] = [];
  if (selIdx >= 0 && selIdx < curve.length) {
    const cp = curve[selIdx];
    fields.push(
      { id: 'sp-t', label: { code: 'field.posPct' }, value: Math.round(cp.t * 100), min: 0, max: 100, readonly: selIdx === 0 || selIdx === curve.length - 1 },
      { id: 'sp-w', label: { code: 'field.weight' }, value: Math.round(cp.w * 100) / 100, min: 0.2, max: 3.0 },
    );
  }

  return {
    frame: { x0: -8, y0: -8, x1: SG_W + 6, y1: 72 },
    items,
    fields: fields.length ? fields : undefined,
  };
}

/** Draw orthographic front/side/top 3D silhouette with technique-specific interactive handles & slice previews */
function drawOrthoView(
  view: 'xz' | 'yz' | 'xy',
  wm: WorldModel,
  p: SlicerParams,
  st: SurfaceState,
  have: string[],
): Drawing {
  const V = VIEW_BASIS[view];
  const [a0, a1] = worldRange(wm, V.e1);
  const [b0, b1] = worldRange(wm, V.e2);
  const pad = Math.max(a1 - a0, b1 - b0) * 0.08 + 5;
  const frame = { x0: a0 - pad, y0: -b1 - pad, x1: a1 + pad, y1: -b0 + pad };

  // Cached 3D triangle silhouette layer
  const meshKey = `slicer-mesh|${wm.id}|${p.up}|${p.size}|${p.rotX}|${p.rotY}|${p.rotZ}|${view}`;
  const layers: NonNullable<Drawing['layers']> = [];
  if (have.includes(meshKey)) {
    layers.push({ key: meshKey });
  } else {
    const P = wm.pos, T = wm.tri;
    const tris: number[] = [];
    // Downsample very large meshes for instant surface rendering
    const triCount = T.length / 3;
    const stride = triCount > 15000 ? Math.ceil(triCount / 15000) : 1;
    for (let t = 0; t < triCount; t += stride) {
      for (let k = 0; k < 3; k++) {
        const j = T[t * 3 + k] * 3;
        const q: V3 = [P[j], P[j + 1], P[j + 2]];
        tris.push(r1(v3dot(q, V.e1)), r1(-v3dot(q, V.e2)));
      }
    }
    layers.push({ key: meshKey, tris, alpha: 0.16 });
  }

  const items: Item[] = [];
  const fields: Drawing['fields'] = [];
  const curve = parseSpacingCurve(p.spacingData);

  // Technique-specific preview overlays & draggable handles!
  if (p.technique === 'stacked') {
    const f = AXIS_FRAMES[p.axis];
    const [wMin, wMax] = worldRange(wm, f.w);
    const pitch = Math.max(0.5, p.thickness + p.stackGap);
    const count = Math.max(1, Math.min(60, Math.round((wMax - wMin) / pitch)));
    const hs = samplePositions(wMin, wMax, count, p.varySpacing, curve, 0.02);

    // Draw slice lines if the stack axis lies in this view plane
    const inPlaneE1 = Math.abs(v3dot(f.w, V.e1)) > 0.9;
    const inPlaneE2 = Math.abs(v3dot(f.w, V.e2)) > 0.9;
    if (inPlaneE1 || inPlaneE2) {
      for (const h of hs) {
        if (inPlaneE1) {
          items.push({ type: 'line', pts: [[h, -b1], [h, -b0]], style: 'accent', alpha: 0.45 });
        } else {
          items.push({ type: 'line', pts: [[a0, -h], [a1, -h]], style: 'accent', alpha: 0.45 });
        }
      }
    }

    // Draw interactive custom dowel handles when viewing perpendicular to stack axis!
    const isCrossSectionView = Math.abs(v3dot(f.w, V.n)) > 0.9;
    if (p.dowelType !== 'none' && isCrossSectionView) {
      const dowels = parseDowels(p.dowelsData);
      const selIdx = st.sel?.startsWith('dw:') ? Number(st.sel.slice(3)) : -1;
      dowels.forEach((d, idx) => {
        // Convert (u, v) in AXIS_FRAMES[p.axis] back to 3D then project to view
        const q3: V3 = [
          f.u[0] * d.u + f.v[0] * d.v,
          f.u[1] * d.u + f.v[1] * d.v,
          f.u[2] * d.u + f.v[2] * d.v,
        ];
        const [sx, sy] = proj3(view, q3);
        items.push({
          type: 'handle',
          x: sx,
          y: sy,
          id: `dw:${idx}`,
          style: idx === selIdx ? 'warn' : 'accent',
          size: 6,
        });
        items.push({ type: 'text', x: sx, y: sy - 4, text: `D${idx + 1}`, style: 'accent', align: 'center' });
      });
      if (selIdx >= 0 && selIdx < dowels.length) {
        fields.push(
          { id: 'dw-u', label: { code: 'field.dowelU' }, value: r1(dowels[selIdx].u), min: -1000, max: 1000 },
          { id: 'dw-v', label: { code: 'field.dowelV' }, value: r1(dowels[selIdx].v), min: -1000, max: 1000 },
        );
      }
    }
  } else if (p.technique === 'interlocked' || p.technique === 'lattice') {
    const f = AXIS_FRAMES[p.axis];
    const [u0, u1] = worldRange(wm, f.u);
    const [v0, v1] = worldRange(wm, f.v);
    const nA = p.technique === 'interlocked' ? p.countA : p.latticeCount;
    const nB = p.technique === 'interlocked' ? p.countB : p.latticeCount;
    const pA = samplePositions(u0, u1, nA, p.varySpacing, curve, 0.08);
    const pB = samplePositions(v0, v1, nB, p.varySpacing, curve, 0.08);

    const drawGridAxis = (axisVec: V3, positions: number[], style: 'accent' | 'normal') => {
      if (Math.abs(v3dot(axisVec, V.e1)) > 0.9) {
        const sgn = Math.sign(v3dot(axisVec, V.e1));
        for (const q of positions) items.push({ type: 'line', pts: [[q * sgn, -b1], [q * sgn, -b0]], style, alpha: 0.5 });
      } else if (Math.abs(v3dot(axisVec, V.e2)) > 0.9) {
        const sgn = Math.sign(v3dot(axisVec, V.e2));
        for (const q of positions) items.push({ type: 'line', pts: [[a0, -q * sgn], [a1, -q * sgn]], style, alpha: 0.5 });
      }
    };
    drawGridAxis(f.u, pA, 'accent');
    drawGridAxis(f.v, pB, 'normal');
    if (p.technique === 'lattice') {
      const [w0, w1] = worldRange(wm, f.w);
      drawGridAxis(f.w, samplePositions(w0, w1, p.latticeCount, p.varySpacing, curve, 0.14), 'warn' as 'accent');
    }
  } else if (p.technique === 'radial') {
    const axes = parseRadialAxes(p.axesData);
    const list = axes.length ? axes : [defaultRadialAxis(wm, p.axis)];
    list.forEach((ax, idx) => {
      const q0 = proj3(view, ax.p0);
      const q1 = proj3(view, ax.p1);
      const mid: [number, number] = [(q0[0] + q1[0]) / 2, (q0[1] + q1[1]) / 2];
      items.push({ type: 'line', pts: [q0, q1], style: 'accent', width: 2.2, id: `ax:${idx}:mid` });
      items.push({ type: 'handle', x: q0[0], y: q0[1], id: `ax:${idx}:0`, style: 'accent', size: 6 });
      items.push({ type: 'handle', x: q1[0], y: q1[1], id: `ax:${idx}:1`, style: 'accent', size: 6 });
      items.push({ type: 'text', x: mid[0], y: mid[1] - 4, text: `A${idx + 1}`, style: 'accent', align: 'center', bubble: true });
    });
  } else if (p.technique === 'curve') {
    const userSecs = parseCurveSections(p.curvesData);
    const secs = userSecs.length ? userSecs : suggestCurveSections(wm);
    secs.forEach((sec, sIdx) => {
      const SV = VIEW_BASIS[sec.view];
      const pts2: [number, number][] = sec.pts.map(([a, b]) => {
        const q3: V3 = [
          SV.e1[0] * a + SV.e2[0] * b + SV.n[0] * sec.offset,
          SV.e1[1] * a + SV.e2[1] * b + SV.n[1] * sec.offset,
          SV.e1[2] * a + SV.e2[2] * b + SV.n[2] * sec.offset,
        ];
        return proj3(view, q3);
      });
      const isSelectedSec = st.sel?.startsWith(`cv:${sIdx}:`);
      items.push({
        type: 'line',
        pts: pts2,
        style: sec.role === 'branch' ? 'warn' : 'accent',
        width: 2.2,
        id: `cvline:${sIdx}`,
      });
      pts2.forEach(([x, y], pIdx) => {
        items.push({
          type: 'handle',
          x,
          y,
          id: `cv:${sIdx}:${pIdx}`,
          style: st.sel === `cv:${sIdx}:${pIdx}` ? 'warn' : sec.role === 'branch' ? 'warn' : 'accent',
          size: 5.5,
        });
      });
      if (isSelectedSec) {
        fields.push(
          { id: 'cv-off', label: { code: 'field.offset' }, value: r1(sec.offset), min: -500, max: 500 },
          { id: 'cv-ribs', label: { code: 'field.ribs' }, value: sec.ribs || p.curveRibs, min: 2, max: 60 },
        );
      }
    });
  } else if (p.technique === 'plaque') {
    // Draw back plate plane line with a draggable handle to adjust plaqueSink!
    const axChar = p.plaqueBack[1] as 'x' | 'y' | 'z';
    const sign = p.plaqueBack[0] === '+' ? -1 : 1;
    const wVec: V3 = axChar === 'x' ? [sign, 0, 0] : axChar === 'y' ? [0, sign, 0] : [0, 0, sign];
    const [wMin] = worldRange(wm, wVec);
    const planePos = wMin + p.plaqueSink;

    if (Math.abs(v3dot(wVec, V.e1)) > 0.9) {
      const x = planePos * Math.sign(v3dot(wVec, V.e1));
      const ym = -(b0 + b1) / 2;
      items.push({ type: 'line', pts: [[x, -b1 - 4], [x, -b0 + 4]], style: 'warn', width: 2.4 });
      items.push({ type: 'handle', x, y: ym, id: 'plaque:sink', style: 'warn', size: 6.5 });
      items.push({ type: 'text', x, y: -b1 - 6, text: { code: 'surface.backPlate' }, style: 'warn', align: 'center' });
    } else if (Math.abs(v3dot(wVec, V.e2)) > 0.9) {
      const y = -planePos * Math.sign(v3dot(wVec, V.e2));
      const xm = (a0 + a1) / 2;
      items.push({ type: 'line', pts: [[a0 - 4, y], [a1 + 4, y]], style: 'warn', width: 2.4 });
      items.push({ type: 'handle', x: xm, y, id: 'plaque:sink', style: 'warn', size: 6.5 });
      items.push({ type: 'text', x: xm, y: y - 4, text: { code: 'surface.backPlate' }, style: 'warn', align: 'center' });
    }
    fields.push({ id: 'plaque-sink', label: { code: 'plaqueSink' }, value: r1(p.plaqueSink), min: 0, max: 500 });
  }

  return {
    frame,
    layers,
    items,
    fields: fields.length ? fields : undefined,
  };
}

/** Handle pointer, keyboard, and numeric side-field events on the 4-view drawing surface */
export function handleSurfaceEvent(
  event: Pointer,
  surface: Surface,
  p: SlicerParams,
  wm: WorldModel | null,
): EventResult | null {
  const view = asView(surface.view);
  const st = stateOf(surface);

  if (view === 'spacing') return handleSpacingEvent(event, st, p);
  if (!wm) return null;
  return handleOrthoEvent(view, event, st, p, wm);
}

function handleSpacingEvent(ev: Pointer, st: SurfaceState, p: SlicerParams): EventResult | null {
  const curve = parseSpacingCurve(p.spacingData);

  if (ev.type === 'field') {
    const idx = st.sel?.startsWith('sp:') ? Number(st.sel.slice(3)) : -1;
    if (idx < 0 || idx >= curve.length || ev.value === undefined) return null;
    if (ev.field === 'sp-t' && idx > 0 && idx < curve.length - 1) {
      curve[idx].t = Math.max(0.02, Math.min(0.98, ev.value / 100));
    } else if (ev.field === 'sp-w') {
      curve[idx].w = Math.max(0.2, Math.min(3.0, ev.value));
    }
    return { patch: { varySpacing: true, spacingData: serializeSpacingCurve(curve) }, state: st };
  }

  if (ev.type === 'context' && ev.hit?.startsWith('sp:')) {
    const idx = Number(ev.hit.slice(3));
    if (idx > 0 && idx < curve.length - 1 && curve.length > 2) {
      curve.splice(idx, 1);
      return { patch: { spacingData: serializeSpacingCurve(curve) }, state: {} };
    }
    return null;
  }

  if (ev.type === 'down') {
    if (ev.hit?.startsWith('sp:')) {
      const idx = Number(ev.hit.slice(3));
      return { state: { sel: ev.hit, drag: { kind: 'spacing', idx } } };
    }
    // Click inside graph adds a new control point and turns on variable spacing!
    if (ev.x >= 0 && ev.x <= SG_W && ev.y >= 0 && ev.y <= SG_H && curve.length < 16) {
      const t = xToT(ev.x);
      const w = yToW(ev.y);
      curve.push({ t, w });
      curve.sort((a, b) => a.t - b.t);
      const newIdx = curve.findIndex((c) => Math.abs(c.t - t) < 1e-4 && Math.abs(c.w - w) < 1e-4);
      return {
        patch: { varySpacing: true, spacingData: serializeSpacingCurve(curve) },
        state: { sel: `sp:${Math.max(0, newIdx)}`, drag: { kind: 'spacing', idx: Math.max(0, newIdx) } },
      };
    }
    return { state: {} };
  }

  if (ev.type === 'move' && ev.drag && st.drag?.kind === 'spacing') {
    const idx = st.drag.idx;
    if (idx < 0 || idx >= curve.length) return null;
    if (idx > 0 && idx < curve.length - 1) {
      const lo = curve[idx - 1].t + 0.02;
      const hi = curve[idx + 1].t - 0.02;
      curve[idx].t = Math.max(lo, Math.min(hi, xToT(ev.x)));
    }
    curve[idx].w = yToW(ev.y);
    return { patch: { varySpacing: true, spacingData: serializeSpacingCurve(curve) }, state: st };
  }

  if (ev.type === 'up' && st.drag) {
    return { state: { sel: st.sel } };
  }
  return null;
}

function handleOrthoEvent(
  view: 'xz' | 'yz' | 'xy',
  ev: Pointer,
  st: SurfaceState,
  p: SlicerParams,
  wm: WorldModel,
): EventResult | null {
  const V = VIEW_BASIS[view];

  // Side numeric fields
  if (ev.type === 'field' && ev.value !== undefined) {
    if (ev.field === 'plaque-sink') {
      return { patch: { plaqueSink: Math.max(0, Math.min(500, ev.value)) }, state: st };
    }
    if ((ev.field === 'dw-u' || ev.field === 'dw-v') && st.sel?.startsWith('dw:')) {
      const idx = Number(st.sel.slice(3));
      const dowels = parseDowels(p.dowelsData);
      if (idx >= 0 && idx < dowels.length) {
        if (ev.field === 'dw-u') dowels[idx].u = ev.value;
        else dowels[idx].v = ev.value;
        return { patch: { dowelMode: 'custom', dowelsData: JSON.stringify(dowels) }, state: st };
      }
    }
    if ((ev.field === 'cv-off' || ev.field === 'cv-ribs') && st.sel?.startsWith('cv:')) {
      const sIdx = Number(st.sel.split(':')[1]);
      const secs = parseCurveSections(p.curvesData);
      const list = secs.length ? secs : suggestCurveSections(wm);
      if (sIdx >= 0 && sIdx < list.length) {
        if (ev.field === 'cv-off') list[sIdx].offset = ev.value;
        else list[sIdx].ribs = Math.max(2, Math.min(60, Math.round(ev.value)));
        return { patch: { curvesData: JSON.stringify(list) }, state: st };
      }
    }
    return null;
  }

  // Right-click deletion
  if (ev.type === 'context' && ev.hit) {
    if (ev.hit.startsWith('dw:')) {
      const idx = Number(ev.hit.slice(3));
      const dowels = parseDowels(p.dowelsData);
      if (idx >= 0 && idx < dowels.length) {
        dowels.splice(idx, 1);
        return { patch: { dowelsData: JSON.stringify(dowels) }, state: {} };
      }
    }
    if (ev.hit.startsWith('ax:')) {
      const idx = Number(ev.hit.split(':')[1]);
      const axes = parseRadialAxes(p.axesData);
      if (axes.length > 1 && idx >= 0 && idx < axes.length) {
        axes.splice(idx, 1);
        return { patch: { axesData: JSON.stringify(axes) }, state: {} };
      }
    }
    if (ev.hit.startsWith('cv:')) {
      const [, sStr, pStr] = ev.hit.split(':');
      const sIdx = Number(sStr), pIdx = Number(pStr);
      const list = parseCurveSections(p.curvesData);
      if (sIdx >= 0 && sIdx < list.length && list[sIdx].pts.length > 2) {
        list[sIdx].pts.splice(pIdx, 1);
        return { patch: { curvesData: JSON.stringify(list) }, state: {} };
      }
    }
    return null;
  }

  if (ev.type === 'down') {
    if (ev.hit === 'plaque:sink') {
      return { state: { sel: 'plaque:sink', drag: { kind: 'plaque', idx: 0 } } };
    }
    if (ev.hit?.startsWith('dw:')) {
      const idx = Number(ev.hit.slice(3));
      return { state: { sel: ev.hit, drag: { kind: 'dowel', idx } } };
    }
    if (ev.hit?.startsWith('ax:')) {
      const parts = ev.hit.split(':');
      const idx = Number(parts[1]);
      if (parts[2] === '0' || parts[2] === '1') {
        return { state: { sel: ev.hit, drag: { kind: 'axis-end', idx, end: Number(parts[2]) as 0 | 1 } } };
      }
      return { state: { sel: ev.hit, drag: { kind: 'axis-mid', idx } } };
    }
    if (ev.hit?.startsWith('cv:')) {
      const [, sStr, pStr] = ev.hit.split(':');
      return { state: { sel: ev.hit, drag: { kind: 'curve-pt', idx: Number(sStr), sub: Number(pStr) } } };
    }

    // Alt-click (or plain click in stacked custom dowel cross-section view) adds a new dowel!
    if (p.technique === 'stacked' && p.dowelType !== 'none') {
      const f = AXIS_FRAMES[p.axis];
      if (Math.abs(v3dot(f.w, V.n)) > 0.9) {
        const q3: V3 = [V.e1[0] * ev.x - V.e2[0] * ev.y, V.e1[1] * ev.x - V.e2[1] * ev.y, V.e1[2] * ev.x - V.e2[2] * ev.y];
        const dowels = parseDowels(p.dowelsData);
        if (dowels.length < 12) {
          dowels.push({ u: r1(v3dot(q3, f.u)), v: r1(v3dot(q3, f.v)) });
          return {
            patch: { dowelMode: 'custom', dowelsData: JSON.stringify(dowels) },
            state: { sel: `dw:${dowels.length - 1}` },
          };
        }
      }
    }

    // Click on curve line inserts a new vertex!
    if (p.technique === 'curve' && ev.hit?.startsWith('cvline:')) {
      const sIdx = Number(ev.hit.slice(7));
      const raw = parseCurveSections(p.curvesData);
      const list = raw.length ? raw : suggestCurveSections(wm);
      const sec = list[sIdx];
      if (sec && sec.view === view && sec.pts.length < 14) {
        const newPt: [number, number] = [r1(ev.x), r1(-ev.y)];
        // Insert after closest segment
        let bestSeg = 0, bestD = Infinity;
        for (let i = 0; i + 1 < sec.pts.length; i++) {
          const mx = (sec.pts[i][0] + sec.pts[i + 1][0]) / 2;
          const my = (sec.pts[i][1] + sec.pts[i + 1][1]) / 2;
          const d = Math.hypot(newPt[0] - mx, newPt[1] - my);
          if (d < bestD) {
            bestD = d;
            bestSeg = i;
          }
        }
        sec.pts.splice(bestSeg + 1, 0, newPt);
        return {
          patch: { curvesData: JSON.stringify(list) },
          state: { sel: `cv:${sIdx}:${bestSeg + 1}`, drag: { kind: 'curve-pt', idx: sIdx, sub: bestSeg + 1 } },
        };
      }
    }
    return { state: {} };
  }

  if (ev.type === 'move' && ev.drag && st.drag) {
    if (st.drag.kind === 'plaque') {
      const axChar = p.plaqueBack[1] as 'x' | 'y' | 'z';
      const sign = p.plaqueBack[0] === '+' ? -1 : 1;
      const wVec: V3 = axChar === 'x' ? [sign, 0, 0] : axChar === 'y' ? [0, sign, 0] : [0, 0, sign];
      const [wMin, wMax] = worldRange(wm, wVec);
      let coord = wMin;
      if (Math.abs(v3dot(wVec, V.e1)) > 0.9) coord = ev.x * Math.sign(v3dot(wVec, V.e1));
      else if (Math.abs(v3dot(wVec, V.e2)) > 0.9) coord = -ev.y * Math.sign(v3dot(wVec, V.e2));
      const sink = Math.max(0, Math.min((wMax - wMin) * 0.85, r1(coord - wMin)));
      return { patch: { plaqueSink: sink }, state: st };
    }

    if (st.drag.kind === 'dowel') {
      const f = AXIS_FRAMES[p.axis];
      const dowels = parseDowels(p.dowelsData);
      if (st.drag.idx >= 0 && st.drag.idx < dowels.length) {
        const q3: V3 = [V.e1[0] * ev.x - V.e2[0] * ev.y, V.e1[1] * ev.x - V.e2[1] * ev.y, V.e1[2] * ev.x - V.e2[2] * ev.y];
        dowels[st.drag.idx] = { u: r1(v3dot(q3, f.u)), v: r1(v3dot(q3, f.v)) };
        return { patch: { dowelMode: 'custom', dowelsData: JSON.stringify(dowels) }, state: st };
      }
    }

    if (st.drag.kind === 'axis-end') {
      const raw = parseRadialAxes(p.axesData);
      const axes = raw.length ? raw : [defaultRadialAxis(wm, p.axis)];
      const ax = axes[st.drag.idx];
      if (ax) {
        const oldPt = st.drag.end === 0 ? ax.p0 : ax.p1;
        const nComp = v3dot(oldPt, V.n);
        const newPt: V3 = [
          r1(V.e1[0] * ev.x - V.e2[0] * ev.y + V.n[0] * nComp),
          r1(V.e1[1] * ev.x - V.e2[1] * ev.y + V.n[1] * nComp),
          r1(V.e1[2] * ev.x - V.e2[2] * ev.y + V.n[2] * nComp),
        ];
        if (st.drag.end === 0) ax.p0 = newPt;
        else ax.p1 = newPt;
        return { patch: { axesData: JSON.stringify(axes) }, state: st };
      }
    }

    if (st.drag.kind === 'curve-pt') {
      const raw = parseCurveSections(p.curvesData);
      const list = raw.length ? raw : suggestCurveSections(wm);
      const sec = list[st.drag.idx];
      const pIdx = st.drag.sub ?? 0;
      if (sec && pIdx >= 0 && pIdx < sec.pts.length) {
        if (sec.view === view) {
          sec.pts[pIdx] = [r1(ev.x), r1(-ev.y)];
        } else {
          // Dragging in a perpendicular view shifts the curve's plane offset!
          const SV = VIEW_BASIS[sec.view];
          if (Math.abs(v3dot(SV.n, V.e1)) > 0.9) sec.offset = r1(ev.x * Math.sign(v3dot(SV.n, V.e1)));
          else if (Math.abs(v3dot(SV.n, V.e2)) > 0.9) sec.offset = r1(-ev.y * Math.sign(v3dot(SV.n, V.e2)));
        }
        return { patch: { curvesData: JSON.stringify(list) }, state: st };
      }
    }
  }

  if (ev.type === 'up' && st.drag) {
    return { state: { sel: st.sel } };
  }

  return null;
}
