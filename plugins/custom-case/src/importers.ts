// Component importers and exporter for org.kizamubeam.custom-case.
// Supports 5 import formats in pure QuickJS-safe TypeScript (zero external deps):
// 1. Open JSON format (.json / .kzc.json): single ComponentDef or library bundle
// 2. SVG (.svg): <rect>, <circle>, <ellipse>, <polygon>, <polyline>, <path> with role detection
// 3. KiCad (.kicad_mod footprints & .kicad_pcb board outlines + mounting drill holes)
// 4. 3D Models (.stl / .obj via host.slice -> multi-Z contoured pocket zones)
// 5. Canvas selection (inputs.selection -> pocket outline + interior mounting holes)
import { host, type Selected } from '../../../sdk/ts';
import { cleanPolygon, polyBounds, signedArea } from './contour';
import type {
  ComponentCategory,
  ComponentDef,
  ComponentSource,
  ComponentZone,
  MountRef,
  PortDir,
  UserLibEntry,
  ZoneRole,
  ZoneShape,
} from './types';

const round2 = (v: number) => Math.round(v * 100) / 100;

const VALID_CATS = new Set<ComponentCategory>(['mcu', 'display', 'input', 'power', 'audio_sensor', 'free', 'custom']);
const VALID_MOUNTS = new Set<MountRef>(['front', 'back', 'custom']);
const VALID_ROLES = new Set<ZoneRole>(['front', 'back', 'pocket', 'recess', 'hole', 'port']);
const VALID_DIRS = new Set<PortDir>(['top', 'bottom', 'left', 'right']);

/** Turn a human name into a stable lowercase slug id */
export function makeSlug(name: string, prefix = 'custom'): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  return `${prefix}_${base || 'part'}`;
}

/** Ensure id does not collide with existing entries */
export function uniqueId(base: string, existingIds: Set<string>): string {
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const cand = `${base}_${i}`;
    if (!existingIds.has(cand)) return cand;
  }
  return `${base}_${Date.now()}`;
}

export function defToLibEntry(def: ComponentDef): UserLibEntry {
  return {
    id: def.id,
    name: def.name.slice(0, 36),
    source: def.source ?? 'json',
    width: round2(def.width),
    depth: round2(def.depth),
    height: round2(def.height),
    def,
  };
}

/** Validate and normalize a single untrusted ComponentDef object */
export function normalizeComponentDef(raw: unknown, fallbackName = 'Custom', source: ComponentSource = 'json'): ComponentDef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 60) : fallbackName.slice(0, 60);
  const id = typeof r.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,40}$/i.test(r.id) ? r.id.toLowerCase() : makeSlug(name);
  const width = Number(r.width);
  const depth = Number(r.depth);
  const height = Number(r.height ?? 6);
  if (!Number.isFinite(width) || !Number.isFinite(depth) || width < 1 || depth < 1 || width > 500 || depth > 500) return null;
  const hClamped = Number.isFinite(height) ? Math.max(0.5, Math.min(120, height)) : 6;
  const category: ComponentCategory = VALID_CATS.has(r.category as ComponentCategory) ? (r.category as ComponentCategory) : 'custom';
  const defaultMount: MountRef = VALID_MOUNTS.has(r.defaultMount as MountRef) ? (r.defaultMount as MountRef) : 'front';

  const zones: ComponentZone[] = [];
  if (Array.isArray(r.zones)) {
    for (const z of r.zones.slice(0, 64)) {
      const parsed = normalizeZone(z, hClamped);
      if (parsed) zones.push(parsed);
    }
  }
  // If a minimal JSON only specified width/depth/height without zones, create a default pocket
  if (!zones.length) {
    zones.push({ role: 'pocket', shape: { kind: 'rect', w: round2(width), h: round2(depth), r: 0.8 }, z0: 0, z1: round2(hClamped) });
  }

  let acrylicWindow: ComponentDef['acrylicWindow'];
  if (r.acrylicWindow && typeof r.acrylicWindow === 'object' && !Array.isArray(r.acrylicWindow)) {
    const a = r.acrylicWindow as Record<string, unknown>;
    const aw = Number(a.w);
    const ah = Number(a.h);
    if (Number.isFinite(aw) && Number.isFinite(ah) && aw >= 2 && ah >= 2) {
      acrylicWindow = {
        w: round2(aw),
        h: round2(ah),
        ...(Number.isFinite(Number(a.r)) ? { r: Math.max(0, round2(Number(a.r))) } : {}),
        ...(Number.isFinite(Number(a.x)) ? { x: round2(Number(a.x)) } : {}),
        ...(Number.isFinite(Number(a.y)) ? { y: round2(Number(a.y)) } : {}),
        ...(Number.isFinite(Number(a.ledge)) ? { ledge: Math.max(0.5, round2(Number(a.ledge))) } : {}),
      };
    }
  }

  return {
    id,
    name,
    shortLabel: typeof r.shortLabel === 'string' && r.shortLabel.trim() ? r.shortLabel.trim().slice(0, 14) : name.slice(0, 12).toUpperCase(),
    category,
    source: (r.source as ComponentSource) || source,
    width: round2(width),
    depth: round2(depth),
    height: round2(hClamped),
    defaultMount,
    zones,
    ...(acrylicWindow ? { acrylicWindow } : {}),
  };
}

function normalizeZone(raw: unknown, defaultH: number): ComponentZone | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const z = raw as Record<string, unknown>;
  const role: ZoneRole = VALID_ROLES.has(z.role as ZoneRole) ? (z.role as ZoneRole) : 'pocket';
  const shape = normalizeShape(z.shape);
  if (!shape) return null;
  const x = Number.isFinite(Number(z.x)) ? round2(Number(z.x)) : 0;
  const y = Number.isFinite(Number(z.y)) ? round2(Number(z.y)) : 0;
  const z0 = z.z0 !== undefined && Number.isFinite(Number(z.z0)) ? round2(Number(z.z0)) : undefined;
  const z1 = z.z1 !== undefined && Number.isFinite(Number(z.z1)) ? round2(Number(z.z1)) : z0 !== undefined ? round2(Math.max(z0 + 0.5, defaultH)) : undefined;
  const dir = VALID_DIRS.has(z.dir as PortDir) ? (z.dir as PortDir) : undefined;
  const clearance = Number.isFinite(Number(z.clearance)) ? round2(Number(z.clearance)) : undefined;
  return {
    role,
    shape,
    ...(x ? { x } : {}),
    ...(y ? { y } : {}),
    ...(z0 !== undefined ? { z0 } : {}),
    ...(z1 !== undefined ? { z1 } : {}),
    ...(dir ? { dir } : {}),
    ...(clearance ? { clearance } : {}),
    ...(z.scalable === true ? { scalable: true } : {}),
    ...(z.tag === 'pinheader' ? { tag: 'pinheader' as const } : {}),
  };
}

function normalizeShape(raw: unknown): ZoneShape | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  if (s.kind === 'rect') {
    const w = Number(s.w);
    const h = Number(s.h);
    const r = Number(s.r ?? 0);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 0.5 || h < 0.5) return null;
    return { kind: 'rect', w: round2(w), h: round2(h), ...(Number.isFinite(r) && r > 0 ? { r: round2(r) } : {}) };
  }
  if (s.kind === 'circle') {
    const dia = Number(s.dia);
    if (!Number.isFinite(dia) || dia < 0.5) return null;
    return { kind: 'circle', dia: round2(dia) };
  }
  if (s.kind === 'poly' && Array.isArray(s.pts)) {
    const pts: [number, number][] = [];
    for (const q of s.pts) {
      if (Array.isArray(q) && q.length >= 2 && Number.isFinite(Number(q[0])) && Number.isFinite(Number(q[1]))) {
        pts.push([round2(Number(q[0])), round2(Number(q[1]))]);
      }
    }
    const clean = cleanPolygon(pts, 120);
    return clean.length >= 3 ? { kind: 'poly', pts: clean } : null;
  }
  if (s.kind === 'holes' && Array.isArray(s.pts)) {
    const dia = Number(s.dia);
    if (!Number.isFinite(dia) || dia < 0.5) return null;
    const pts: [number, number][] = [];
    for (const q of s.pts.slice(0, 64)) {
      if (Array.isArray(q) && q.length >= 2 && Number.isFinite(Number(q[0])) && Number.isFinite(Number(q[1]))) {
        pts.push([round2(Number(q[0])), round2(Number(q[1]))]);
      }
    }
    return pts.length ? { kind: 'holes', pts, dia: round2(dia) } : null;
  }
  return null;
}

// =============================================================================
// 1. JSON Importer & Exporter
// =============================================================================

export function importJsonComponents(text: string, fallbackName: string): ComponentDef[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const list: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).components)
      ? ((data as Record<string, unknown>).components as unknown[])
      : [data];
  const out: ComponentDef[] = [];
  for (let i = 0; i < list.length && out.length < 100; i++) {
    const def = normalizeComponentDef(list[i], list.length === 1 ? fallbackName : `${fallbackName}_${i + 1}`, 'json');
    if (def) out.push(def);
  }
  return out;
}

export function exportLibraryJson(defs: ComponentDef[]): string {
  return JSON.stringify(
    {
      format: 'kizamubeam-components',
      version: 1,
      components: defs,
    },
    null,
    2,
  );
}

// =============================================================================
// 2. SVG Importer
// =============================================================================

function parseSvgUnitToMm(raw: string | null): number | null {
  if (!raw) return null;
  const m = /^\s*([+-]?\d+(?:\.\d+)?)\s*(mm|cm|in|pt|pc|px)?\s*$/i.exec(raw);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = (m[2] || 'px').toLowerCase();
  if (unit === 'mm') return val;
  if (unit === 'cm') return val * 10;
  if (unit === 'in') return val * 25.4;
  if (unit === 'pt') return (val * 25.4) / 72;
  if (unit === 'pc') return (val * 25.4) / 6;
  return (val * 25.4) / 96; // standard SVG 96 DPI
}

function getAttr(tag: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function detectSvgRole(tag: string, isSmallCircle: boolean): ZoneRole {
  const hint = `${getAttr(tag, 'data-role') ?? ''} ${getAttr(tag, 'id') ?? ''} ${getAttr(tag, 'class') ?? ''} ${getAttr(tag, 'stroke') ?? ''} ${getAttr(tag, 'style') ?? ''}`.toLowerCase();
  if (hint.includes('front') || hint.includes('#00ff00') || hint.includes('#008000') || hint.includes('green')) return 'front';
  if (hint.includes('back')) return 'back';
  if (hint.includes('recess') || hint.includes('acrylic') || hint.includes('window')) return 'recess';
  if (hint.includes('port') || hint.includes('#ff0000') || hint.includes('red')) return 'port';
  if (hint.includes('hole') || hint.includes('drill') || hint.includes('mount') || isSmallCircle) return 'hole';
  return 'pocket';
}

/** Sample a cubic Bézier curve into polyline points */
function sampleCubic(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, steps = 10): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x = mt * mt * mt * x0 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
    const y = mt * mt * mt * y0 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
    out.push([x, y]);
  }
  return out;
}

/** Sample a quadratic Bézier curve */
function sampleQuad(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, steps = 8): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    out.push([mt * mt * x0 + 2 * mt * t * x1 + t * t * x2, mt * mt * y0 + 2 * mt * t * y1 + t * t * y2]);
  }
  return out;
}

/** Parse an SVG path `d` attribute into closed/open polylines */
function parseSvgPath(d: string): [number, number][][] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];
  const polys: [number, number][][] = [];
  let cur: [number, number][] = [];
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  let cmd = '';
  let i = 0;
  const num = () => Number(tokens[i++] ?? 0);
  const hasNum = () => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) cmd = tokens[i++];
    if (cmd === 'Z' || cmd === 'z') {
      if (cur.length >= 3) polys.push(cur);
      cur = [];
      x = sx;
      y = sy;
      continue;
    }
    if (!hasNum()) break;
    if (cmd === 'M' || cmd === 'm') {
      if (cur.length >= 3) polys.push(cur);
      const nx = num();
      const ny = num();
      x = cmd === 'm' ? x + nx : nx;
      y = cmd === 'm' ? y + ny : ny;
      sx = x;
      sy = y;
      cur = [[x, y]];
      cmd = cmd === 'm' ? 'l' : 'L';
    } else if (cmd === 'L' || cmd === 'l') {
      const nx = num();
      const ny = num();
      x = cmd === 'l' ? x + nx : nx;
      y = cmd === 'l' ? y + ny : ny;
      cur.push([x, y]);
    } else if (cmd === 'H' || cmd === 'h') {
      const nx = num();
      x = cmd === 'h' ? x + nx : nx;
      cur.push([x, y]);
    } else if (cmd === 'V' || cmd === 'v') {
      const ny = num();
      y = cmd === 'v' ? y + ny : ny;
      cur.push([x, y]);
    } else if (cmd === 'C' || cmd === 'c') {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x3 = num(), y3 = num();
      const rel = cmd === 'c';
      const ax1 = rel ? x + x1 : x1, ay1 = rel ? y + y1 : y1;
      const ax2 = rel ? x + x2 : x2, ay2 = rel ? y + y2 : y2;
      const ax3 = rel ? x + x3 : x3, ay3 = rel ? y + y3 : y3;
      cur.push(...sampleCubic(x, y, ax1, ay1, ax2, ay2, ax3, ay3));
      x = ax3;
      y = ay3;
    } else if (cmd === 'S' || cmd === 's') {
      const x2 = num(), y2 = num(), x3 = num(), y3 = num();
      const rel = cmd === 's';
      const ax2 = rel ? x + x2 : x2, ay2 = rel ? y + y2 : y2;
      const ax3 = rel ? x + x3 : x3, ay3 = rel ? y + y3 : y3;
      cur.push(...sampleQuad(x, y, ax2, ay2, ax3, ay3));
      x = ax3;
      y = ay3;
    } else if (cmd === 'Q' || cmd === 'q') {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num();
      const rel = cmd === 'q';
      const ax1 = rel ? x + x1 : x1, ay1 = rel ? y + y1 : y1;
      const ax2 = rel ? x + x2 : x2, ay2 = rel ? y + y2 : y2;
      cur.push(...sampleQuad(x, y, ax1, ay1, ax2, ay2));
      x = ax2;
      y = ay2;
    } else if (cmd === 'A' || cmd === 'a') {
      const rx = num(), ry = num(), rot = num(), largeArc = num(), sweep = num(), nx = num(), ny = num();
      const ex = cmd === 'a' ? x + nx : nx;
      const ey = cmd === 'a' ? y + ny : ny;
      cur.push(...sampleSvgArc(x, y, rx, ry, rot, largeArc !== 0, sweep !== 0, ex, ey));
      x = ex;
      y = ey;
    } else {
      i++;
    }
  }
  if (cur.length >= 3) polys.push(cur);
  return polys;
}

/** Sample an SVG elliptical arc (W3C SVG 1.1 endpoint-to-center parameterization) into smooth points */
function sampleSvgArc(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  rotDeg: number,
  largeArc: boolean,
  sweep: boolean,
  x2: number,
  y2: number,
): [number, number][] {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) return [];
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-6 || ry < 1e-6) return [[x2, y2]];

  const phi = (rotDeg * Math.PI) / 180;
  const cosP = Math.cos(phi);
  const sinP = Math.sin(phi);
  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cosP * dx2 + sinP * dy2;
  const y1p = -sinP * dx2 + cosP * dy2;

  // Ensure radii are large enough to reach both endpoints
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = rx2 * y1p2 + ry2 * x1p2;
  const sign = largeArc === sweep ? -1 : 1;
  const k = den > 1e-12 ? sign * Math.sqrt(num / den) : 0;
  const cxp = (k * rx * y1p) / ry;
  const cyp = (-k * ry * x1p) / rx;

  const cx = cosP * cxp - sinP * cyp + (x1 + x2) / 2;
  const cy = sinP * cxp + cosP * cyp + (y1 + y2) / 2;

  const angleVec = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const c = len > 1e-12 ? Math.max(-1, Math.min(1, dot / len)) : 1;
    const a = Math.acos(c);
    return ux * vy - uy * vx < 0 ? -a : a;
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;

  const theta1 = angleVec(1, 0, ux, uy);
  let dTheta = angleVec(ux, uy, vx, vy);
  if (!sweep && dTheta > 0) dTheta -= 2 * Math.PI;
  else if (sweep && dTheta < 0) dTheta += 2 * Math.PI;

  const steps = Math.max(6, Math.min(32, Math.ceil(Math.abs(dTheta) / (Math.PI / 12))));
  const out: [number, number][] = [];
  for (let s = 1; s <= steps; s++) {
    const t = theta1 + (dTheta * s) / steps;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    out.push([cx + cosP * rx * ct - sinP * ry * st, cy + sinP * rx * ct + cosP * ry * st]);
  }
  return out;
}

/** Import an SVG document as a ComponentDef (centred on 0,0 in mm) */
export function importSvgComponent(svgText: string, name: string, defaultHeight = 6.0): ComponentDef | null {
  const svgTag = /<svg\b[^>]*>/i.exec(svgText)?.[0] ?? '';
  const vbRaw = getAttr(svgTag, 'viewBox');
  const wMm = parseSvgUnitToMm(getAttr(svgTag, 'width'));
  const hMm = parseSvgUnitToMm(getAttr(svgTag, 'height'));
  let sx = 25.4 / 96;
  let sy = 25.4 / 96;
  if (vbRaw) {
    const nums = vbRaw.trim().split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums[2] > 0 && nums[3] > 0) {
      if (wMm && hMm) {
        sx = wMm / nums[2];
        sy = hMm / nums[3];
      } else {
        // Common CAD SVG export: viewBox directly in mm when no px width/height
        sx = 1;
        sy = 1;
      }
    }
  }

  interface RawZone {
    role: ZoneRole;
    pts?: [number, number][];
    rect?: { x: number; y: number; w: number; h: number; r: number };
    circle?: { cx: number; cy: number; dia: number };
  }
  const items: RawZone[] = [];

  // <rect>
  for (const m of svgText.matchAll(/<rect\b[^>]*\/?>/gi)) {
    const tag = m[0];
    const x = Number(getAttr(tag, 'x') ?? 0) * sx;
    const y = Number(getAttr(tag, 'y') ?? 0) * sy;
    const w = Number(getAttr(tag, 'width') ?? 0) * sx;
    const h = Number(getAttr(tag, 'height') ?? 0) * sy;
    const rx = Number(getAttr(tag, 'rx') ?? getAttr(tag, 'ry') ?? 0) * sx;
    if (w >= 0.5 && h >= 0.5) {
      items.push({ role: detectSvgRole(tag, false), rect: { x: x + w / 2, y: y + h / 2, w, h, r: Math.max(0, rx) } });
    }
  }
  // <circle>
  for (const m of svgText.matchAll(/<circle\b[^>]*\/?>/gi)) {
    const tag = m[0];
    const cx = Number(getAttr(tag, 'cx') ?? 0) * sx;
    const cy = Number(getAttr(tag, 'cy') ?? 0) * sy;
    const r = Number(getAttr(tag, 'r') ?? 0) * ((sx + sy) / 2);
    if (r >= 0.25) {
      items.push({ role: detectSvgRole(tag, r * 2 <= 4.5), circle: { cx, cy, dia: r * 2 } });
    }
  }
  // <ellipse>
  for (const m of svgText.matchAll(/<ellipse\b[^>]*\/?>/gi)) {
    const tag = m[0];
    const cx = Number(getAttr(tag, 'cx') ?? 0) * sx;
    const cy = Number(getAttr(tag, 'cy') ?? 0) * sy;
    const rx = Number(getAttr(tag, 'rx') ?? 0) * sx;
    const ry = Number(getAttr(tag, 'ry') ?? 0) * sy;
    if (rx >= 0.25 && ry >= 0.25) {
      const pts: [number, number][] = Array.from({ length: 24 }, (_, k) => {
        const a = (2 * Math.PI * k) / 24;
        return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)];
      });
      items.push({ role: detectSvgRole(tag, false), pts });
    }
  }
  // <polygon> / <polyline>
  for (const m of svgText.matchAll(/<poly(?:gon|line)\b[^>]*\/?>/gi)) {
    const tag = m[0];
    const pAttr = getAttr(tag, 'points') ?? '';
    const nums = pAttr.trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    const pts: [number, number][] = [];
    for (let k = 0; k + 1 < nums.length; k += 2) pts.push([nums[k] * sx, nums[k + 1] * sy]);
    if (pts.length >= 3) items.push({ role: detectSvgRole(tag, false), pts });
  }
  // <path>
  for (const m of svgText.matchAll(/<path\b[^>]*\/?>/gi)) {
    const tag = m[0];
    const d = getAttr(tag, 'd') ?? '';
    const role = detectSvgRole(tag, false);
    for (const poly of parseSvgPath(d)) {
      const scaled: [number, number][] = poly.map(([px, py]) => [px * sx, py * sy]);
      if (scaled.length >= 3) items.push({ role, pts: scaled });
    }
  }

  if (!items.length) return null;

  // Compute global bounds across all parsed shapes so everything is centred cleanly on (0, 0)
  const allPts: [number, number][] = [];
  for (const it of items) {
    if (it.rect) {
      allPts.push([it.rect.x - it.rect.w / 2, it.rect.y - it.rect.h / 2], [it.rect.x + it.rect.w / 2, it.rect.y + it.rect.h / 2]);
    } else if (it.circle) {
      allPts.push([it.circle.cx - it.circle.dia / 2, it.circle.cy - it.circle.dia / 2], [it.circle.cx + it.circle.dia / 2, it.circle.cy + it.circle.dia / 2]);
    } else if (it.pts) {
      allPts.push(...it.pts);
    }
  }
  const b = polyBounds(allPts);
  if (b.w < 1 || b.h < 1) return null;
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;

  const zones: ComponentZone[] = [];
  for (const it of items) {
    if (it.rect) {
      zones.push({
        role: it.role,
        shape: { kind: 'rect', w: round2(it.rect.w), h: round2(it.rect.h), ...(it.rect.r > 0 ? { r: round2(it.rect.r) } : {}) },
        x: round2(it.rect.x - cx),
        y: round2(it.rect.y - cy),
        ...(it.role === 'pocket' || it.role === 'hole' ? { z0: 0, z1: defaultHeight } : {}),
      });
    } else if (it.circle) {
      zones.push({
        role: it.role,
        shape: { kind: 'circle', dia: round2(it.circle.dia) },
        x: round2(it.circle.cx - cx),
        y: round2(it.circle.cy - cy),
        ...(it.role === 'pocket' || it.role === 'hole' ? { z0: 0, z1: defaultHeight } : {}),
      });
    } else if (it.pts) {
      const shifted: [number, number][] = it.pts.map(([px, py]) => [px - cx, py - cy]);
      const clean = cleanPolygon(shifted, 120);
      if (clean.length >= 3) {
        zones.push({
          role: it.role,
          shape: { kind: 'poly', pts: clean },
          ...(it.role === 'pocket' || it.role === 'hole' ? { z0: 0, z1: defaultHeight } : {}),
        });
      }
    }
  }

  return {
    id: makeSlug(name, 'svg'),
    name: name.slice(0, 48),
    shortLabel: name.slice(0, 12).toUpperCase(),
    category: 'custom',
    source: 'svg',
    width: round2(b.w),
    depth: round2(b.h),
    height: round2(defaultHeight),
    defaultMount: 'front',
    zones,
  };
}

// =============================================================================
// 3. KiCad Importer (.kicad_mod footprint & .kicad_pcb board)
// =============================================================================

type SExpr = string | SExpr[];

function parseSExpr(text: string): SExpr[] {
  const stack: SExpr[][] = [[]];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch <= ' ') {
      i++;
    } else if (ch === '(') {
      const node: SExpr[] = [];
      stack[stack.length - 1].push(node);
      stack.push(node);
      i++;
    } else if (ch === ')') {
      if (stack.length > 1) stack.pop();
      i++;
    } else if (ch === '"') {
      let s = '';
      i++;
      while (i < n && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < n) i++;
        s += text[i++];
      }
      i++;
      stack[stack.length - 1].push(s);
    } else {
      let s = '';
      while (i < n && text[i] > ' ' && text[i] !== '(' && text[i] !== ')') s += text[i++];
      stack[stack.length - 1].push(s);
    }
  }
  return stack[0];
}

function findChild(node: SExpr[], head: string): SExpr[] | null {
  for (let i = 1; i < node.length; i++) {
    const c = node[i];
    if (Array.isArray(c) && c[0] === head) return c;
  }
  return null;
}

/** Sample a true circular arc through 3 points (KiCad 6+ gr_arc / fp_arc: start, mid, end) */
function sampleThreePointArc(p0: [number, number], p1: [number, number], p2: [number, number]): [number, number][] {
  const [ax, ay] = p0;
  const [bx, by] = p1;
  const [cx, cy] = p2;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-6) return [p0, p1, p2];
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  if (!Number.isFinite(r) || r < 0.05 || r > 5000) return [p0, p1, p2];

  const a0 = Math.atan2(ay - uy, ax - ux);
  const a1 = Math.atan2(by - uy, bx - ux);
  const a2Ang = Math.atan2(cy - uy, cx - ux);
  const normPos = (ang: number) => ((ang % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  // Check whether going CCW (increasing angle) from a0 to a2 passes through a1
  const ccwMid = normPos(a1 - a0);
  const ccwEnd = normPos(a2Ang - a0);
  const sweep = ccwMid <= ccwEnd ? ccwEnd : ccwEnd - 2 * Math.PI;
  const steps = Math.max(6, Math.min(24, Math.ceil(Math.abs(sweep) / (Math.PI / 12))));
  const out: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const ang = a0 + (sweep * i) / steps;
    out.push([ux + r * Math.cos(ang), uy + r * Math.sin(ang)]);
  }
  return out;
}

/** Sample a circular arc given center, start point, and signed sweep angle in degrees (KiCad 5) */
function sampleCenterAngleArc(center: [number, number], start: [number, number], sweepDeg: number): [number, number][] {
  const [ux, uy] = center;
  const r = Math.hypot(start[0] - ux, start[1] - uy);
  if (r < 0.05) return [start];
  const a0 = Math.atan2(start[1] - uy, start[0] - ux);
  const sweep = (sweepDeg * Math.PI) / 180;
  const steps = Math.max(6, Math.min(24, Math.ceil(Math.abs(sweep) / (Math.PI / 12))));
  const out: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const ang = a0 + (sweep * i) / steps;
    out.push([ux + r * Math.cos(ang), uy + r * Math.sin(ang)]);
  }
  return out;
}

/** Chain unordered 2D line segments into closed loop(s) */
function chainSegments(segs: [[number, number], [number, number]][]): [number, number][][] {
  const used = new Uint8Array(segs.length);
  const loops: [number, number][][] = [];
  const near = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.2;

  for (let start = 0; start < segs.length; start++) {
    if (used[start]) continue;
    used[start] = 1;
    const pts: [number, number][] = [segs[start][0], segs[start][1]];
    let progressed = true;
    while (progressed) {
      progressed = false;
      const tail = pts[pts.length - 1];
      if (pts.length >= 3 && near(tail, pts[0])) break;
      for (let j = 0; j < segs.length; j++) {
        if (used[j]) continue;
        if (near(tail, segs[j][0])) {
          used[j] = 1;
          pts.push(segs[j][1]);
          progressed = true;
          break;
        }
        if (near(tail, segs[j][1])) {
          used[j] = 1;
          pts.push(segs[j][0]);
          progressed = true;
          break;
        }
      }
    }
    if (pts.length >= 3) loops.push(pts);
  }
  return loops;
}

/** Import a KiCad footprint (.kicad_mod) or PCB (.kicad_pcb) as a ComponentDef */
export function importKiCadComponent(text: string, name: string, defaultHeight = 6.5): ComponentDef | null {
  const roots = parseSExpr(text);
  const root = roots.find((r): r is SExpr[] => Array.isArray(r) && (r[0] === 'footprint' || r[0] === 'module' || r[0] === 'kicad_pcb'));
  if (!root) return null;

  const isPcb = root[0] === 'kicad_pcb';
  const targetLayers = isPcb ? new Set(['Edge.Cuts']) : new Set(['Edge.Cuts', 'F.CrtYd', 'F.Fab', 'F.SilkS']);

  const segsByLayer = new Map<string, [[number, number], [number, number]][]>();
  const polysByLayer = new Map<string, [number, number][][]>();
  const holes: { x: number; y: number; dia: number }[] = [];

  const pushSeg = (layer: string, a: [number, number], b: [number, number]) => {
    const arr = segsByLayer.get(layer) ?? [];
    arr.push([a, b]);
    segsByLayer.set(layer, arr);
  };
  const pushPoly = (layer: string, pts: [number, number][]) => {
    const arr = polysByLayer.get(layer) ?? [];
    arr.push(pts);
    polysByLayer.set(layer, arr);
  };

  const visit = (node: SExpr[], ox = 0, oy = 0, rotDeg = 0) => {
    const rad = (-rotDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const xf = (x: number, y: number): [number, number] => [ox + x * c - y * s, oy + x * s + y * c];

    for (let i = 1; i < node.length; i++) {
      const child = node[i];
      if (!Array.isArray(child) || typeof child[0] !== 'string') continue;
      const head = child[0];

      if (head === 'footprint' || head === 'module') {
        const at = findChild(child, 'at');
        const fx = at ? Number(at[1]) : 0;
        const fy = at ? Number(at[2]) : 0;
        const fr = at && at.length >= 4 ? Number(at[3]) : 0;
        visit(child, ox + fx, oy + fy, rotDeg + (Number.isFinite(fr) ? fr : 0));
        continue;
      }

      if (head === 'pad') {
        const padType = String(child[2] ?? '');
        if (padType === 'np_thru_hole' || padType === 'thru_hole') {
          const at = findChild(child, 'at');
          const drill = findChild(child, 'drill');
          const dia = drill ? Number(drill[1] === 'oval' ? drill[2] : drill[1]) : 0;
          if (at && Number.isFinite(dia) && dia >= 1.4) {
            const [hx, hy] = xf(Number(at[1]), Number(at[2]));
            holes.push({ x: hx, y: hy, dia });
          }
        }
        continue;
      }

      const layerNode = findChild(child, 'layer');
      const layer = layerNode ? String(layerNode[1] ?? '') : '';
      if (!targetLayers.has(layer)) continue;

      if (head === 'gr_line' || head === 'fp_line') {
        const st = findChild(child, 'start');
        const en = findChild(child, 'end');
        if (st && en) pushSeg(layer, xf(Number(st[1]), Number(st[2])), xf(Number(en[1]), Number(en[2])));
      } else if (head === 'gr_rect' || head === 'fp_rect') {
        const st = findChild(child, 'start');
        const en = findChild(child, 'end');
        if (st && en) {
          const x0 = Number(st[1]), y0 = Number(st[2]);
          const x1 = Number(en[1]), y1 = Number(en[2]);
          pushPoly(layer, [xf(x0, y0), xf(x1, y0), xf(x1, y1), xf(x0, y1)]);
        }
      } else if (head === 'gr_circle' || head === 'fp_circle') {
        const ce = findChild(child, 'center');
        const en = findChild(child, 'end');
        if (ce && en) {
          const cx = Number(ce[1]), cy = Number(ce[2]);
          const r = Math.hypot(Number(en[1]) - cx, Number(en[2]) - cy);
          if (r >= 0.4) {
            const pts: [number, number][] = Array.from({ length: 24 }, (_, k) => {
              const a = (2 * Math.PI * k) / 24;
              return xf(cx + r * Math.cos(a), cy + r * Math.sin(a));
            });
            pushPoly(layer, pts);
          }
        }
      } else if (head === 'gr_poly' || head === 'fp_poly') {
        const ptsNode = findChild(child, 'pts');
        if (ptsNode) {
          const pts: [number, number][] = [];
          for (let k = 1; k < ptsNode.length; k++) {
            const xy = ptsNode[k];
            if (Array.isArray(xy) && xy[0] === 'xy') pts.push(xf(Number(xy[1]), Number(xy[2])));
          }
          if (pts.length >= 3) pushPoly(layer, pts);
        }
      } else if (head === 'gr_arc' || head === 'fp_arc') {
        const st = findChild(child, 'start');
        const mid = findChild(child, 'mid');
        const en = findChild(child, 'end');
        const angNode = findChild(child, 'angle');
        if (st && mid && en) {
          const pts = sampleThreePointArc(
            xf(Number(st[1]), Number(st[2])),
            xf(Number(mid[1]), Number(mid[2])),
            xf(Number(en[1]), Number(en[2])),
          );
          for (let k = 0; k + 1 < pts.length; k++) pushSeg(layer, pts[k], pts[k + 1]);
        } else if (st && en && angNode) {
          // Legacy KiCad 5 arc: start = center, end = arc start point, angle = sweep in degrees
          const center = xf(Number(st[1]), Number(st[2]));
          const pStart = xf(Number(en[1]), Number(en[2]));
          const sweepDeg = Number(angNode[1]);
          if (Number.isFinite(sweepDeg) && Math.abs(sweepDeg) > 0.1) {
            const pts = sampleCenterAngleArc(center, pStart, sweepDeg);
            for (let k = 0; k + 1 < pts.length; k++) pushSeg(layer, pts[k], pts[k + 1]);
          }
        }
      }
    }
  };

  visit(root);

  // Pick the highest-priority layer that has outline geometry
  const priority = isPcb ? ['Edge.Cuts'] : ['Edge.Cuts', 'F.CrtYd', 'F.Fab', 'F.SilkS'];
  let outlineLoops: [number, number][][] = [];
  for (const lyr of priority) {
    const polys = [...(polysByLayer.get(lyr) ?? []), ...chainSegments(segsByLayer.get(lyr) ?? [])];
    if (polys.length) {
      outlineLoops = polys;
      break;
    }
  }

  // Fallback to bounding box of all segments/holes if outline was open
  if (!outlineLoops.length) {
    const allPts: [number, number][] = [];
    for (const segs of segsByLayer.values()) for (const [a, b] of segs) allPts.push(a, b);
    for (const h of holes) allPts.push([h.x - h.dia, h.y - h.dia], [h.x + h.dia, h.y + h.dia]);
    if (allPts.length < 2) return null;
    const b = polyBounds(allPts);
    outlineLoops = [[[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]]];
  }

  // Pick the largest loop as outer footprint
  outlineLoops.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
  const outer = outlineLoops[0];
  const b = polyBounds(outer);
  if (b.w < 1 || b.h < 1) return null;
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;

  const shiftedOuter = cleanPolygon(
    outer.map(([x, y]) => [x - cx, y - cy]),
    120,
  );
  if (shiftedOuter.length < 3) return null;

  const zones: ComponentZone[] = [
    { role: 'pocket', shape: { kind: 'poly', pts: shiftedOuter }, z0: 0, z1: round2(defaultHeight) },
  ];

  // Group mounting holes by rounded diameter
  const byDia = new Map<number, [number, number][]>();
  for (const h of holes) {
    const d = round2(h.dia);
    const arr = byDia.get(d) ?? [];
    arr.push([round2(h.x - cx), round2(h.y - cy)]);
    byDia.set(d, arr);
  }
  for (const [dia, pts] of byDia) {
    zones.push({ role: 'hole', shape: { kind: 'holes', pts, dia }, z0: 0, z1: round2(defaultHeight) });
  }

  const fpName = typeof root[1] === 'string' && !isPcb ? root[1].split(':').pop() || name : name;
  return {
    id: makeSlug(fpName, 'kicad'),
    name: fpName.slice(0, 48),
    shortLabel: fpName.slice(0, 12).toUpperCase(),
    category: 'custom',
    source: 'kicad',
    width: round2(b.w),
    depth: round2(b.h),
    height: round2(defaultHeight),
    defaultMount: 'back',
    zones,
  };
}

// =============================================================================
// 4. 3D Model Importer (STL / OBJ via host.slice -> multi-Z contoured pockets)
// =============================================================================

export function import3dModelComponent(modelId: string, name: string, sliceStepMm = 3.0): ComponentDef | null {
  if (!modelId) return null;
  // Probe bounds first with a single slice at 0
  let probe: ReturnType<typeof host.slice>;
  try {
    probe = host.slice({ model: modelId, up: 'z', heights: [0] });
  } catch {
    return null;
  }
  const min = probe.min;
  const max = probe.max;
  const w = max[0] - min[0];
  const d = max[1] - min[1];
  const h = max[2] - min[2];
  if (w < 1 || d < 1 || h < 0.3) return null;

  const step = Math.max(1.0, Math.min(6.0, sliceStepMm));
  const sliceCount = Math.max(1, Math.min(12, Math.ceil(h / step)));
  const bandH = h / sliceCount;
  const heights: number[] = [];
  for (let i = 0; i < sliceCount; i++) {
    heights.push(min[2] + (i + 0.5) * bandH);
  }

  let sliced: ReturnType<typeof host.slice>;
  try {
    sliced = host.slice({ model: modelId, up: 'z', heights });
  } catch {
    return null;
  }

  const cx = (min[0] + max[0]) / 2;
  const cy = (min[1] + max[1]) / 2;
  const zones: ComponentZone[] = [];

  for (let i = 0; i < sliced.layers.length; i++) {
    const lyr = sliced.layers[i];
    const cleaned = host.region({ op: 'clean', a: lyr.region, minArea: 2.0 });
    const z0 = round2(i * bandH);
    const z1 = round2((i + 1) * bandH);
    for (const flat of cleaned.polys) {
      if (flat.length < 6) continue;
      const pts: [number, number][] = [];
      for (let k = 0; k + 1 < flat.length; k += 2) {
        // Slice space: X right, Y back; 2D enclosure space: X right, Y down
        pts.push([flat[k] - cx, -(flat[k + 1] - cy)]);
      }
      const poly = cleanPolygon(pts, 64);
      if (poly.length >= 3 && Math.abs(signedArea(poly)) > 1.5) {
        zones.push({ role: 'pocket', shape: { kind: 'poly', pts: poly }, z0, z1 });
      }
    }
  }

  if (!zones.length) {
    zones.push({ role: 'pocket', shape: { kind: 'rect', w: round2(w), h: round2(d), r: 0.8 }, z0: 0, z1: round2(h) });
  }

  return {
    id: makeSlug(name, 'm3d'),
    name: name.slice(0, 48),
    shortLabel: name.slice(0, 12).toUpperCase(),
    category: 'custom',
    source: 'model3d',
    width: round2(w),
    depth: round2(d),
    height: round2(h),
    defaultMount: 'back',
    zones,
  };
}

// =============================================================================
// 5. Canvas Selection Importer
// =============================================================================

export function importSelectionComponent(selection: Selected[] | undefined, defaultHeight = 6.0): ComponentDef | null {
  if (!selection?.length) return null;
  const polys: [number, number][][] = [];
  let label = '';
  for (const obj of selection) {
    if (!label && obj.name) label = obj.name;
    for (const p of obj.polys) {
      if (p.length >= 3) polys.push(p.map((q) => [q.x, q.y]));
    }
  }
  if (!polys.length) return null;
  polys.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));

  const b = polyBounds(polys.flat());
  if (b.w < 1 || b.h < 1) return null;
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;

  const zones: ComponentZone[] = [];
  const outer = cleanPolygon(
    polys[0].map(([x, y]) => [x - cx, y - cy]),
    100,
  );
  if (outer.length < 3) return null;
  zones.push({ role: 'pocket', shape: { kind: 'poly', pts: outer }, z0: 0, z1: round2(defaultHeight) });

  // Secondary smaller polygons in selection become mounting holes (if small) or front openings
  for (let i = 1; i < polys.length && i < 32; i++) {
    const shifted = cleanPolygon(
      polys[i].map(([x, y]) => [x - cx, y - cy]),
      64,
    );
    if (shifted.length < 3) continue;
    const sb = polyBounds(shifted);
    const isSmallHole = sb.w <= 6 && sb.h <= 6 && Math.abs(sb.w - sb.h) < 0.8;
    if (isSmallHole) {
      zones.push({
        role: 'hole',
        shape: { kind: 'circle', dia: round2((sb.w + sb.h) / 2) },
        x: round2((sb.minX + sb.maxX) / 2),
        y: round2((sb.minY + sb.maxY) / 2),
        z0: 0,
        z1: round2(defaultHeight),
      });
    } else {
      zones.push({ role: 'front', shape: { kind: 'poly', pts: shifted } });
    }
  }

  const name = (label || 'Canvas Part').slice(0, 48);
  return {
    id: makeSlug(name, 'sel'),
    name,
    shortLabel: name.slice(0, 12).toUpperCase(),
    category: 'custom',
    source: 'selection',
    width: round2(b.w),
    depth: round2(b.h),
    height: round2(defaultHeight),
    defaultMount: 'front',
    zones,
  };
}
