// Material usage: per material (the material of the objects' layers), the outline area of the closed shapes against
// the bounding area, and the sheets a simple shelf packing of the bounding boxes needs for a given sheet size and
// spacing; utilisation, waste and optional cost per part. Objects lying inside another object's box (engraving on a
// part) can count as part of it. Changes nothing in the document; coordinates are mm.
import type { Issue, Text } from '../../../sdk/ts';
import type { AnalyzeInput, AnalyzeObject, AnalyzeResult, Bounds, Cell } from './analyzer';
import { outlineArea } from './geom';

export interface P {
  [k: string]: number | string | boolean;
  sheetWidth: number;
  sheetHeight: number;
  spacing: number;
  rotate: boolean;
  nested: boolean;
  sheetPrice: number;
}

const r2 = (v: number): number => {
  const r = Math.round(Math.abs(v) * 100 + 1e-7) / 100;
  return r === 0 ? 0 : Math.sign(v) * r;
};
const EPS = 1e-6;

interface Item {
  id: string;
  order: number;
  w: number;
  h: number;
}
interface Shelf {
  y: number;
  h: number;
  x: number;
}

/**
 * Number of sheets for the boxes (already grown by the spacing) on a sheet of W × H (also grown by the spacing, so
 * parts may touch the sheet edge): first fit on shelves, highest boxes first. With rotate a box lies with its long
 * side along the shelf, or turned when only that fits. Boxes that fit in no direction are returned as too big.
 */
export function shelfPack(items: Item[], W: number, H: number, rotate: boolean): { sheets: number; tooBig: Item[] } {
  const orient = (it: Item): [number, number][] => {
    const land: [number, number] = [Math.max(it.w, it.h), Math.min(it.w, it.h)];
    if (!rotate) return [[it.w, it.h]];
    return land[0] === land[1] ? [land] : [land, [land[1], land[0]]];
  };
  const fits = (it: Item) => orient(it).some(([w, h]) => w <= W + EPS && h <= H + EPS);
  const tooBig = items.filter((it) => !fits(it));
  const todo = items
    .filter(fits)
    .map((it) => ({ it, dims: orient(it).filter(([w, h]) => w <= W + EPS && h <= H + EPS) }))
    .sort((a, b) => b.dims[0][1] - a.dims[0][1] || b.dims[0][0] - a.dims[0][0] || a.it.order - b.it.order);
  const sheets: { shelves: Shelf[]; used: number }[] = [];
  for (const { dims } of todo) {
    let done = false;
    // An existing shelf with room, in any allowed direction
    for (const sheet of sheets) {
      for (const shelf of sheet.shelves)
        for (const [w, h] of dims)
          if (!done && h <= shelf.h + EPS && shelf.x + w <= W + EPS) {
            shelf.x += w;
            done = true;
          }
      if (done) break;
    }
    if (done) continue;
    // A new shelf on a sheet with height left
    for (const sheet of sheets) {
      for (const [w, h] of dims)
        if (!done && sheet.used + h <= H + EPS) {
          sheet.shelves.push({ y: sheet.used, h, x: w });
          sheet.used += h;
          done = true;
        }
      if (done) break;
    }
    if (done) continue;
    const [w, h] = dims[0];
    sheets.push({ shelves: [{ y: 0, h, x: w }], used: h });
  }
  return { sheets: sheets.length, tooBig };
}

const within = (a: Bounds, b: Bounds) => a.x0 >= b.x0 - EPS && a.y0 >= b.y0 - EPS && a.x1 <= b.x1 + EPS && a.y1 <= b.y1 + EPS;
const boxArea = (b: Bounds) => (b.x1 - b.x0) * (b.y1 - b.y0);

/** Objects whose box lies inside the box of another object of the list (equal boxes: the later one) */
function containedIn(objs: AnalyzeObject[]): Set<number> {
  const out = new Set<number>();
  objs.forEach((a, i) => {
    for (let j = 0; j < objs.length; j++) {
      if (j === i) continue;
      const b = objs[j];
      if (boxArea(b.bounds) <= EPS || !within(a.bounds, b.bounds)) continue;
      const equal = within(b.bounds, a.bounds);
      if (!equal || j < i) {
        out.add(i);
        break;
      }
    }
  });
  return out;
}

const objectArea = (o: AnalyzeObject) => (o.kind === 'image' || !o.subs ? (o.image ? o.image.widthMm * o.image.heightMm : boxArea(o.bounds)) : outlineArea(o.subs));

export function analyze(input: AnalyzeInput<P>): AnalyzeResult {
  const p = input.params;
  const issues: Issue[] = [];
  const marks: AnalyzeResult['marks'] = [];
  if (!input.objects.length) return { issues: [{ level: 'error', code: 'empty' }] };
  const layers = new Map(input.layers.map((l) => [l.index, l]));
  const objects = input.objects.filter((o) => layers.get(o.layer)?.output !== false);
  const skipped = input.objects.length - objects.length;
  if (!objects.length) issues.push({ level: 'warn', code: 'no-output' });

  // Groups by material name in order of first appearance, then sorted by name (no material last)
  const groups = new Map<string, AnalyzeObject[]>();
  for (const o of objects) {
    const name = layers.get(o.layer)?.material?.name || '';
    const g = groups.get(name);
    if (g) g.push(o);
    else groups.set(name, [o]);
  }
  const names = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a < b ? -1 : a > b ? 1 : 0));

  const s = p.spacing;
  const W = p.sheetWidth + s, H = p.sheetHeight + s;
  const sheetArea = p.sheetWidth * p.sheetHeight;
  const priced = p.sheetPrice > 0;
  const rows: Cell[][] = [];
  const tot = { objects: 0, parts: 0, outline: 0, bounds: 0, sheets: 0, tooBig: 0 };
  for (const name of names) {
    const objs = groups.get(name)!;
    const inner = p.nested ? containedIn(objs) : new Set<number>();
    const parts = objs.filter((_, i) => !inner.has(i));
    const outline = parts.reduce((a, o) => a + objectArea(o), 0);
    const bounds = parts.reduce((a, o) => a + boxArea(o.bounds), 0);
    const items = parts.map((o, order) => ({ id: o.id, order, w: o.bounds.x1 - o.bounds.x0 + s, h: o.bounds.y1 - o.bounds.y0 + s }));
    const { sheets, tooBig } = shelfPack(items, W, H, p.rotate);
    for (const it of tooBig) marks.push({ id: it.id, level: 'warn' });
    const total = sheets * sheetArea;
    const cost = sheets * p.sheetPrice;
    const row: Cell[] = [
      name || { code: 'material.none' },
      objs.length,
      parts.length,
      r2(outline),
      r2(bounds),
      sheets,
      total > 0 ? r2((outline / total) * 100) : 0,
      r2(Math.max(0, total - outline)),
    ];
    if (priced) row.push(parts.length ? r2(cost / parts.length) : 0, r2(cost));
    rows.push(row);
    tot.objects += objs.length;
    tot.parts += parts.length;
    tot.outline += outline;
    tot.bounds += bounds;
    tot.sheets += sheets;
    tot.tooBig += tooBig.length;
  }
  if (tot.tooBig) issues.push({ key: 'sheetWidth', level: 'warn', code: 'too-big', values: { n: tot.tooBig } });

  const totalArea = tot.sheets * sheetArea;
  const n = (v: number): Text => ({ code: 'fmt.n', values: { v } });
  const info: [Text, Text][] = [
    [{ code: 'info.objects' }, n(tot.objects)],
    [{ code: 'info.parts' }, n(tot.parts)],
    [{ code: 'info.outline' }, { code: 'fmt.mm2', values: { v: r2(tot.outline) } }],
    [{ code: 'info.sheets' }, n(tot.sheets)],
    [{ code: 'info.utilisation' }, { code: 'fmt.pct', values: { v: totalArea > 0 ? r2((tot.outline / totalArea) * 100) : 0 } }],
    [{ code: 'info.waste' }, { code: 'fmt.mm2', values: { v: r2(Math.max(0, totalArea - tot.outline)) } }],
  ];
  if (priced) info.push([{ code: 'info.cost' }, n(r2(tot.sheets * p.sheetPrice))]);
  if (skipped) info.push([{ code: 'info.skipped' }, n(skipped)]);

  const columns: Text[] = ['col.material', 'col.objects', 'col.parts', 'col.outline', 'col.bounds', 'col.sheets', 'col.utilisation', 'col.waste']
    .concat(priced ? ['col.costPart', 'col.cost'] : [])
    .map((code) => ({ code }));
  return { issues, info, table: { columns, rows }, ...(marks.length ? { marks } : {}) };
}
