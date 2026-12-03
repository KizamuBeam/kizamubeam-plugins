// Parts list: one table row per analysed object (or per group of identical parts) with kind, layer, size, area,
// path length, open/closed and the layer's material. Identical = same kind, layer and node count, width and height
// within 0.01 mm. Changes nothing in the document.
import type { Issue, Text } from '../../../sdk/ts';
import type { AnalyzeInput, AnalyzeLayer, AnalyzeObject, AnalyzeResult, Cell } from './analyzer';
import { closedState, outlineArea, pathLength } from './geom';

export interface P {
  [k: string]: number | string | boolean;
  group: boolean;
  sort: string;
}

/** Width and height closer than this are the same size (mm) */
export const SAME = 0.01;
/** Rows of a result table (LIMITS of the analyzer contract) */
export const MAX_ROWS = 1000;

interface Part {
  order: number;
  kind: AnalyzeObject['kind'];
  layer: number;
  w: number;
  h: number;
  area: number;
  length: number;
  state: 'closed' | 'open' | 'mixed' | 'none';
  nodes: number;
  count: number;
}

const r2 = (v: number): number => {
  const r = Math.round(Math.abs(v) * 100 + 1e-7) / 100;
  return r === 0 ? 0 : Math.sign(v) * r;
};

function measure(o: AnalyzeObject, order: number): Part {
  const w = o.bounds.x1 - o.bounds.x0, h = o.bounds.y1 - o.bounds.y0;
  const subs = o.subs ?? [];
  if (o.kind === 'image' || !o.subs) {
    const area = o.image ? o.image.widthMm * o.image.heightMm : w * h;
    return { order, kind: o.kind, layer: o.layer, w, h, area, length: 0, state: 'none', nodes: 0, count: 1 };
  }
  return {
    order, kind: o.kind, layer: o.layer, w, h,
    area: outlineArea(subs),
    length: pathLength(subs),
    state: subs.length ? closedState(subs) : 'none',
    nodes: subs.reduce((s, sub) => s + sub.nodes.length, 0),
    count: 1,
  };
}

const same = (a: Part, b: Part) =>
  a.kind === b.kind && a.layer === b.layer && a.nodes === b.nodes && Math.abs(a.w - b.w) <= SAME && Math.abs(a.h - b.h) <= SAME;

export function analyze(input: AnalyzeInput<P>): AnalyzeResult {
  const p = input.params;
  const issues: Issue[] = [];
  if (!input.objects.length) return { issues: [{ level: 'error', code: 'empty' }] };
  const layers = new Map<number, AnalyzeLayer>(input.layers.map((l) => [l.index, l]));
  const all = input.objects.map(measure);

  let parts: Part[] = [];
  if (p.group) {
    for (const m of all) {
      const g = parts.find((q) => same(q, m));
      if (g) g.count++;
      else parts.push({ ...m });
    }
  } else parts = all;

  // Sorted by a total order (ties by input order), so the table is the same in every run
  if (p.sort === 'layer') parts = [...parts].sort((a, b) => a.layer - b.layer || a.order - b.order);
  else if (p.sort === 'size') parts = [...parts].sort((a, b) => b.w * b.h - a.w * a.h || a.order - b.order);

  if (parts.length > MAX_ROWS) issues.push({ level: 'warn', code: 'truncated', values: { n: MAX_ROWS, total: parts.length } });

  const layerText = (i: number): Text => {
    const name = layers.get(i)?.name;
    return name ? name : { code: 'layer.n', values: { n: i + 1 } };
  };
  const materialText = (i: number): Text => layers.get(i)?.material?.name || { code: 'material.none' };

  const rows: Cell[][] = parts.slice(0, MAX_ROWS).map((m, i) => [
    i + 1,
    m.count,
    { code: `kind.${m.kind}` },
    layerText(m.layer),
    r2(m.w),
    r2(m.h),
    r2(m.area),
    r2(m.length),
    { code: `state.${m.state}` },
    materialText(m.layer),
  ]);

  const totalLength = all.reduce((s, m) => s + m.length, 0);
  const totalArea = all.reduce((s, m) => s + m.area, 0);
  const info: [Text, Text][] = [
    [{ code: 'info.objects' }, { code: 'fmt.n', values: { v: all.length } }],
    [{ code: 'info.rows' }, { code: 'fmt.n', values: { v: parts.length } }],
    [{ code: 'info.length' }, { code: 'fmt.mm', values: { v: r2(totalLength) } }],
    [{ code: 'info.area' }, { code: 'fmt.mm2', values: { v: r2(totalArea) } }],
  ];

  const columns: Text[] = ['col.no', 'col.count', 'col.kind', 'col.layer', 'col.width', 'col.height', 'col.area', 'col.length', 'col.state', 'col.material'].map(
    (code) => ({ code }),
  );
  return { issues, info, table: { columns, rows } };
}
