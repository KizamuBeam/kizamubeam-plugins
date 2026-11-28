import { host, polygon, rect, strokeText, textWidth, type Part, type Pt, type Region, type SubPath } from '../../../sdk/ts';
import type { BuiltPart, PlanSheet, SlicerParams, WorldModel } from './types';
import { polyBoundsFlat, slotFlat } from './geom';
import { builtinShortCode } from './models';

/** Derive a clean 2–4 letter model code from file name, user prefix, or active built-in model */
export function modelCode(p: SlicerParams): string {
  if (p.codePrefix?.trim()) {
    return p.codePrefix.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  }
  if (p.modelSource && p.modelSource !== 'auto') {
    return builtinShortCode(p.modelSource);
  }
  const raw = (p.name || '').trim();
  const clean = raw
    .replace(/\.[^.]+$/, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (clean) return clean.slice(0, 4);
  return p.model ? '' : builtinShortCode('torus');
}

/** Deterministic anonymized puzzle code for puzzle mode (A1..Z99) */
export function puzzleCodeFor(index: number): string {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const a = letters[index % letters.length];
  const b = Math.floor(index / letters.length) + 1;
  return `${a}${b}`;
}

/** Build single-stroke text marks centered at (cx, cy) */
export function singleStrokeLabel(text: string, cx: number, cy: number, size: number): SubPath[] {
  if (!text) return [];
  const h = Math.max(1.8, Math.min(20, size));
  return strokeText(text, h, { x: cx, y: cy, align: 'center', valign: 'middle' });
}

/**
 * Small single-stroke orientation arrows ("up" and "front" arrows at part center, like Lamina's laser orientation marks).
 * Drawn cleanly in 2 quick laser strokes.
 */
export function orientationArrows(cx: number, cy: number, size: number): SubPath[] {
  const s = Math.max(1.8, Math.min(6, size * 0.7));
  const yOff = size * 0.75;
  // Small up-arrow above center
  const upShaft: SubPath = {
    closed: false,
    nodes: [
      { x: cx, y: cy - yOff + s * 0.5 },
      { x: cx, y: cy - yOff - s * 0.5 },
    ],
  };
  const upHead: SubPath = {
    closed: false,
    nodes: [
      { x: cx - s * 0.35, y: cy - yOff - s * 0.1 },
      { x: cx, y: cy - yOff - s * 0.5 },
      { x: cx + s * 0.35, y: cy - yOff - s * 0.1 },
    ],
  };
  // Small front tick to the right
  const frontTick: SubPath = {
    closed: false,
    nodes: [
      { x: cx + s * 0.5, y: cy - yOff + s * 0.15 },
      { x: cx + s * 0.9, y: cy - yOff + s * 0.15 },
    ],
  };
  return [upShaft, upHead, frontTick];
}

/**
 * Place label (and optional orientation arrows) cleanly inside the deepest point of `region`
 * (or inside `coverRegion` when hideLabels is enabled so labels stay hidden under the next layer!).
 */
export function placePartLabel(
  reg: Region,
  text: string,
  size: number,
  arrows: boolean,
  coverRegion?: Region | null,
): SubPath[] {
  if (!text) return [];
  let target = reg;
  if (coverRegion && coverRegion.length) {
    const inter = host.region({ op: 'intersection', a: reg, b: coverRegion });
    if (inter.length) target = inter;
  }
  const deep = host.region({ op: 'deepest', polys: target });
  if (!deep || deep.r < 1.0) {
    // Fallback to bounding-box center if too narrow
    const b = polyBoundsFlat(target);
    const cx = (b.x0 + b.x1) / 2;
    const cy = (b.y0 + b.y1) / 2;
    const h = Math.max(1.8, Math.min(size, (b.y1 - b.y0) * 0.45));
    return singleStrokeLabel(text, cx, cy, h);
  }
  // Fit label height into available inscribed radius
  const wUnit = Math.max(0.6, textWidth(text, 1));
  const maxH = Math.min(size, (deep.r * 1.4) / Math.max(1, wUnit * 0.55));
  const h = Math.max(1.8, maxH);
  const marks = singleStrokeLabel(text, deep.p[0], deep.p[1], h);
  if (arrows && deep.r > h * 1.1) {
    marks.push(...orientationArrows(deep.p[0], deep.p[1], h));
  }
  return marks;
}

/**
 * Generate Lamina-style 5-step Fit-Test gauge on its own page group (page: 2):
 * Five interlocking slot-joint coupons stepped at play + (-2, -1, 0, +1, +2) * fitStep,
 * plus one matching mating bar, each labeled in single-stroke font with its exact play offset!
 */
export function buildFitTestParts(p: SlicerParams): { parts: Part[]; labels: Record<string, string> } {
  const th = p.thickness;
  const kerf = p.kerf;
  const step = Math.max(0.02, p.fitStep || 0.05);
  const offsets = [-2, -1, 0, 1, 2].map((i) => Math.round((p.play + i * step) * 1000) / 1000);

  const pitch = Math.max(16, th * 3.5);
  const gaugeW = pitch * offsets.length + 14;
  const gaugeH = Math.max(24, th * 4 + 14);
  const slotDepth = gaugeH * 0.48;

  // Build comb plate with 5 stepped slots using host.region for exact kerf
  let combReg = host.region({
    op: 'loops',
    loops: [[-gaugeW / 2, -gaugeH / 2, gaugeW / 2, -gaugeH / 2, gaugeW / 2, gaugeH / 2, -gaugeW / 2, gaugeH / 2]],
  });
  const combMarks: SubPath[] = [];

  offsets.forEach((off, idx) => {
    const sx = -gaugeW / 2 + 7 + pitch * (idx + 0.5);
    const slotW = Math.max(0.2, th + off);
    const slot = host.region({ op: 'loops', loops: [slotFlat(sx, -gaugeH / 2, -gaugeH / 2 + slotDepth, slotW, 0.25)] });
    combReg = host.region({ op: 'difference', a: combReg, b: slot });
    const txt = `${off >= 0 ? '+' : ''}${off.toFixed(2)}`;
    combMarks.push(...singleStrokeLabel(txt, sx, gaugeH / 2 - 5.5, 3.4));
  });

  if (kerf > 0) combReg = host.region({ op: 'offset', a: combReg, delta: kerf / 2 });
  const combClean = host.region({ op: 'clean', a: combReg, minArea: 0.5 });
  const combSubs: SubPath[] = combClean.polys.map((poly) => {
    const pts: [number, number][] = [];
    for (let i = 0; i < poly.length; i += 2) pts.push([poly[i], poly[i + 1]]);
    return polygon(pts);
  });

  // Matching mating tab bar (plain plate of thickness `th`, easy to test in every slot)
  const barW = Math.max(28, th * 4 + 16);
  const barH = Math.max(16, slotDepth + 8);
  const barSubs: SubPath[] = [rect(barW + kerf, barH + kerf)];
  const barMarks: SubPath[] = singleStrokeLabel(`FIT ${th.toFixed(1)}mm`, 0, 0, 3.6);

  return {
    parts: [
      { key: 'FIT-COMB', subs: combSubs, marks: combMarks, at: { x: 0, y: 0 }, page: 2 },
      { key: 'FIT-BAR', subs: barSubs, marks: barMarks, at: { x: 0, y: gaugeH / 2 + barH / 2 + 6 }, page: 2 },
    ],
    labels: {
      'FIT-COMB': 'Fit-Test (5 Schlitze)',
      'FIT-BAR': 'Fit-Test Gegenstück',
    },
  };
}

/**
 * Generate a KizamuBeam PlanSheet (non-lasered assembly page) showing a clean 2D projection of the assembled
 * 3D model, part count, weight estimate, puzzle-mode mapping key (if enabled), and step-by-step build order!
 */
export function buildAssemblyPlan(
  wm: WorldModel,
  p: SlicerParams,
  parts: BuiltPart[],
  assemblySteps: string[],
  puzzleMap: Map<string, string>,
): PlanSheet {
  // Draw front orthographic silhouette + part outlines in plan coordinates (mm, y down)
  const lines: Pt[][] = [];
  const labels: { x: number; y: number; text: string; size: number }[] = [];

  const w = Math.max(1, wm.dims[0]);
  const h = Math.max(1, wm.dims[2]);
  const scale = Math.min(180 / w, 120 / h, 1.5);
  const ox = 100;
  const oy = 140;

  // Draw bounding frame of model
  const bx0 = ox - (w * scale) / 2;
  const bx1 = ox + (w * scale) / 2;
  const by0 = oy - h * scale;
  const by1 = oy;
  lines.push([
    { x: bx0, y: by0 },
    { x: bx1, y: by0 },
    { x: bx1, y: by1 },
    { x: bx0, y: by1 },
    { x: bx0, y: by0 },
  ]);

  // Project each part's 3D bounding corners onto front view (X, Z)
  const sorted = [...parts].sort((a, b) => a.order - b.order);
  const stride = Math.max(1, Math.ceil(sorted.length / 40));
  sorted.forEach((bp, idx) => {
    const pose = bp.pose;
    const cx = ox + pose.o[0] * scale;
    const cy = oy - pose.o[2] * scale;
    // Short indicator segment along part's u axis projected to X-Z
    const half = 8 * scale;
    const dx = pose.u[0] * half;
    const dz = pose.u[2] * half;
    lines.push([
      { x: cx - dx, y: cy + dz },
      { x: cx + dx, y: cy - dz },
    ]);
    if (idx % stride === 0 && labels.length < 30) {
      const code = puzzleMap.get(bp.key) ?? bp.key;
      labels.push({ x: cx, y: cy, text: code, size: 3.5 });
    }
  });

  const steps: string[] = [...assemblySteps];
  if (p.puzzleMode && puzzleMap.size > 0) {
    const pairs = sorted.slice(0, 60).map((bp) => `${puzzleMap.get(bp.key) ?? bp.key}=${bp.key}`);
    steps.push(`Puzzle-Schlüssel: ${pairs.join(', ')}${sorted.length > 60 ? ' …' : ''}`);
  }
  const orderList = sorted.slice(0, 50).map((bp) => (p.puzzleMode ? `${puzzleMap.get(bp.key)} (${bp.key})` : bp.key));
  steps.push(`Reihenfolge (${sorted.length} Teile): ${orderList.join(' → ')}${sorted.length > 50 ? ' …' : ''}`);

  const titleName = p.name ? p.name.replace(/\.[^.]+$/, '') : '3D-Slicer';
  return {
    title: `${titleName} — ${p.technique} (${sorted.length} Teile)`,
    lines,
    labels,
    steps,
  };
}
