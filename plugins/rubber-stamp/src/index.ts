// Rubber stamp: turns the selected shapes or text into a laser-engraved stamp plate. The design is mirrored (a
// stamp prints the other way round), the area around it is engraved away so the design stays raised (or, for a
// negative stamp, the design itself is engraved), with an optional shoulder (a slope of material around the design
// that keeps thin lines from bending), a raised border and the cut line of the plate.
// Idea after the rubber stamp tool of EtchRay (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later,
// crates/er-doc/src/edit.rs, rubber_stamp): mirror, background = plate minus the grown design, shoulder band, cut
// outline. Written anew for KizamuBeam with plate shapes, negative stamps and a border. Coordinates mm, y down.
import { definePathTool, host, K, mm, type Issue, type Node, type PathToolResult, type SubPath, type Text } from '../../../sdk/ts';

export interface P {
  [k: string]: number | string | boolean;
  mirror: boolean;
  mode: string;
  shape: string;
  margin: number;
  corner: number;
  shoulder: number;
  border: boolean;
  borderWidth: number;
  cutLine: boolean;
  keepDesign: boolean;
}

type Pt = { x: number; y: number };
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function bezier(a: Node, b: Node, t: number): Pt {
  const c1 = a.cout ?? a, c2 = b.cin ?? b, u = 1 - t;
  return {
    x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
    y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
  };
}

/** Bounds of sub-paths (curves sampled) */
export function bounds(subs: SubPath[]): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (q: Pt) => {
    x0 = Math.min(x0, q.x);
    x1 = Math.max(x1, q.x);
    y0 = Math.min(y0, q.y);
    y1 = Math.max(y1, q.y);
  };
  for (const s of subs) {
    const n = s.nodes.length;
    for (let i = 0; i < n; i++) {
      const a = s.nodes[i];
      add(a);
      if (i === n - 1 && !s.closed) break;
      const b = s.nodes[(i + 1) % n];
      if (a.cout || b.cin) for (let k = 1; k < 16; k++) add(bezier(a, b, k / 16));
    }
  }
  return x0 <= x1 ? { x0, y0, x1, y1 } : null;
}

const mapPt = (q: Pt, f: (q: Pt) => Pt): Pt => f(q);
/** Each node (and its handles) moved by f */
export function mapSubs(subs: SubPath[], f: (q: Pt) => Pt): SubPath[] {
  return subs.map((s) => ({
    closed: s.closed,
    nodes: s.nodes.map((n) => {
      const q = f(n);
      const out: Node = { x: q.x, y: q.y };
      if (n.cin) out.cin = mapPt(n.cin, f);
      if (n.cout) out.cout = mapPt(n.cout, f);
      if (n.smooth) out.smooth = true;
      return out;
    }),
  }));
}

/** Mirrored left to right about x = cx; the node order is reversed so outlines keep their turning direction */
export function mirrorX(subs: SubPath[], cx: number): SubPath[] {
  return subs.map((s) => {
    const m = (q: Pt): Pt => ({ x: 2 * cx - q.x, y: q.y });
    const nodes = [...s.nodes].reverse().map((n) => {
      const out: Node = { ...m(n) };
      if (n.cout) out.cin = m(n.cout);
      if (n.cin) out.cout = m(n.cin);
      if (n.smooth) out.smooth = true;
      return out;
    });
    return { closed: s.closed, nodes };
  });
}

/** Rectangle with rounded corners around a box */
export function roundedBox(b: Box, r: number): SubPath {
  const w = b.x1 - b.x0, h = b.y1 - b.y0;
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  const { x0, y0, x1, y1 } = b;
  if (r <= 0) return { closed: true, nodes: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] };
  const k = r * K;
  const n = (x: number, y: number, ix: number, iy: number, ox: number, oy: number): Node => ({ x, y, cin: { x: ix, y: iy }, cout: { x: ox, y: oy } });
  return {
    closed: true,
    nodes: [
      n(x0 + r, y0, x0 + r - k, y0, x0 + r, y0),
      n(x1 - r, y0, x1 - r, y0, x1 - r + k, y0),
      n(x1, y0 + r, x1, y0 + r - k, x1, y0 + r),
      n(x1, y1 - r, x1, y1 - r, x1, y1 - r + k),
      n(x1 - r, y1, x1 - r + k, y1, x1 - r, y1),
      n(x0 + r, y1, x0 + r, y1, x0 + r - k, y1),
      n(x0, y1 - r, x0, y1 - r + k, x0, y1 - r),
      n(x0, y0 + r, x0, y0 + r, x0, y0 + r - k),
    ],
  };
}

/** Ellipse with semi-axes rx, ry around (cx, cy) */
export function ellipse(cx: number, cy: number, rx: number, ry: number): SubPath {
  const kx = rx * K, ky = ry * K;
  const n = (x: number, y: number, ix: number, iy: number, ox: number, oy: number): Node => ({ x, y, cin: { x: ix, y: iy }, cout: { x: ox, y: oy } });
  return {
    closed: true,
    nodes: [
      n(cx + rx, cy, cx + rx, cy - ky, cx + rx, cy + ky),
      n(cx, cy + ry, cx + kx, cy + ry, cx - kx, cy + ry),
      n(cx - rx, cy, cx - rx, cy + ky, cx - rx, cy - ky),
      n(cx, cy - ry, cx - kx, cy - ry, cx + kx, cy - ry),
    ],
  };
}

/** The plate outline around the design (its bounds b) */
export function plate(p: P, design: SubPath[], b: Box): SubPath[] {
  const m = p.margin;
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
  const w = b.x1 - b.x0, h = b.y1 - b.y0;
  if (p.shape === 'ellipse') {
    // The ellipse through the corners of the box grown by the margin, with the box's proportions
    const rx = (w / 2 + m) * Math.SQRT2, ry = (h / 2 + m) * Math.SQRT2;
    return [ellipse(cx, cy, rx, ry)];
  }
  if (p.shape === 'circle') {
    const r = Math.hypot(w / 2, h / 2) + m;
    return [ellipse(cx, cy, r, r)];
  }
  if (p.shape === 'contour') {
    const grown = host.offset({ subs: design, delta: m, join: 'round' });
    // Holes of the grown design (counters of letters) belong to the plate
    return outersOnly(grown);
  }
  return [roundedBox({ x0: b.x0 - m, y0: b.y0 - m, x1: b.x1 + m, y1: b.y1 + m }, p.corner)];
}

function signedArea(s: SubPath): number {
  const pts: Pt[] = [];
  const n = s.nodes.length;
  for (let i = 0; i < n; i++) {
    pts.push(s.nodes[i]);
    const b = s.nodes[(i + 1) % n];
    if (s.nodes[i].cout || b.cin) for (let k = 1; k < 8; k++) pts.push(bezier(s.nodes[i], b, k / 8));
  }
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j].x * pts[i].y - pts[i].x * pts[j].y;
  return a / 2;
}

/** The outer outlines of an area without its holes: union of each sub-path filled on its own */
function outersOnly(subs: SubPath[]): SubPath[] {
  if (subs.length < 2) return subs;
  // Outer outlines turn the other way than holes in the app's boolean answers; the largest one is outer
  const areas = subs.map(signedArea);
  let big = 0;
  for (let i = 1; i < areas.length; i++) if (Math.abs(areas[i]) > Math.abs(areas[big])) big = i;
  const sign = Math.sign(areas[big]);
  return subs.filter((_, i) => Math.sign(areas[i]) === sign);
}

export interface Stamp {
  /** What the laser engraves away (fill) */
  engrave: SubPath[];
  /** The shoulder band around the design (engraved less deep), empty without one */
  shoulder: SubPath[];
  /** The cut line of the plate */
  outline: SubPath[];
  /** The design as it will stand on the plate (mirrored if asked) */
  design: SubPath[];
  size: { w: number; h: number };
}

export function stamp(p: P, objects: { subs: SubPath[] }[]): Stamp | null {
  // The design: closed outlines of all objects merged (each object by the even-odd rule, as the app cuts it)
  let design: SubPath[] = [];
  for (const o of objects) {
    const closed = o.subs.filter((s) => s.closed && s.nodes.length >= 2);
    if (!closed.length) continue;
    const own = host.boolean({ op: 'union', a: closed });
    design = design.length ? host.boolean({ op: 'union', a: design, b: own }) : own;
  }
  if (!design.length) return null;
  const b = bounds(design);
  if (!b) return null;
  if (p.mirror) design = mirrorX(design, (b.x0 + b.x1) / 2);
  const outline = plate(p, design, b);
  const ob = bounds(outline) ?? b;
  let engrave: SubPath[];
  let shoulder: SubPath[] = [];
  if (p.mode === 'negative') {
    // Negative stamp: the design is engraved, the plate stays and prints around it
    engrave = host.boolean({ op: 'intersection', a: design, b: outline });
  } else {
    let raised = design;
    if (p.shoulder > 0) {
      const grown = host.offset({ subs: design, delta: p.shoulder, join: 'round' });
      shoulder = host.boolean({ op: 'intersection', a: host.boolean({ op: 'difference', a: grown, b: design }), b: outline });
      raised = grown;
    }
    if (p.border && p.borderWidth > 0) {
      const inner = host.offset({ subs: outline, delta: -p.borderWidth, join: 'round' });
      const ring = host.boolean({ op: 'difference', a: outline, b: inner });
      raised = host.boolean({ op: 'union', a: raised, b: ring });
    }
    engrave = host.boolean({ op: 'difference', a: outline, b: raised });
  }
  return { engrave, shoulder, outline, design, size: { w: ob.x1 - ob.x0, h: ob.y1 - ob.y0 } };
}

export function apply(p: P, objects: { id: string; subs: SubPath[] }[]): PathToolResult {
  if (!objects.some((o) => o.subs.some((s) => s.closed && s.nodes.length >= 2))) return { issues: [{ level: 'error', code: 'no-closed' }] };
  const s = stamp(p, objects);
  if (!s) return { issues: [{ level: 'error', code: 'no-closed' }] };
  const from = objects[0].id;
  const out: { from?: string; subs: SubPath[] }[] = [];
  const r1 = (v: number) => mm(Math.round(v * 10) / 10);
  const info: [Text, Text][] = [[{ code: 'info.size' }, `${r1(s.size.w)} × ${r1(s.size.h)} mm`]];
  const order: Text[] = [];
  if (s.engrave.length) {
    out.push({ from, subs: s.engrave });
    order.push({ code: 'part.engrave' });
  }
  if (s.shoulder.length) {
    out.push({ from, subs: s.shoulder });
    order.push({ code: 'part.shoulder' });
  }
  if (p.cutLine) {
    out.push({ from, subs: s.outline });
    order.push({ code: 'part.cut' });
  }
  if (p.keepDesign) {
    out.push({ from, subs: s.design });
    order.push({ code: 'part.design' });
  }
  order.forEach((t, i) => info.push([{ code: 'info.object', values: { n: i + 1 } }, t]));
  const issues: Issue[] = [{ level: 'warn', code: 'layers-hint' }];
  if (!s.engrave.length) issues.push({ level: 'warn', code: 'nothing-engraved' });
  return { objects: out, issues, info };
}

definePathTool<P>({ apply: ({ params, objects }) => apply(params, objects) });
