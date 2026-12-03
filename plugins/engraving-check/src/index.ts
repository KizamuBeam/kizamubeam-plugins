// Engraving check: an analyzer ("type": "analyzer") that reads the images (and filled shapes) of a design and
// reports whether they will engrave well: effective resolution against the layer's line interval, dark share,
// contrast from the grayscale histogram, the layer settings, and the estimated engrave time from the job estimate.
// It changes nothing in the document. Coordinates are mm, y down.
import { host, pixels, type Issue, type Node, type Params, type Pt, type SubPath, type Text } from '../../../sdk/ts';

// The SDK has no analyzer types yet: the input and result as described in the analyzer spec.
interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface AnalyzeImage {
  widthMm: number;
  heightMm: number;
  pxW: number;
  pxH: number;
  /** Effective pixels per inch along x at the placed size */
  dpi: number;
  /** Share of pixels with gray < 128 */
  darkShare: number;
  meanGray: number;
  gray?: { width: number; height: number; data: string };
}
interface AnalyzeObject {
  id: string;
  kind: 'path' | 'text' | 'image' | 'gen';
  layer: number;
  bounds: Bounds;
  subs?: SubPath[];
  image?: AnalyzeImage;
  page?: number;
}
interface AnalyzeLayer {
  index: number;
  name: string;
  output: boolean;
  mode: string;
  layerType: 'cut' | 'engrave' | 'mark';
  speed: number;
  power: number;
  minPower: number;
  passes: number;
  interval: number | null;
  air: boolean;
  material: { name: string | null; thickness: number | null; kerf: number | null } | null;
}
interface AnalyzeInput<P> {
  params: P;
  scope: 'selection' | 'page' | 'document';
  objects: AnalyzeObject[];
  layers: AnalyzeLayer[];
}
interface EstimateContext {
  seconds: number;
  laserSeconds: number;
  travelSeconds: number;
  engraveSeconds: number;
  cutSeconds: number;
  cutLength: number;
  rapidLength: number;
  bounds: Bounds | null;
  layers: { layer: number; name: string; seconds: number }[];
  energy: { kWh: number | null; cost: number | null; currency: string };
}
type Level = 'info' | 'warn' | 'error';
interface AnalyzeResult {
  issues?: Issue[];
  info?: [Text, Text][];
  table?: { columns: Text[]; rows: (Text | number)[][] };
  marks?: { id: string; level: Level }[];
}

interface P extends Params {
  minDpiFactor: number;
  minContrast: number;
  ignoreNonOutput: boolean;
}

/** Resolution above this many times the line density only makes the file bigger */
const WASTE_FACTOR = 3;
/** Darker than this share: nearly all dark; lighter than LIGHT: nearly nothing to engrave */
const DARK = 0.9;
const LIGHT = 0.02;
/** Percentiles of the gray histogram the contrast spans */
const P_LO = 0.05;
const P_HI = 0.95;
const MAX_ROWS = 1000;

const round = (v: number, d = 2) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};
const NA: Text = { code: 'na' };

/** Points of a sub-path with each Bézier segment sampled at 16 fixed steps (deterministic) */
export function flatten(s: SubPath): Pt[] {
  const out: Pt[] = [];
  const n = s.nodes.length;
  for (let i = 0; i < n; i++) {
    const a: Node = s.nodes[i];
    const b: Node = s.nodes[(i + 1) % n];
    out.push({ x: a.x, y: a.y });
    if (i === n - 1 && !s.closed) break;
    if (!a.cout && !b.cin) continue;
    const c1 = a.cout ?? a, c2 = b.cin ?? b;
    for (let k = 1; k < 16; k++) {
      const t = k / 16, u = 1 - t;
      out.push({
        x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
        y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
      });
    }
  }
  return out;
}
const polyArea = (p: Pt[]) => {
  let s = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) s += p[j].x * p[i].y - p[i].x * p[j].y;
  return Math.abs(s / 2);
};
function inside(p: Pt[], q: Pt): boolean {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const a = p[j], b = p[i];
    if (a.y > q.y !== b.y > q.y && q.x < a.x + ((q.y - a.y) * (b.x - a.x)) / (b.y - a.y)) c = !c;
  }
  return c;
}
/** Filled area of the closed sub-paths by the even-odd rule (outlines inside an odd number of others are holes) */
export function fillArea(subs: SubPath[]): number {
  const polys = subs.filter((s) => s.closed).map(flatten).filter((p) => p.length >= 3);
  let a = 0;
  polys.forEach((p, i) => {
    const depth = polys.filter((q, j) => j !== i && inside(q, p[0])).length;
    a += depth % 2 ? -polyArea(p) : polyArea(p);
  });
  return Math.max(0, a);
}

/** Spread between the 5th and 95th percentile of the gray values, in % of the full range; null without pixels */
export function contrast(gray: AnalyzeImage['gray']): number | null {
  if (!gray || gray.width <= 0 || gray.height <= 0) return null;
  const px = pixels(gray);
  const n = Math.min(px.length, gray.width * gray.height);
  if (!n) return null;
  const hist = new Array<number>(256).fill(0);
  for (let i = 0; i < n; i++) hist[px[i]]++;
  const at = (share: number) => {
    const need = share * n;
    let sum = 0;
    for (let g = 0; g < 256; g++) {
      sum += hist[g];
      if (sum >= need) return g;
    }
    return 255;
  };
  return ((at(P_HI) - at(P_LO)) / 255) * 100;
}

interface Row {
  o: AnalyzeObject;
  layer: AnalyzeLayer | undefined;
  /** Area that shares the layer's engrave time (image area or fill area), mm² */
  weight: number;
  dpi: number | null;
  lpi: number | null;
  dark: number | null;
  contrast: number | null;
  area: number | null;
  lines: number | null;
  codes: string[];
  level: Level | 'ok';
}

const LEVEL_RANK: Record<Level | 'ok', number> = { ok: 0, info: 1, warn: 2, error: 3 };
/** Level of each finding code */
const CODE_LEVEL: Record<string, Level> = {
  'cut-layer': 'error',
  'not-engrave-layer': 'warn',
  'no-output': 'warn',
  'low-dpi': 'warn',
  'wasted-dpi': 'info',
  'low-contrast': 'warn',
  'too-dark': 'warn',
  'too-light': 'warn',
};
const CODE_ORDER = Object.keys(CODE_LEVEL);

export function analyze(input: AnalyzeInput<P>, estimate: EstimateContext | null): AnalyzeResult {
  const p = input.params;
  const layers = new Map(input.layers.map((l) => [l.index, l]));
  const rows: Row[] = [];
  let skipped = 0, ignored = 0;
  for (const o of input.objects) {
    const layer = layers.get(o.layer);
    if (layer && !layer.output && p.ignoreNonOutput) {
      skipped++;
      continue;
    }
    const interval = layer && layer.interval && layer.interval > 0 ? layer.interval : null;
    const lpi = interval ? 25.4 / interval : null;
    const codes: string[] = [];
    const layerCodes = () => {
      if (layer && layer.layerType === 'cut') codes.push('cut-layer');
      else if (!layer || layer.mode !== 'fill' || !interval) codes.push('not-engrave-layer');
      if (layer && !layer.output) codes.push('no-output');
    };
    if (o.kind === 'image' && o.image) {
      const im = o.image;
      layerCodes();
      if (lpi !== null) {
        if (im.dpi < lpi * p.minDpiFactor) codes.push('low-dpi');
        else if (im.dpi > lpi * WASTE_FACTOR) codes.push('wasted-dpi');
      }
      const c = contrast(im.gray);
      if (c !== null && c < p.minContrast) codes.push('low-contrast');
      if (im.darkShare > DARK) codes.push('too-dark');
      else if (im.darkShare < LIGHT) codes.push('too-light');
      rows.push({
        o, layer, weight: Math.max(0, im.widthMm * im.heightMm), dpi: im.dpi, lpi, dark: im.darkShare * 100, contrast: c,
        area: null, lines: null, codes, level: 'ok',
      });
    } else if (o.subs && layer && layer.mode === 'fill' && o.subs.some((s) => s.closed && flatten(s).length >= 3)) {
      // A filled shape: engraved line by line like an image
      layerCodes();
      const area = fillArea(o.subs);
      const lines = interval ? Math.ceil((o.bounds.y1 - o.bounds.y0) / interval - 1e-9) : null;
      rows.push({ o, layer, weight: area, dpi: null, lpi, dark: null, contrast: null, area, lines, codes, level: 'ok' });
    } else ignored++;
  }
  for (const r of rows) for (const c of r.codes) if (LEVEL_RANK[CODE_LEVEL[c]] > LEVEL_RANK[r.level]) r.level = CODE_LEVEL[c];

  // Engrave time per object: the layer's estimated time shared by area among the checked objects on it
  const weightOf = new Map<number, number>();
  for (const r of rows) weightOf.set(r.o.layer, (weightOf.get(r.o.layer) ?? 0) + r.weight);
  const layerSeconds = new Map<number, number>();
  if (estimate) for (const l of estimate.layers) layerSeconds.set(l.layer, (layerSeconds.get(l.layer) ?? 0) + l.seconds);
  const secondsOf = (r: Row): number | null => {
    const s = layerSeconds.get(r.o.layer);
    if (s === undefined) return null;
    const w = weightOf.get(r.o.layer) ?? 0;
    return w > 0 ? (s * r.weight) / w : s / rows.filter((q) => q.o.layer === r.o.layer).length;
  };

  // Issues are warnings and errors only (the contract has no info level); notes become info rows below
  const issues: Issue[] = [];
  const notesInfo: [Text, Text][] = [];
  if (!rows.length) issues.push({ level: 'warn', code: 'nothing' });
  for (const code of CODE_ORDER) {
    const n = rows.filter((r) => r.codes.includes(code)).length;
    if (!n) continue;
    const level = CODE_LEVEL[code];
    if (level === 'info') {
      notesInfo.push([{ code: `info.${code}` }, String(n)]);
      continue;
    }
    const key = code === 'low-dpi' ? 'minDpiFactor' : code === 'low-contrast' ? 'minContrast' : undefined;
    issues.push({ ...(key ? { key } : {}), level, code: `issue.${code}`, values: { n } });
  }
  if (!estimate && rows.length) issues.push({ level: 'warn', code: 'no-estimate' });
  if (rows.length > MAX_ROWS) issues.push({ level: 'warn', code: 'rows-cut', values: { n: MAX_ROWS } });

  const num = (v: number | null, d = 1): Text | number => (v === null ? NA : round(v, d));
  const notes = (codes: string[]): Text => {
    const out: Text[] = [];
    codes.forEach((c, i) => {
      if (i) out.push({ code: 'sep' });
      out.push({ code: `note.${c}` });
    });
    return out.length ? out : '';
  };
  const columns: Text[] = ['col.object', 'col.layer', 'col.size', 'col.dpi', 'col.lpi', 'col.dark', 'col.contrast', 'col.area', 'col.lines', 'col.time', 'col.verdict', 'col.notes'].map((code) => ({ code }));
  const tableRows = rows.slice(0, MAX_ROWS).map((r): (Text | number)[] => [
    { code: 'object', values: { id: r.o.id } },
    r.layer ? { code: 'layer', values: { index: String(r.layer.index), name: r.layer.name } } : { code: 'layer-unknown', values: { index: String(r.o.layer) } },
    { code: 'size', values: { w: round(r.o.bounds.x1 - r.o.bounds.x0, 1), h: round(r.o.bounds.y1 - r.o.bounds.y0, 1) } },
    num(r.dpi, 0),
    num(r.lpi, 0),
    num(r.dark, 1),
    num(r.contrast, 0),
    num(r.area, 1),
    r.lines === null ? NA : r.lines,
    num(secondsOf(r), 1),
    { code: `verdict.${r.level}` },
    notes(r.codes),
  ]);

  const duration = (s: number): Text => {
    const t = Math.round(s);
    return { code: 'duration', values: { m: String(Math.floor(t / 60)), s: String(t % 60).padStart(2, '0') } };
  };
  const images = rows.filter((r) => r.o.kind === 'image').length;
  const info: [Text, Text][] = [
    [{ code: 'info.images' }, String(images)],
    [{ code: 'info.fills' }, String(rows.length - images)],
  ];
  if (skipped) info.push([{ code: 'info.skipped' }, String(skipped)]);
  if (ignored) info.push([{ code: 'info.ignored' }, String(ignored)]);
  info.push(...notesInfo);
  const checkedSeconds = rows.reduce((s, r) => s + (secondsOf(r) ?? 0), 0);
  if (estimate) {
    info.push([{ code: 'info.engrave' }, duration(checkedSeconds)]);
    info.push([{ code: 'info.job' }, duration(estimate.seconds)]);
  }
  const worst = rows.reduce<Level | 'ok'>((w, r) => (LEVEL_RANK[r.level] > LEVEL_RANK[w] ? r.level : w), 'ok');
  info.push([{ code: 'info.result' }, { code: `verdict.${worst}` }]);

  const marks = rows.filter((r) => r.level !== 'ok').map((r) => ({ id: r.o.id, level: r.level as Level }));
  return { issues, info, table: { columns, rows: tableRows }, marks };
}

const plugin = {
  apply(input: AnalyzeInput<P>): AnalyzeResult {
    const estimate = (host as unknown as { context(what: 'estimate'): EstimateContext | null }).context('estimate');
    return analyze(input, estimate);
  },
};
(globalThis as unknown as { plugin: typeof plugin }).plugin = plugin;
