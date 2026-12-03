// Shop rules: an analyzer ("type": "analyzer") that checks a job against configurable workshop rules before it is
// lasered: details smaller than the kerf allows, small holes, open paths on cut layers, duplicate objects, objects
// outside the work area or on layers without output, tiny objects, images with too little resolution and objects
// with too many nodes. It changes nothing in the document. Coordinates are mm, y down.
import { host, type Issue, type Node, type Params, type Pt, type SubPath, type Text } from '../../../sdk/ts';

// The SDK has no analyzer types yet: the input and result as described in the analyzer spec.
interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface AnalyzeObject {
  id: string;
  kind: 'path' | 'text' | 'image' | 'gen';
  layer: number;
  bounds: Bounds;
  subs?: SubPath[];
  image?: { widthMm: number; heightMm: number; pxW: number; pxH: number; dpi: number; darkShare: number; meanGray: number };
  page?: number;
}
interface AnalyzeLayer {
  index: number;
  name: string;
  output: boolean;
  mode: string;
  layerType: 'cut' | 'engrave' | 'mark';
  interval: number | null;
  material: { name: string | null; thickness: number | null; kerf: number | null } | null;
}
interface AnalyzeInput<P> {
  params: P;
  scope: 'selection' | 'page' | 'document';
  objects: AnalyzeObject[];
  layers: AnalyzeLayer[];
}
type Level = 'info' | 'warn' | 'error';
interface AnalyzeResult {
  issues?: Issue[];
  info?: [Text, Text][];
  table?: { columns: Text[]; rows: (Text | number)[][] };
  marks?: { id: string; level: Level }[];
}
interface WorkArea {
  width: number;
  height: number;
}
interface Material {
  kerf: number | null;
}

interface P extends Params {
  detail: boolean;
  detailMin: number;
  hole: boolean;
  holeMin: number;
  openCut: boolean;
  duplicate: boolean;
  outside: boolean;
  nonOutput: boolean;
  tiny: boolean;
  tinyMax: number;
  imageDpi: boolean;
  minDpi: number;
  nodes: boolean;
  maxNodes: number;
}

/** Bounds of two duplicates differ by at most this (mm) */
const DUP_TOL = 0.01;
/** Smallest detail without a kerf: 0.5 mm; with a kerf: twice the kerf */
const DETAIL_DEFAULT = 0.5;
const KERF_FACTOR = 2;
/** Coordinates this far outside the work area still count as inside (mm) */
const EPS = 1e-6;
const MAX_ROWS = 1000;

/** The rules in the order they are checked and reported, with their level and on/off parameter */
const RULES: { id: string; level: Level; on: keyof P; key?: keyof P }[] = [
  { id: 'outside', level: 'error', on: 'outside' },
  { id: 'open-cut', level: 'warn', on: 'openCut' },
  { id: 'duplicate', level: 'warn', on: 'duplicate' },
  { id: 'detail', level: 'warn', on: 'detail', key: 'detailMin' },
  { id: 'hole', level: 'warn', on: 'hole', key: 'holeMin' },
  { id: 'tiny', level: 'warn', on: 'tiny', key: 'tinyMax' },
  { id: 'image-dpi', level: 'warn', on: 'imageDpi', key: 'minDpi' },
  { id: 'nodes', level: 'warn', on: 'nodes', key: 'maxNodes' },
  { id: 'non-output', level: 'info', on: 'nonOutput' },
];
const LEVEL_RANK: Record<Level, number> = { info: 1, warn: 2, error: 3 };

const round = (v: number, d = 2) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};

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
const bbox = (p: Pt[]): Bounds => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of p) {
    x0 = Math.min(x0, q.x);
    y0 = Math.min(y0, q.y);
    x1 = Math.max(x1, q.x);
    y1 = Math.max(y1, q.y);
  }
  return { x0, y0, x1, y1 };
};
function inside(p: Pt[], q: Pt): boolean {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const a = p[j], b = p[i];
    if (a.y > q.y !== b.y > q.y && q.x < a.x + ((q.y - a.y) * (b.x - a.x)) / (b.y - a.y)) c = !c;
  }
  return c;
}
const minSide = (b: Bounds) => Math.min(b.x1 - b.x0, b.y1 - b.y0);

/** Closed sub-paths of an object split by the even-odd rule: outlines (even depth) and holes (odd depth) */
export function outlines(subs: SubPath[]): { outer: Bounds[]; holes: Bounds[] } {
  const polys = subs.filter((s) => s.closed).map(flatten).filter((p) => p.length >= 3);
  const outer: Bounds[] = [], holes: Bounds[] = [];
  polys.forEach((p, i) => {
    const depth = polys.filter((q, j) => j !== i && inside(q, p[0])).length;
    (depth % 2 ? holes : outer).push(bbox(p));
  });
  return { outer, holes };
}

interface Finding {
  rule: string;
  level: Level;
  o: AnalyzeObject;
  detail: Text;
}

export function analyze(input: AnalyzeInput<P>, workArea: WorkArea | null, material: Material | null): AnalyzeResult {
  const p = input.params;
  const layers = new Map(input.layers.map((l) => [l.index, l]));
  const findings: Finding[] = [];
  const level = (rule: string) => RULES.find((r) => r.id === rule)!.level;
  const add = (rule: string, o: AnalyzeObject, detail: Text) => findings.push({ rule, level: level(rule), o, detail });
  const nodeCount = (o: AnalyzeObject) => (o.subs ?? []).reduce((n, s) => n + s.nodes.length, 0);
  const sizeText = (v: number): Text => ({ code: 'mm', values: { v: round(v, 2) } });

  for (const o of input.objects) {
    const layer = layers.get(o.layer);
    const subs = o.subs ?? [];
    const w = o.bounds.x1 - o.bounds.x0, h = o.bounds.y1 - o.bounds.y0;
    if (p.outside && workArea) {
      const b = o.bounds;
      if (b.x0 < -EPS || b.y0 < -EPS || b.x1 > workArea.width + EPS || b.y1 > workArea.height + EPS)
        add('outside', o, { code: 'd.outside', values: { x0: round(b.x0), y0: round(b.y0), x1: round(b.x1), y1: round(b.y1) } });
    }
    if (p.openCut && layer && layer.layerType === 'cut' && layer.mode === 'line') {
      const open = subs.filter((s) => !s.closed && s.nodes.length >= 2).length;
      if (open) add('open-cut', o, { code: 'd.open-cut', values: { n: open } });
    }
    if (subs.length && (p.detail || p.hole)) {
      const { outer, holes } = outlines(subs);
      if (p.detail) {
        const kerf = layer?.material?.kerf ?? material?.kerf ?? null;
        const min = p.detailMin > 0 ? p.detailMin : kerf && kerf > 0 ? KERF_FACTOR * kerf : DETAIL_DEFAULT;
        const small = outer.filter((b) => minSide(b) < min);
        if (small.length)
          add('detail', o, { code: 'd.detail', values: { n: small.length, size: sizeText(Math.min(...small.map(minSide))), min: sizeText(min) } });
      }
      if (p.hole) {
        const small = holes.filter((b) => minSide(b) < p.holeMin);
        if (small.length) add('hole', o, { code: 'd.hole', values: { n: small.length, size: sizeText(Math.min(...small.map(minSide))) } });
      }
    }
    if (p.tiny && w < p.tinyMax && h < p.tinyMax) add('tiny', o, { code: 'd.size', values: { w: round(w), h: round(h) } });
    if (p.imageDpi && o.kind === 'image' && o.image && o.image.dpi < p.minDpi) add('image-dpi', o, { code: 'd.dpi', values: { dpi: Math.round(o.image.dpi) } });
    if (p.nodes && nodeCount(o) > p.maxNodes) add('nodes', o, { code: 'd.nodes', values: { n: nodeCount(o) } });
    if (p.nonOutput && layer && !layer.output) add('non-output', o, { code: 'd.non-output' });
  }

  if (p.duplicate) {
    // An object is a duplicate of an earlier one on the same layer (and page) with the same bounds and node count
    const seen: AnalyzeObject[] = [];
    for (const o of input.objects) {
      if (o.kind === 'image' ? !o.image : !o.subs?.length) continue;
      const same = seen.find(
        (q) =>
          q.layer === o.layer && q.page === o.page && q.kind === o.kind && nodeCount(q) === nodeCount(o) &&
          Math.abs(q.bounds.x0 - o.bounds.x0) <= DUP_TOL && Math.abs(q.bounds.y0 - o.bounds.y0) <= DUP_TOL &&
          Math.abs(q.bounds.x1 - o.bounds.x1) <= DUP_TOL && Math.abs(q.bounds.y1 - o.bounds.y1) <= DUP_TOL,
      );
      if (same) add('duplicate', o, { code: 'd.duplicate', values: { id: same.id } });
      else seen.push(o);
    }
  }

  const ruleIndex = (id: string) => RULES.findIndex((r) => r.id === id);
  const objIndex = new Map(input.objects.map((o, i) => [o, i]));
  findings.sort((a, b) => ruleIndex(a.rule) - ruleIndex(b.rule) || objIndex.get(a.o)! - objIndex.get(b.o)!);

  const issues: Issue[] = [];
  if (!input.objects.length) issues.push({ level: 'warn', code: 'nothing' });
  if (p.outside && !workArea) issues.push({ key: 'outside', level: 'warn', code: 'no-work-area' });
  const active = RULES.filter((r) => p[r.on] && !(r.id === 'outside' && !workArea));
  // Issues are warnings and errors only (the contract has no info level); info rules get an info row instead
  const ruleInfo: [Text, Text][] = [];
  for (const r of active) {
    const n = findings.filter((f) => f.rule === r.id).length;
    if (!n) continue;
    if (r.level === 'info') ruleInfo.push([{ code: `rule.${r.id}` }, String(n)]);
    else issues.push({ key: String(r.key ?? r.on), level: r.level, code: `issue.${r.id}`, values: { n } });
  }
  if (findings.length > MAX_ROWS) issues.push({ level: 'warn', code: 'rows-cut', values: { n: MAX_ROWS } });

  const layerText = (i: number): Text => {
    const l = layers.get(i);
    return l ? { code: 'layer', values: { index: String(i), name: l.name } } : { code: 'layer-unknown', values: { index: String(i) } };
  };
  const table = {
    columns: ['col.rule', 'col.level', 'col.object', 'col.layer', 'col.detail'].map((code) => ({ code })) as Text[],
    rows: findings.slice(0, MAX_ROWS).map((f): (Text | number)[] => [
      { code: `rule.${f.rule}` },
      { code: `level.${f.level}` },
      { code: 'object', values: { id: f.o.id } },
      layerText(f.o.layer),
      f.detail,
    ]),
  };

  const worst = new Map<string, Level>();
  for (const f of findings) {
    const w = worst.get(f.o.id);
    if (!w || LEVEL_RANK[f.level] > LEVEL_RANK[w]) worst.set(f.o.id, f.level);
  }
  const marks = input.objects.filter((o) => worst.has(o.id)).map((o) => ({ id: o.id, level: worst.get(o.id)! }));

  const failed = findings.some((f) => f.level !== 'info');
  const info: [Text, Text][] = [
    [{ code: 'info.objects' }, String(input.objects.length)],
    [{ code: 'info.checks' }, String(active.length)],
    [{ code: 'info.findings' }, String(findings.length)],
    [{ code: 'info.objects-flagged' }, String(marks.length)],
    ...ruleInfo,
  ];
  if (workArea) info.push([{ code: 'info.work-area' }, { code: 'd.size', values: { w: round(workArea.width), h: round(workArea.height) } }]);
  info.push([{ code: 'info.result' }, { code: failed ? 'result.fail' : 'result.pass' }]);
  return { issues, info, table, marks };
}

const plugin = {
  apply(input: AnalyzeInput<P>): AnalyzeResult {
    const ctx = host as unknown as { context(what: 'workArea'): WorkArea | null; context(what: 'material'): Material | null };
    return analyze(input, ctx.context('workArea'), ctx.context('material'));
  },
};
(globalThis as unknown as { plugin: typeof plugin }).plugin = plugin;
