// Layer geometry builder for org.kizamubeam.custom-case.
// Turns a CasePlan into laser-ready stacked wooden layers (page 0), optional clear acrylic display
// windows (page 1), optional vector engravings (marks), 3D assembly poses, and host.check diagnostics.
import {
  circle,
  host,
  mm,
  polygon,
  regular,
  roundedRect,
  strokeText,
  type Issue,
  type Node,
  type Part,
  type Pose,
  type Pt,
  type SubPath,
  type Text,
} from '../../../sdk/ts';
import { FASTENERS } from './catalog';
import { chooseBridgeTarget, nearestContourEdge, polyBounds, signedArea, type BridgeObstacle } from './contour';
import { planCase, resolveHoldMode, round2, zOverlapsLayer } from './stack';
import type {
  BuiltPiece,
  CaseBuild,
  CasePlan,
  ComponentZone,
  FastenerPoint,
  LayerSpec,
  P,
  PortDir,
  ResolvedComponent,
  ZoneShape,
} from './types';

const Z_EPS = 0.05;

/** Translate and rotate a SubPath around (0, 0) by rotDeg (CW in Y-down) then shift by (tx, ty) */
export function xformSub(sp: SubPath, tx: number, ty: number, rotDeg = 0): SubPath {
  const rad = (rotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const pt = (q: Pt): Pt => ({
    x: round2(tx + q.x * c - q.y * s),
    y: round2(ty + q.x * s + q.y * c),
  });
  return {
    closed: sp.closed,
    nodes: sp.nodes.map((n): Node => ({
      ...pt(n),
      ...(n.cin ? { cin: pt(n.cin) } : {}),
      ...(n.cout ? { cout: pt(n.cout) } : {}),
      ...(n.smooth ? { smooth: true } : {}),
    })),
  };
}

/**
 * Subtract every single-loop cutter sequentially from `plate`.
 * Because host.boolean normalizes `b` with even-odd fill, subtracting cutters individually
 * guarantees overlapping pockets, ports, recesses, and cable channels never cancel each other out.
 */
function subtractAll(plate: SubPath[], cutters: SubPath[]): SubPath[] {
  let cur = plate;
  for (const cut of cutters) {
    if (!cur.length) break;
    try {
      cur = host.boolean({ op: 'difference', a: cur, b: [cut] });
    } catch {
      // Skip degenerate cutter rather than aborting the whole layer
    }
  }
  return cur;
}

/**
 * Union every single-loop solid addition sequentially into `base`.
 * Passes one SubPath at a time to `b` for the same even-odd normalization safety as `subtractAll`.
 */
function unionAll(base: SubPath[], adds: SubPath[]): SubPath[] {
  let cur = base;
  for (const add of adds) {
    try {
      cur = host.boolean({ op: 'union', a: cur, b: [add] });
    } catch {
      // Skip degenerate addition rather than aborting the layer
    }
  }
  return cur;
}

/** Build SubPath(s) for a ZoneShape in zone-local coordinates (centred on 0,0) */
function shapeToSubs(shape: ZoneShape, extraClearance = 0, scaleW = 1, scaleH = 1): SubPath[] {
  const pad = Math.max(0, extraClearance);
  if (shape.kind === 'rect') {
    const w = Math.max(0.8, shape.w * scaleW + 2 * pad);
    const h = Math.max(0.8, shape.h * scaleH + 2 * pad);
    const r = Math.min(shape.r ?? 0, w / 2, h / 2);
    return [roundedRect(w, h, r)];
  }
  if (shape.kind === 'circle') {
    const dia = Math.max(0.8, shape.dia * ((scaleW + scaleH) / 2) + 2 * pad);
    return [circle(0, 0, dia / 2)];
  }
  if (shape.kind === 'poly') {
    const pts: [number, number][] = shape.pts.map(([x, y]) => [x * scaleW, y * scaleH]);
    if (pts.length < 3) return [];
    const base = polygon(pts);
    if (pad > 0.01) {
      try {
        const off = host.offset({ subs: [base], delta: pad, join: 'round' });
        if (off.length) return off;
      } catch {
        /* fallback to un-offset polygon */
      }
    }
    return [base];
  }
  if (shape.kind === 'holes') {
    const r = Math.max(0.4, (shape.dia + 2 * pad) / 2);
    return shape.pts.map(([hx, hy]) => circle(hx, hy, r));
  }
  return [];
}

/** Build a port breakout cutter that reaches past the outer contour boundary, with optional outer plug-boot clearance */
function portBreakoutSubs(
  zone: ComponentZone,
  rc: ResolvedComponent,
  reach: number,
  extraClearance: number,
  plugBootClearance = false,
): SubPath[] {
  const pad = Math.max(0, extraClearance + (zone.clearance ?? 0) + (plugBootClearance ? 1.0 : 0));
  const dir: PortDir = zone.dir ?? 'bottom';
  const baseW = zone.shape.kind === 'rect' ? zone.shape.w : zone.shape.kind === 'circle' ? zone.shape.dia : 10;
  const baseH = zone.shape.kind === 'rect' ? zone.shape.h : zone.shape.kind === 'circle' ? zone.shape.dia : 6;
  const openW = Math.max(2, baseW + 2 * pad);
  const extLen = Math.max(reach, 20);

  // Build channel in component-local coordinates extending from (zx, zy) outward in `dir`
  const zx = zone.x ?? 0;
  const zy = zone.y ?? 0;
  let cx = zx;
  let cy = zy;
  let rw = openW;
  let rh = baseH;
  if (dir === 'bottom') {
    rw = openW;
    rh = extLen;
    cy = zy + extLen / 2 - 2;
  } else if (dir === 'top') {
    rw = openW;
    rh = extLen;
    cy = zy - extLen / 2 + 2;
  } else if (dir === 'right') {
    rw = extLen;
    rh = openW;
    cx = zx + extLen / 2 - 2;
  } else {
    rw = extLen;
    rh = openW;
    cx = zx - extLen / 2 + 2;
  }
  const local = xformSub(roundedRect(rw, rh, Math.min(1.0, Math.min(rw, rh) / 2)), cx, cy, 0);
  return [xformSub(local, rc.placed.x, rc.placed.y, rc.placed.rot)];
}

/** Compute the cavity Z interval [z0, z1] for a specific zone of a resolved component */
function zoneCavZ(zone: ComponentZone, rc: ResolvedComponent, plan: CasePlan, generateAcrylic: boolean): [number, number] {
  const def = rc.def;
  const hasAcrylic = Boolean(generateAcrylic && def.acrylicWindow);
  const acrylicShift = hasAcrylic && rc.placed.mount === 'front' ? plan.thickness : 0;

  if (zone.role === 'recess') {
    // Acrylic recess always sits immediately behind the front plate (first middle layer)
    const r0 = Math.max(0, rc.placed.zOffset);
    const r1 = r0 + (hasAcrylic ? plan.thickness : Math.max(0.5, (zone.z1 ?? 2.5) - (zone.z0 ?? 0)));
    return [r0, r1];
  }

  const localZ0 = zone.z0 ?? 0;
  const localZ1 = zone.z1 ?? def.height;
  if (rc.placed.mount === 'front') {
    const base = Math.max(0, rc.placed.zOffset) + acrylicShift;
    return [base + localZ0, base + localZ1];
  }
  if (rc.placed.mount === 'back') {
    // Back-mounted: localZ = 0 sits at the inner back face and grows inward toward the front
    const backInner = Math.max(0.5, plan.cavityDepth - Math.max(0, rc.placed.zOffset));
    return [Math.max(0, backInner - localZ1), Math.max(0, backInner - localZ0)];
  }
  const base = Math.max(0, rc.placed.zOffset);
  return [base + localZ0, base + localZ1];
}

/** Build ventilation slots or hex grid clipped safely inside the contour */
function buildVentCutters(plan: CasePlan, style: 'vent_slots' | 'vent_hex', avoidSubs: SubPath[]): SubPath[] {
  const margin = Math.max(plan.minWall + 3, 7);
  let safeArea: SubPath[];
  try {
    safeArea = host.offset({ subs: [polygon(plan.contour)], delta: -margin, join: 'round' });
  } catch {
    return [];
  }
  if (!safeArea.length) return [];

  // Keep vents away from placed cutouts and fasteners
  if (avoidSubs.length) {
    for (const av of avoidSubs) {
      try {
        const expanded = host.offset({ subs: [av], delta: 2.5, join: 'round' });
        safeArea = subtractAll(safeArea, expanded);
      } catch {
        /* ignore */
      }
      if (!safeArea.length) return [];
    }
  }

  const b = plan.contourBox;
  const rawVents: SubPath[] = [];
  if (style === 'vent_slots') {
    const slotW = 2.4;
    const pitch = 5.4;
    const slotLen = Math.min(26, b.w * 0.45);
    for (let y = b.minY + margin; y <= b.maxY - margin; y += pitch) {
      rawVents.push(xformSub(roundedRect(slotLen, slotW, slotW / 2), 0, y, 0));
    }
  } else {
    const r = 3.0;
    const dx = r * 2.4;
    const dy = r * 2.1;
    let row = 0;
    for (let y = b.minY + margin; y <= b.maxY - margin; y += dy, row++) {
      const ox = (row % 2) * (dx / 2);
      for (let x = b.minX + margin; x <= b.maxX - margin; x += dx) {
        rawVents.push(regular(x + ox, y, r, 6, Math.PI / 6));
      }
    }
  }

  const clipped: SubPath[] = [];
  for (const v of rawVents) {
    try {
      const inside = host.boolean({ op: 'intersection', a: [v], b: safeArea });
      for (const sp of inside) {
        const pts: [number, number][] = sp.nodes.map((n) => [n.x, n.y]);
        if (Math.abs(signedArea(pts)) >= 3.0) clipped.push(sp);
      }
    } catch {
      /* ignore */
    }
  }
  return clipped;
}

/** Build the fastener cutter (circle or hex nut pocket) for a given layer, or null if skipped on this layer */
function fastenerCutterForLayer(f: FastenerPoint, layer: LayerSpec, plan: CasePlan): SubPath | null {
  const spec = FASTENERS[f.size] ?? FASTENERS.m25;
  const play = plan.fitPlay;
  const isFirstMiddle = layer.kind === 'middle' && layer.num === (plan.hasFront ? 2 : 1);
  const isLastMiddle = layer.kind === 'middle' && layer.num === (plan.hasFront ? 1 + plan.middleCount : plan.middleCount);

  if (f.kind === 'hidden_back') {
    // Signature feature: front plate stays completely untouched for clean artwork/engraving!
    if (layer.kind === 'front') return null;
    if (isFirstMiddle && f.nut === 'inner' && spec.nutAF > 0) {
      const hexR = (spec.nutAF + play) / (2 * Math.cos(Math.PI / 6));
      return regular(f.x, f.y, hexR, 6, Math.PI / 6);
    }
    if (layer.kind === 'back' && f.nut === 'back' && spec.nutAF > 0) {
      const hexR = (spec.nutAF + play) / (2 * Math.cos(Math.PI / 6));
      return regular(f.x, f.y, hexR, 6, Math.PI / 6);
    }
    return circle(f.x, f.y, (spec.holeDia + play) / 2);
  }

  if (f.kind === 'through') {
    const useHex =
      spec.nutAF > 0 &&
      ((layer.kind === 'back' && f.nut === 'back') ||
        (layer.kind === 'front' && f.nut === 'front') ||
        (isFirstMiddle && f.nut === 'inner'));
    if (useHex) {
      const hexR = (spec.nutAF + play) / (2 * Math.cos(Math.PI / 6));
      return regular(f.x, f.y, hexR, 6, Math.PI / 6);
    }
    return circle(f.x, f.y, (spec.holeDia + play) / 2);
  }

  if (f.kind === 'insert') {
    // Blind front; brass heat-set / threaded standoff bore in first middle layers, clearance hole from rear
    if (layer.kind === 'front') return null;
    if (isFirstMiddle) return circle(f.x, f.y, (spec.insertDia + play) / 2);
    return circle(f.x, f.y, (spec.holeDia + play) / 2);
  }

  if (f.kind === 'dowel') {
    // Alignment dowels run through all middle layers; front/back stay blind for clean look
    if (layer.kind === 'front' || layer.kind === 'back') return null;
    return circle(f.x, f.y, (spec.holeDia + play) / 2);
  }

  if (f.kind === 'magnet') {
    // Press-fit magnets sit in the rear-most middle layer and the back plate for a snap-on battery cover
    if (layer.kind === 'back' || isLastMiddle) {
      return circle(f.x, f.y, (spec.holeDia + play) / 2);
    }
    return null;
  }

  return null;
}

/** Subdivide 2-node closed Bézier circles (which pathsToSubs outputs for small holes) into polygon loops */
function expandSmallBeziers(subs: SubPath[]): SubPath[] {
  return subs.map((sp) => {
    if (!sp.closed || sp.nodes.length !== 2) return sp;
    const [a, b] = sp.nodes;
    if (!a.cin && !a.cout && !b.cin && !b.cout) return sp;
    const sampleSeg = (p0: Node, p3: Node, steps = 8): Node[] => {
      const p1 = p0.cout ?? p0;
      const p2 = p3.cin ?? p3;
      const pts: Node[] = [];
      for (let i = 0; i < steps; i++) {
        const t = i / steps;
        const mt = 1 - t;
        pts.push({
          x: round2(mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x),
          y: round2(mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y),
        });
      }
      return pts;
    };
    return { closed: true, nodes: [...sampleSeg(a, b, 8), ...sampleSeg(b, a, 8)] };
  });
}

/** Find a solid spot inside a layer for engraving a compact layer label (L1, L2, ...) */
function findLabelPoint(plateSubs: SubPath[], plan: CasePlan): Pt | null {
  try {
    const flatLoops = expandSmallBeziers(plateSubs)
      .filter((s) => s.closed && s.nodes.length >= 3)
      .map((s) => s.nodes.flatMap((n) => [n.x, n.y]));
    if (!flatLoops.length) return null;
    const reg = host.region({ op: 'loops', loops: flatLoops });
    const cleaned = host.region({ op: 'clean', a: reg, minArea: 4 });
    if (!cleaned.polys.length) return null;
    const deep = host.region({ op: 'deepest', polys: cleaned.polys });
    if (deep && deep.r >= 2.2) return { x: round2(deep.p[0]), y: round2(deep.p[1]) };
  } catch {
    /* fallback below */
  }
  return { x: 0, y: round2(plan.contourBox.maxY - Math.max(3.5, plan.minWall * 0.7)) };
}

/** Build a rounded structural bridge bar between A and B with slight endpoint overlap for clean Clipper union */
function bridgeBar(ax: number, ay: number, bx: number, by: number, width: number): SubPath | null {
  const len = Math.hypot(bx - ax, by - ay);
  if (len < 0.2) return null;
  const w = Math.max(1.6, width);
  const ext = len + w * 0.7;
  const ang = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
  const bar = roundedRect(ext, w, Math.min(w / 2, 1.0));
  return xformSub(bar, (ax + bx) / 2, (ay + by) / 2, ang);
}

/** Transform a component-local point (lx, ly) into world 2D contour coordinates */
function compToWorld(lx: number, ly: number, rc: ResolvedComponent): [number, number] {
  const rad = (rc.placed.rot * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [round2(rc.placed.x + lx * c - ly * s), round2(rc.placed.y + lx * s + ly * c)];
}

/** Compute bounding box of a ZoneShape in zone-local coordinates */
function zoneLocalBBox(shape: ZoneShape, scaleW = 1, scaleH = 1): { cx: number; cy: number; w: number; h: number } {
  if (shape.kind === 'rect') {
    return { cx: 0, cy: 0, w: Math.max(0.8, shape.w * scaleW), h: Math.max(0.8, shape.h * scaleH) };
  }
  if (shape.kind === 'circle') {
    const d = Math.max(0.8, shape.dia * ((scaleW + scaleH) / 2));
    return { cx: 0, cy: 0, w: d, h: d };
  }
  if (shape.kind === 'poly' && shape.pts.length >= 3) {
    const scaled: [number, number][] = shape.pts.map(([x, y]) => [x * scaleW, y * scaleH]);
    const b = polyBounds(scaled);
    return { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, w: Math.max(0.8, b.w), h: Math.max(0.8, b.h) };
  }
  if (shape.kind === 'holes' && shape.pts.length) {
    const b = polyBounds(shape.pts);
    return { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, w: Math.max(shape.dia, b.w + shape.dia), h: Math.max(shape.dia, b.h + shape.dia) };
  }
  return { cx: 0, cy: 0, w: 6, h: 6 };
}

/** Compute the outer solid boss radius required around a fastener on a hollow middle layer (or null if inactive) */
function fastenerBossRadius(f: FastenerPoint, layer: LayerSpec, plan: CasePlan): number | null {
  const cut = fastenerCutterForLayer(f, layer, plan);
  if (!cut) return null;
  const spec = FASTENERS[f.size] ?? FASTENERS.m25;
  const play = plan.fitPlay;
  const wall = Math.max(plan.ribWidth * 0.85, 2.0);
  const middleLayers = plan.layers.filter((l) => l.kind === 'middle');
  const isFirstMiddle = middleLayers.length > 0 && middleLayers[0].num === layer.num;
  const isLastMiddle = middleLayers.length > 0 && middleLayers[middleLayers.length - 1].num === layer.num;

  if (f.kind === 'magnet') {
    return isLastMiddle ? (spec.holeDia + play) / 2 + wall : null;
  }
  if (f.kind === 'insert' && isFirstMiddle) {
    return (spec.insertDia + play) / 2 + wall;
  }
  const useHex = spec.nutAF > 0 && isFirstMiddle && f.nut === 'inner' && (f.kind === 'hidden_back' || f.kind === 'through');
  if (useHex) {
    const hexR = (spec.nutAF + play) / (2 * Math.cos(Math.PI / 6));
    return hexR + wall;
  }
  return (spec.holeDia + play) / 2 + wall;
}

/** Count disconnected solid islands on a layer via host.region */
function countLayerIslands(plateSubs: SubPath[]): number {
  try {
    const flatLoops = expandSmallBeziers(plateSubs)
      .filter((s) => s.closed && s.nodes.length >= 3)
      .map((s) => s.nodes.flatMap((n) => [n.x, n.y]));
    if (!flatLoops.length) return 0;
    const reg = host.region({ op: 'loops', loops: flatLoops });
    const cleaned = host.region({ op: 'clean', a: reg, minArea: 2 });
    return typeof cleaned.islands === 'number' ? cleaned.islands : 1;
  } catch {
    return 1;
  }
}

/**
 * Construct a hollow middle layer (outer shell + fastener/lanyard bosses + per-component retainers/cradles/shelves
 * + obstacle-avoiding bridges to the outer shell), clipped cleanly to outerPoly and subtracted by all cutters.
 */
function buildHollowMiddleLayer(
  outerPoly: SubPath,
  layer: LayerSpec,
  plan: CasePlan,
  p: P,
  cutters: SubPath[],
): { subs: SubPath[]; islands: number } {
  const shellWall = plan.shellWall;
  const ribW = plan.ribWidth;

  // 1. Hollow outer wall ring
  let innerHole: SubPath[] = [];
  try {
    innerHole = host.offset({ subs: [outerPoly], delta: -shellWall, join: 'round' });
  } catch {
    innerHole = [];
  }
  if (!innerHole.length) {
    // Contour too narrow to hollow out — fall back to solid plate
    const fallback = subtractAll([outerPoly], cutters);
    return { subs: fallback, islands: 1 };
  }
  const shell = subtractAll([outerPoly], innerHole);
  const adds: SubPath[] = [];

  // 2. Collect active obstacle AABBs on this layer so bridges route cleanly around neighbouring cavities
  interface IndexedObstacle extends BridgeObstacle {
    compIdx: number;
  }
  const allObstacles: IndexedObstacle[] = [];
  plan.components.forEach((rc, compIdx) => {
    const hasCav = rc.def.zones.some((z) => {
      if (z.role !== 'pocket' && z.role !== 'recess') return false;
      if (z.tag === 'pinheader' && !plan.pinClearance) return false;
      if (z.role === 'recess' && !p.generateAcrylic) return false;
      const [z0, z1] = zoneCavZ(z, rc, plan, Boolean(p.generateAcrylic));
      return zOverlapsLayer(z0, z1, layer);
    });
    if (!hasCav) return;
    const rad = (rc.placed.rot * Math.PI) / 180;
    const c = Math.abs(Math.cos(rad));
    const s = Math.abs(Math.sin(rad));
    const hw = (rc.effW * c + rc.effD * s) / 2;
    const hh = (rc.effW * s + rc.effD * c) / 2;
    allObstacles.push({
      compIdx,
      minX: rc.placed.x - hw + 0.4,
      maxX: rc.placed.x + hw - 0.4,
      minY: rc.placed.y - hh + 0.4,
      maxY: rc.placed.y + hh - 0.4,
    });
  });
  for (const ch of plan.channels) {
    if (!zOverlapsLayer(ch.z0, ch.z1, layer)) continue;
    const rad = (ch.rot * Math.PI) / 180;
    const c = Math.abs(Math.cos(rad));
    const s = Math.abs(Math.sin(rad));
    const hw = (ch.len * c + ch.w * s) / 2;
    const hh = (ch.len * s + ch.w * c) / 2;
    allObstacles.push({
      compIdx: -1,
      minX: ch.x - hw,
      maxX: ch.x + hw,
      minY: ch.y - hh,
      maxY: ch.y + hh,
    });
  }
  const obstaclesFor = (selfIdx: number): BridgeObstacle[] => allObstacles.filter((o) => o.compIdx !== selfIdx);

  const addBridgeToShell = (px: number, py: number, selfIdx: number, prefAngles: number[] = []) => {
    const target = chooseBridgeTarget(plan.contour, px, py, obstaclesFor(selfIdx), prefAngles, ribW * 0.5);
    if (!target) return;
    const bar = bridgeBar(px, py, target.hx, target.hy, ribW);
    if (bar) adds.push(bar);
  };

  // 3. Fastener bosses (merged into outer shell directly or bridged if deep inside)
  for (const f of plan.fasteners) {
    const rBoss = fastenerBossRadius(f, layer, plan);
    if (!rBoss) continue;
    adds.push(circle(f.x, f.y, rBoss));
    const near = nearestContourEdge(f.x, f.y, plan.contour);
    if (near && near.dist > shellWall + rBoss * 0.45) {
      addBridgeToShell(f.x, f.y, -2);
    }
  }

  // 4. Lanyard boss
  if (plan.lanyardHole) {
    const lh = plan.lanyardHole;
    const rBoss = (lh.dia + plan.fitPlay) / 2 + Math.max(ribW, 2.2);
    adds.push(circle(lh.x, lh.y, rBoss));
    const bar = bridgeBar(lh.x, lh.y, lh.x + lh.nx * (shellWall + rBoss + 4), lh.y + lh.ny * (shellWall + rBoss + 4), Math.max(ribW, rBoss * 1.1));
    if (bar) adds.push(bar);
  }

  // 5. Per-component retainers, cradles, mounting-hole bosses, acrylic collars & backing shelves
  plan.components.forEach((rc, compIdx) => {
    const def = rc.def;
    const mode = resolveHoldMode(rc.placed.hold, plan.interiorStyle);
    const isScalable = def.zones.some((z) => z.scalable);
    const scaleW = isScalable && def.width > 0 ? rc.effW / def.width : 1;
    const scaleH = isScalable && def.depth > 0 ? rc.effD / def.depth : 1;
    const rotRad = (rc.placed.rot * Math.PI) / 180;

    // Collect port sides so retainers & bridges never obstruct port openings
    const portDirs = new Set<PortDir>();
    for (const z of def.zones) {
      if (z.role === 'port') portDirs.add(z.dir ?? 'bottom');
    }

    // 5a. Acrylic recess collar (keeps the clear acrylic window seated even in hollow mode)
    if (p.generateAcrylic && mode.kind !== 'none') {
      const clr = Math.max(0, Number(p.acrylicClearance) || 0.2);
      for (const z of def.zones) {
        if (z.role !== 'recess') continue;
        const [z0, z1] = zoneCavZ(z, rc, plan, true);
        if (!zOverlapsLayer(z0, z1, layer)) continue;
        const collar = shapeToSubs(z.shape, clr + ribW, 1, 1);
        for (const sp of collar) {
          adds.push(xformSub(xformSub(sp, z.x ?? 0, z.y ?? 0, 0), rc.placed.x, rc.placed.y, rc.placed.rot));
        }
        const zb = zoneLocalBBox(z.shape, 1, 1);
        const [lx, ly] = compToWorld((z.x ?? 0) + zb.cx - zb.w / 2 - clr - ribW * 0.5, (z.y ?? 0) + zb.cy, rc);
        const [rx, ry] = compToWorld((z.x ?? 0) + zb.cx + zb.w / 2 + clr + ribW * 0.5, (z.y ?? 0) + zb.cy, rc);
        addBridgeToShell(lx, ly, compIdx, [rotRad + Math.PI]);
        addBridgeToShell(rx, ry, compIdx, [rotRad]);
      }
    }

    if (mode.kind === 'none') return;

    // 5b. Active pocket & mounting-hole zones on this layer
    const activePockets: ComponentZone[] = [];
    const activeHoles: ComponentZone[] = [];
    for (const z of def.zones) {
      if (z.tag === 'pinheader') continue;
      if (z.role !== 'pocket' && z.role !== 'hole') continue;
      const [z0, z1] = zoneCavZ(z, rc, plan, Boolean(p.generateAcrylic));
      if (!zOverlapsLayer(z0, z1, layer)) continue;
      if (z.role === 'pocket') activePockets.push(z);
      else activeHoles.push(z);
    }

    if (activePockets.length > 0) {
      if (mode.kind === 'cradle') {
        // Continuous thin collar around every active pocket zone + 2–3 well-separated bridges to outer shell
        for (const z of activePockets) {
          const clr = plan.fitPlay + (z.clearance ?? 0);
          const sw = z.scalable ? scaleW : 1;
          const sh = z.scalable ? scaleH : 1;
          const collar = shapeToSubs(z.shape, clr + ribW, sw, sh);
          for (const sp of collar) {
            adds.push(xformSub(xformSub(sp, z.x ?? 0, z.y ?? 0, 0), rc.placed.x, rc.placed.y, rc.placed.rot));
          }
        }
        const sideAnchors: { dir: PortDir; lx: number; ly: number; pref: number }[] = [
          { dir: 'left', lx: -(rc.effW / 2 + plan.fitPlay + ribW * 0.45), ly: 0, pref: rotRad + Math.PI },
          { dir: 'right', lx: rc.effW / 2 + plan.fitPlay + ribW * 0.45, ly: 0, pref: rotRad },
          { dir: 'top', lx: 0, ly: -(rc.effD / 2 + plan.fitPlay + ribW * 0.45), pref: rotRad - Math.PI / 2 },
          { dir: 'bottom', lx: 0, ly: rc.effD / 2 + plan.fitPlay + ribW * 0.45, pref: rotRad + Math.PI / 2 },
        ];
        const scored = sideAnchors
          .filter((sa) => !portDirs.has(sa.dir))
          .map((sa) => {
            const [wx, wy] = compToWorld(sa.lx, sa.ly, rc);
            const t = chooseBridgeTarget(plan.contour, wx, wy, obstaclesFor(compIdx), [sa.pref], ribW * 0.5);
            return t ? { wx, wy, t } : null;
          })
          .filter((x): x is { wx: number; wy: number; t: NonNullable<ReturnType<typeof chooseBridgeTarget>> } => x !== null)
          .sort((a, b) => (a.t.clear === b.t.clear ? a.t.dist - b.t.dist : a.t.clear ? -1 : 1));
        const chosen: typeof scored = [];
        for (const cand of scored) {
          if (chosen.length >= 2) break;
          // Prefer opposite/well-separated bridges for mechanical rigidity
          if (
            chosen.length === 0 ||
            chosen.every((c) => {
              const diff = Math.abs(Math.atan2(Math.sin(cand.t.angle - c.t.angle), Math.cos(cand.t.angle - c.t.angle)));
              return diff >= Math.PI * 0.45;
            })
          ) {
            chosen.push(cand);
          }
        }
        if (!chosen.length && scored.length) chosen.push(scored[0]);
        for (const c of chosen) {
          const bar = bridgeBar(c.wx, c.wy, c.t.hx, c.t.hy, ribW);
          if (bar) adds.push(bar);
        }
      } else {
        // 'tabs': lightweight corner/side retainer bumpers trimmed form-fitting by subsequent pocket subtraction
        for (const z of activePockets) {
          const clr = plan.fitPlay + (z.clearance ?? 0);
          const sw = z.scalable ? scaleW : 1;
          const sh = z.scalable ? scaleH : 1;
          const zb = zoneLocalBBox(z.shape, sw, sh);
          const ox = (z.x ?? 0) + zb.cx;
          const oy = (z.y ?? 0) + zb.cy;
          const hw = zb.w / 2 + clr;
          const hh = zb.h / 2 + clr;
          const tabSpan = Math.min(Math.max(3.6, ribW * 1.45), Math.min(zb.w, zb.h) * 0.38);

          if (z.shape.kind === 'circle') {
            const rad = hw;
            const padW = ribW * 1.25;
            const quadAngles = [Math.PI * 0.25, Math.PI * 0.75, -Math.PI * 0.75, -Math.PI * 0.25];
            for (const qa of quadAngles) {
              const dx = Math.cos(qa);
              const dy = Math.sin(qa);
              // Skip bumper facing a port side
              if (portDirs.has('bottom') && dy > 0.5) continue;
              if (portDirs.has('top') && dy < -0.5) continue;
              if (portDirs.has('right') && dx > 0.5) continue;
              if (portDirs.has('left') && dx < -0.5) continue;
              const dist = rad + ribW * 0.35;
              const bx = ox + dx * dist;
              const by = oy + dy * dist;
              const bumper = xformSub(roundedRect(padW, tabSpan, Math.min(padW, tabSpan) * 0.35), bx, by, (qa * 180) / Math.PI);
              adds.push(xformSub(bumper, rc.placed.x, rc.placed.y, rc.placed.rot));
              const [wx, wy] = compToWorld(bx, by, rc);
              addBridgeToShell(wx, wy, compIdx, [rotRad + qa]);
            }
          } else if (zb.w < 10 || zb.h < 10) {
            // Compact component: 2 opposite side bumpers perpendicular to port direction
            const horiz = !portDirs.has('left') && !portDirs.has('right');
            const sides: [number, number, number, number, number][] = horiz
              ? [
                  [ox - hw - ribW * 0.35, oy, ribW * 1.2, Math.min(zb.h * 0.7, Math.max(4, tabSpan)), rotRad + Math.PI],
                  [ox + hw + ribW * 0.35, oy, ribW * 1.2, Math.min(zb.h * 0.7, Math.max(4, tabSpan)), rotRad],
                ]
              : [
                  [ox, oy - hh - ribW * 0.35, Math.min(zb.w * 0.7, Math.max(4, tabSpan)), ribW * 1.2, rotRad - Math.PI / 2],
                  [ox, oy + hh + ribW * 0.35, Math.min(zb.w * 0.7, Math.max(4, tabSpan)), ribW * 1.2, rotRad + Math.PI / 2],
                ];
            for (const [bx, by, bw, bh, pref] of sides) {
              const bumper = xformSub(roundedRect(bw, bh, Math.min(bw, bh) * 0.35), bx, by, 0);
              adds.push(xformSub(bumper, rc.placed.x, rc.placed.y, rc.placed.rot));
              const [wx, wy] = compToWorld(bx, by, rc);
              addBridgeToShell(wx, wy, compIdx, [pref]);
            }
          } else {
            // Standard component: 4 L-shaped corner bumpers + individual bridges to outer shell
            const corners: [number, number][] = [
              [-1, -1],
              [1, -1],
              [1, 1],
              [-1, 1],
            ];
            for (const [sx, sy] of corners) {
              const blockH = (sy < 0 && portDirs.has('top')) || (sy > 0 && portDirs.has('bottom'));
              const blockV = (sx < 0 && portDirs.has('left')) || (sx > 0 && portDirs.has('right'));
              if (blockH && blockV) continue;

              // Overlap slightly inward (-0.6 mm) so subtracting the exact pocket carves a razor-exact corner seat
              if (!blockH) {
                const legX = ox + sx * (hw + ribW * 0.35 - tabSpan / 2);
                const legY = oy + sy * (hh + ribW * 0.35);
                const hLeg = xformSub(roundedRect(tabSpan + ribW * 0.7, ribW * 1.15, Math.min(ribW * 0.4, 1.0)), legX, legY, 0);
                adds.push(xformSub(hLeg, rc.placed.x, rc.placed.y, rc.placed.rot));
              }
              if (!blockV) {
                const legX = ox + sx * (hw + ribW * 0.35);
                const legY = oy + sy * (hh + ribW * 0.35 - tabSpan / 2);
                const vLeg = xformSub(roundedRect(ribW * 1.15, tabSpan + ribW * 0.7, Math.min(ribW * 0.4, 1.0)), legX, legY, 0);
                adds.push(xformSub(vLeg, rc.placed.x, rc.placed.y, rc.placed.rot));
              }
              const cxLocal = ox + sx * (hw + ribW * 0.35);
              const cyLocal = oy + sy * (hh + ribW * 0.35);
              const [wx, wy] = compToWorld(cxLocal, cyLocal, rc);
              const prefHoriz = sx < 0 ? rotRad + Math.PI : rotRad;
              const prefDiag = rotRad + Math.atan2(sy, sx);
              addBridgeToShell(wx, wy, compIdx, [prefHoriz, prefDiag]);
            }
          }
        }
      }
    }

    // 5c. Mounting-hole bosses (gives PCBs/displays real wood screw standoffs in hollow mode)
    for (const z of activeHoles) {
      const holePts: [number, number][] =
        z.shape.kind === 'holes' ? z.shape.pts : [[0, 0]];
      const hd = z.shape.kind === 'holes' || z.shape.kind === 'circle' ? z.shape.dia : z.shape.kind === 'rect' ? Math.max(z.shape.w, z.shape.h) : 2.5;
      const rBoss = (hd + plan.fitPlay) / 2 + Math.max(ribW * 0.75, 1.6);
      for (const [hx, hy] of holePts) {
        const [wx, wy] = compToWorld((z.x ?? 0) + hx, (z.y ?? 0) + hy, rc);
        adds.push(circle(wx, wy, rBoss));
        const near = nearestContourEdge(wx, wy, plan.contour);
        if (near && near.dist > shellWall + rBoss * 0.45) {
          addBridgeToShell(wx, wy, compIdx);
        }
      }
    }

    // 5d. Backing-layer support ('shelf' = full bridged support plate; 'lips' = minimal corner Z-stop lips in 'auto')
    if (mode.backing !== 'none' && rc.layerNums.length > 0) {
      const isBackMounted = rc.placed.mount === 'back';
      const backingLayerNum = isBackMounted ? Math.min(...rc.layerNums) - 1 : Math.max(...rc.layerNums) + 1;
      if (layer.num === backingLayerNum) {
        if (mode.backing === 'shelf') {
          const shelfW = rc.effW + ribW;
          const shelfD = rc.effD + ribW;
          const shelf = roundedRect(shelfW, shelfD, Math.min(2.0, ribW / 2));
          adds.push(xformSub(shelf, rc.placed.x, rc.placed.y, rc.placed.rot));
          // Anchor backing shelf on two opposite flanks
          const [lx, ly] = compToWorld(-shelfW / 2 + ribW * 0.3, 0, rc);
          const [rx, ry] = compToWorld(shelfW / 2 - ribW * 0.3, 0, rc);
          addBridgeToShell(lx, ly, compIdx, [rotRad + Math.PI]);
          addBridgeToShell(rx, ry, compIdx, [rotRad]);
        } else {
          // 'lips': 4 narrow corner Z-stop tabs reaching 2.0 mm under the component so it cannot drop inward
          const hw = rc.effW / 2;
          const hh = rc.effD / 2;
          const lip = Math.min(Math.max(3.6, ribW * 1.4), Math.min(rc.effW, rc.effD) * 0.32);
          const corners: [number, number][] = [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1],
          ];
          const obs = obstaclesFor(compIdx);
          for (const [sx, sy] of corners) {
            const lx = sx * (hw - lip * 0.35);
            const ly = sy * (hh - lip * 0.35);
            const [wx, wy] = compToWorld(lx, ly, rc);
            // Don't place a stop lip directly inside another component's cavity on this backing layer
            if (obs.some((o) => wx > o.minX && wx < o.maxX && wy > o.minY && wy < o.maxY)) continue;
            const pad = xformSub(roundedRect(lip, lip, Math.min(lip * 0.3, 1.0)), lx, ly, 0);
            adds.push(xformSub(pad, rc.placed.x, rc.placed.y, rc.placed.rot));
            addBridgeToShell(wx, wy, compIdx, [sx < 0 ? rotRad + Math.PI : rotRad, rotRad + Math.atan2(sy, sx)]);
          }
        }
      }
    }
  });

  // 6. Union shell + retainers/bridges sequentially, clip to outerPoly, then subtract all cutters
  let solid = unionAll(shell, expandSmallBeziers(adds));
  try {
    const clipped = host.boolean({ op: 'intersection', a: solid, b: [outerPoly] });
    if (clipped.length) solid = clipped;
  } catch {
    /* keep unclipped union if intersection fails */
  }
  const rawSubs = dropTinySlivers(subtractAll(solid, cutters), 0.45);
  const islands = countLayerIslands(rawSubs);
  return { subs: rawSubs, islands };
}

/** Drop microscopic closed boolean sliver loops (< minArea mm²) while keeping all real holes (M2 >= 3.8 mm²) */
function dropTinySlivers(subs: SubPath[], minArea = 0.45): SubPath[] {
  const expanded = expandSmallBeziers(subs);
  return expanded.filter((sp) => {
    if (!sp.closed || sp.nodes.length < 3) return true;
    const pts: [number, number][] = sp.nodes.map((n) => [n.x, n.y]);
    return Math.abs(signedArea(pts)) >= minArea;
  });
}

/** Build all parts, acrylic windows, engravings, 3D poses, info rows, and design checks */
export function buildCase(p: P, workArea: { width: number; height: number } | null, runCheck = false): CaseBuild {
  const { plan, issues } = planCase(p);
  const pieces: BuiltPiece[] = [];
  const labels: Record<string, Text> = {};
  const poses: Record<string, Pose> = {};

  if (issues.some((i) => i.level === 'error')) {
    return { plan, pieces, issues, info: [], labels, poses, distribute: false };
  }

  const outerPoly = polygon(plan.contour);
  const reach = plan.contourRadius + 15;
  const kerfHalf = plan.kerf / 2;

  // Build each wooden layer plate (page 0)
  for (const layer of plan.layers) {
    const cutters: SubPath[] = [];
    const marks: SubPath[] = [];
    const avoidVents: SubPath[] = [];

    // 1. Component zones active on this layer
    for (const rc of plan.components) {
      const def = rc.def;
      const isScalable = def.zones.some((z) => z.scalable);
      const scaleW = isScalable && def.width > 0 ? rc.effW / def.width : 1;
      const scaleH = isScalable && def.depth > 0 ? rc.effD / def.depth : 1;

      for (const zone of def.zones) {
        if (zone.tag === 'pinheader' && !plan.pinClearance) continue;
        if (zone.role === 'front') {
          if (layer.kind !== 'front') continue;
          const subs = shapeToSubs(zone.shape, plan.fitPlay / 2 + (zone.clearance ?? 0), zone.scalable ? scaleW : 1, zone.scalable ? scaleH : 1);
          for (const sp of subs) {
            const placedSub = xformSub(xformSub(sp, zone.x ?? 0, zone.y ?? 0, 0), rc.placed.x, rc.placed.y, rc.placed.rot);
            cutters.push(placedSub);
            avoidVents.push(placedSub);
          }
          continue;
        }
        if (zone.role === 'back') {
          if (layer.kind !== 'back') continue;
          const subs = shapeToSubs(zone.shape, plan.fitPlay / 2 + (zone.clearance ?? 0), zone.scalable ? scaleW : 1, zone.scalable ? scaleH : 1);
          for (const sp of subs) {
            const placedSub = xformSub(xformSub(sp, zone.x ?? 0, zone.y ?? 0, 0), rc.placed.x, rc.placed.y, rc.placed.rot);
            cutters.push(placedSub);
            avoidVents.push(placedSub);
          }
          continue;
        }
        if (layer.kind !== 'middle') continue;

        const [z0, z1] = zoneCavZ(zone, rc, plan, Boolean(p.generateAcrylic));
        if (!zOverlapsLayer(z0, z1, layer)) continue;

        if (zone.role === 'port') {
          const portSubs = portBreakoutSubs(zone, rc, reach, plan.fitPlay / 2, plan.pinClearance);
          cutters.push(...portSubs);
          if (p.portLabels && rc.placed.label) {
            // Subtle engraved port hint just inside the component
            const txt = strokeText(rc.placed.label.slice(0, 8), 2.8, { x: rc.placed.x, y: rc.placed.y, align: 'center', valign: 'middle' });
            marks.push(...txt);
          }
        } else if (zone.role === 'recess') {
          if (!p.generateAcrylic) continue;
          const clr = Math.max(0, Number(p.acrylicClearance) || 0.2);
          const subs = shapeToSubs(zone.shape, clr, 1, 1);
          for (const sp of subs) {
            cutters.push(xformSub(xformSub(sp, zone.x ?? 0, zone.y ?? 0, 0), rc.placed.x, rc.placed.y, rc.placed.rot));
          }
        } else {
          // pocket or hole
          const clr = zone.role === 'hole' ? plan.fitPlay / 2 : plan.fitPlay + (zone.clearance ?? 0);
          const subs = shapeToSubs(zone.shape, clr, zone.scalable ? scaleW : 1, zone.scalable ? scaleH : 1);
          for (const sp of subs) {
            cutters.push(xformSub(xformSub(sp, zone.x ?? 0, zone.y ?? 0, 0), rc.placed.x, rc.placed.y, rc.placed.rot));
          }
        }
      }

      // Optional component label engraving on the first middle layer containing it
      if (p.compLabels && layer.kind === 'middle' && rc.layerNums.includes(layer.num) && rc.placed.label) {
        const labelY = rc.placed.y - rc.effD / 2 - 2.2;
        if (labelY > plan.contourBox.minY + 2) {
          marks.push(...strokeText(rc.placed.label.slice(0, 10), 2.4, { x: rc.placed.x, y: labelY, align: 'center', valign: 'middle' }));
        }
      }
    }

    // 2. Cable channels & custom edge ports active on this layer
    if (layer.kind === 'middle') {
      for (const ch of plan.channels) {
        if (!zOverlapsLayer(ch.z0, ch.z1, layer)) continue;
        if (ch.kind === 'port') {
          const ext = reach;
          const local = xformSub(roundedRect(ext, ch.len + plan.fitPlay, Math.min(1.0, ch.len / 2)), ext / 2 - ch.w / 2, 0, 0);
          cutters.push(xformSub(local, ch.x, ch.y, ch.rot));
        } else {
          const slot = roundedRect(ch.len + plan.fitPlay, ch.w + plan.fitPlay, Math.min(ch.w / 2, 1.2));
          cutters.push(xformSub(slot, ch.x, ch.y, ch.rot));
        }
      }
    }

    // 3. Fastener holes / nut pockets / magnet pockets
    for (const f of plan.fasteners) {
      const fc = fastenerCutterForLayer(f, layer, plan);
      if (fc) {
        cutters.push(fc);
        avoidVents.push(fc);
      }
    }

    // 3b. Lanyard / keychain eyelet (through-hole on all plates + internal cord slot in middle layers)
    if (plan.lanyardHole) {
      const lh = plan.lanyardHole;
      const holeCut = circle(lh.x, lh.y, (lh.dia + plan.fitPlay) / 2);
      cutters.push(holeCut);
      avoidVents.push(holeCut);
      if (layer.kind === 'middle') {
        // Narrow cord slot in middle layers to outer edge so a lanyard string loops cleanly inside the case wall
        const slotW = Math.max(1.8, Math.min(lh.dia * 0.65, 3.0));
        const slotLen = Math.max(10, plan.minWall + lh.dia + 6);
        const angleDeg = ((Math.atan2(lh.ny, lh.nx) * 180) / Math.PI + 360) % 360;
        const localSlot = xformSub(roundedRect(slotLen, slotW, slotW / 2), slotLen / 2, 0, 0);
        cutters.push(xformSub(localSlot, lh.x, lh.y, angleDeg));
      }
    }

    // 3c. Removable back-cover fingernail pry notch on back plate edge
    if (layer.kind === 'back' && plan.backNotchPoint) {
      const bn = plan.backNotchPoint;
      const notchCut = circle(bn.x + bn.nx * (bn.r * 0.35), bn.y + bn.ny * (bn.r * 0.35), bn.r);
      cutters.push(notchCut);
      avoidVents.push(notchCut);
    }

    // 4. Optional front/back ventilation pattern
    if (layer.kind === 'front' && (plan.frontStyle === 'vent_slots' || plan.frontStyle === 'vent_hex')) {
      cutters.push(...buildVentCutters(plan, plan.frontStyle, avoidVents));
    }
    if (layer.kind === 'back' && (plan.backStyle === 'vent_slots' || plan.backStyle === 'vent_hex')) {
      cutters.push(...buildVentCutters(plan, plan.backStyle, avoidVents));
    }

    // Build hollow shell + retainers for middle layers when hollow mode is active, else solid plate - cutters
    let rawSubs: SubPath[];
    if (layer.kind === 'middle' && plan.interiorStyle !== 'pockets') {
      const hollow = buildHollowMiddleLayer(outerPoly, layer, plan, p, cutters);
      rawSubs = hollow.subs;
      if (hollow.islands > 1) {
        issues.push({ level: 'warn', code: 'hollow-island', values: { n: layer.num, count: hollow.islands } });
      }
    } else {
      rawSubs = subtractAll([outerPoly], cutters);
    }
    if (!rawSubs.length) continue;

    // Optional layer number engraving (L1, L2, ...) on solid material
    if (p.layerNumbers) {
      const lp = findLabelPoint(rawSubs, plan);
      if (lp) {
        marks.push(...strokeText(`L${layer.num}`, 3.0, { x: lp.x, y: lp.y, align: 'center', valign: 'middle' }));
      }
    }

    // Expand 2-node Bézier circles unconditionally so 3D view (kerf=0) keeps all circular screw/mounting holes
    const cleanSubs = expandSmallBeziers(rawSubs);

    // Kerf compensation: offset positive shape outward by kerf/2 (holes shrink by kerf/2 automatically)
    let cutSubs = cleanSubs;
    if (kerfHalf > 1e-4) {
      try {
        const off = host.offset({ subs: cleanSubs, delta: kerfHalf, join: 'miter' });
        if (off.length) cutSubs = expandSmallBeziers(off);
      } catch {
        cutSubs = cleanSubs;
      }
    }

    const pieceLabel: Text =
      layer.kind === 'front'
        ? { code: 'part.front', values: { n: layer.num } }
        : layer.kind === 'back'
          ? { code: 'part.back', values: { n: layer.num } }
          : { code: 'part.mid', values: { n: layer.num } };

    const part: Part = {
      key: layer.key,
      subs: cutSubs,
      at: { x: 0, y: 0 },
      ...(marks.length ? { marks } : {}),
    };
    const pose: Pose = {
      o: [0, 0, layer.zWorld0],
      u: [1, 0, 0],
      v: [0, -1, 0],
      n: [0, 0, 1],
    };
    labels[layer.key] = pieceLabel;
    poses[layer.key] = pose;
    pieces.push({
      part,
      pose,
      layerNum: layer.num,
      layerKey: layer.key,
      pieceLabel,
      previewSubs: rawSubs,
      previewMarks: marks,
      offset: { x: 0, y: 0 },
    });
  }

  // 5. Generate separate clear acrylic display window part(s) on page 1 (second material!)
  if (p.generateAcrylic) {
    let winIdx = 0;
    const acrylicRecessLayer = plan.layers.find((l) => l.kind === 'middle');
    for (const rc of plan.components) {
      const aw = rc.def.acrylicWindow;
      if (!aw) continue;
      winIdx++;
      const key = `acrylic_${winIdx}`;
      const clr = Math.max(0, Number(p.acrylicClearance) || 0.2);
      const w = Math.max(2, aw.w - clr);
      const h = Math.max(2, aw.h - clr);
      const rawLens = [roundedRect(w, h, Math.min(aw.r ?? 1.0, w / 2, h / 2))];
      let cutLens = rawLens;
      if (kerfHalf > 1e-4) {
        try {
          const off = host.offset({ subs: rawLens, delta: kerfHalf, join: 'round' });
          if (off.length) cutLens = off;
        } catch {
          cutLens = rawLens;
        }
      }
      const rad = (rc.placed.rot * Math.PI) / 180;
      const ox = rc.placed.x + (aw.x ?? 0) * Math.cos(rad) - (aw.y ?? 0) * Math.sin(rad);
      const oy = rc.placed.y + (aw.x ?? 0) * Math.sin(rad) + (aw.y ?? 0) * Math.cos(rad);
      const lensPose: Pose = {
        o: [round2(ox), round2(-oy), acrylicRecessLayer ? acrylicRecessLayer.zWorld0 : 0],
        u: [Math.cos(rad), -Math.sin(rad), 0],
        v: [-Math.sin(rad), -Math.cos(rad), 0],
        n: [0, 0, 1],
      };
      const pieceLabel: Text = { code: 'part.acrylic', values: { name: rc.placed.label || rc.def.shortLabel || `W${winIdx}` } };
      labels[key] = pieceLabel;
      poses[key] = lensPose;
      pieces.push({
        part: {
          key,
          subs: cutLens,
          at: { x: 0, y: 0 },
          page: 1,
        },
        pose: lensPose,
        layerNum: acrylicRecessLayer?.num ?? 2,
        layerKey: key,
        pieceLabel,
        isAcrylic: true,
        previewSubs: rawLens,
        previewMarks: [],
        offset: { x: ox, y: oy },
      });
    }
  }

  // Nest wooden layers (page 0) and acrylic windows (page 1) separately
  const woodPieces = pieces.filter((pc) => !pc.isAcrylic);
  const acrylicPieces = pieces.filter((pc) => pc.isAcrylic);
  const gap = Math.max(3, plan.kerf * 4 + 3);
  if (woodPieces.length) {
    try {
      const pts = host.nest({ parts: woodPieces.map((pc) => ({ key: pc.part.key, subs: pc.part.subs })), gap });
      woodPieces.forEach((pc, i) => {
        if (pts[i]) pc.part.at = { x: round2(pts[i][0]), y: round2(pts[i][1]) };
      });
    } catch {
      const stepX = plan.contourBox.w + gap;
      woodPieces.forEach((pc, i) => {
        pc.part.at = { x: round2((i % 3) * stepX), y: round2(Math.floor(i / 3) * (plan.contourBox.h + gap)) };
      });
    }
  }
  if (acrylicPieces.length) {
    try {
      const pts = host.nest({ parts: acrylicPieces.map((pc) => ({ key: pc.part.key, subs: pc.part.subs })), gap });
      acrylicPieces.forEach((pc, i) => {
        if (pts[i]) pc.part.at = { x: round2(pts[i][0]), y: round2(pts[i][1]) };
      });
    } catch {
      acrylicPieces.forEach((pc, i) => {
        pc.part.at = { x: round2(i * 45), y: 0 };
      });
    }
  }

  // Determine whether wood layers exceed the machine workArea -> trigger multi-page distribute
  let distribute = false;
  if (workArea && woodPieces.length) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pc of woodPieces) {
      for (const sp of pc.part.subs) {
        for (const n of sp.nodes) {
          const wx = n.x + pc.part.at.x;
          const wy = n.y + pc.part.at.y;
          if (wx < minX) minX = wx;
          if (wy < minY) minY = wy;
          if (wx > maxX) maxX = wx;
          if (wy > maxY) maxY = wy;
        }
      }
    }
    const w = maxX - minX;
    const h = maxY - minY;
    if ((w > workArea.width || h > workArea.height) && (h > workArea.width || w > workArea.height)) {
      distribute = true;
    }
  }

  // Run host.check during validate() for web thickness, kerf, and work-area checks.
  // Report findings as deduplicated advisory warnings (same as slicer-3d) so kerf=0 3D assembly
  // in KizamuBeam's asmSolids() is never aborted back to flat plates by a tight web or tangent touch.
  const allIssues: Issue[] = [...issues];
  if (runCheck && woodPieces.length) {
    try {
      const findings = host.check({
        parts: woodPieces.map((pc) => ({ key: pc.part.key, subs: pc.part.subs })),
        minWeb: Math.max(0.8, Math.min(1.5, plan.minWall * 0.45)),
        kerf: plan.kerf,
        ...(workArea ? { workArea } : {}),
      });
      const seenCodes = new Set<string>();
      for (const f of findings) {
        if (f.level === 'info') continue;
        if (seenCodes.has(f.code)) continue;
        seenCodes.add(f.code);
        allIssues.push({
          level: 'warn',
          code: f.code,
          ...(f.values ? { values: f.values } : {}),
        });
      }
    } catch {
      /* ignore check error */
    }
  }

  // Build BOM & summary info table
  const info: [Text, Text][] = [
    ['info.outer', { code: 'info.size3', values: { w: mm(plan.contourBox.w), d: mm(plan.contourBox.h), h: mm(plan.totalHeight) } }],
    ['info.layers', { code: 'info.layersVal', values: { total: plan.layers.length, mid: plan.middleCount, t: mm(plan.thickness) } }],
    ['info.components', String(plan.components.length)],
  ];
  if (plan.interiorStyle !== 'pockets') {
    info.push([
      'info.interior',
      {
        code: plan.interiorStyle === 'hollow_cradle' ? 'info.interior.cradle' : 'info.interior.tabs',
        values: { wall: mm(plan.shellWall), rib: mm(plan.ribWidth) },
      },
    ]);
  }
  if (plan.acrylicCount > 0) {
    info.push(['info.acrylic', { code: 'info.acrylicVal', values: { n: plan.acrylicCount } }]);
  }
  if (plan.fasteners.length > 0) {
    const f0 = plan.fasteners[0];
    const spec = FASTENERS[f0.size] ?? FASTENERS.m25;
    if (plan.recommendedBoltLength) {
      info.push(['info.fasteners', { code: 'info.boltsVal', values: { n: plan.fasteners.length, size: spec.label, len: plan.recommendedBoltLength } }]);
    } else {
      info.push(['info.fasteners', { code: 'info.fastenersVal', values: { n: plan.fasteners.length, size: spec.label } }]);
    }
  }

  return { plan, pieces, issues: allIssues, info, labels, poses, distribute };
}
