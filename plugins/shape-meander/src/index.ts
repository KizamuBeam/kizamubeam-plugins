// Fill pattern "Shape meander": shapes (heart, star, …) packed over the area. Inside each shape the line runs
// round after round towards the middle, joined by hairpin turns; between the shapes, lines follow the outlines
// like ripples. Every line is one interval from its neighbours, so the whole area is evenly covered.
import { random, type Issue } from '../../../sdk/ts/index';
import { area, contours, inside, signedField, simplify, smooth, type Grid, type Line } from './field';
import { SHAPES, SHAPE_KEYS, type Part } from './shapes';

type Layout = 'offset' | 'grid' | 'alternate' | 'random';
interface P {
  shape: string;
  size: number;
  gap: number;
  layout: Layout;
  rotation: number;
}
interface FillInput {
  params: P;
  areas: number[][][];
  interval: number;
  seed: number;
}
interface FillPath {
  pts: number[];
}

/** Points the answer may hold, and grid nodes we compute: finer settings get an error instead of a stalled job */
const MAX_POINTS = 900_000;
const MAX_NODES = 1_500_000;
const MAX_LINE = 130_000;

interface Tile {
  parts: { pts: number[]; sub: boolean }[];
  /** Points along the true outline (where parts overlap, only the outer edge) */
  samples: number[];
  x0: number; y0: number; x1: number; y1: number;
}

function boundsOf(pts: number[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    x0 = Math.min(x0, pts[i]); x1 = Math.max(x1, pts[i]);
    y0 = Math.min(y0, pts[i + 1]); y1 = Math.max(y1, pts[i + 1]);
  }
  return { x0, y0, x1, y1 };
}

/** The shape's parts turned by deg, scaled and moved to (cx, cy); y flipped so the shape stands upright on screen */
function place(parts: Part[], cx: number, cy: number, sc: number, deg: number, samples: number[] = []): Tile {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const out: Tile = { parts: [], samples: [], x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (let i = 0; i < samples.length; i += 2) {
    const x = samples[i], y = samples[i + 1];
    out.samples.push(cx + (x * c - y * s) * sc, cy - (x * s + y * c) * sc);
  }
  for (const p of parts) {
    const pts: number[] = [];
    for (let i = 0; i < p.pts.length; i += 2) {
      const x = p.pts[i], y = p.pts[i + 1];
      const X = cx + (x * c - y * s) * sc, Y = cy - (x * s + y * c) * sc;
      pts.push(X, Y);
      if (!p.sub) {
        out.x0 = Math.min(out.x0, X); out.x1 = Math.max(out.x1, X);
        out.y0 = Math.min(out.y0, Y); out.y1 = Math.max(out.y1, Y);
      }
    }
    out.parts.push({ pts, sub: !!p.sub });
  }
  return out;
}

/** Draw a tile into the mask (value id): inside an added part and in no subtracted part */
function rasterize(t: Tile, id: number, mask: Int32Array, g: Grid) {
  const i0 = Math.max(0, Math.ceil((t.x0 - g.x0) / g.h)), i1 = Math.min(g.nx - 1, Math.floor((t.x1 - g.x0) / g.h));
  const j0 = Math.max(0, Math.ceil((t.y0 - g.y0) / g.h)), j1 = Math.min(g.ny - 1, Math.floor((t.y1 - g.y0) / g.h));
  if (i0 > i1 || j0 > j1) return;
  const w = i1 - i0 + 1;
  const add = new Uint8Array(w), sub = new Uint8Array(w);
  const xs: number[] = [];
  for (let j = j0; j <= j1; j++) {
    const y = g.y0 + j * g.h;
    add.fill(0);
    sub.fill(0);
    for (const part of t.parts) {
      const p = part.pts, n = p.length / 2;
      xs.length = 0;
      for (let a = 0, b = n - 1; a < n; b = a++) {
        const ay = p[2 * a + 1], by = p[2 * b + 1];
        if (ay > y !== by > y) xs.push(p[2 * a] + ((y - ay) * (p[2 * b] - p[2 * a])) / (by - ay));
      }
      xs.sort((u, v) => u - v);
      const buf = part.sub ? sub : add;
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const a = Math.max(i0, Math.ceil((xs[k] - g.x0) / g.h)), b = Math.min(i1, Math.floor((xs[k + 1] - g.x0) / g.h));
        for (let i = a; i <= b; i++) buf[i - i0] = 1;
      }
    }
    for (let i = 0; i < w; i++) if (add[i] && !sub[i]) mask[j * g.nx + i0 + i] = id;
  }
}

/** Points every step along the outline of the shape: part edges that are not covered by another part */
function outlineSamples(parts: Part[], step: number): number[] {
  const pip = (p: number[], x: number, y: number) => {
    let c = false;
    const n = p.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ay = p[2 * i + 1], by = p[2 * j + 1];
      if (ay > y !== by > y && x < p[2 * i] + ((y - ay) * (p[2 * j] - p[2 * i])) / (by - ay)) c = !c;
    }
    return c;
  };
  const out: number[] = [];
  parts.forEach((part, k) => {
    const p = part.pts, n = p.length / 2;
    for (let i = 0; i < n; i++) {
      const ax = p[2 * i], ay = p[2 * i + 1], bx = p[(2 * i + 2) % p.length], by = p[(2 * i + 3) % p.length];
      const m = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
      for (let t = 0; t < m; t++) {
        const x = ax + ((bx - ax) * t) / m, y = ay + ((by - ay) * t) / m;
        let keep: boolean;
        if (!part.sub) keep = parts.every((q, l) => l === k || !pip(q.pts, x, y));
        else keep = parts.some((q) => !q.sub && pip(q.pts, x, y)) && parts.every((q, l) => l === k || !q.sub || !pip(q.pts, x, y));
        if (keep) out.push(x, y);
      }
    }
  });
  return out;
}

/** Open a closed ring with a gap of width gap around point k: the points from after the gap round to before it */
function openAt(r: number[], k: number, gap: number): number[] {
  const n = r.length / 2;
  const d = (a: number, b: number) => Math.hypot(r[2 * b] - r[2 * a], r[2 * b + 1] - r[2 * a + 1]);
  let s = k, e = k, run = 0;
  while (run < gap / 2) { const t = (s + 1) % n; run += d(s, t); s = t; if (s === k) break; }
  run = 0;
  while (run < gap / 2) { const t = (e - 1 + n) % n; run += d(e, t); e = t; if (e === k) break; }
  const out: number[] = [];
  for (let i = s; ; i = (i + 1) % n) {
    out.push(r[2 * i], r[2 * i + 1]);
    if (i === e || out.length > 2 * n) break;
  }
  return out;
}

function nearest(r: number[], x: number, y: number): number {
  let best = 0, bd = Infinity;
  for (let i = 0; i < r.length; i += 2) {
    const d = (r[i] - x) ** 2 + (r[i + 1] - y) ** 2;
    if (d < bd) { bd = d; best = i / 2; }
  }
  return best;
}

function apply({ params, areas, interval, seed }: FillInput): { paths: FillPath[]; issues?: Issue[] } {
  const S = interval;
  const parts = SHAPES[params.shape] ?? SHAPES.heart;
  const size = params.size, gap = Math.max(0, params.gap);
  const all: number[] = [];
  for (const isl of areas) for (const r of isl) for (const v of r) all.push(v);
  if (all.length < 6) return { paths: [] };
  if (size < 3 * S) return { paths: [], issues: [{ level: 'error', code: 'too-small', values: { mm: +(3 * S).toFixed(2) } }] };
  const box = boundsOf(all);

  // Grid: 2 nodes per interval, coarser for big areas; the field must change by less than an interval per node
  const pad = S + 1;
  const W = box.x1 - box.x0 + 2 * pad, H = box.y1 - box.y0 + 2 * pad;
  const h = Math.max(S / 2, Math.sqrt((W * H) / MAX_NODES));
  // Line length is about area / interval; past this the app's 30 s limit would cut the job off
  if ((W * H) / S > MAX_LINE || h > S * 0.7) return { paths: [], issues: [{ level: 'error', code: 'too-many' }] };
  const g: Grid = { x0: box.x0 - pad, y0: box.y0 - pad, h, nx: Math.ceil(W / h) + 1, ny: Math.ceil(H / h) + 1 };

  // Size of one shape (its larger side = size) and the spacing of the rows
  const unit = boundsOf(parts.filter((p) => !p.sub).flatMap((p) => p.pts));
  const sc = size / Math.max(unit.x1 - unit.x0, unit.y1 - unit.y0);
  const ucx = (unit.x0 + unit.x1) / 2, ucy = (unit.y0 + unit.y1) / 2;
  const centred = parts.map((p) => {
    const pts: number[] = [];
    for (let i = 0; i < p.pts.length; i += 2) pts.push(p.pts[i] - ucx, p.pts[i + 1] - ucy);
    return { pts, sub: p.sub };
  });
  const rnd = random(seed);
  const unitSamples = outlineSamples(centred, h / 2 / sc);
  const turned = place(centred, 0, 0, sc, params.rotation);
  let tw = turned.x1 - turned.x0, th = turned.y1 - turned.y0;
  if (params.layout === 'random') {
    // Any turn must fit: use the circle round the shape
    let r = 0;
    for (const p of turned.parts) for (let i = 0; i < p.pts.length; i += 2) r = Math.max(r, Math.hypot(p.pts[i], p.pts[i + 1]));
    tw = th = 2 * r;
  }
  const px = tw + gap, py = th + gap;
  const tiles: Tile[] = [];
  let row = 0;
  for (let y = box.y0 - th / 2; y < box.y1 + th; y += py, row++) {
    const shift = params.layout === 'grid' ? 0 : row % 2 ? px / 2 : 0;
    let col = 0;
    for (let x = box.x0 - tw + shift; x < box.x1 + tw; x += px, col++) {
      let deg = params.rotation;
      if (params.layout === 'alternate' && col % 2) deg += 180;
      if (params.layout === 'random') deg = 360 * rnd();
      const t = place(centred, x, y, sc, deg, unitSamples);
      if (t.x1 >= g.x0 && t.x0 <= g.x0 + g.nx * g.h && t.y1 >= g.y0 && t.y0 <= g.y0 + g.ny * g.h) tiles.push(t);
    }
  }

  const mask = new Int32Array(g.nx * g.ny);
  tiles.forEach((t, k) => rasterize(t, k + 1, mask, g));
  const samples: number[] = [];
  for (const t of tiles) for (const v of t.samples) samples.push(v);
  const F = signedField(mask, g, samples);
  const lines = contours(F, g, S);

  const tol = Math.min(0.02, S * 0.03);
  const tidy = (l: Line) => simplify(smooth(l.pts, l.closed), tol);
  const paths: FillPath[] = [];
  // Rings inside the shapes (level ≤ 0, closed) by tile and level; the rest as they are
  const rings = new Map<number, Map<number, number[][]>>();
  for (const l of lines) {
    if (l.level > 0 || !l.closed) {
      const p = tidy(l);
      if (l.closed) p.push(p[0], p[1]);
      if (p.length >= 4) paths.push({ pts: p });
      continue;
    }
    let tile = 0;
    for (let k = 0; k < Math.min(l.pts.length, 6) && !tile; k += 2) {
      const ci = Math.round((l.pts[k] - g.x0) / h), cj = Math.round((l.pts[k + 1] - g.y0) / h);
      for (let dj = -1; dj <= 1 && !tile; dj++) for (let di = -1; di <= 1 && !tile; di++) {
        const i = ci + di, j = cj + dj;
        if (i >= 0 && j >= 0 && i < g.nx && j < g.ny) tile = mask[j * g.nx + i];
      }
    }
    // Smoothed only: the hairpin cuts need the dense points; the joined path is simplified afterwards
    let p = smooth(l.pts, true);
    if (area(p) < 0) {
      const r: number[] = [];
      for (let i = p.length - 2; i >= 0; i -= 2) r.push(p[i], p[i + 1]);
      p = r;
    }
    if (!tile) {
      p = simplify(p, tol);
      p.push(p[0], p[1]);
      paths.push({ pts: p });
      continue;
    }
    let byLevel = rings.get(tile);
    if (!byLevel) rings.set(tile, (byLevel = new Map()));
    const list = byLevel.get(l.level);
    if (list) list.push(p);
    else byLevel.set(l.level, [p]);
  }

  // Hairpins: from the outline inwards, each ring opened at the same side and joined to the next one
  for (const [tile, byLevel] of [...rings.entries()].sort((a, b) => a[0] - b[0])) {
    const t = tiles[tile - 1];
    const ax = t.x0 - size, ay = (t.y0 + t.y1) / 2 + 0.15 * (t.y1 - t.y0);
    const top = Math.max(...byLevel.keys());
    const used = new Set<number[]>();
    const chain = (start: number[], level: number) => {
      const path: number[] = [];
      let cur = start, lv = level, k = 0;
      for (;;) {
        used.add(cur);
        const seg = openAt(cur, nearest(cur, ax, ay), S);
        if (k % 2) for (let i = seg.length - 2; i >= 0; i -= 2) path.push(seg[i], seg[i + 1]);
        else path.push(...seg);
        const kids = (byLevel.get(lv - 1) ?? []).filter((c) => !used.has(c) && inside(cur, c[0], c[1]));
        if (kids.length !== 1) {
          if (path.length >= 4) paths.push({ pts: simplify(path, tol) });
          for (const c of kids) chain(c, lv - 1);
          return;
        }
        cur = kids[0];
        lv--;
        k++;
      }
    };
    for (let lv = top; lv >= Math.min(...byLevel.keys()); lv--) {
      for (const r of byLevel.get(lv) ?? []) if (!used.has(r)) chain(r, lv);
    }
  }

  let points = 0;
  for (const p of paths) points += p.pts.length / 2;
  if (points > MAX_POINTS) return { paths: [], issues: [{ level: 'error', code: 'too-many' }] };
  return { paths };
}

(globalThis as unknown as { plugin: unknown }).plugin = { apply };
export { SHAPE_KEYS };
