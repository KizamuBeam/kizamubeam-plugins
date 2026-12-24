// Monogram: initials set as a monogram (a large surname initial between the first and middle initials, three equal
// letters, or a single one) in a frame (circle, double ring, diamond, square, hexagon). Engraved as filled outlines,
// cut as one connected piece, or as two layers with a back plate. The letters come from the vector outline fonts of
// the House number sign plugin (six families, A–Z, digits, umlauts and accents).
// Idea after the monogram tool of EtchRay (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later,
// crates/etchray/src/tools.rs: first · LAST · middle with a frame); written anew for KizamuBeam with its own fonts,
// layouts, frames and output modes. Coordinates mm, y down.
import { definePlugin, host, mm, type Issue, type Node, type Part, type SubPath, type Text } from '../../../sdk/ts';
import { buildCharGlyph } from './fonts';
import type { FontFamily } from './types';

export interface P {
  [k: string]: number | string | boolean;
  first: string;
  last: string;
  middle: string;
  style: string;
  font: string;
  boldness: number;
  height: number;
  ratio: number;
  spacing: number;
  frame: string;
  frameWidth: number;
  frameGap: number;
  output: string;
  plateMargin: number;
}

type Pt = { x: number; y: number };

/** The letters to set, in order from left to right, with their heights */
export function letters(p: P): { ch: string; h: number }[] {
  const one = (s: string) => [...s.trim()][0] ?? '';
  const f = one(p.first), l = one(p.last), m = one(p.middle);
  const small = (p.height * p.ratio) / 100;
  if (p.style === 'single') return l ? [{ ch: l, h: p.height }] : [];
  if (p.style === 'equal') return [f, l, m].filter(Boolean).map((ch) => ({ ch, h: p.height }));
  // Classic: first · LAST · middle, the side letters smaller and centred on the big one
  const out: { ch: string; h: number }[] = [];
  if (f) out.push({ ch: f, h: small });
  if (l) out.push({ ch: l, h: p.height });
  if (m) out.push({ ch: m, h: small });
  return out;
}

function sample(s: SubPath, out: Pt[]): void {
  const n = s.nodes.length;
  for (let i = 0; i < n; i++) {
    const a: Node = s.nodes[i];
    out.push({ x: a.x, y: a.y });
    if (i === n - 1 && !s.closed) break;
    const b: Node = s.nodes[(i + 1) % n];
    if (!a.cout && !b.cin) continue;
    const c1 = a.cout ?? a, c2 = b.cin ?? b;
    for (let k = 1; k < 12; k++) {
      const t = k / 12, u = 1 - t;
      out.push({
        x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
        y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
      });
    }
  }
}

const moveSub = (s: SubPath, dx: number, dy: number): SubPath => {
  const m = (q: Pt) => ({ x: q.x + dx, y: q.y + dy });
  return { closed: s.closed, nodes: s.nodes.map((n) => ({ ...m(n), ...(n.cin ? { cin: m(n.cin) } : {}), ...(n.cout ? { cout: m(n.cout) } : {}), ...(n.smooth ? { smooth: true } : {}) })) };
};

/** The letters as outlines centred on the origin, and the characters the font does not have */
export function setLetters(p: P): { subs: SubPath[]; groups: SubPath[][]; missing: string[]; width: number; height: number } {
  const list = letters(p);
  const glyphs: { g: NonNullable<ReturnType<typeof buildCharGlyph>> }[] = [];
  const missing: string[] = [];
  for (const it of list) {
    const g = buildCharGlyph(it.ch, p.font as FontFamily, p.boldness, it.h, false);
    if (g) glyphs.push({ g });
    else missing.push(it.ch);
  }
  if (!glyphs.length) return { subs: [], groups: [], missing, width: 0, height: 0 };
  // The gap between letters scales with the big letter; negative values let the letters overlap
  const gap = (p.spacing / 100) * p.height;
  const width = glyphs.reduce((s, x) => s + x.g.width, 0) + gap * (glyphs.length - 1);
  let pen = -width / 2;
  const groups: SubPath[][] = [];
  for (const { g } of glyphs) {
    // Each glyph is centred on (0, 0): put it on the common middle line
    groups.push(g.subs.map((s) => moveSub(s, pen + g.width / 2, 0)));
    pen += g.width + gap;
  }
  return { subs: groups.flat(), groups, missing, width, height: Math.max(...glyphs.map((x) => x.g.height)) };
}

/** A regular frame shape: n corners (0 = circle), sized so its inside is `inner` from the centre along each normal */
function shape(kind: string, inner: number): SubPath {
  const K = 0.5522847498307934;
  if (kind === 'circle' || kind === 'double') {
    const r = inner, k = r * K;
    const n = (x: number, y: number, ix: number, iy: number, ox: number, oy: number): Node => ({ x, y, cin: { x: ix, y: iy }, cout: { x: ox, y: oy } });
    return { closed: true, nodes: [n(r, 0, r, -k, r, k), n(0, r, k, r, -k, r), n(-r, 0, -r, k, -r, -k), n(0, -r, -k, -r, k, -r)] };
  }
  // Polygons by their inradius: diamond = square on its corner, hexagon with flat top and bottom
  const sides = kind === 'hexagon' ? 6 : 4;
  const start = kind === 'diamond' ? 0 : kind === 'hexagon' ? 0 : Math.PI / 4;
  const R = inner / Math.cos(Math.PI / sides);
  const nodes: Node[] = [];
  for (let i = 0; i < sides; i++) {
    const a = start + (2 * Math.PI * i) / sides;
    nodes.push({ x: R * Math.cos(a), y: R * Math.sin(a) });
  }
  return { closed: true, nodes };
}

/** Normals along which the frame's inside is measured (empty = circle: distance from the centre) */
function normals(kind: string): Pt[] {
  if (kind === 'circle' || kind === 'double') return [];
  const sides = kind === 'hexagon' ? 6 : 4;
  // Normals of the sides: half-way between the corners
  const start = (kind === 'square' ? Math.PI / 4 : 0) + Math.PI / sides;
  return Array.from({ length: sides }, (_, i) => ({ x: Math.cos(start + (2 * Math.PI * i) / sides), y: Math.sin(start + (2 * Math.PI * i) / sides) }));
}

/** How far the letters reach from the centre, measured like the frame */
function reach(kind: string, subs: SubPath[]): number {
  const pts: Pt[] = [];
  for (const s of subs) sample(s, pts);
  const ns = normals(kind);
  let r = 0;
  for (const q of pts) {
    if (!ns.length) r = Math.max(r, Math.hypot(q.x, q.y));
    else for (const n of ns) r = Math.max(r, q.x * n.x + q.y * n.y);
  }
  return r;
}

const reverse = (s: SubPath): SubPath => ({
  closed: s.closed,
  nodes: [...s.nodes].reverse().map((n) => ({ x: n.x, y: n.y, ...(n.cout ? { cin: n.cout } : {}), ...(n.cin ? { cout: n.cin } : {}) })),
});

export interface Mono {
  letters: SubPath[];
  /** The outlines of each letter on its own (the boolean operation fills each side by the even-odd rule) */
  groups: SubPath[][];
  /** The frame as bands (outer outline and its hole), empty without a frame */
  frame: SubPath[];
  /** Outer outline of the whole monogram (frame or letters' reach), for the back plate */
  outer: SubPath | null;
  outerSize: number;
  missing: string[];
  width: number;
  height: number;
}

export function monogram(p: P): Mono {
  const L = setLetters(p);
  const frame: SubPath[] = [];
  let outer: SubPath | null = null;
  let outerSize = 0;
  if (L.subs.length && p.frame !== 'none') {
    const r0 = reach(p.frame, L.subs) + p.frameGap;
    const band = (a: number, b: number) => [shape(p.frame, b), reverse(shape(p.frame, a))];
    frame.push(...band(r0, r0 + p.frameWidth));
    let r1 = r0 + p.frameWidth;
    if (p.frame === 'double') {
      const r2 = r1 + Math.max(p.frameWidth, 1);
      frame.push(...band(r2, r2 + p.frameWidth / 2));
      r1 = r2 + p.frameWidth / 2;
    }
    outer = shape(p.frame, r1);
    outerSize = r1;
  }
  return { letters: L.subs, groups: L.groups, frame, outer, outerSize, missing: L.missing, width: L.width, height: L.height };
}

function bbox(subs: SubPath[]) {
  const pts: Pt[] = [];
  for (const s of subs) sample(s, pts);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of pts) {
    x0 = Math.min(x0, q.x);
    x1 = Math.max(x1, q.x);
    y0 = Math.min(y0, q.y);
    y1 = Math.max(y1, q.y);
  }
  return { x0, y0, x1, y1 };
}

/** Outer outlines of an area (answer of host.boolean): those that turn like the largest one */
function islands(subs: SubPath[]): number {
  const area = (s: SubPath) => {
    const pts: Pt[] = [];
    sample(s, pts);
    let a = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j].x * pts[i].y - pts[i].x * pts[j].y;
    return a / 2;
  };
  const as = subs.map(area);
  let big = 0;
  for (let i = 1; i < as.length; i++) if (Math.abs(as[i]) > Math.abs(as[big])) big = i;
  return as.filter((a) => Math.sign(a) === Math.sign(as[big])).length;
}

export function validate(p: P): Issue[] {
  const out: Issue[] = [];
  const list = letters(p);
  if (!list.length) return [{ key: p.style === 'single' ? 'last' : 'first', level: 'error', code: 'no-letters' }];
  for (const k of ['first', 'last', 'middle']) if ([...String(p[k]).trim()].length > 1) out.push({ key: k, level: 'warn', code: 'one-letter' });
  const missing = list.filter((it) => !buildCharGlyph(it.ch, p.font as FontFamily, p.boldness, it.h, false)).map((it) => it.ch);
  if (missing.length) out.push({ level: 'error', code: 'missing-char', values: { chars: missing.join(' ') } });
  if (!missing.length && p.output !== 'engrave') {
    // Cut out, the monogram should be one piece: letters that touch neither each other nor the frame fall apart
    const n = islands(cutPiece(monogram(p)));
    if (n > 1) out.push({ key: p.frame === 'none' ? 'spacing' : 'frameGap', level: 'warn', code: 'pieces', values: { n } });
  }
  return out;
}

export function generate(p: P): { parts: Part[]; info: [Text, Text][]; labels?: Record<string, Text> } {
  const M = monogram(p);
  const parts: Part[] = [];
  const info: [Text, Text][] = [];
  const letters = mergeLetters(M);
  const top = p.output === 'engrave' ? [...letters, ...M.frame] : cutPiece(M);
  const b = bbox(top);
  parts.push({ key: 'monogram', subs: top, at: { x: 0, y: 0 } });
  if (p.output === 'layered') {
    const base = M.outer ? [offsetShape(p, M)] : host.offset({ subs: letters, delta: p.plateMargin, join: 'round' });
    const pb = bbox(base);
    // Beside the monogram, 10 mm apart
    parts.push({ key: 'plate', subs: base.map((s) => moveSub(s, -(pb.x0 + pb.x1) / 2, -(pb.y0 + pb.y1) / 2)), at: { x: b.x1 + 10 + (pb.x1 - pb.x0) / 2, y: 0 } });
  }
  const r = (v: number) => mm(Math.round(v * 10) / 10);
  info.unshift([{ code: 'info.size' }, `${r(b.x1 - b.x0)} × ${r(b.y1 - b.y0)} mm`]);
  return { parts, info, labels: p.output === 'layered' ? { monogram: { code: 'part.monogram' }, plate: { code: 'part.plate' } } : undefined };
}

/** The letters merged one after the other, so overlaps are filled instead of cancelling out */
function mergeLetters(M: Mono): SubPath[] {
  let out: SubPath[] = [];
  for (const g of M.groups) out = out.length ? host.boolean({ op: 'union', a: out, b: g }) : host.boolean({ op: 'union', a: g });
  return out;
}

/** Letters merged with each other (overlapping letters become one outline, so a fill leaves no holes where they cross) and with the frame */
function cutPiece(M: Mono): SubPath[] {
  const letters = mergeLetters(M);
  return M.frame.length ? host.boolean({ op: 'union', a: letters, b: M.frame }) : letters;
}

/** The back plate: the frame's outer shape grown by the plate margin */
function offsetShape(p: P, M: Mono): SubPath {
  return shape(p.frame, M.outerSize + p.plateMargin);
}

definePlugin<P>({ validate, generate });
