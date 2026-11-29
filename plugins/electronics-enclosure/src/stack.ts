// Pure layer-stack planner for the electronics enclosure generator.
// Computes outer dimensions, corner fasteners, mounting ears/keyholes, Z-layers, port-to-layer intersections,
// and recommended metric bolt lengths without calling any host geometry functions.
import type { Issue, Pt } from '../../../sdk/ts';
import { BOLT_LENGTHS, BOLTS, FAN_SPECS, getPreset, OLED_SPECS } from './presets';
import type {
  BoltSize,
  BoltSpec,
  FastenerKind,
  FanSize,
  LayerSpec,
  LidCutout,
  LidShape,
  LidStyle,
  MountHole,
  NutPocketMode,
  P,
  PcbMountMode,
  Side,
  SidePort,
  StackPlan,
  WallMountMode,
} from './types';

const VALID_SIDES = new Set<Side>(['left', 'right', 'top', 'bottom']);
const VALID_SHAPES = new Set<LidShape>(['rect', 'round', 'oled096', 'oled13']);
const Z_EPS = 0.05;

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const roundHalf = (v: number) => Math.round(v * 2) / 2;
export const round2 = (v: number) => Math.round(v * 100) / 100;

/** Parse SidePort[] safely from JSON data parameter */
export function readPorts(raw: string): SidePort[] {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    const out: SidePort[] = [];
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      const side: Side = VALID_SIDES.has(r.side) ? r.side : 'bottom';
      const pos = Number(r.pos);
      const w = Number(r.w);
      const z0 = Number(r.z0);
      const z1 = Number(r.z1);
      if (![pos, w, z0, z1].every(Number.isFinite)) continue;
      out.push({
        name: typeof r.name === 'string' ? r.name.slice(0, 16) : '',
        side,
        pos,
        w: Math.max(1, w),
        z0,
        z1,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Parse LidCutout[] safely from JSON data parameter */
export function readLidCuts(raw: string): LidCutout[] {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    const out: LidCutout[] = [];
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      const shape: LidShape = VALID_SHAPES.has(r.shape) ? r.shape : 'rect';
      const x = Number(r.x);
      const y = Number(r.y);
      const w = Number(r.w);
      const h = Number(r.h);
      if (![x, y, w, h].every(Number.isFinite)) continue;
      out.push({
        name: typeof r.name === 'string' ? r.name.slice(0, 16) : '',
        shape,
        x,
        y,
        w: Math.max(1, w),
        h: Math.max(1, h),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writePorts(ports: SidePort[]): string {
  return JSON.stringify(ports);
}

export function writeLidCuts(cuts: LidCutout[]): string {
  return JSON.stringify(cuts);
}

/** Whether a side port's Z interval overlaps a layer's PCB-relative Z interval */
export function portHitsLayer(port: SidePort, layer: Pick<LayerSpec, 'kind' | 'zRel0' | 'zRel1'>): boolean {
  if (layer.kind === 'base' || layer.kind === 'lid') return false;
  return port.z1 > layer.zRel0 + Z_EPS && port.z0 < layer.zRel1 - Z_EPS;
}

/** Convert PCB coordinates (top-left origin) to enclosure-local coordinates (centre origin) */
export function pcbToLocal(x: number, y: number, pcbW: number, pcbD: number): Pt {
  return { x: x - pcbW / 2, y: y - pcbD / 2 };
}

/** Convert enclosure-local coordinates to PCB coordinates */
export function localToPcb(x: number, y: number, pcbW: number, pcbD: number): Pt {
  return { x: x + pcbW / 2, y: y + pcbD / 2 };
}

/** Fastener hole/pocket radius requirements for wall-width checking */
export function requiredFastenerWidth(p: P, bolt: BoltSpec | null): { dia: number; minWall: number } {
  const fastener = p.fastener as FastenerKind;
  if (fastener === 'none') return { dia: 0, minWall: 3.0 };
  if (fastener === 'dowel') {
    const dia = p.dowelDia + p.fitPlay;
    return { dia, minWall: dia + 2.6 };
  }
  const b = bolt ?? BOLTS.m3;
  const nutMode = p.nutPockets as NutPocketMode;
  // Circumscribed diameter of a regular hexagon with across-flats s is s / cos(30°)
  const hexOuter = (b.nutAF + p.fitPlay) / Math.cos(Math.PI / 6);
  const dia = nutMode !== 'none' ? hexOuter : b.holeDia + p.fitPlay;
  return { dia, minWall: dia + 2.4 };
}

/** Compute the complete vertical layer stack and geometric coordinates */
export function planStack(p: P): { plan: StackPlan; issues: Issue[] } {
  const issues: Issue[] = [];
  const preset = getPreset(p.preset);
  const pcbW = p.pcbWidth;
  const pcbD = p.pcbDepth;
  const pcbT = p.pcbThickness;
  const pcbR = clamp(p.pcbRadius, 0, Math.min(pcbW, pcbD) / 2);
  const tol = p.pcbTolerance;
  const wallW = p.wallWidth;
  const t = p.thickness;
  const kerf = p.kerf;

  const cavityW = pcbW + 2 * tol;
  const cavityD = pcbD + 2 * tol;
  const outerW = cavityW + 2 * wallW;
  const outerD = cavityD + 2 * wallW;
  const outerR = clamp(p.cornerRadius, 0, Math.min(outerW, outerD) / 2);

  const fastener = p.fastener as FastenerKind;
  const bolt: BoltSpec | null = fastener === 'bolt' ? (BOLTS[p.boltSize as BoltSize] ?? BOLTS.m3) : null;
  const nutMode = (fastener === 'bolt' ? p.nutPockets : 'none') as NutPocketMode;
  const lidStyle = p.lidStyle as LidStyle;

  // Validate wall width vs fastener diameter
  const req = requiredFastenerWidth(p, bolt);
  if (fastener !== 'none' && wallW < req.dia + 1.0) {
    issues.push({ key: 'wallWidth', level: 'error', code: 'wall-too-thin', values: { min: round2(req.minWall) } });
  } else if (fastener !== 'none' && wallW < req.minWall) {
    issues.push({ key: 'wallWidth', level: 'warn', code: 'wall-narrow', values: { min: round2(req.minWall) } });
  }

  // Warn if hex nut pocket is shallower than ~65% of DIN 934 nut height
  if (bolt && nutMode !== 'none' && t < bolt.nutH * 0.65) {
    issues.push({ key: 'thickness', level: 'warn', code: 'nut-thin-material', values: { nutH: bolt.nutH } });
  }

  // Corner fastener centres sit in the middle of the wall rim around the cavity
  const fx = cavityW / 2 + wallW / 2;
  const fy = cavityD / 2 + wallW / 2;
  const corners: Pt[] =
    fastener === 'none'
      ? []
      : [
          { x: -fx, y: -fy },
          { x: fx, y: -fy },
          { x: fx, y: fy },
          { x: -fx, y: fy },
        ];

  // Check corner radius clearance against corner fasteners
  if (corners.length && outerR > wallW / 2) {
    const cornerDist = outerR - Math.hypot(outerR - wallW / 2, outerR - wallW / 2);
    const web = cornerDist - req.dia / 2;
    if (web < 0.8) {
      issues.push({ key: 'cornerRadius', level: 'error', code: 'corner-cuts-bolt', values: { max: round2(wallW) } });
    } else if (web < 1.5) {
      issues.push({ key: 'cornerRadius', level: 'warn', code: 'corner-near-bolt' });
    }
  }

  // PCB mounting holes in enclosure-local coordinates (for presets, or 4 symmetric corner holes for Custom)
  const pcbMount = p.pcbMount as PcbMountMode;
  let rawHoles: MountHole[] = [];
  if (pcbMount !== 'none') {
    if (preset.id === 'custom') {
      const ins = Math.min(3.5, pcbW * 0.15, pcbD * 0.15);
      rawHoles = [
        { x: ins, y: ins, dia: 2.8 },
        { x: pcbW - ins, y: ins, dia: 2.8 },
        { x: ins, y: pcbD - ins, dia: 2.8 },
        { x: pcbW - ins, y: pcbD - ins, dia: 2.8 },
      ];
    } else {
      // Scale/keep preset holes if the user didn't shrink the PCB smaller than the hole coords
      rawHoles = preset.holes.filter((h) => h.x > 0.5 && h.x < pcbW - 0.5 && h.y > 0.5 && h.y < pcbD - 0.5);
    }
  }
  const pcbHoles: MountHole[] = rawHoles.map((h) => ({
    x: h.x - pcbW / 2,
    y: h.y - pcbD / 2,
    dia: h.dia + p.fitPlay,
  }));

  // Base wall-mount ears / keyholes
  const wallMount = p.wallMount as WallMountMode;
  const mountScrew = p.mountScrew;
  const ears: StackPlan['ears'] = [];
  const keyholes: StackPlan['keyholes'] = [];
  if (wallMount === 'ears') {
    const earW = Math.max(10, mountScrew * 2.6 + 4);
    const earH = Math.min(Math.max(12, mountScrew * 3.0 + 4), Math.max(10, outerD - 2 * Math.min(outerR, wallW)));
    const holeX = outerW / 2 + earW / 2;
    ears.push(
      { x: -holeX, y: 0, holeDia: mountScrew + p.fitPlay, earW, earH },
      { x: holeX, y: 0, holeDia: mountScrew + p.fitPlay, earW, earH },
    );
  } else if (wallMount === 'keyholes') {
    const headR = mountScrew;
    const minSpan = headR * 4.5;
    if (cavityW >= minSpan) {
      const kx = Math.min(cavityW * 0.3, outerW / 2 - wallW - headR * 1.6);
      keyholes.push({ x: -kx, y: 0, screwDia: mountScrew }, { x: kx, y: 0, screwDia: mountScrew });
    } else if (cavityW >= headR * 2.6 && cavityD >= mountScrew * 4.2) {
      keyholes.push({ x: 0, y: 0, screwDia: mountScrew });
    } else {
      issues.push({ key: 'wallMount', level: 'warn', code: 'keyhole-too-small' });
    }
  }

  // Parse and validate ports & lid cutouts
  const ports = readPorts(p.ports);
  const lidCuts = readLidCuts(p.lidCuts);

  ports.forEach((pt, i) => {
    const edgeLen = pt.side === 'top' || pt.side === 'bottom' ? pcbW : pcbD;
    if (pt.z1 <= pt.z0) {
      issues.push({ key: 'ports', level: 'error', code: 'port-z-order', values: { name: pt.name || `#${i + 1}` } });
    }
    if (pt.pos < -tol || pt.pos > edgeLen + tol) {
      issues.push({ key: 'ports', level: 'warn', code: 'port-outside', values: { name: pt.name || `#${i + 1}` } });
    }
  });

  if (lidStyle === 'none' && (lidCuts.length > 0 || p.fan !== 'none' || p.gpioSlot || p.cameraSlot)) {
    issues.push({ key: 'lidStyle', level: 'warn', code: 'lid-disabled-cuts' });
  }

  // Validate fan size fits inside lid interior
  const fan = p.fan as FanSize;
  if (fan !== 'none' && lidStyle !== 'none' && lidStyle !== 'frame') {
    const fs = FAN_SPECS[fan];
    if (fs.outer > cavityW + 2 || fs.outer > cavityD + 2) {
      issues.push({ key: 'fan', level: 'warn', code: 'fan-too-big', values: { size: fs.outer } });
    }
  }

  // Validate OLED/lid cutouts stay clear of corner fasteners
  if (lidStyle !== 'none' && lidStyle !== 'frame') {
    lidCuts.forEach((c, i) => {
      const lp = pcbToLocal(c.x, c.y, pcbW, pcbD);
      const cw = c.shape === 'oled096' ? OLED_SPECS.oled096.boardW : c.shape === 'oled13' ? OLED_SPECS.oled13.boardW : c.w;
      const ch = c.shape === 'oled096' ? OLED_SPECS.oled096.boardH : c.shape === 'oled13' ? OLED_SPECS.oled13.boardH : c.shape === 'round' ? c.w : c.h;
      if (Math.abs(lp.x) + cw / 2 > outerW / 2 - 1 || Math.abs(lp.y) + ch / 2 > outerD / 2 - 1) {
        issues.push({ key: 'lidCuts', level: 'warn', code: 'lidcut-outside', values: { name: c.name || `#${i + 1}` } });
      }
      for (const fc of corners) {
        const dx = Math.max(0, Math.abs(lp.x - fc.x) - cw / 2);
        const dy = Math.max(0, Math.abs(lp.y - fc.y) - ch / 2);
        if (Math.hypot(dx, dy) < req.dia / 2 + 1.0) {
          issues.push({ key: 'lidCuts', level: 'warn', code: 'lidcut-hits-bolt', values: { name: c.name || `#${i + 1}` } });
          break;
        }
      }
    });
  }

  // Build vertical layer stack from bottom (zWorld = 0) upwards
  const nUnder = Math.max(0, Math.ceil(Math.max(0, p.underClearance) / t)) + Math.max(0, Math.round(p.extraUnder));
  const needAbove = Math.max(0.1, pcbT + Math.max(0, p.overClearance));
  const nWall = Math.max(1, Math.ceil(needAbove / t)) + Math.max(0, Math.round(p.extraOver));
  const hasLid = lidStyle !== 'none';

  const totalLayers = 1 + nUnder + nWall + (hasLid ? 1 : 0);
  if (totalLayers > 40) {
    issues.push({ key: 'thickness', level: 'error', code: 'too-many-layers', values: { n: totalLayers } });
  }

  const zPcbBottom = (1 + nUnder) * t;
  const layers: LayerSpec[] = [];
  let num = 1;

  // 1. Base plate
  layers.push({
    num: num++,
    key: 'base',
    kind: 'base',
    zWorld0: 0,
    zWorld1: t,
    zRel0: -zPcbBottom,
    zRel1: t - zPcbBottom,
    hexNut: nutMode === 'bottom' || nutMode === 'both',
    portIndices: [],
  });

  // 2. Under-PCB spacer layers
  for (let i = 0; i < nUnder; i++) {
    const zWorld0 = (1 + i) * t;
    const zWorld1 = zWorld0 + t;
    const zRel0 = zWorld0 - zPcbBottom;
    const zRel1 = zWorld1 - zPcbBottom;
    const spec: LayerSpec = {
      num: num++,
      key: `under_${i + 1}`,
      kind: 'under',
      zWorld0,
      zWorld1,
      zRel0,
      zRel1,
      hexNut: false,
      portIndices: [],
    };
    spec.portIndices = ports.map((pt, idx) => (portHitsLayer(pt, spec) ? idx : -1)).filter((idx) => idx >= 0);
    layers.push(spec);
  }

  // 3. PCB & component wall layers
  for (let i = 0; i < nWall; i++) {
    const zWorld0 = zPcbBottom + i * t;
    const zWorld1 = zWorld0 + t;
    const zRel0 = i * t;
    const zRel1 = (i + 1) * t;
    const spec: LayerSpec = {
      num: num++,
      key: `wall_${i + 1}`,
      kind: 'wall',
      zWorld0,
      zWorld1,
      zRel0,
      zRel1,
      hexNut: false,
      portIndices: [],
    };
    spec.portIndices = ports.map((pt, idx) => (portHitsLayer(pt, spec) ? idx : -1)).filter((idx) => idx >= 0);
    layers.push(spec);
  }

  // 4. Lid layer
  if (hasLid) {
    const zWorld0 = zPcbBottom + nWall * t;
    const zWorld1 = zWorld0 + t;
    layers.push({
      num: num++,
      key: 'lid',
      kind: 'lid',
      zWorld0,
      zWorld1,
      zRel0: zWorld0 - zPcbBottom,
      zRel1: zWorld1 - zPcbBottom,
      hexNut: nutMode === 'top' || nutMode === 'both',
      portIndices: [],
    });
  }

  const totalHeight = layers.length * t;

  // Recommended metric bolt length (need enough thread to engage nut; recessed bottom nut reduces protruding need)
  let recommendedBoltLength: number | null = null;
  if (bolt) {
    const nutAllowance = nutMode === 'bottom' || nutMode === 'both' ? 0.5 : bolt.nutH + 1.5;
    const minLen = totalHeight + nutAllowance;
    recommendedBoltLength = BOLT_LENGTHS.find((l) => l >= minLen) ?? Math.ceil(minLen / 5) * 5;
  }

  return {
    plan: {
      preset,
      pcbW,
      pcbD,
      pcbT,
      pcbR,
      tol,
      cavityW,
      cavityD,
      wallW,
      outerW,
      outerD,
      outerR,
      thickness: t,
      kerf,
      zPcbBottom,
      totalHeight,
      corners,
      ears,
      keyholes,
      pcbHoles,
      ports,
      lidCuts,
      layers,
      bolt,
      recommendedBoltLength,
    },
    issues,
  };
}

/** Return the 1-based layer numbers that a port intersects */
export function portLayerNums(port: SidePort, plan: StackPlan): number[] {
  const out: number[] = [];
  for (const l of plan.layers) {
    if (portHitsLayer(port, l)) out.push(l.num);
  }
  return out;
}
