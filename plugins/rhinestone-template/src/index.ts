// Rhinestone template: holes for rhinestones (hotfix stones) laid out on the selected shapes, along their outlines
// in one or more rows or filling them. The template is cut from template material (flock or rubber sheet), the
// stones are brushed into the holes and picked up with transfer tape.
// Idea after the rhinestone tool of EtchRay (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later,
// crates/er-geom/src/pathtools.rs): stones evenly along each outline, an extra row inside, or a honeycomb fill,
// leaving out stones that would come too close where outlines meet. Written anew for KizamuBeam with stone sizes,
// rows, a square grid and a stone count. Coordinates are mm, y down.
import { circle, definePathTool, host, mm, roundedRect, type Issue, type Node, type PathToolResult, type SubPath, type Text } from '../../../sdk/ts';

export interface P {
  [k: string]: number | string | boolean;
  stone: string;
  stoneSize: number;
  allowance: number;
  gap: number;
  layout: string;
  rows: number;
  inset: number;
  frame: boolean;
  frameMargin: number;
  keepDesign: boolean;
}

/** Diameters of the common stone sizes (mm, middle of the range makers give) */
export const STONES: Record<string, number> = { ss6: 2.0, ss10: 2.8, ss12: 3.1, ss16: 3.9, ss20: 4.7, ss30: 6.4 };
/** Most holes a template may have (the cut takes long beyond, and the app has a node limit) */
export const MAX_STONES = 20000;

type Pt = { x: number; y: number };
type Poly = number[];

export function stoneDiameter(p: P): number {
  return p.stone === 'custom' ? p.stoneSize : STONES[p.stone] ?? STONES.ss10;
}

/** A sub-path as a polyline (curves sampled every ~0.2 mm, at least 4 and at most 64 steps per curve) */
export function flatten(s: SubPath): Pt[] {
  const out: Pt[] = [];
  const n = s.nodes.length;
  for (let i = 0; i < n; i++) {
    const a: Node = s.nodes[i];
    out.push({ x: a.x, y: a.y });
    if (i === n - 1 && !s.closed) break;
    const b: Node = s.nodes[(i + 1) % n];
    if (!a.cout && !b.cin) continue;
    const c1 = a.cout ?? a, c2 = b.cin ?? b;
    const len = Math.hypot(c1.x - a.x, c1.y - a.y) + Math.hypot(c2.x - c1.x, c2.y - c1.y) + Math.hypot(b.x - c2.x, b.y - c2.y);
    const steps = Math.max(4, Math.min(64, Math.ceil(len / 0.2)));
    for (let k = 1; k < steps; k++) {
      const t = k / steps, u = 1 - t;
      out.push({
        x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
        y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
      });
    }
  }
  return out;
}

const toPoly = (pts: Pt[]): Poly => pts.flatMap((q) => [q.x, q.y]);

/**
 * Points evenly spaced along a line, about pitch apart: a closed line gets a whole number of equal steps all round,
 * an open one has a stone at each end. Lines shorter than half a pitch get none.
 */
export function along(pts: Pt[], closed: boolean, pitch: number, out: Pt[]): void {
  const line = closed && pts.length ? [...pts, pts[0]] : pts;
  let len = 0;
  for (let i = 1; i < line.length; i++) len += Math.hypot(line[i].x - line[i - 1].x, line[i].y - line[i - 1].y);
  if (line.length < 2 || len < pitch * 0.5) return;
  const n = closed ? Math.max(1, Math.floor(len / pitch + 0.25)) : Math.floor(len / pitch + 0.25) + 1;
  const step = closed ? len / n : n > 1 ? len / (n - 1) : 0;
  let i = 0, walked = 0;
  for (let k = 0; k < n; k++) {
    const target = k * step;
    while (i + 1 < line.length - 1 && walked + Math.hypot(line[i + 1].x - line[i].x, line[i + 1].y - line[i].y) < target) {
      walked += Math.hypot(line[i + 1].x - line[i].x, line[i + 1].y - line[i].y);
      i++;
    }
    const a = line[i], b = line[i + 1];
    const seg = Math.hypot(b.x - a.x, b.y - a.y) || 1e-12;
    const t = Math.max(0, Math.min(1, (target - walked) / seg));
    out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  }
}

/** The x ranges where the row y lies inside the area (nonzero rule), sorted */
export function spans(area: Poly[], y: number): [number, number][] {
  const xs: { x: number; w: number }[] = [];
  for (const p of area) {
    const n = p.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ay = p[2 * j + 1], by = p[2 * i + 1];
      if (ay > y === by > y) continue;
      const ax = p[2 * j], bx = p[2 * i];
      xs.push({ x: ax + ((y - ay) * (bx - ax)) / (by - ay), w: by > ay ? 1 : -1 });
    }
  }
  xs.sort((a, b) => a.x - b.x || a.w - b.w);
  const out: [number, number][] = [];
  let wind = 0, start = 0;
  for (const c of xs) {
    const before = wind;
    wind += c.w;
    if (before === 0 && wind !== 0) start = c.x;
    else if (before !== 0 && wind === 0 && c.x > start) out.push([start, c.x]);
  }
  return out;
}

function bounds(area: Poly[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of area)
    for (let i = 0; i < p.length; i += 2) {
      x0 = Math.min(x0, p[i]);
      x1 = Math.max(x1, p[i]);
      y0 = Math.min(y0, p[i + 1]);
      y1 = Math.max(y1, p[i + 1]);
    }
  return { x0, y0, x1, y1 };
}

/** Grid points inside the area: a honeycomb (every second row shifted by half a pitch) or a square grid, centred on it */
export function fillPoints(area: Poly[], pitch: number, hex: boolean, out: Pt[], limit: number): void {
  if (!area.length) return;
  const b = bounds(area);
  const dy = hex ? (pitch * Math.sqrt(3)) / 2 : pitch;
  const rows = Math.floor((b.y1 - b.y0) / dy + 1e-9);
  const yStart = (b.y0 + b.y1) / 2 - (rows * dy) / 2;
  const cols = Math.floor((b.x1 - b.x0) / pitch + 1e-9);
  const xStart = (b.x0 + b.x1) / 2 - (cols * pitch) / 2;
  for (let r = 0; r <= rows; r++) {
    const y = yStart + r * dy;
    const shift = hex && r % 2 === 1 ? pitch / 2 : 0;
    for (const [s0, s1] of spans(area, y)) {
      let k = Math.ceil((s0 - xStart - shift) / pitch - 1e-9);
      for (let x = xStart + shift + k * pitch; x <= s1 + 1e-9; x = xStart + shift + ++k * pitch) {
        out.push({ x, y });
        if (out.length > limit) return;
      }
    }
  }
}

/** Drops points closer than min to one kept before (where outlines meet or rows overlap), using a grid of buckets */
export function thin(pts: Pt[], min: number): Pt[] {
  const cell = Math.max(min, 1e-6);
  const grid = new Map<string, Pt[]>();
  const kept: Pt[] = [];
  const m2 = min * min;
  for (const q of pts) {
    const gx = Math.floor(q.x / cell), gy = Math.floor(q.y / cell);
    let ok = true;
    for (let dx = -1; dx <= 1 && ok; dx++)
      for (let dy = -1; dy <= 1 && ok; dy++) {
        const list = grid.get(`${gx + dx},${gy + dy}`);
        if (list) for (const k of list) if ((k.x - q.x) ** 2 + (k.y - q.y) ** 2 < m2) { ok = false; break; }
      }
    if (!ok) continue;
    kept.push(q);
    const key = `${gx},${gy}`;
    const list = grid.get(key);
    if (list) list.push(q);
    else grid.set(key, [q]);
  }
  return kept;
}

export interface Layout {
  centres: Pt[];
  hole: number;
  pitch: number;
  /** The merged area of the closed shapes (polygons, nonzero), empty when there are only lines */
  area: Poly[];
  tooMany: boolean;
}

/** Where the stones go: centres of the holes for the selected shapes */
export function layout(p: P, objects: { subs: SubPath[] }[]): Layout {
  const stone = stoneDiameter(p);
  const hole = stone + p.allowance;
  const pitch = hole + p.gap;
  const r = hole / 2;
  // Closed shapes: each object by the even-odd rule (as the app cuts it), then all objects merged
  let area: Poly[] = [];
  const lines: Pt[][] = [];
  for (const o of objects) {
    const loops = o.subs.filter((s) => s.closed && s.nodes.length >= 3).map((s) => toPoly(flatten(s)));
    for (const s of o.subs) if (!s.closed && s.nodes.length >= 2) lines.push(flatten(s));
    if (!loops.length) continue;
    const a = host.region({ op: 'loops', loops });
    area = area.length ? host.region({ op: 'union', a: area, b: a }) : a;
  }
  const raw: Pt[] = [];
  const limit = MAX_STONES * 2;
  const outline = p.layout === 'outline' || p.layout === 'outlineFill';
  const rows = outline ? Math.max(1, Math.round(p.rows)) : 0;
  if (area.length) {
    for (let k = 0; k < rows && raw.length <= limit; k++) {
      const d = p.inset + k * pitch;
      const ring = d === 0 ? area : host.region({ op: 'offset', a: area, delta: -d });
      for (const poly of ring) {
        const pts: Pt[] = [];
        for (let i = 0; i < poly.length; i += 2) pts.push({ x: poly[i], y: poly[i + 1] });
        along(pts, true, pitch, raw);
      }
    }
    if (p.layout !== 'outline') {
      // Fill: stone centres at least a radius plus the inset inside the edge; below the outline rows when there are some
      const d = rows ? p.inset + (rows - 0.15) * pitch : p.inset + r;
      const inner = host.region({ op: 'offset', a: area, delta: -d });
      fillPoints(inner, pitch, p.layout !== 'grid', raw, limit);
    }
  }
  // Open lines (single-line text, strokes) get one row along them
  for (const l of lines) along(l, false, pitch, raw);
  const tooMany = raw.length > limit;
  const centres = tooMany ? raw : thin(raw, pitch * 0.85);
  return { centres, hole, pitch, area, tooMany: tooMany || centres.length > MAX_STONES };
}

function frameAround(centres: Pt[], r: number, margin: number): SubPath {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of centres) {
    x0 = Math.min(x0, c.x - r);
    x1 = Math.max(x1, c.x + r);
    y0 = Math.min(y0, c.y - r);
    y1 = Math.max(y1, c.y + r);
  }
  const w = x1 - x0 + 2 * margin, h = y1 - y0 + 2 * margin;
  const f = roundedRect(w, h, Math.min(5, margin));
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const mv = (q: { x: number; y: number }) => ({ x: q.x + cx, y: q.y + cy });
  return { closed: true, nodes: f.nodes.map((n) => ({ ...mv(n), ...(n.cin ? { cin: mv(n.cin) } : {}), ...(n.cout ? { cout: mv(n.cout) } : {}) })) };
}

export function apply(p: P, objects: { id: string; subs: SubPath[] }[]): PathToolResult {
  const issues: Issue[] = [];
  if (!objects.some((o) => o.subs.some((s) => s.nodes.length >= 2))) return { issues: [{ level: 'error', code: 'no-shapes' }] };
  if (p.stone === 'custom' && !(p.stoneSize > 0)) return { issues: [{ key: 'stoneSize', level: 'error', code: 'bad-size' }] };
  const L = layout(p, objects);
  if (L.tooMany) return { issues: [{ level: 'error', code: 'too-many', values: { max: MAX_STONES } }] };
  if (!L.centres.length) return { issues: [{ level: 'error', code: 'no-room', values: { d: mm(L.hole) } }] };
  const r = L.hole / 2;
  const holes = L.centres.map((c) => circle(c.x, c.y, r));
  const out: { from?: string; subs: SubPath[] }[] = [{ from: objects[0].id, subs: holes }];
  if (p.frame) out.push({ from: objects[0].id, subs: [frameAround(L.centres, r, p.frameMargin)] });
  if (p.keepDesign) for (const o of objects) out.push({ from: o.id, subs: o.subs });
  if (p.keepDesign) issues.push({ level: 'warn', code: 'design-kept' });
  if (p.gap < 0.5) issues.push({ key: 'gap', level: 'warn', code: 'thin-gap' });
  const info: [Text, Text][] = [
    [{ code: 'info.stones' }, String(L.centres.length)],
    [{ code: 'info.hole' }, `${mm(L.hole)} mm`],
    [{ code: 'info.pitch' }, `${mm(L.pitch)} mm`],
  ];
  return { objects: out, issues, info };
}

definePathTool<P>({ apply: ({ params, objects }) => apply(params, objects) });
