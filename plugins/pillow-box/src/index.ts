// Pillow box: a flat net of two panels and a glue tab; each panel ends in a lens of a cut arc outwards and a fold arc
// inwards. Glued along the side and with the ends pressed in along the curved folds, it closes into a pillow shape
// without glue at the ends. Fold lines go on the part as marks (scored on a separate layer) or as a perforation.
// Idea after the packaging dielines of EtchRay (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later,
// crates/er-geom/src/dieline.rs, pillow_box); written anew for KizamuBeam with the classic two-panel net, curved
// folds, perforation and a window. For rigid sheet (thin plywood) the whole net gets living hinge cuts from the app
// (host.hinge) instead of fold lines, so the panels can bow and the ends can be pressed in. Coordinates mm, y down.
import { circle, definePlugin, host, mm, roundedRect, type Issue, type Part, type SubPath, type Text } from '../../../sdk/ts';
import { dashed, heart, length, path, type V } from './path';

export interface P {
  [k: string]: number | string | boolean;
  width: number;
  length: number;
  depth: number;
  glue: number;
  folds: string;
  dash: number;
  gap: number;
  window: string;
  windowSize: number;
  material: string;
  hingeKind: string;
  cutLength: number;
  bridge: number;
  spacing: number;
  margin: number;
}

export interface Net {
  cut: SubPath[];
  folds: SubPath[];
  /** Size of the flat net */
  w: number;
  h: number;
  /** Total length of the fold lines */
  foldLength: number;
}

/** Glue tab taper at its ends (mm) */
const tabTaper = (p: P) => Math.min(p.glue * 0.8, p.length / 4);

export function net(p: P): Net {
  const W = p.width, L = p.length, s = p.depth, g = p.glue, t = tabTaper(p);
  // Outline, clockwise on the screen: across the top lenses, down the free side, back along the bottom, up the tab
  const outline: V[] = [
    { x: 0, y: 0, sag: s },
    { x: W, y: 0, sag: s },
    { x: 2 * W, y: 0 },
    { x: 2 * W, y: L, sag: s },
    { x: W, y: L, sag: s },
    { x: 0, y: L },
    { x: -g, y: L - t, r: 1 },
    { x: -g, y: t, r: 1 },
  ];
  const cut: SubPath[] = [path(outline, true)];
  const folds: SubPath[] = [
    path([{ x: 0, y: 0 }, { x: 0, y: L }], false),
    path([{ x: W, y: 0 }, { x: W, y: L }], false),
  ];
  // The end folds bulge into the panels, mirroring the cut arcs
  for (const [x0, x1] of [[0, W], [W, 2 * W]]) {
    folds.push(path([{ x: x0, y: 0, sag: -s }, { x: x1, y: 0 }], false));
    folds.push(path([{ x: x1, y: L, sag: -s }, { x: x0, y: L }], false));
  }
  if (p.window !== 'none') {
    // On the second panel, the front of the closed box
    const cx = 1.5 * W, cy = L / 2, d = p.windowSize;
    cut.push(p.window === 'circle' ? circle(cx, cy, d / 2) : p.window === 'heart' ? heart(cx, cy, d) : move(roundedRect(d, d * 0.7, Math.min(3, d / 8)), cx, cy));
  }
  // Centre the net on the origin
  const x0 = -g, x1 = 2 * W, y0 = -s, y1 = L + s;
  const dx = -(x0 + x1) / 2, dy = -(y0 + y1) / 2;
  const foldLength = folds.reduce((n, f) => n + length(f), 0);
  return { cut: cut.map((c) => move(c, dx, dy)), folds: folds.map((f) => move(f, dx, dy)), w: x1 - x0, h: y1 - y0, foldLength };
}

function move(s: SubPath, dx: number, dy: number): SubPath {
  const m = (q: { x: number; y: number }) => ({ x: q.x + dx, y: q.y + dy });
  return { closed: s.closed, nodes: s.nodes.map((n) => ({ ...m(n), ...(n.cin ? { cin: m(n.cin) } : {}), ...(n.cout ? { cout: m(n.cout) } : {}), ...(n.smooth ? { smooth: true } : {}) })) };
}

/** Rough size of the closed box: the panels bow out to about a third of the end depth on each side */
export function closedSize(p: P) {
  return { width: p.width, length: p.length + 2 * p.depth * 0.5, thickness: p.depth * 0.9 };
}

/** Living hinge cuts over the whole net (rigid material), or the app's error code when they do not fit */
export function hinge(p: P, n: Net): { subs: SubPath[]; info: Text[] } | { error: Issue } {
  const r = host.hinge({
    v: 1,
    area: n.cut,
    kind: p.hingeKind as 'straight',
    cutLength: p.cutLength,
    bridge: p.bridge,
    spacing: p.spacing,
    margin: p.margin,
    // The panels bow around an axis along the length: cuts run along it
    orient: 'vertical',
  });
  if (r.error) return { error: { level: 'error', code: r.error.code, values: r.error.values } };
  return { subs: r.subs, info: r.info.map((i) => ({ code: i.code, values: i.values })) };
}

export function validate(p: P): Issue[] {
  const out: Issue[] = [];
  if (p.material === 'wood' && p.depth <= p.width / 2) {
    const h = hinge(p, net(p));
    if ('error' in h) out.push(h.error);
  }
  if (p.depth > p.width / 2) out.push({ key: 'depth', level: 'error', code: 'depth-too-large', values: { max: mm(p.width / 2) } });
  if (p.window !== 'none') {
    const room = Math.min(p.width, p.length) - 10;
    if (p.windowSize > room) out.push({ key: 'windowSize', level: 'error', code: 'window-too-large', values: { max: mm(Math.max(0, room)) } });
  }
  if (p.folds === 'perforate' && p.dash + p.gap > p.length / 2) out.push({ key: 'dash', level: 'warn', code: 'dash-long' });
  const area = host.context('workArea');
  if (area) {
    const n = net(p);
    const fits = (n.w <= area.width && n.h <= area.height) || (n.h <= area.width && n.w <= area.height);
    if (!fits) out.push({ level: 'warn', code: 'too-big', values: { w: mm(Math.round(n.w)), h: mm(Math.round(n.h)), aw: mm(area.width), ah: mm(area.height) } });
  }
  return out;
}

export function generate(p: P): { parts: Part[]; info: [Text, Text][] } {
  const n = net(p);
  const part: Part = { key: 'net', subs: n.cut, at: { x: 0, y: 0 } };
  const extra: [Text, Text][] = [];
  if (p.material === 'wood') {
    const h = hinge(p, n);
    if ('error' in h) throw new Error(h.error.code);
    part.subs = [...n.cut, ...h.subs];
    // The ends still need a guide where to press them in: their curved folds as light marks
    part.marks = n.folds.slice(2);
    for (const t of h.info) extra.push([{ code: 'info.hinge' }, t]);
  } else if (p.folds === 'score') part.marks = n.folds;
  else if (p.folds === 'perforate') part.subs = [...n.cut, ...n.folds.flatMap((f) => dashed(f, p.dash, p.gap))];
  const c = closedSize(p);
  const r = (v: number) => mm(Math.round(v * 10) / 10);
  const info: [Text, Text][] = [
    [{ code: 'info.net' }, `${r(n.w)} × ${r(n.h)} mm`],
    [{ code: 'info.closed' }, `≈ ${r(c.width)} × ${r(c.length)} × ${r(c.thickness)} mm`],
    ...(p.material === 'wood' ? [] : ([[{ code: 'info.folds' }, `${r(n.foldLength)} mm`]] as [Text, Text][])),
    ...extra,
  ];
  return { parts: [part], info };
}

definePlugin<P>({ validate, generate });
