// Envelope: the flat net of a pocket envelope around a card size, with side flaps, a bottom flap glued over them and
// a closing top flap (straight, pointed or round). Fold lines go on the part as marks (scored on a separate layer) or
// as a perforation. Idea after the packaging dielines of EtchRay (https://github.com/waltersenekal/EtchRay,
// GPL-3.0-or-later, crates/er-geom/src/dieline.rs, envelope); written anew for KizamuBeam with paper sizes, flap
// shapes, rounded flap corners and perforation. Coordinates mm, y down.
import { definePlugin, host, mm, type Issue, type Part, type SubPath, type Text } from '../../../sdk/ts';
import { dashed, length, path, sample, type V } from './path';

export interface P {
  [k: string]: number | string | boolean;
  size: string;
  width: number;
  height: number;
  room: number;
  flap: string;
  flapDepth: number;
  sideFlap: number;
  bottomFlap: number;
  corner: number;
  folds: string;
  dash: number;
  gap: number;
}

/** Envelope sizes (width × height of the finished envelope, landscape), ISO 269 and common card sizes */
export const SIZES: Record<string, [number, number]> = {
  c7: [114, 81],
  c6: [162, 114],
  dl: [220, 110],
  c5: [229, 162],
  b6: [176, 125],
  sq150: [150, 150],
};

/** The pocket (finished envelope) in mm */
export function pocket(p: P): { w: number; h: number } {
  const s = SIZES[p.size];
  return s ? { w: s[0], h: s[1] } : { w: p.width + p.room, h: p.height + p.room };
}

export interface Net {
  cut: SubPath[];
  folds: SubPath[];
  w: number;
  h: number;
  /** Largest card that fits (2 mm less than the pocket each way) */
  card: { w: number; h: number };
}

export function net(p: P): Net {
  const { w, h } = pocket(p);
  const fd = (h * p.flapDepth) / 100;
  const sd = (w * p.sideFlap) / 100;
  const bd = (h * p.bottomFlap) / 100;
  const r = p.corner;
  // Side flaps taper towards their ends so they slip under the top and bottom flaps
  const st = Math.min(h * 0.22, sd * 0.9);
  // The bottom flap narrows towards its edge so it stays inside the pocket when folded up
  const bt = Math.min(w * 0.2, bd * 0.35);
  const top: V[] =
    p.flap === 'pointed'
      ? [{ x: 0, y: 0 }, { x: w / 2, y: -fd, r: Math.max(r, 1) * 3 }]
      : p.flap === 'round'
        ? [{ x: 0, y: 0, sag: fd }]
        : [{ x: 0, y: 0 }, { x: Math.min(w * 0.15, fd * 0.5), y: -fd, r }, { x: w - Math.min(w * 0.15, fd * 0.5), y: -fd, r }];
  // Clockwise on the screen: top flap, right side flap, bottom flap, left side flap
  const outline: V[] = [
    ...top,
    { x: w, y: 0 },
    { x: w + sd, y: st, r },
    { x: w + sd, y: h - st, r },
    { x: w, y: h },
    { x: w - bt, y: h + bd, r },
    { x: bt, y: h + bd, r },
    { x: 0, y: h },
    { x: -sd, y: h - st, r },
    { x: -sd, y: st, r },
  ];
  const folds: SubPath[] = [
    path([{ x: 0, y: 0 }, { x: w, y: 0 }], false),
    path([{ x: w, y: 0 }, { x: w, y: h }], false),
    path([{ x: w, y: h }, { x: 0, y: h }], false),
    path([{ x: 0, y: h }, { x: 0, y: 0 }], false),
  ];
  // Centre on the real outline (a rounded tip of a pointed flap ends short of the flap depth)
  const cut = path(outline, true);
  const pts = sample(cut);
  const x0 = Math.min(...pts.map((q) => q.x)), x1 = Math.max(...pts.map((q) => q.x));
  const y0 = Math.min(...pts.map((q) => q.y)), y1 = Math.max(...pts.map((q) => q.y));
  const dx = -(x0 + x1) / 2, dy = -(y0 + y1) / 2;
  return {
    cut: [move(cut, dx, dy)],
    folds: folds.map((f) => move(f, dx, dy)),
    w: x1 - x0,
    h: y1 - y0,
    card: { w: w - 2, h: h - 2 },
  };
}

function move(s: SubPath, dx: number, dy: number): SubPath {
  const m = (q: { x: number; y: number }) => ({ x: q.x + dx, y: q.y + dy });
  return { closed: s.closed, nodes: s.nodes.map((n) => ({ ...m(n), ...(n.cin ? { cin: m(n.cin) } : {}), ...(n.cout ? { cout: m(n.cout) } : {}), ...(n.smooth ? { smooth: true } : {}) })) };
}

export function validate(p: P): Issue[] {
  const out: Issue[] = [];
  const { w, h } = pocket(p);
  if (p.flap === 'round' && (h * p.flapDepth) / 100 > w / 2) out.push({ key: 'flapDepth', level: 'error', code: 'round-too-deep' });
  if (p.bottomFlap + p.flapDepth < 60) out.push({ key: 'bottomFlap', level: 'warn', code: 'flaps-short' });
  if (p.sideFlap * 2 > 50) out.push({ key: 'sideFlap', level: 'warn', code: 'sides-wide' });
  const area = host.context('workArea');
  if (area) {
    const n = net(p);
    const fits = (n.w <= area.width && n.h <= area.height) || (n.h <= area.width && n.w <= area.height);
    if (!fits) out.push({ level: 'warn', code: 'too-big', values: { w: mm(Math.round(n.w)), h: mm(Math.round(n.h)), aw: mm(area.width), ah: mm(area.height) } });
  }
  return out;
}

export function generate(p: P): { parts: Part[]; info: [Text, Text][]; label?: Text } {
  const n = net(p);
  const part: Part = { key: 'net', subs: n.cut, at: { x: 0, y: 0 } };
  if (p.folds === 'score') part.marks = n.folds;
  else if (p.folds === 'perforate') part.subs = [...n.cut, ...n.folds.flatMap((f) => dashed(f, p.dash, p.gap))];
  const { w, h } = pocket(p);
  const r = (v: number) => mm(Math.round(v * 10) / 10);
  const info: [Text, Text][] = [
    [{ code: 'info.envelope' }, `${r(w)} × ${r(h)} mm`],
    [{ code: 'info.card' }, `${r(n.card.w)} × ${r(n.card.h)} mm`],
    [{ code: 'info.net' }, `${r(n.w)} × ${r(n.h)} mm`],
    [{ code: 'info.folds' }, `${r(n.folds.reduce((s, f) => s + length(f), 0))} mm`],
  ];
  return { parts: [part], info };
}

definePlugin<P>({ validate, generate });
