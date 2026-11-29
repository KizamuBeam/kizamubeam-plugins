// Geometry builder for the layered electronics enclosure plugin.
// Uses host.boolean, host.offset, host.nest and host.check to produce laser-ready, kerf-compensated parts,
// single-stroke engravings (layer numbers, port labels, title), multi-island split wall pieces, and 3D poses.
import {
  circle,
  host,
  mm,
  polygon,
  rect,
  regular,
  roundedRect,
  strokeText,
  textWidth,
  type Issue,
  type Node,
  type Part,
  type Pose,
  type Pt,
  type SubPath,
  type Text,
} from '../../../sdk/ts';
import { FAN_SPECS, OLED_SPECS } from './presets';
import { clamp, pcbToLocal, planStack, round2 } from './stack';
import type {
  BuiltPiece,
  EnclosureBuild,
  FanSize,
  FastenerKind,
  LayerSpec,
  LidStyle,
  P,
  PcbMountMode,
  SidePort,
  StackPlan,
} from './types';

// ---------- SubPath helpers ----------

function translateSub(sp: SubPath, dx: number, dy: number): SubPath {
  const mv = (q: Pt): Pt => ({ x: q.x + dx, y: q.y + dy });
  return {
    closed: sp.closed,
    nodes: sp.nodes.map((n): Node => ({
      x: n.x + dx,
      y: n.y + dy,
      ...(n.cin ? { cin: mv(n.cin) } : {}),
      ...(n.cout ? { cout: mv(n.cout) } : {}),
      ...(n.smooth ? { smooth: true } : {}),
    })),
  };
}

function rectAt(cx: number, cy: number, w: number, h: number): SubPath {
  return translateSub(rect(w, h), cx, cy);
}

function roundedRectAt(cx: number, cy: number, w: number, h: number, r: number): SubPath {
  return translateSub(roundedRect(w, h, r), cx, cy);
}

/** Regular hexagon rotated 30° so two flats are horizontal (neat alignment with enclosure edges) */
function hexAt(cx: number, cy: number, acrossFlats: number): SubPath {
  const r = acrossFlats / (2 * Math.cos(Math.PI / 6));
  return regular(cx, cy, r, 6, Math.PI / 6);
}

/** Sample a SubPath into dense polyline points for containment / bbox / island grouping */
export function sampleSub(sp: SubPath, stepsPerSeg = 8): Pt[] {
  const pts: Pt[] = [];
  const N = sp.nodes.length;
  if (!N) return pts;
  const segs = sp.closed ? N : N - 1;
  for (let i = 0; i < segs; i++) {
    const a = sp.nodes[i];
    const b = sp.nodes[(i + 1) % N];
    if (!a.cout && !b.cin) {
      pts.push({ x: a.x, y: a.y });
      continue;
    }
    const c1 = a.cout ?? a;
    const c2 = b.cin ?? b;
    for (let k = 0; k < stepsPerSeg; k++) {
      const t = k / stepsPerSeg;
      const m = 1 - t;
      pts.push({
        x: m * m * m * a.x + 3 * m * m * t * c1.x + 3 * m * t * t * c2.x + t * t * t * b.x,
        y: m * m * m * a.y + 3 * m * m * t * c1.y + 3 * m * t * t * c2.y + t * t * t * b.y,
      });
    }
  }
  if (!sp.closed) pts.push({ x: sp.nodes[N - 1].x, y: sp.nodes[N - 1].y });
  return pts;
}

function polyArea(pts: Pt[]): number {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    a += (pts[j].x + pts[i].x) * (pts[j].y - pts[i].y);
  }
  return Math.abs(a) * 0.5;
}

function pointInPoly(p: Pt, pts: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x, yi = pts[i].y;
    const xj = pts[j].x, yj = pts[j].y;
    if ((yi > p.y) !== (yj > p.y) && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInSubs(p: Pt, subs: SubPath[], polys?: Pt[][]): boolean {
  let count = 0;
  for (let i = 0; i < subs.length; i++) {
    const pts = polys ? polys[i] : sampleSub(subs[i], 6);
    if (pts.length >= 3 && pointInPoly(p, pts)) count++;
  }
  return count % 2 === 1;
}

/** Distance from point p to the nearest segment of a list of polygons */
function minDistToPolys(p: Pt, polys: Pt[][]): number {
  let best = Infinity;
  for (const pts of polys) {
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 1e-12 ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1) : 0;
      const d = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
      if (d < best) best = d;
    }
  }
  return best;
}

function bboxOfPolys(polys: Pt[][]): { x0: number; y0: number; x1: number; y1: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const pts of polys) {
    for (const q of pts) {
      if (q.x < x0) x0 = q.x;
      if (q.y < y0) y0 = q.y;
      if (q.x > x1) x1 = q.x;
      if (q.y > y1) y1 = q.y;
    }
  }
  return { x0, y0, x1, y1 };
}

/**
 * Group closed SubPaths (outer contours + holes from host.boolean) into physical disconnected islands.
 * Preserves exact Bézier curves and orders islands deterministically (top-to-bottom, left-to-right).
 */
export function splitIslands(subs: SubPath[]): SubPath[][] {
  const closed = subs.filter((s) => s.closed && s.nodes.length >= 3);
  if (closed.length <= 1) return closed.length ? [closed] : [];
  const polys = closed.map((s) => sampleSub(s, 8));
  const areas = polys.map(polyArea);
  // Filter out tiny degenerate slivers (< 0.15 mm²)
  const keep = closed.map((_, i) => areas[i] >= 0.15);
  const idxs = closed.map((_, i) => i).filter((i) => keep[i]);
  if (!idxs.length) return [];

  // For each contour, find which other larger contours contain its first point
  const parents = new Map<number, number[]>();
  for (const i of idxs) {
    const testPt = polys[i][0];
    const pList: number[] = [];
    for (const j of idxs) {
      if (j === i || areas[j] <= areas[i]) continue;
      if (pointInPoly(testPt, polys[j])) pList.push(j);
    }
    parents.set(i, pList);
  }

  // Even parent count = outer boundary of an island; odd = hole belonging to smallest containing outer
  const outers = idxs.filter((i) => (parents.get(i)!.length % 2) === 0);
  const groups = new Map<number, SubPath[]>();
  for (const o of outers) groups.set(o, [closed[o]]);
  for (const i of idxs) {
    const pList = parents.get(i)!;
    if (pList.length % 2 === 1) {
      // Nearest enclosing outer contour (smallest area with even depth)
      let best = -1, bestArea = Infinity;
      for (const p of pList) {
        if ((parents.get(p)!.length % 2) === 0 && areas[p] < bestArea) {
          best = p;
          bestArea = areas[p];
        }
      }
      if (best >= 0) groups.get(best)!.push(closed[i]);
    }
  }

  const result = outers.map((o) => {
    const bb = bboxOfPolys([polys[o]]);
    return { subs: groups.get(o)!, cy: (bb.y0 + bb.y1) / 2, cx: (bb.x0 + bb.x1) / 2 };
  });
  result.sort((a, b) => (Math.abs(a.cy - b.cy) > 1 ? a.cy - b.cy : a.cx - b.cx));
  return result.map((r) => r.subs);
}

// ---------- Cutout builders ----------

/** Build rectangular side-port channel cutting from inside the inner cavity through the outer wall */
function sidePortChannel(port: SidePort, plan: StackPlan): SubPath {
  const { pcbW, pcbD, outerW, outerD, cavityW, cavityD } = plan;
  const hw = outerW / 2, hd = outerD / 2;
  const cw = cavityW / 2, cd = cavityD / 2;
  const over = 4.0; // extend past outer wall and inside cavity so boolean difference is clean
  const inset = Math.min(4.0, Math.min(cavityW, cavityD) * 0.25);

  if (port.side === 'left') {
    const cy = port.pos - pcbD / 2;
    const x0 = -hw - over;
    const x1 = -cw + inset;
    return rectAt((x0 + x1) / 2, cy, x1 - x0, port.w);
  }
  if (port.side === 'right') {
    const cy = port.pos - pcbD / 2;
    const x0 = cw - inset;
    const x1 = hw + over;
    return rectAt((x0 + x1) / 2, cy, x1 - x0, port.w);
  }
  if (port.side === 'top') {
    const cx = port.pos - pcbW / 2;
    const y0 = -hd - over;
    const y1 = -cd + inset;
    return rectAt(cx, (y0 + y1) / 2, port.w, y1 - y0);
  }
  // bottom
  const cx = port.pos - pcbW / 2;
  const y0 = cd - inset;
  const y1 = hd + over;
  return rectAt(cx, (y0 + y1) / 2, port.w, y1 - y0);
}

/**
 * Merge all port openings that intersect the same edge of a single layer into one clean span [lo..hi].
 * Two separate through-wall cuts on the same straight edge of one layer would otherwise isolate an
 * unfastened floating scrap piece between them; merging avoids loose scraps while preserving individual
 * port Z-ranges, surface handles, and lid engravings.
 */
function mergedSidePortChannels(ports: SidePort[], indices: number[], plan: StackPlan): SubPath[] {
  const bySide = new Map<SidePort['side'], { lo: number; hi: number }>();
  for (const idx of indices) {
    const pt = ports[idx];
    const lo = pt.pos - pt.w / 2;
    const hi = pt.pos + pt.w / 2;
    const cur = bySide.get(pt.side);
    if (!cur) bySide.set(pt.side, { lo, hi });
    else {
      cur.lo = Math.min(cur.lo, lo);
      cur.hi = Math.max(cur.hi, hi);
    }
  }
  const out: SubPath[] = [];
  for (const [side, span] of bySide) {
    out.push(
      sidePortChannel(
        { name: '', side, pos: (span.lo + span.hi) / 2, w: span.hi - span.lo, z0: 0, z1: 1 },
        plan,
      ),
    );
  }
  return out;
}

/** Build a keyhole slot (larger screw-head entry circle at bottom + narrower slot upwards) */
function keyholeCutout(cx: number, cy: number, screwDia: number): SubPath[] {
  const headR = screwDia * 0.95;
  const slotW = screwDia + 0.5;
  const slotLen = screwDia * 1.9;
  const headY = cy + slotLen * 0.45;
  const topY = cy - slotLen * 0.55;
  const head = circle(cx, headY, headR);
  const neck = roundedRectAt(cx, (headY + topY) / 2, slotW, headY - topY + slotW, slotW / 2);
  return host.boolean({ op: 'union', a: [head], b: [neck] });
}

interface KeepOutRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Compute lid cutouts, fan, GPIO/camera slots, and keep-out rectangles for ventilation */
function lidFeatures(p: P, plan: StackPlan): { cuts: SubPath[]; keepOuts: KeepOutRect[]; fanCenter: Pt | null } {
  const cuts: SubPath[] = [];
  const keepOuts: KeepOutRect[] = [];
  const pad = 2.4;
  const addKeep = (cx: number, cy: number, w: number, h: number) => {
    keepOuts.push({ x0: cx - w / 2 - pad, y0: cy - h / 2 - pad, x1: cx + w / 2 + pad, y1: cy + h / 2 + pad });
  };

  // User lid cutouts (including OLED presets with 4× M2 mounting holes)
  for (const c of plan.lidCuts) {
    const pt = pcbToLocal(c.x, c.y, plan.pcbW, plan.pcbD);
    if (c.shape === 'round') {
      cuts.push(circle(pt.x, pt.y, c.w / 2));
      addKeep(pt.x, pt.y, c.w, c.w);
    } else if (c.shape === 'oled096' || c.shape === 'oled13') {
      const spec = OLED_SPECS[c.shape];
      cuts.push(roundedRectAt(pt.x, pt.y, spec.winW, spec.winH, 0.8));
      const hx = spec.holePitchX / 2, hy = spec.holePitchY / 2;
      const r = (spec.holeDia + p.fitPlay) / 2;
      for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        cuts.push(circle(pt.x + sx * hx, pt.y + sy * hy, r));
      }
      addKeep(pt.x, pt.y, spec.boardW, spec.boardH);
    } else {
      cuts.push(roundedRectAt(pt.x, pt.y, c.w, c.h, Math.min(1.0, Math.min(c.w, c.h) * 0.2)));
      addKeep(pt.x, pt.y, c.w, c.h);
    }
  }

  // GPIO slot
  if (p.gpioSlot) {
    const g = plan.preset.gpio ?? {
      x: plan.pcbW / 2,
      y: Math.min(4.0, plan.pcbD * 0.18),
      w: Math.min(52, Math.max(12, plan.pcbW - 10)),
      h: 6.5,
      label: 'GPIO',
    };
    const pt = pcbToLocal(g.x, g.y, plan.pcbW, plan.pcbD);
    cuts.push(roundedRectAt(pt.x, pt.y, g.w, g.h, 1.2));
    addKeep(pt.x, pt.y, g.w, g.h);
  }

  // Camera / display FFC slot
  if (p.cameraSlot) {
    const cam = plan.preset.camera ?? {
      x: plan.pcbW * 0.55,
      y: plan.pcbD * 0.78,
      w: 22.0,
      h: 4.5,
      label: 'CAM',
    };
    const pt = pcbToLocal(cam.x, cam.y, plan.pcbW, plan.pcbD);
    cuts.push(roundedRectAt(pt.x, pt.y, cam.w, cam.h, 1.0));
    addKeep(pt.x, pt.y, cam.w, cam.h);
  }

  // Cooling fan (30 mm or 40 mm)
  let fanCenter: Pt | null = null;
  const fan = p.fan as FanSize;
  if (fan !== 'none') {
    const fs = FAN_SPECS[fan];
    const basePt = plan.preset.cpuAt
      ? pcbToLocal(plan.preset.cpuAt.x, plan.preset.cpuAt.y, plan.pcbW, plan.pcbD)
      : { x: 0, y: 0 };
    // Shift slightly away from GPIO slot if active
    const maxX = Math.max(0, plan.cavityW / 2 - fs.outer / 2);
    const maxY = Math.max(0, plan.cavityD / 2 - fs.outer / 2);
    fanCenter = {
      x: clamp(basePt.x, -maxX, maxX),
      y: clamp(p.gpioSlot ? Math.max(basePt.y, 4) : basePt.y, -maxY, maxY),
    };
    cuts.push(circle(fanCenter.x, fanCenter.y, fs.holeDia / 2));
    const hp = fs.pitch / 2;
    const sr = (fs.screwDia + p.fitPlay) / 2;
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      cuts.push(circle(fanCenter.x + sx * hp, fanCenter.y + sy * hp, sr));
    }
    addKeep(fanCenter.x, fanCenter.y, fs.outer, fs.outer);
  }

  return { cuts, keepOuts, fanCenter };
}

function hitsKeepOut(x0: number, y0: number, x1: number, y1: number, keepOuts: KeepOutRect[]): boolean {
  for (const k of keepOuts) {
    if (x1 > k.x0 && x0 < k.x1 && y1 > k.y0 && y0 < k.y1) return true;
  }
  return false;
}

/** Generate keep-out-respecting lid ventilation patterns */
function lidVentilation(style: LidStyle, plan: StackPlan, keepOuts: KeepOutRect[]): SubPath[] {
  if (style !== 'vent_slots' && style !== 'vent_hex' && style !== 'vent_grid') return [];
  const margin = 3.0;
  const vw = plan.cavityW - 2 * margin;
  const vd = plan.cavityD - 2 * margin;
  if (vw < 8 || vd < 8) return [];
  const xMin = -vw / 2, xMax = vw / 2;
  const yMin = -vd / 2, yMax = vd / 2;
  const out: SubPath[] = [];

  if (style === 'vent_slots') {
    const slotW = 2.4;
    const pitch = 5.4;
    const segLen = Math.min(24, Math.max(10, vd * 0.44));
    const rows = vd > segLen * 2 + 4 ? 2 : 1;
    const rowCenters = rows === 2 ? [-(segLen / 2 + 2.2), segLen / 2 + 2.2] : [0];
    const actualLen = rows === 2 ? Math.min(segLen, vd / 2 - 2.4) : vd;
    const count = Math.max(1, Math.floor((vw - slotW) / pitch) + 1);
    const startX = -((count - 1) * pitch) / 2;
    for (let i = 0; i < count; i++) {
      const cx = startX + i * pitch;
      for (const cy of rowCenters) {
        if (!hitsKeepOut(cx - slotW / 2, cy - actualLen / 2, cx + slotW / 2, cy + actualLen / 2, keepOuts)) {
          out.push(roundedRectAt(cx, cy, slotW, actualLen, slotW / 2));
        }
      }
    }
  } else if (style === 'vent_hex') {
    const r = 2.6; // circumradius of each hex hole
    const web = 1.9;
    const dx = Math.sqrt(3) * r + web;
    const dy = 1.5 * r + web * (Math.sqrt(3) / 2);
    const rows = Math.floor((vd - 2 * r) / dy) + 1;
    const startY = -((rows - 1) * dy) / 2;
    for (let row = 0; row < rows; row++) {
      const cy = startY + row * dy;
      const shift = row % 2 === 1 ? dx / 2 : 0;
      const cols = Math.floor((vw - 2 * r - shift * 2) / dx) + 1;
      const startX = -((cols - 1) * dx) / 2;
      for (let col = 0; col < cols; col++) {
        const cx = startX + col * dx;
        if (cx - r < xMin || cx + r > xMax || cy - r < yMin || cy + r > yMax) continue;
        if (!hitsKeepOut(cx - r, cy - r, cx + r, cy + r, keepOuts)) {
          out.push(regular(cx, cy, r, 6, Math.PI / 6));
        }
      }
    }
  } else if (style === 'vent_grid') {
    const r = 1.8;
    const pitch = 5.6;
    const cols = Math.max(1, Math.floor((vw - 2 * r) / pitch) + 1);
    const rows = Math.max(1, Math.floor((vd - 2 * r) / pitch) + 1);
    const startX = -((cols - 1) * pitch) / 2;
    const startY = -((rows - 1) * pitch) / 2;
    for (let row = 0; row < rows; row++) {
      const cy = startY + row * pitch;
      for (let col = 0; col < cols; col++) {
        const cx = startX + col * pitch;
        if (!hitsKeepOut(cx - r, cy - r, cx + r, cy + r, keepOuts)) {
          out.push(circle(cx, cy, r));
        }
      }
    }
  }
  return out;
}

// ---------- Engravings (marks) ----------

/** Find a guaranteed clear spot inside a piece to engrave its layer number */
function placeLayerNumber(subs: SubPath[], label: string, plan: StackPlan): SubPath[] {
  const polys = subs.map((s) => sampleSub(s, 6));
  const bb = bboxOfPolys(polys);
  const rimY = plan.cavityD / 2 + plan.wallW / 2;
  const rimX = plan.cavityW / 2 + plan.wallW / 2;

  // Candidate positions: midpoints of all 4 rims + quarter points + bbox centre
  const cands: Pt[] = [
    { x: 0, y: -rimY },
    { x: 0, y: rimY },
    { x: -rimX, y: 0 },
    { x: rimX, y: 0 },
    { x: -plan.cavityW * 0.25, y: -rimY },
    { x: plan.cavityW * 0.25, y: -rimY },
    { x: -plan.cavityW * 0.25, y: rimY },
    { x: plan.cavityW * 0.25, y: rimY },
    { x: -rimX, y: -plan.cavityD * 0.25 },
    { x: -rimX, y: plan.cavityD * 0.25 },
    { x: rimX, y: -plan.cavityD * 0.25 },
    { x: rimX, y: plan.cavityD * 0.25 },
    { x: (bb.x0 + bb.x1) / 2, y: (bb.y0 + bb.y1) / 2 },
  ];

  let best: { p: Pt; r: number } | null = null;
  for (const p of cands) {
    if (!pointInSubs(p, subs, polys)) continue;
    const r = minDistToPolys(p, polys);
    if (!best || r > best.r) best = { p, r };
  }

  // Fallback: probe a coarse grid inside the piece bbox
  if (!best || best.r < 1.6) {
    const steps = 7;
    for (let ix = 1; ix < steps; ix++) {
      for (let iy = 1; iy < steps; iy++) {
        const p = {
          x: bb.x0 + ((bb.x1 - bb.x0) * ix) / steps,
          y: bb.y0 + ((bb.y1 - bb.y0) * iy) / steps,
        };
        if (!pointInSubs(p, subs, polys)) continue;
        const r = minDistToPolys(p, polys);
        if (!best || r > best.r) best = { p, r };
      }
    }
  }

  if (!best || best.r < 1.3) return [];
  const w1 = Math.max(0.5, textWidth(label, 1));
  const maxH = Math.min(4.2, (best.r * 1.45) / Math.hypot(w1 / 2, 0.55));
  if (maxH < 1.4) return [];
  return strokeText(label, maxH, { x: best.p.x, y: best.p.y, align: 'center', valign: 'middle' });
}

/** Engrave side-port labels along the lid perimeter facing each port */
function buildLidPortLabels(plan: StackPlan, lidSubs: SubPath[]): SubPath[] {
  const marks: SubPath[] = [];
  const polys = lidSubs.map((s) => sampleSub(s, 6));
  const size = clamp(plan.wallW * 0.34, 2.2, 3.2);
  const inset = Math.max(2.6, plan.wallW * 0.52);

  for (const port of plan.ports) {
    const text = port.name.trim().toUpperCase();
    if (!text) continue;
    let x = 0, y = 0, angle = 0;
    let tickA: Pt, tickB: Pt;
    if (port.side === 'bottom') {
      x = port.pos - plan.pcbW / 2;
      y = plan.outerD / 2 - inset;
      angle = 0;
      tickA = { x, y: plan.outerD / 2 - 1.5 };
      tickB = { x, y: plan.outerD / 2 - 0.5 };
    } else if (port.side === 'top') {
      x = port.pos - plan.pcbW / 2;
      y = -plan.outerD / 2 + inset;
      angle = 0;
      tickA = { x, y: -plan.outerD / 2 + 1.5 };
      tickB = { x, y: -plan.outerD / 2 + 0.5 };
    } else if (port.side === 'left') {
      x = -plan.outerW / 2 + inset;
      y = port.pos - plan.pcbD / 2;
      angle = -90;
      tickA = { x: -plan.outerW / 2 + 1.5, y };
      tickB = { x: -plan.outerW / 2 + 0.5, y };
    } else {
      x = plan.outerW / 2 - inset;
      y = port.pos - plan.pcbD / 2;
      angle = 90;
      tickA = { x: plan.outerW / 2 - 1.5, y };
      tickB = { x: plan.outerW / 2 - 0.5, y };
    }

    if (!pointInSubs({ x, y }, lidSubs, polys)) continue;
    if (minDistToPolys({ x, y }, polys) < size * 0.45) continue;

    marks.push(...strokeText(text, size, { x, y, align: 'center', valign: 'middle', angle }));
    if (pointInSubs(tickA, lidSubs, polys)) {
      marks.push({ closed: false, nodes: [tickA, tickB] });
    }
  }
  return marks;
}

/** Engrave optional custom title on the lid and return its keep-out box so vents stay clear */
function planTitleBox(p: P, plan: StackPlan, keepOuts: KeepOutRect[]): { text: string; size: number; x: number; y: number; box: KeepOutRect } | null {
  const title = (p.customTitle || '').trim();
  if (!title) return null;
  const maxW = plan.cavityW - 8;
  if (maxW < 10) return null;
  const w1 = textWidth(title, 1);
  if (w1 <= 0) return null;
  const size = clamp(Math.min(5.0, maxW / w1), 2.2, 5.0);
  const tw = textWidth(title, size);
  const candidates = [
    { x: 0, y: -plan.cavityD / 2 + size + 2.5 },
    { x: 0, y: plan.cavityD / 2 - size - 2.5 },
    { x: 0, y: 0 },
  ];
  for (const c of candidates) {
    const box: KeepOutRect = { x0: c.x - tw / 2 - 2.5, y0: c.y - size / 2 - 2.0, x1: c.x + tw / 2 + 2.5, y1: c.y + size / 2 + 2.0 };
    if (!hitsKeepOut(box.x0, box.y0, box.x1, box.y1, keepOuts)) {
      return { text: title, size, x: c.x, y: c.y, box };
    }
  }
  return null;
}

// ---------- Safe boolean helpers ----------
// host.boolean normalizes each input side (`a` and `b`) with even-odd parity: two overlapping shapes inside
// the same `b` array would cancel each other out (leaving solid plugs where a port channel overlaps the cavity).
// Always union/subtract potentially overlapping contours one by one, and only batch strictly disjoint hole sets.

function unionEach(base: SubPath[], additions: SubPath[]): SubPath[] {
  let cur = base;
  for (const add of additions) {
    cur = host.boolean({ op: 'union', a: cur, b: [add] });
  }
  return cur;
}

function subtractEach(base: SubPath[], cuts: SubPath[]): SubPath[] {
  let cur = base;
  for (const cut of cuts) {
    if (!cur.length) break;
    cur = host.boolean({ op: 'difference', a: cur, b: [cut] });
  }
  return cur;
}

function subtractDisjoint(base: SubPath[], cuts: SubPath[]): SubPath[] {
  if (!cuts.length || !base.length) return base;
  return host.boolean({ op: 'difference', a: base, b: cuts });
}

// ---------- Main layer geometry generator ----------

function buildLayerRaw(p: P, plan: StackPlan, layer: LayerSpec): { subs: SubPath[]; lidMarks: SubPath[] } {
  const { outerW, outerD, outerR, cavityW, cavityD, pcbR, corners, bolt } = plan;
  const fastener = p.fastener as FastenerKind;
  const lidStyle = p.lidStyle as LidStyle;

  // 1. Outer plate contour
  let subs: SubPath[] = [roundedRect(outerW, outerD, outerR)];

  // Base mounting ears unioned one by one onto the base plate
  if (layer.kind === 'base' && plan.ears.length) {
    const earSubs: SubPath[] = plan.ears.map((e) => {
      const shift = e.x < 0 ? 4 : -4;
      return roundedRectAt(e.x + shift / 2, e.y, e.earW + Math.abs(shift), e.earH, Math.min(e.earH / 2, 4));
    });
    subs = unionEach(subs, earSubs);
  }

  const lidMarks: SubPath[] = [];

  // 2. Subtract layer-specific cavities and potentially overlapping cutouts sequentially
  if (layer.kind === 'base') {
    const earHoles = plan.ears.map((e) => circle(e.x, e.y, e.holeDia / 2));
    subs = subtractDisjoint(subs, earHoles);
    const keyholes: SubPath[] = [];
    for (const k of plan.keyholes) keyholes.push(...keyholeCutout(k.x, k.y, k.screwDia));
    subs = subtractEach(subs, keyholes);
    const pcbHoleSubs = plan.pcbHoles.map((h) => circle(h.x, h.y, h.dia / 2));
    subs = subtractEach(subs, pcbHoleSubs);
  } else if (layer.kind === 'under') {
    // Under-PCB spacer: perimeter support ledge unless standoff mode is selected
    const pcbMount = p.pcbMount as PcbMountMode;
    const ledge = pcbMount === 'standoff' ? 0 : Math.min(1.8, plan.pcbW * 0.14, plan.pcbD * 0.14);
    const uw = Math.max(4, cavityW - 2 * ledge);
    const ud = Math.max(4, cavityD - 2 * ledge);
    subs = subtractEach(subs, [
      roundedRect(uw, ud, Math.max(0, Math.min(pcbR, uw / 2, ud / 2))),
      ...mergedSidePortChannels(plan.ports, layer.portIndices, plan),
    ]);
  } else if (layer.kind === 'wall') {
    // Full PCB cavity + intersecting side port channels (merged per edge, subtracted sequentially)
    subs = subtractEach(subs, [
      roundedRect(cavityW, cavityD, Math.min(pcbR, cavityW / 2, cavityD / 2)),
      ...mergedSidePortChannels(plan.ports, layer.portIndices, plan),
    ]);
  } else if (layer.kind === 'lid') {
    if (lidStyle === 'frame') {
      const lip = Math.min(2.0, plan.pcbW * 0.14, plan.pcbD * 0.14);
      const fw = Math.max(4, cavityW - 2 * lip);
      const fd = Math.max(4, cavityD - 2 * lip);
      subs = subtractEach(subs, [roundedRect(fw, fd, Math.max(0, Math.min(pcbR, fw / 2, fd / 2)))]);
    } else {
      const feat = lidFeatures(p, plan);
      subs = subtractEach(subs, feat.cuts);
      const titleInfo = planTitleBox(p, plan, feat.keepOuts);
      if (titleInfo) {
        feat.keepOuts.push(titleInfo.box);
        lidMarks.push(...strokeText(titleInfo.text, titleInfo.size, { x: titleInfo.x, y: titleInfo.y, align: 'center', valign: 'middle' }));
      }
      // Vent holes are spaced with >= 1.9 mm webs and clear of all keep-outs, so they are strictly disjoint
      subs = subtractDisjoint(subs, lidVentilation(lidStyle, plan, feat.keepOuts));
    }
  }

  // 3. Corner bolts, hex nut pockets or dowels (4 strictly disjoint corner holes)
  const cornerHoles: SubPath[] = [];
  for (const fc of corners) {
    if (fastener === 'bolt' && bolt) {
      if (layer.hexNut) {
        cornerHoles.push(hexAt(fc.x, fc.y, bolt.nutAF + p.fitPlay));
      } else {
        cornerHoles.push(circle(fc.x, fc.y, (bolt.holeDia + p.fitPlay) / 2));
      }
    } else if (fastener === 'dowel') {
      cornerHoles.push(circle(fc.x, fc.y, (p.dowelDia + p.fitPlay) / 2));
    }
  }
  subs = subtractDisjoint(subs, cornerHoles);

  if (layer.kind === 'lid' && p.portLabels) {
    lidMarks.push(...buildLidPortLabels(plan, subs));
  }

  return { subs, lidMarks };
}

function fitsWorkArea(parts: Part[], workArea: { width: number; height: number } | null): boolean {
  if (!workArea || !parts.length) return true;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const part of parts) {
    for (const sp of part.subs) {
      for (const n of sp.nodes) {
        const x = n.x + part.at.x;
        const y = n.y + part.at.y;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  }
  const w = x1 - x0, h = y1 - y0;
  return (w <= workArea.width && h <= workArea.height) || (h <= workArea.width && w <= workArea.height);
}

/** Build the complete electronics enclosure: parts, 3D poses, engravings, info table and validation issues */
export function buildEnclosure(p: P, workArea: { width: number; height: number } | null, runCheck = false): EnclosureBuild {
  const { plan, issues } = planStack(p);
  const pieces: BuiltPiece[] = [];
  const labels: Record<string, Text> = {};
  const poses: Record<string, Pose> = {};

  if (issues.some((i) => i.level === 'error')) {
    return { plan, pieces, issues, info: [], labels, poses, distribute: false };
  }

  const fastener = p.fastener as FastenerKind;
  let splitCount = 0;

  for (const layer of plan.layers) {
    const { subs: rawSubs, lidMarks } = buildLayerRaw(p, plan, layer);
    const islands = splitIslands(rawSubs);
    const multi = islands.length > 1;
    if (multi) splitCount++;

    islands.forEach((isl, idx) => {
      const suffix = multi ? String.fromCharCode(97 + idx) : ''; // 'a', 'b', ...
      const key = multi ? `${layer.key}_${suffix}` : layer.key;
      const numTag = multi ? `${layer.num}${suffix.toUpperCase()}` : `${layer.num}`;

      const polys = isl.map((s) => sampleSub(s, 6));
      const bb = bboxOfPolys(polys);
      const cx = (bb.x0 + bb.x1) / 2;
      const cy = (bb.y0 + bb.y1) / 2;

      // Check whether this piece holds at least one fastener hole (important for split wall layers)
      let hasFastener = fastener === 'none';
      if (!hasFastener) {
        for (const fc of plan.corners) {
          // A corner bolt hole is subtracted from the island, so its centre sits inside the outer loop
          if (pointInPoly(fc, polys[0])) {
            hasFastener = true;
            break;
          }
        }
      }
      if (multi && !hasFastener) {
        issues.push({ level: 'warn', code: 'piece-unfastened', values: { layer: numTag } });
      }

      // Marks (engravings) in enclosure-centred coords before re-centring the piece
      const marksWorld: SubPath[] = [];
      if (layer.kind === 'lid' && lidMarks.length) {
        marksWorld.push(...lidMarks);
      }
      if (p.layerNumbers) {
        marksWorld.push(...placeLayerNumber(isl, numTag, plan));
      }

      // Re-centre piece around its own bounding box centre (cx, cy)
      const centeredRaw = isl.map((s) => translateSub(s, -cx, -cy));
      const centeredMarks = marksWorld.map((s) => translateSub(s, -cx, -cy));

      // Apply kerf compensation cleanly (+kerf/2 expands outer contour, shrinks holes)
      const cutSubs =
        plan.kerf > 1e-6
          ? host.offset({ subs: centeredRaw, delta: plan.kerf / 2, join: 'round' })
          : centeredRaw;

      const part: Part = {
        key,
        subs: cutSubs,
        at: { x: 0, y: 0 },
        ...(centeredMarks.length ? { marks: centeredMarks } : {}),
      };

      // 3D pose: local (x, y) maps to world (cx + x, -cy - y, zWorld0); engraved face -(u×v) = +Z (up)
      const pose: Pose = {
        o: [cx, -cy, layer.zWorld0],
        u: [1, 0, 0],
        v: [0, -1, 0],
        n: [0, 0, 1],
      };

      const pieceLabel: Text =
        layer.kind === 'base'
          ? { code: 'part.base', values: { n: layer.num } }
          : layer.kind === 'lid'
            ? { code: 'part.lid', values: { n: layer.num } }
            : layer.kind === 'under'
              ? { code: multi ? 'part.under.split' : 'part.under', values: { n: layer.num, piece: suffix.toUpperCase() } }
              : { code: multi ? 'part.wall.split' : 'part.wall', values: { n: layer.num, piece: suffix.toUpperCase() } };

      labels[key] = pieceLabel;
      poses[key] = pose;
      pieces.push({
        part,
        pose,
        layerNum: layer.num,
        layerKey: layer.key,
        pieceLabel,
        hasFastener,
        previewSubs: isl,
        previewMarks: marksWorld,
        offset: { x: cx, y: cy },
      });
    });
  }

  // Arrange all parts compactly on the work area via host.nest
  if (pieces.length) {
    const positions = host.nest({
      parts: pieces.map((pc) => ({ key: pc.part.key, subs: pc.part.subs })),
      gap: 4 + plan.kerf,
    });
    pieces.forEach((pc, i) => {
      const pos = positions[i];
      if (pos) pc.part.at = { x: pos[0], y: pos[1] };
    });
  }

  // Optional geometric design check (thin webs, overlaps, work area size)
  if (runCheck && pieces.length && typeof host.check === 'function') {
    const found = host.check({
      parts: pieces.map((pc) => ({ key: pc.part.key, subs: pc.part.subs })),
      kerf: plan.kerf,
      minWeb: 1.0,
      ...(workArea ? { workArea } : {}),
    });
    for (const f of found) {
      if (f.level !== 'info') {
        issues.push({ level: f.level as 'error' | 'warn', code: f.code, ...(f.values ? { values: f.values } : {}) });
      }
    }
  }

  const parts = pieces.map((pc) => pc.part);
  const distribute = !fitsWorkArea(parts, workArea);

  const info: [Text, Text][] = [
    ['info.outer', `${mm(plan.outerW)} × ${mm(plan.outerD)} × ${mm(plan.totalHeight)} mm`],
    ['info.inner', `${mm(plan.cavityW)} × ${mm(plan.cavityD)} mm`],
    [
      'info.layers',
      splitCount > 0
        ? { code: 'info.layers.split', values: { layers: plan.layers.length, parts: pieces.length } }
        : String(plan.layers.length),
    ],
    ['info.ports', String(plan.ports.length)],
  ];
  if (plan.bolt && plan.recommendedBoltLength) {
    info.push([
      'info.hardware',
      { code: 'info.hardware.bolt', values: { size: `M${plan.bolt.nominal}`, len: plan.recommendedBoltLength } },
    ]);
  } else if (fastener === 'dowel') {
    info.push([
      'info.hardware',
      { code: 'info.hardware.dowel', values: { dia: round2(p.dowelDia), len: round2(plan.totalHeight) } },
    ]);
  }

  return { plan, pieces, issues, info, labels, poses, distribute };
}
