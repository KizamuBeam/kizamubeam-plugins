// Pure hybrid Z-layer stack planner, list parsers/writers, component resolution, and validation
// for org.kizamubeam.custom-case. No host geometry calls here so planning stays fast and unit-testable.
import type { Issue } from '../../../sdk/ts';
import { BOLT_LENGTHS, FASTENERS, getBuiltin } from './catalog';
import { contourEdgeByDir, contourLanyardPoint, nearestContourEdge, polyBounds, readContour, signedDistToPoly } from './contour';
import { normalizeComponentDef } from './importers';
import type {
  BackNotchMode,
  CableChannel,
  CasePlan,
  ComponentDef,
  ComponentHoldMode,
  FastenerKind,
  FastenerPoint,
  FastenerSize,
  InteriorStyle,
  LanyardPos,
  LayerSpec,
  MountRef,
  NutMode,
  P,
  PlacedComponent,
  PlateStyle,
  PortDir,
  ResolvedComponent,
  UserLibEntry,
} from './types';

const Z_EPS = 0.05;
const VALID_MOUNTS = new Set<MountRef>(['front', 'back', 'custom']);
const VALID_HOLDS = new Set<ComponentHoldMode>(['auto', 'tabs', 'cradle', 'tabs_shelf', 'cradle_shelf', 'none']);
const VALID_INTERIOR = new Set<InteriorStyle>(['pockets', 'hollow_tabs', 'hollow_cradle']);
const VALID_FKINDS = new Set<FastenerKind>(['hidden_back', 'through', 'insert', 'dowel', 'magnet']);
const VALID_FSIZES = new Set<FastenerSize>(['m2', 'm25', 'm3', 'd3', 'd4', 'mag5', 'mag6']);
const VALID_NUTS = new Set<NutMode>(['none', 'inner', 'back', 'front']);
const VALID_PLATES = new Set<PlateStyle>(['solid', 'vent_slots', 'vent_hex', 'none']);
const VALID_NOTCH = new Set<BackNotchMode>(['auto', 'bottom', 'top', 'left', 'right', 'none']);
const VALID_LANYARD = new Set<LanyardPos>(['none', 'top_left', 'top_right', 'bottom_left', 'bottom_right', 'top_center']);

export const roundHalf = (v: number) => Math.round(v * 2) / 2;
export const round2 = (v: number) => Math.round(v * 100) / 100;

/** Resolve effective retainer and backing-layer support mode for a component in hollow interiors */
export function resolveHoldMode(
  hold: ComponentHoldMode | undefined,
  interiorStyle: InteriorStyle,
): { kind: 'tabs' | 'cradle' | 'none'; backing: 'none' | 'lips' | 'shelf' } {
  const h: ComponentHoldMode = hold && VALID_HOLDS.has(hold) ? hold : 'auto';
  if (h === 'none') return { kind: 'none', backing: 'none' };
  if (h === 'tabs') return { kind: 'tabs', backing: 'none' };
  if (h === 'cradle') return { kind: 'cradle', backing: 'none' };
  if (h === 'tabs_shelf') return { kind: 'tabs', backing: 'shelf' };
  if (h === 'cradle_shelf') return { kind: 'cradle', backing: 'shelf' };
  // 'auto': follow case interiorStyle with minimal corner Z-stop lips on the backing layer
  return { kind: interiorStyle === 'hollow_cradle' ? 'cradle' : 'tabs', backing: 'lips' };
}

/** Parse UserLibEntry[] from persisted userLibrary data parameter */
export function readUserLibrary(raw: string): UserLibEntry[] {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    const out: UserLibEntry[] = [];
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      const obj = r as Record<string, unknown>;
      const def = normalizeComponentDef(obj.def ?? obj, String(obj.name ?? 'Custom'), (obj.source as UserLibEntry['source']) ?? 'json');
      if (!def) continue;
      // Honour inline edits to name / height from the dialog list columns
      if (typeof obj.name === 'string' && obj.name.trim()) def.name = obj.name.trim().slice(0, 48);
      if (Number.isFinite(Number(obj.height)) && Number(obj.height) >= 0.5) def.height = round2(Number(obj.height));
      out.push({
        id: typeof obj.id === 'string' && obj.id ? obj.id : def.id,
        name: def.name,
        source: def.source ?? 'json',
        width: def.width,
        depth: def.depth,
        height: def.height,
        def,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeUserLibrary(entries: UserLibEntry[]): string {
  return JSON.stringify(entries);
}

/** Parse PlacedComponent[] from components data parameter */
export function readComponents(raw: string): PlacedComponent[] {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    const out: PlacedComponent[] = [];
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      const obj = r as Record<string, unknown>;
      const id = typeof obj.id === 'string' && obj.id ? obj.id : 'free_rect';
      const x = Number(obj.x ?? 0);
      const y = Number(obj.y ?? 0);
      const rot = Number(obj.rot ?? 0);
      const zOffset = Number(obj.zOffset ?? 0);
      const w = Number(obj.w ?? 0);
      const h = Number(obj.h ?? 0);
      if (![x, y, rot, zOffset].every(Number.isFinite)) continue;
      const hold: ComponentHoldMode = VALID_HOLDS.has(obj.hold as ComponentHoldMode) ? (obj.hold as ComponentHoldMode) : 'auto';
      const customDef = obj.customDef ? normalizeComponentDef(obj.customDef, String(obj.label ?? id), 'json') ?? undefined : undefined;
      out.push({
        id,
        label: typeof obj.label === 'string' ? obj.label.slice(0, 18) : id.slice(0, 12),
        x: round2(x),
        y: round2(y),
        rot: round2(((rot % 360) + 360) % 360),
        mount: VALID_MOUNTS.has(obj.mount as MountRef) ? (obj.mount as MountRef) : 'front',
        zOffset: round2(zOffset),
        w: Number.isFinite(w) && w > 0 ? round2(w) : 0,
        h: Number.isFinite(h) && h > 0 ? round2(h) : 0,
        hold,
        ...(customDef ? { customDef } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeComponents(list: PlacedComponent[]): string {
  return JSON.stringify(list);
}

/** Parse CableChannel[] from channels data parameter */
export function readChannels(raw: string): CableChannel[] {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    const out: CableChannel[] = [];
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      const obj = r as Record<string, unknown>;
      const x = Number(obj.x ?? 0);
      const y = Number(obj.y ?? 0);
      const len = Number(obj.len ?? 12);
      const w = Number(obj.w ?? 4);
      const rot = Number(obj.rot ?? 0);
      const z0 = Number(obj.z0 ?? 0);
      const z1 = Number(obj.z1 ?? 4);
      if (![x, y, len, w, rot, z0, z1].every(Number.isFinite)) continue;
      out.push({
        name: typeof obj.name === 'string' ? obj.name.slice(0, 16) : '',
        kind: obj.kind === 'port' ? 'port' : 'channel',
        x: round2(x),
        y: round2(y),
        len: Math.max(1, round2(len)),
        w: Math.max(1, round2(w)),
        rot: round2(((rot % 360) + 360) % 360),
        z0: round2(z0),
        z1: round2(z1),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeChannels(list: CableChannel[]): string {
  return JSON.stringify(list);
}

/** Parse FastenerPoint[] from fasteners data parameter */
export function readFasteners(raw: string): FastenerPoint[] {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    const out: FastenerPoint[] = [];
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      const obj = r as Record<string, unknown>;
      const x = Number(obj.x ?? 0);
      const y = Number(obj.y ?? 0);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      out.push({
        name: typeof obj.name === 'string' ? obj.name.slice(0, 12) : '',
        kind: VALID_FKINDS.has(obj.kind as FastenerKind) ? (obj.kind as FastenerKind) : 'hidden_back',
        size: VALID_FSIZES.has(obj.size as FastenerSize) ? (obj.size as FastenerSize) : 'm25',
        x: round2(x),
        y: round2(y),
        nut: VALID_NUTS.has(obj.nut as NutMode) ? (obj.nut as NutMode) : 'inner',
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeFasteners(list: FastenerPoint[]): string {
  return JSON.stringify(list);
}

/** Resolve a component id across built-in catalog -> persisted user library -> project-embedded customDef */
export function resolveDef(placed: PlacedComponent, userLib: UserLibEntry[]): ComponentDef {
  const builtin = getBuiltin(placed.id);
  if (builtin) return builtin;
  const fromLib = userLib.find((e) => e.id === placed.id);
  if (fromLib) return fromLib.def;
  if (placed.customDef) return placed.customDef;
  return getBuiltin('free_rect')!;
}

/** Effective bounding footprint radius of a rotated component */
export function rotatedBBox(w: number, d: number, rotDeg: number): { w: number; h: number } {
  const rad = (rotDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  return { w: w * c + d * s, h: w * s + d * c };
}

/** Check if a Z interval overlaps a middle layer's cavity Z interval */
export function zOverlapsLayer(z0: number, z1: number, layer: LayerSpec): boolean {
  if (layer.kind !== 'middle') return false;
  return z1 > layer.zCav0 + Z_EPS && z0 < layer.zCav1 - Z_EPS;
}

/** Compute the complete vertical layer stack, resolved components, and structural checks */
export function planCase(p: P): { plan: CasePlan; issues: Issue[] } {
  const issues: Issue[] = [];
  const contour = readContour(p.contour, p.contourScale);
  const contourBox = polyBounds(contour);
  const contourRadius = contour.length ? Math.max(...contour.map(([x, y]) => Math.hypot(x, y))) : 0;

  if (contour.length < 3 || contourBox.w < 10 || contourBox.h < 10) {
    issues.push({ level: 'error', code: 'contour-missing' });
  }

  const t = Math.max(0.5, Number(p.thickness) || 3);
  const kerf = Math.max(0, Number(p.kerf) || 0);
  const fitPlay = Number.isFinite(Number(p.fitPlay)) ? Number(p.fitPlay) : 0.15;
  const minWall = Math.max(1.5, Number(p.minWall) || 3.0);

  const frontStyle: PlateStyle = VALID_PLATES.has(p.frontStyle as PlateStyle) ? (p.frontStyle as PlateStyle) : 'solid';
  const backStyle: PlateStyle = VALID_PLATES.has(p.backStyle as PlateStyle) ? (p.backStyle as PlateStyle) : 'solid';
  const hasFront = frontStyle !== 'none';
  const hasBack = backStyle !== 'none';

  const userLib = readUserLibrary(p.userLibrary);
  const placedList = readComponents(p.components);
  const channels = readChannels(p.channels);
  const fasteners = readFasteners(p.fasteners);

  // Determine minimum required cavity depth from all components and channels
  let requiredDepth = Math.max(t, (Number(p.minMiddleLayers) || 1) * t);
  let maxFrontDepth = 0;
  let maxBackDepth = 0;

  const preResolved = placedList.map((placed, index) => {
    const def = resolveDef(placed, userLib);
    const isScalable = def.zones.some((z) => z.scalable);
    const effW = isScalable && placed.w > 0 ? placed.w : def.width;
    const effD = isScalable && placed.h > 0 ? placed.h : def.id === 'free_round' && placed.w > 0 ? placed.w : def.depth;
    // Extra recess depth for acrylic window if enabled
    const acrylicExtra = p.generateAcrylic && def.acrylicWindow ? t : 0;
    const span = def.height + (placed.mount === 'front' ? acrylicExtra : 0);
    if (placed.mount === 'front') maxFrontDepth = Math.max(maxFrontDepth, Math.max(0, placed.zOffset) + span);
    else if (placed.mount === 'back') maxBackDepth = Math.max(maxBackDepth, Math.max(0, placed.zOffset) + def.height);
    else requiredDepth = Math.max(requiredDepth, Math.max(0, placed.zOffset) + def.height);
    return { index, placed, def, effW, effD };
  });

  // Check if any front-mounted and back-mounted components overlap in XY — if so, stack their Z depths!
  let stackedOverlapDepth = 0;
  for (const a of preResolved) {
    if (a.placed.mount !== 'front') continue;
    const ab = rotatedBBox(a.effW, a.effD, a.placed.rot);
    for (const b of preResolved) {
      if (b.placed.mount !== 'back') continue;
      const bb = rotatedBBox(b.effW, b.effD, b.placed.rot);
      const overlapX = Math.abs(a.placed.x - b.placed.x) < (ab.w + bb.w) / 2 - 0.5;
      const overlapY = Math.abs(a.placed.y - b.placed.y) < (ab.h + bb.h) / 2 - 0.5;
      if (overlapX && overlapY) {
        const aDepth = Math.max(0, a.placed.zOffset) + a.def.height + (p.generateAcrylic && a.def.acrylicWindow ? t : 0);
        const bDepth = Math.max(0, b.placed.zOffset) + b.def.height;
        stackedOverlapDepth = Math.max(stackedOverlapDepth, aDepth + bDepth);
      }
    }
  }

  for (const ch of channels) {
    if (ch.z1 <= ch.z0) {
      issues.push({ key: 'channels', level: 'error', code: 'channel-z-order', values: { name: ch.name || 'CH' } });
    }
    requiredDepth = Math.max(requiredDepth, ch.z1);
  }

  requiredDepth = Math.max(requiredDepth, maxFrontDepth, maxBackDepth, stackedOverlapDepth);
  const middleCount = Math.max(1, Math.ceil((requiredDepth - Z_EPS) / t), Math.round(Number(p.minMiddleLayers) || 1)) + Math.max(0, Math.round(Number(p.extraLayers) || 0));
  const totalLayers = (hasFront ? 1 : 0) + middleCount + (hasBack ? 1 : 0);
  if (totalLayers > 36) {
    issues.push({ key: 'thickness', level: 'error', code: 'too-many-layers', values: { n: totalLayers } });
  }

  const cavityDepth = middleCount * t;
  const totalHeight = totalLayers * t;

  // Build layers from L1 (front) -> middle -> Ln (back)
  // 3D poses: back plate sits at Z = 0, front plate sits at top Z = totalHeight - t .. totalHeight
  const layers: LayerSpec[] = [];
  let num = 1;
  if (hasFront) {
    layers.push({
      num: num++,
      key: 'front',
      kind: 'front',
      zFront0: 0,
      zFront1: t,
      zCav0: -t,
      zCav1: 0,
      zWorld0: totalHeight - t,
      zWorld1: totalHeight,
    });
  }
  const frontOff = hasFront ? t : 0;
  for (let i = 0; i < middleCount; i++) {
    const zCav0 = i * t;
    const zCav1 = (i + 1) * t;
    const zFront0 = frontOff + zCav0;
    const zFront1 = frontOff + zCav1;
    layers.push({
      num: num++,
      key: `mid_${i + 1}`,
      kind: 'middle',
      zFront0,
      zFront1,
      zCav0,
      zCav1,
      zWorld0: totalHeight - zFront1,
      zWorld1: totalHeight - zFront0,
    });
  }
  if (hasBack) {
    layers.push({
      num: num++,
      key: 'back',
      kind: 'back',
      zFront0: frontOff + cavityDepth,
      zFront1: frontOff + cavityDepth + t,
      zCav0: cavityDepth,
      zCav1: cavityDepth + t,
      zWorld0: 0,
      zWorld1: t,
    });
  }

  // Finalize component Z intervals and touched layer numbers
  let acrylicCount = 0;
  const components: ResolvedComponent[] = preResolved.map(({ index, placed, def, effW, effD }) => {
    const hasAcrylic = Boolean(p.generateAcrylic && def.acrylicWindow);
    if (hasAcrylic) acrylicCount++;
    let zCav0: number;
    let zCav1: number;
    if (placed.mount === 'front') {
      zCav0 = Math.max(0, placed.zOffset);
      zCav1 = zCav0 + def.height + (hasAcrylic ? t : 0);
    } else if (placed.mount === 'back') {
      zCav1 = Math.max(0.5, cavityDepth - Math.max(0, placed.zOffset));
      zCav0 = Math.max(0, zCav1 - def.height);
    } else {
      zCav0 = Math.max(0, placed.zOffset);
      zCav1 = zCav0 + def.height;
    }

    const touched = new Set<number>();
    const hasFrontZone = def.zones.some((z) => z.role === 'front');
    const hasBackZone = def.zones.some((z) => z.role === 'back');
    for (const l of layers) {
      if (l.kind === 'front' && hasFrontZone) touched.add(l.num);
      if (l.kind === 'back' && hasBackZone) touched.add(l.num);
      if (l.kind === 'middle' && zOverlapsLayer(zCav0, zCav1, l)) touched.add(l.num);
    }
    return {
      index,
      placed,
      def,
      effW,
      effD,
      zCav0: round2(zCav0),
      zCav1: round2(zCav1),
      layerNums: [...touched].sort((a, b) => a - b),
    };
  });

  // Geometry clearance checks against contour & fasteners
  if (contour.length >= 3) {
    for (const rc of components) {
      const box = rotatedBBox(rc.effW, rc.effD, rc.placed.rot);
      const corners: [number, number][] = [
        [rc.placed.x - box.w / 2, rc.placed.y - box.h / 2],
        [rc.placed.x + box.w / 2, rc.placed.y - box.h / 2],
        [rc.placed.x + box.w / 2, rc.placed.y + box.h / 2],
        [rc.placed.x - box.w / 2, rc.placed.y + box.h / 2],
      ];
      const minD = Math.min(...corners.map(([cx, cy]) => signedDistToPoly(cx, cy, contour)));
      if (minD < 0.5) {
        issues.push({ key: 'components', level: 'warn', code: 'comp-outside', values: { name: rc.placed.label || rc.def.name } });
      } else if (minD < minWall - 0.1) {
        issues.push({ key: 'components', level: 'warn', code: 'comp-thin-wall', values: { name: rc.placed.label || rc.def.name, min: round2(minWall) } });
      }
    }

    for (const f of fasteners) {
      const spec = FASTENERS[f.size] ?? FASTENERS.m25;
      const hexR = f.nut !== 'none' && spec.nutAF > 0 ? (spec.nutAF + fitPlay) / (2 * Math.cos(Math.PI / 6)) : (spec.holeDia + fitPlay) / 2;
      const d = signedDistToPoly(f.x, f.y, contour);
      if (d < hexR + 0.8) {
        issues.push({ key: 'fasteners', level: 'warn', code: 'fastener-outside', values: { name: f.name || 'S' } });
      }
      // Warn if a fastener collides with a component cavity
      for (const rc of components) {
        const box = rotatedBBox(rc.effW, rc.effD, rc.placed.rot);
        const dx = Math.max(0, Math.abs(f.x - rc.placed.x) - box.w / 2);
        const dy = Math.max(0, Math.abs(f.y - rc.placed.y) - box.h / 2);
        if (Math.hypot(dx, dy) < hexR + 0.8) {
          issues.push({ key: 'fasteners', level: 'warn', code: 'fastener-hits-comp', values: { name: f.name || 'S', comp: rc.placed.label || rc.def.name } });
          break;
        }
      }
    }
  }

  // Resolve removable back-cover fingernail pry notch ('auto' enables it when any magnet fastener is used)
  const backNotchMode: BackNotchMode = VALID_NOTCH.has(p.backNotch as BackNotchMode) ? (p.backNotch as BackNotchMode) : 'auto';
  const hasMagnet = fasteners.some((f) => f.kind === 'magnet');
  const notchDir: 'bottom' | 'top' | 'left' | 'right' | null =
    !hasBack || backNotchMode === 'none'
      ? null
      : backNotchMode === 'auto'
        ? hasMagnet
          ? 'bottom'
          : null
        : backNotchMode;
  let backNotchPoint: CasePlan['backNotchPoint'] = null;
  if (notchDir && contour.length >= 3) {
    const hit = contourEdgeByDir(contour, notchDir);
    if (hit) backNotchPoint = { ...hit, r: 4.5 };
  }

  // Resolve lanyard / keychain eyelet position inside freeform contour
  const lanyardPos: LanyardPos = VALID_LANYARD.has(p.lanyard as LanyardPos) ? (p.lanyard as LanyardPos) : 'none';
  const lanyardDia = Math.max(2.0, Math.min(10.0, Number(p.lanyardDia) || 4.0));
  let lanyardHole: CasePlan['lanyardHole'] = null;
  if (lanyardPos !== 'none' && contour.length >= 3) {
    const inset = Math.max(minWall, 2.5) + lanyardDia / 2;
    const pt = contourLanyardPoint(contour, lanyardPos, inset);
    if (pt) lanyardHole = { ...pt, dia: round2(lanyardDia) };
  }

  const pinClearance = p.pinClearance !== false;
  const interiorStyle: InteriorStyle = VALID_INTERIOR.has(p.interiorStyle as InteriorStyle) ? (p.interiorStyle as InteriorStyle) : 'pockets';
  const shellWall = Math.max(2.0, Math.min(15.0, Number(p.shellWall) || Math.max(minWall, 3.5)));
  const ribWidth = Math.max(1.8, Math.min(8.0, Number(p.ribWidth) || 2.8));

  // Recommend metric bolt length if any bolt fasteners are present
  let recommendedBoltLength: number | null = null;
  const boltFastener = fasteners.find((f) => (f.kind === 'through' || f.kind === 'hidden_back' || f.kind === 'insert') && FASTENERS[f.size]?.isBolt);
  if (boltFastener) {
    const spec = FASTENERS[boltFastener.size];
    const span = boltFastener.kind === 'hidden_back' && hasFront ? totalHeight - t : totalHeight;
    const minLen = span + (boltFastener.nut === 'none' ? spec.nutH : 0.5);
    recommendedBoltLength = BOLT_LENGTHS.find((l) => l >= minLen) ?? Math.ceil(minLen / 5) * 5;
  }

  return {
    plan: {
      contour,
      contourBox,
      contourRadius,
      thickness: t,
      kerf,
      fitPlay,
      minWall,
      interiorStyle,
      shellWall: round2(shellWall),
      ribWidth: round2(ribWidth),
      hasFront,
      hasBack,
      frontStyle,
      backStyle,
      backNotchPoint,
      lanyardHole,
      pinClearance,
      middleCount,
      cavityDepth: round2(cavityDepth),
      totalHeight: round2(totalHeight),
      layers,
      components,
      channels,
      fasteners,
      acrylicCount,
      recommendedBoltLength,
    },
    issues,
  };
}

/** Layer numbers touched by a cable channel / edge port */
export function channelLayerNums(ch: CableChannel, plan: CasePlan): number[] {
  return plan.layers.filter((l) => zOverlapsLayer(ch.z0, ch.z1, l)).map((l) => l.num);
}

const PORT_DIR_DEG: Record<PortDir, number> = { right: 0, bottom: 90, left: 180, top: 270 };

/**
 * Align a placed component to the nearest (possibly slanted) outer contour edge:
 * - If the component has a 'port' zone, rotates it so the port points perpendicularly outward through the edge
 *   and positions it flush inside the wall margin.
 * - Otherwise rotates it parallel to the edge and tucks it inside minWall.
 */
export function alignComponentToEdge(
  placed: PlacedComponent,
  def: ComponentDef,
  contour: readonly [number, number][],
  minWall: number,
): PlacedComponent | null {
  const hit = nearestContourEdge(placed.x, placed.y, contour);
  if (!hit) return null;
  const portZone = def.zones.find((z) => z.role === 'port');
  const effW = def.zones.some((z) => z.scalable) && placed.w > 0 ? placed.w : def.width;
  const effD = def.zones.some((z) => z.scalable) && placed.h > 0 ? placed.h : def.depth;

  let rot: number;
  let halfAlongNormal: number;
  let wallInset: number;
  if (portZone) {
    const dir: PortDir = portZone.dir ?? 'bottom';
    rot = ((hit.normalDeg - PORT_DIR_DEG[dir]) % 360 + 360) % 360;
    halfAlongNormal = dir === 'top' || dir === 'bottom' ? effD / 2 : effW / 2;
    // Boards with edge ports sit close to the wall so the connector sits near the outer edge
    wallInset = Math.max(1.5, Math.min(minWall, 2.5));
  } else {
    rot = hit.tangentDeg;
    halfAlongNormal = effD / 2;
    wallInset = Math.max(2.0, minWall);
  }
  const offsetInward = halfAlongNormal + wallInset;
  return {
    ...placed,
    x: round2(hit.x - hit.nx * offsetInward),
    y: round2(hit.y - hit.ny * offsetInward),
    rot: round2(rot),
  };
}

/**
 * Align a cable channel or free edge port to the nearest contour edge:
 * - 'port': points perpendicularly outward through the edge.
 * - 'channel': runs parallel to the edge at minWall distance inside.
 */
export function alignChannelToEdge(
  ch: CableChannel,
  contour: readonly [number, number][],
  minWall: number,
): CableChannel | null {
  const hit = nearestContourEdge(ch.x, ch.y, contour);
  if (!hit) return null;
  if (ch.kind === 'port') {
    const inset = Math.max(1.0, Math.min(minWall, 2.5));
    return {
      ...ch,
      x: round2(hit.x - hit.nx * inset),
      y: round2(hit.y - hit.ny * inset),
      rot: round2(hit.normalDeg),
    };
  }
  const inset = Math.max(2.0, minWall) + ch.w / 2;
  return {
    ...ch,
    x: round2(hit.x - hit.nx * inset),
    y: round2(hit.y - hit.ny * inset),
    rot: round2(hit.tangentDeg),
  };
}
