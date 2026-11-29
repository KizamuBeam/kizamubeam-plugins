// Interactive 3-view 2D drawing surface for the electronics enclosure generator:
// - 'top':   Top-down PCB + enclosure walls + fasteners + draggable/resizable side ports & lid cutouts.
// - 'side':  Vertical layer-stack cross-section showing every plate L1..Ln, PCB plane and port Z-ranges.
// - 'layer': Detailed cut & engraving inspection of a single selected layer (with prev/next navigation).
import {
  mm,
  type Drawing,
  type EventResult,
  type Item,
  type Pointer,
  type SubPath,
  type Surface,
} from '../../../sdk/ts';
import { sampleSub } from './geom';
import { FAN_SPECS, OLED_SPECS } from './presets';
import { clamp, localToPcb, pcbToLocal, portHitsLayer, portLayerNums, roundHalf, writeLidCuts, writePorts } from './stack';
import type { EnclosureBuild, FanSize, LidCutout, LidStyle, P, SidePort, StackPlan, SurfaceState } from './types';

function readState(raw: unknown, plan: StackPlan): SurfaceState {
  const obj = raw && typeof raw === 'object' ? (raw as Partial<SurfaceState>) : {};
  const maxL = Math.max(1, plan.layers.length);
  const layerNum = clamp(Math.round(Number(obj.layerNum) || Math.min(3, maxL)), 1, maxL);
  return {
    layerNum,
    ...(obj.selKind ? { selKind: obj.selKind } : {}),
    ...(typeof obj.selIndex === 'number' ? { selIndex: obj.selIndex } : {}),
    ...(obj.drag ? { drag: obj.drag } : {}),
  };
}

function activeSelection(surface: Surface, state: SurfaceState, plan: StackPlan): { kind: 'port' | 'lid' | null; index: number } {
  const pRow = surface.selected?.ports ?? -1;
  const lRow = surface.selected?.lidCuts ?? -1;
  if (state.selKind === 'port' && typeof state.selIndex === 'number' && state.selIndex >= 0 && state.selIndex < plan.ports.length) {
    return { kind: 'port', index: state.selIndex };
  }
  if (state.selKind === 'lid' && typeof state.selIndex === 'number' && state.selIndex >= 0 && state.selIndex < plan.lidCuts.length) {
    return { kind: 'lid', index: state.selIndex };
  }
  if (pRow >= 0 && pRow < plan.ports.length) return { kind: 'port', index: pRow };
  if (lRow >= 0 && lRow < plan.lidCuts.length) return { kind: 'lid', index: lRow };
  return { kind: null, index: -1 };
}

function rectPts(x0: number, y0: number, x1: number, y1: number): [number, number][] {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

function circlePts(cx: number, cy: number, r: number, segs = 20): [number, number][] {
  return Array.from({ length: segs }, (_, i): [number, number] => {
    const a = (2 * Math.PI * i) / segs;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
}

function hexPts(cx: number, cy: number, af: number): [number, number][] {
  const r = af / (2 * Math.cos(Math.PI / 6));
  return Array.from({ length: 6 }, (_, i): [number, number] => {
    const a = Math.PI / 6 + (Math.PI / 3) * i;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
}

function subToPts(sp: SubPath): [number, number][] {
  return sampleSub(sp, 8).map((q): [number, number] => [q.x, q.y]);
}

/** Box of a side port on the top-down view (enclosure-centred coordinates) */
function portRectLocal(port: SidePort, plan: StackPlan): { x0: number; y0: number; x1: number; y1: number; cx: number; cy: number } {
  const hw = plan.outerW / 2, hd = plan.outerD / 2;
  const cw = plan.cavityW / 2, cd = plan.cavityD / 2;
  if (port.side === 'left') {
    const cy = port.pos - plan.pcbD / 2;
    return { x0: -hw, y0: cy - port.w / 2, x1: -cw, y1: cy + port.w / 2, cx: (-hw - cw) / 2, cy };
  }
  if (port.side === 'right') {
    const cy = port.pos - plan.pcbD / 2;
    return { x0: cw, y0: cy - port.w / 2, x1: hw, y1: cy + port.w / 2, cx: (cw + hw) / 2, cy };
  }
  if (port.side === 'top') {
    const cx = port.pos - plan.pcbW / 2;
    return { x0: cx - port.w / 2, y0: -hd, x1: cx + port.w / 2, y1: -cd, cx, cy: (-hd - cd) / 2 };
  }
  const cx = port.pos - plan.pcbW / 2;
  return { x0: cx - port.w / 2, y0: cd, x1: cx + port.w / 2, y1: hd, cx, cy: (cd + hd) / 2 };
}

function lidCutSize(c: LidCutout): { w: number; h: number } {
  if (c.shape === 'oled096') return { w: OLED_SPECS.oled096.winW, h: OLED_SPECS.oled096.winH };
  if (c.shape === 'oled13') return { w: OLED_SPECS.oled13.winW, h: OLED_SPECS.oled13.winH };
  if (c.shape === 'round') return { w: c.w, h: c.w };
  return { w: c.w, h: c.h };
}

/** Compute preview highlight indices for the selected port, lid cutout, or layer */
function buildHighlight(
  view: string,
  sel: { kind: 'port' | 'lid' | null; index: number },
  state: SurfaceState,
  build: EnclosureBuild | null,
): NonNullable<Drawing['highlight']> {
  if (!build || !build.pieces.length) return [];
  const out: NonNullable<Drawing['highlight']> = [];
  if (view === 'layer' || (view === 'side' && sel.kind !== 'port')) {
    build.pieces.forEach((pc, idx) => {
      if (pc.layerNum === state.layerNum) out.push({ part: idx });
    });
    return out;
  }
  if (sel.kind === 'port' && sel.index >= 0 && sel.index < build.plan.ports.length) {
    const port = build.plan.ports[sel.index];
    const hitLayers = new Set(portLayerNums(port, build.plan));
    build.pieces.forEach((pc, idx) => {
      if (hitLayers.has(pc.layerNum)) out.push({ part: idx });
    });
    return out;
  }
  if (sel.kind === 'lid') {
    build.pieces.forEach((pc, idx) => {
      if (pc.layerKey === 'lid') out.push({ part: idx });
    });
    return out;
  }
  return out;
}

/** Right-column numeric fields for the selected port or lid cutout */
function sideFields(sel: { kind: 'port' | 'lid' | null; index: number }, plan: StackPlan): Drawing['fields'] {
  if (sel.kind === 'port' && sel.index >= 0 && sel.index < plan.ports.length) {
    const pt = plan.ports[sel.index];
    const maxEdge = pt.side === 'top' || pt.side === 'bottom' ? plan.pcbW : plan.pcbD;
    return [
      { id: 'port.pos', label: { code: 'field.pos' }, value: pt.pos, min: 0, max: maxEdge },
      { id: 'port.w', label: { code: 'field.w' }, value: pt.w, min: 2, max: maxEdge },
      { id: 'port.z0', label: { code: 'field.z0' }, value: pt.z0, min: -40, max: 150 },
      { id: 'port.z1', label: { code: 'field.z1' }, value: pt.z1, min: -35, max: 200 },
    ];
  }
  if (sel.kind === 'lid' && sel.index >= 0 && sel.index < plan.lidCuts.length) {
    const c = plan.lidCuts[sel.index];
    const fields: NonNullable<Drawing['fields']> = [
      { id: 'lid.x', label: { code: 'field.x' }, value: c.x, min: -50, max: plan.pcbW + 50 },
      { id: 'lid.y', label: { code: 'field.y' }, value: c.y, min: -50, max: plan.pcbD + 50 },
    ];
    if (c.shape === 'rect') {
      fields.push(
        { id: 'lid.w', label: { code: 'field.w' }, value: c.w, min: 2, max: plan.outerW },
        { id: 'lid.h', label: { code: 'field.h' }, value: c.h, min: 2, max: plan.outerD },
      );
    } else if (c.shape === 'round') {
      fields.push({ id: 'lid.w', label: { code: 'field.dia' }, value: c.w, min: 2, max: Math.min(plan.outerW, plan.outerD) });
    }
    return fields;
  }
  return undefined;
}

// ---------- View 1: Top-down view ----------

function drawTop(p: P, plan: StackPlan, sel: { kind: 'port' | 'lid' | null; index: number }, build: EnclosureBuild | null, state: SurfaceState): Drawing {
  const items: Item[] = [];
  const hw = plan.outerW / 2, hd = plan.outerD / 2;
  const cw = plan.cavityW / 2, cd = plan.cavityD / 2;
  const earExtra = plan.ears.length ? plan.ears[0].earW + 2 : 0;
  const pad = Math.max(10, Math.min(20, Math.max(plan.outerW, plan.outerD) * 0.14));

  // Outer enclosure contour
  items.push({ type: 'line', pts: rectPts(-hw, -hd, hw, hd), closed: true, style: 'normal', width: 1.8 });

  // Mounting ears preview (dashed muted)
  for (const e of plan.ears) {
    items.push({
      type: 'line',
      pts: rectPts(e.x - e.earW / 2, e.y - e.earH / 2, e.x + e.earW / 2, e.y + e.earH / 2),
      closed: true,
      style: 'muted',
      dash: true,
      width: 1,
    });
    items.push({ type: 'line', pts: circlePts(e.x, e.y, e.holeDia / 2, 16), closed: true, style: 'muted', width: 1 });
  }

  // Keyholes preview
  for (const k of plan.keyholes) {
    items.push({ type: 'line', pts: circlePts(k.x, k.y + k.screwDia * 0.8, k.screwDia * 0.95, 14), closed: true, style: 'muted', dash: true, width: 1 });
  }

  // Inner cavity & PCB dashed outline
  items.push({ type: 'line', pts: rectPts(-cw, -cd, cw, cd), closed: true, style: 'muted', width: 1 });
  items.push({
    type: 'line',
    pts: rectPts(-plan.pcbW / 2, -plan.pcbD / 2, plan.pcbW / 2, plan.pcbD / 2),
    closed: true,
    style: 'accent',
    dash: true,
    alpha: 0.45,
    width: 1.1,
  });

  // PCB mounting holes
  for (const h of plan.pcbHoles) {
    items.push({ type: 'line', pts: circlePts(h.x, h.y, h.dia / 2, 14), closed: true, style: 'muted', width: 1 });
  }

  // Corner fasteners
  for (const fc of plan.corners) {
    if (plan.bolt) {
      items.push({ type: 'line', pts: circlePts(fc.x, fc.y, (plan.bolt.holeDia + p.fitPlay) / 2, 16), closed: true, style: 'normal', width: 1.2 });
      if (p.nutPockets !== 'none') {
        items.push({ type: 'line', pts: hexPts(fc.x, fc.y, plan.bolt.nutAF + p.fitPlay), closed: true, style: 'muted', dash: true, width: 1 });
      }
    } else if (p.fastener === 'dowel') {
      items.push({ type: 'line', pts: circlePts(fc.x, fc.y, (p.dowelDia + p.fitPlay) / 2, 16), closed: true, style: 'normal', width: 1.2 });
    }
  }

  // Built-in lid features preview (GPIO, camera, fan)
  const lidStyle = p.lidStyle as LidStyle;
  if (lidStyle !== 'none' && lidStyle !== 'frame') {
    if (p.gpioSlot) {
      const g = plan.preset.gpio ?? { x: plan.pcbW / 2, y: Math.min(4, plan.pcbD * 0.18), w: Math.min(52, Math.max(12, plan.pcbW - 10)), h: 6.5, label: 'GPIO' };
      const pt = pcbToLocal(g.x, g.y, plan.pcbW, plan.pcbD);
      items.push({ type: 'line', pts: rectPts(pt.x - g.w / 2, pt.y - g.h / 2, pt.x + g.w / 2, pt.y + g.h / 2), closed: true, style: 'muted', dash: true, width: 1.2 });
      items.push({ type: 'text', x: pt.x, y: pt.y, text: 'GPIO', style: 'muted', align: 'center', bubble: true });
    }
    if (p.cameraSlot) {
      const cam = plan.preset.camera ?? { x: plan.pcbW * 0.55, y: plan.pcbD * 0.78, w: 22, h: 4.5, label: 'CAM' };
      const pt = pcbToLocal(cam.x, cam.y, plan.pcbW, plan.pcbD);
      items.push({ type: 'line', pts: rectPts(pt.x - cam.w / 2, pt.y - cam.h / 2, pt.x + cam.w / 2, pt.y + cam.h / 2), closed: true, style: 'muted', dash: true, width: 1.2 });
      items.push({ type: 'text', x: pt.x, y: pt.y, text: 'CAM', style: 'muted', align: 'center', bubble: true });
    }
    const fan = p.fan as FanSize;
    if (fan !== 'none') {
      const fs = FAN_SPECS[fan];
      const basePt = plan.preset.cpuAt ? pcbToLocal(plan.preset.cpuAt.x, plan.preset.cpuAt.y, plan.pcbW, plan.pcbD) : { x: 0, y: 0 };
      const maxX = Math.max(0, plan.cavityW / 2 - fs.outer / 2);
      const maxY = Math.max(0, plan.cavityD / 2 - fs.outer / 2);
      const fx = clamp(basePt.x, -maxX, maxX);
      const fy = clamp(p.gpioSlot ? Math.max(basePt.y, 4) : basePt.y, -maxY, maxY);
      items.push({ type: 'line', pts: circlePts(fx, fy, fs.holeDia / 2, 24), closed: true, style: 'muted', dash: true, width: 1.2 });
      items.push({ type: 'text', x: fx, y: fy, text: `FAN ${fs.outer}`, style: 'muted', align: 'center', bubble: true });
    }
  }

  // Side ports (clickable & draggable)
  plan.ports.forEach((port, idx) => {
    const isSel = sel.kind === 'port' && sel.index === idx;
    const r = portRectLocal(port, plan);
    const hitLayers = portLayerNums(port, plan);
    const style = isSel ? 'accent' : hitLayers.length === 0 ? 'warn' : 'normal';
    items.push({
      type: 'line',
      pts: rectPts(r.x0, r.y0, r.x1, r.y1),
      closed: true,
      style,
      width: isSel ? 2.4 : 1.5,
      id: `port:${idx}`,
    });
    // Centre drag handle
    items.push({
      type: 'handle',
      x: r.cx,
      y: r.cy,
      id: `port:${idx}`,
      style: isSel ? 'accent' : 'normal',
      size: isSel ? 6 : 4,
    });
    // End width handles when selected
    if (isSel) {
      if (port.side === 'top' || port.side === 'bottom') {
        items.push({ type: 'handle', x: r.x0, y: r.cy, id: `port-w0:${idx}`, style: 'accent', size: 5 });
        items.push({ type: 'handle', x: r.x1, y: r.cy, id: `port-w1:${idx}`, style: 'accent', size: 5 });
      } else {
        items.push({ type: 'handle', x: r.cx, y: r.y0, id: `port-w0:${idx}`, style: 'accent', size: 5 });
        items.push({ type: 'handle', x: r.cx, y: r.y1, id: `port-w1:${idx}`, style: 'accent', size: 5 });
      }
    }
    const label = port.name || `P${idx + 1}`;
    const ly = port.side === 'top' ? r.y0 - 3.5 : port.side === 'bottom' ? r.y1 + 4.5 : r.cy;
    const lx = port.side === 'left' ? r.x0 - 4.5 : port.side === 'right' ? r.x1 + 4.5 : r.cx;
    items.push({ type: 'text', x: lx, y: ly, text: label, style, align: 'center', bubble: true });
  });

  // Lid cutouts (clickable & draggable)
  plan.lidCuts.forEach((c, idx) => {
    const isSel = sel.kind === 'lid' && sel.index === idx;
    const pt = pcbToLocal(c.x, c.y, plan.pcbW, plan.pcbD);
    const sz = lidCutSize(c);
    const style = isSel ? 'accent' : 'normal';
    if (c.shape === 'round') {
      items.push({ type: 'line', pts: circlePts(pt.x, pt.y, sz.w / 2, 22), closed: true, style, width: isSel ? 2.4 : 1.5, id: `lid:${idx}` });
    } else {
      items.push({
        type: 'line',
        pts: rectPts(pt.x - sz.w / 2, pt.y - sz.h / 2, pt.x + sz.w / 2, pt.y + sz.h / 2),
        closed: true,
        style,
        width: isSel ? 2.4 : 1.5,
        id: `lid:${idx}`,
      });
      if (c.shape === 'oled096' || c.shape === 'oled13') {
        const sp = OLED_SPECS[c.shape];
        for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
          items.push({ type: 'line', pts: circlePts(pt.x + (sx * sp.holePitchX) / 2, pt.y + (sy * sp.holePitchY) / 2, sp.holeDia / 2, 10), closed: true, style, width: 1 });
        }
      }
    }
    items.push({ type: 'handle', x: pt.x, y: pt.y, id: `lid:${idx}`, style: isSel ? 'accent' : 'normal', size: isSel ? 6 : 4 });
    if (isSel && (c.shape === 'rect' || c.shape === 'round')) {
      items.push({ type: 'handle', x: pt.x + sz.w / 2, y: pt.y, id: `lid-w:${idx}`, style: 'accent', size: 5 });
      if (c.shape === 'rect') {
        items.push({ type: 'handle', x: pt.x, y: pt.y + sz.h / 2, id: `lid-h:${idx}`, style: 'accent', size: 5 });
      }
    }
    if (c.name) {
      items.push({ type: 'text', x: pt.x, y: pt.y - sz.h / 2 - 2.5, text: c.name, style, align: 'center', bubble: true });
    }
  });

  // Outer dimension texts
  items.push({ type: 'text', x: 0, y: -hd - pad * 0.55, text: `${mm(plan.outerW)} mm`, style: 'muted', align: 'center' });
  items.push({ type: 'text', x: -hw - earExtra - pad * 0.55, y: 0, text: `${mm(plan.outerD)} mm`, style: 'muted', angle: 90, align: 'center' });

  return {
    frame: { x0: -hw - earExtra - pad, y0: -hd - pad, x1: hw + earExtra + pad, y1: hd + pad },
    items,
    fields: sideFields(sel, plan),
    highlight: buildHighlight('top', sel, state, build),
  };
}

// ---------- View 2: Side / Layer stack cross-section ----------

function drawSide(plan: StackPlan, sel: { kind: 'port' | 'lid' | null; index: number }, build: EnclosureBuild | null, state: SurfaceState): Drawing {
  const items: Item[] = [];
  const totalH = plan.totalHeight;
  const stackW = Math.max(55, Math.min(110, plan.outerW));
  const x0 = -stackW / 2, x1 = stackW / 2;
  const wallShow = Math.min(stackW * 0.2, Math.max(8, plan.wallW));
  // Surface y points down: map world z ∈ [0, totalH] to y = totalH - z
  const yOf = (zWorld: number) => totalH - zWorld;
  const yRel = (zRel: number) => yOf(plan.zPcbBottom + zRel);

  // Draw each stacked layer
  for (const layer of plan.layers) {
    const yTop = yOf(layer.zWorld1);
    const yBot = yOf(layer.zWorld0);
    const isActive = layer.num === state.layerNum;
    const isHitBySelPort =
      sel.kind === 'port' && sel.index >= 0 && sel.index < plan.ports.length && portHitsLayer(plan.ports[sel.index], layer);
    const style = isActive || isHitBySelPort ? 'accent' : 'normal';

    if (layer.kind === 'base' || layer.kind === 'lid') {
      items.push({
        type: 'line',
        pts: rectPts(x0, yTop, x1, yBot),
        closed: true,
        style,
        width: isActive ? 2.2 : 1.4,
        id: `layer:${layer.num}`,
      });
    } else {
      // Hollow frame walls left & right + dashed interior boundary
      items.push({
        type: 'line',
        pts: rectPts(x0, yTop, x0 + wallShow, yBot),
        closed: true,
        style,
        width: isActive ? 2.2 : 1.4,
        id: `layer:${layer.num}`,
      });
      items.push({
        type: 'line',
        pts: rectPts(x1 - wallShow, yTop, x1, yBot),
        closed: true,
        style,
        width: isActive ? 2.2 : 1.4,
        id: `layer:${layer.num}`,
      });
      items.push({
        type: 'line',
        pts: [[x0 + wallShow, yTop], [x1 - wallShow, yTop]],
        style: 'muted',
        dash: true,
        alpha: 0.45,
        width: 0.8,
      });
    }

    const yMid = (yTop + yBot) / 2;
    items.push({
      type: 'text',
      x: x0 - 4,
      y: yMid,
      text: `L${layer.num}`,
      style: isActive ? 'accent' : 'muted',
      align: 'center',
      bubble: true,
    });
  }

  // Draw PCB slab inside the cavity
  const pcbY0 = yRel(plan.pcbT);
  const pcbY1 = yRel(0);
  items.push({
    type: 'line',
    pts: rectPts(x0 + wallShow + 1.5, pcbY0, x1 - wallShow - 1.5, pcbY1),
    closed: true,
    style: 'accent',
    width: 1.8,
  });
  items.push({
    type: 'text',
    x: 0,
    y: (pcbY0 + pcbY1) / 2,
    text: { code: 'side.pcb' },
    style: 'accent',
    align: 'center',
    bubble: true,
  });

  // Draw side ports as vertical Z-bars inside the cavity area (evenly spread left-to-right)
  const nPorts = plan.ports.length;
  const innerX0 = x0 + wallShow + 6;
  const innerX1 = x1 - wallShow - 6;
  plan.ports.forEach((port, idx) => {
    const isSel = sel.kind === 'port' && sel.index === idx;
    const px = nPorts === 1 ? 0 : innerX0 + ((innerX1 - innerX0) * idx) / (nPorts - 1);
    const pyTop = yRel(port.z1);
    const pyBot = yRel(port.z0);
    const bw = Math.min(5, Math.max(2.5, (innerX1 - innerX0) / Math.max(4, nPorts * 2)));
    const style = isSel ? 'accent' : 'normal';
    items.push({
      type: 'line',
      pts: rectPts(px - bw / 2, pyTop, px + bw / 2, pyBot),
      closed: true,
      style,
      width: isSel ? 2.2 : 1.3,
      id: `port:${idx}`,
    });
    items.push({
      type: 'text',
      x: px,
      y: pyTop - 2.5,
      text: port.name || `P${idx + 1}`,
      style,
      align: 'center',
      bubble: true,
    });
    if (isSel) {
      items.push({ type: 'handle', x: px, y: pyTop, id: `port-z1:${idx}`, style: 'accent', size: 5.5 });
      items.push({ type: 'handle', x: px, y: pyBot, id: `port-z0:${idx}`, style: 'accent', size: 5.5 });
    }
  });

  // Total height label on the right
  items.push({
    type: 'text',
    x: x1 + 6,
    y: totalH / 2,
    text: `${mm(totalH)} mm`,
    style: 'muted',
    angle: 90,
    align: 'center',
  });

  const padX = 16;
  const padY = Math.max(8, totalH * 0.22);
  return {
    frame: { x0: x0 - padX, y0: -padY, x1: x1 + padX, y1: totalH + padY },
    items,
    fields: sideFields(sel, plan),
    highlight: buildHighlight('side', sel, state, build),
  };
}

// ---------- View 3: Single-layer cut inspection ----------

function drawLayer(plan: StackPlan, build: EnclosureBuild | null, state: SurfaceState): Drawing {
  const items: Item[] = [];
  const hw = plan.outerW / 2, hd = plan.outerD / 2;
  const earExtra = plan.ears.length ? plan.ears[0].earW + 2 : 0;
  const pad = Math.max(12, Math.max(plan.outerW, plan.outerD) * 0.16);
  const layer = plan.layers.find((l) => l.num === state.layerNum) ?? plan.layers[0];

  // Faint PCB reference outline
  items.push({
    type: 'line',
    pts: rectPts(-plan.pcbW / 2, -plan.pcbD / 2, plan.pcbW / 2, plan.pcbD / 2),
    closed: true,
    style: 'muted',
    dash: true,
    alpha: 0.4,
    width: 1,
  });

  // Draw actual generated cut & mark paths for every piece belonging to this layer
  if (build && layer) {
    const pieces = build.pieces.filter((pc) => pc.layerNum === layer.num);
    for (const pc of pieces) {
      const style = pc.hasFastener ? 'normal' : 'warn';
      for (const sp of pc.previewSubs) {
        const pts = subToPts(sp);
        if (pts.length >= 2) items.push({ type: 'line', pts, closed: sp.closed, style, width: 1.8 });
      }
      for (const mk of pc.previewMarks) {
        const pts = subToPts(mk);
        if (pts.length >= 2) items.push({ type: 'line', pts, closed: mk.closed, style: 'accent', width: 1.1 });
      }
    }
  }

  // Layer header & Prev / Next navigation handles
  const navY = -hd - pad * 0.55;
  if (layer) {
    const kindCode =
      layer.kind === 'base'
        ? 'layer.kind.base'
        : layer.kind === 'under'
          ? 'layer.kind.under'
          : layer.kind === 'lid'
            ? 'layer.kind.lid'
            : 'layer.kind.wall';
    items.push({
      type: 'text',
      x: 0,
      y: navY,
      text: { code: 'layer.header', values: { n: layer.num, total: plan.layers.length, kind: { code: kindCode }, z0: mm(layer.zWorld0), z1: mm(layer.zWorld1) } },
      style: 'accent',
      align: 'center',
      bubble: true,
    });
    if (layer.num > 1) {
      items.push({ type: 'handle', x: -hw, y: navY, id: 'layer-prev', style: 'accent', size: 6 });
      items.push({ type: 'text', x: -hw + 5, y: navY, text: `L${layer.num - 1}`, style: 'muted', align: 'start' });
    }
    if (layer.num < plan.layers.length) {
      items.push({ type: 'handle', x: hw, y: navY, id: 'layer-next', style: 'accent', size: 6 });
      items.push({ type: 'text', x: hw - 5, y: navY, text: `L${layer.num + 1}`, style: 'muted', align: 'center' });
    }
  }

  return {
    frame: { x0: -hw - earExtra - pad, y0: -hd - pad, x1: hw + earExtra + pad, y1: hd + pad },
    items,
    highlight: buildHighlight('layer', { kind: null, index: -1 }, state, build),
  };
}

// ---------- Public surface entry points ----------

export function surfaceDraw(
  p: P,
  plan: StackPlan,
  build: EnclosureBuild | null,
  input: Surface & { have: string[] },
): Drawing {
  const state = readState(input.state, plan);
  const sel = activeSelection(input, state, plan);
  if (input.view === 'side') return drawSide(plan, sel, build, state);
  if (input.view === 'layer') return drawLayer(plan, build, state);
  return drawTop(p, plan, sel, build, state);
}

export function surfaceEvent(p: P, plan: StackPlan, event: Pointer, surface: Surface): EventResult | null {
  const state = readState(surface.state, plan);
  const sel = activeSelection(surface, state, plan);

  // List row clicked in the dialog
  if (event.type === 'select') {
    if (event.list === 'ports' && typeof event.row === 'number') {
      const next: SurfaceState = { ...state, selKind: event.row >= 0 ? 'port' : undefined, selIndex: event.row, drag: undefined };
      return { state: next, select: { ports: event.row, lidCuts: -1 } };
    }
    if (event.list === 'lidCuts' && typeof event.row === 'number') {
      const next: SurfaceState = { ...state, selKind: event.row >= 0 ? 'lid' : undefined, selIndex: event.row, drag: undefined };
      return { state: next, select: { lidCuts: event.row, ports: -1 } };
    }
    return null;
  }

  // Exact numeric field typed in the right column
  if (event.type === 'field' && event.field && typeof event.value === 'number') {
    const val = Math.round(event.value * 100) / 100;
    if (event.field.startsWith('port.') && sel.kind === 'port' && sel.index >= 0 && sel.index < plan.ports.length) {
      const ports = plan.ports.map((x) => ({ ...x }));
      const pt = ports[sel.index];
      const prop = event.field.slice(5);
      if (prop === 'pos') pt.pos = val;
      else if (prop === 'w') pt.w = Math.max(1, val);
      else if (prop === 'z0') pt.z0 = Math.min(val, pt.z1 - 0.5);
      else if (prop === 'z1') pt.z1 = Math.max(val, pt.z0 + 0.5);
      return { patch: { ports: writePorts(ports) } };
    }
    if (event.field.startsWith('lid.') && sel.kind === 'lid' && sel.index >= 0 && sel.index < plan.lidCuts.length) {
      const cuts = plan.lidCuts.map((x) => ({ ...x }));
      const c = cuts[sel.index];
      const prop = event.field.slice(4);
      if (prop === 'x') c.x = val;
      else if (prop === 'y') c.y = val;
      else if (prop === 'w') {
        c.w = Math.max(1, val);
        if (c.shape === 'round') c.h = c.w;
      } else if (prop === 'h') {
        c.h = Math.max(1, val);
      }
      return { patch: { lidCuts: writeLidCuts(cuts) } };
    }
    return null;
  }

  // Delete selected item via keyboard or right-click
  if ((event.type === 'key' && (event.key === 'Delete' || event.key === 'Backspace')) || event.type === 'context') {
    let targetKind = sel.kind;
    let targetIdx = sel.index;
    if (event.type === 'context' && event.hit) {
      if (event.hit.startsWith('port:')) {
        targetKind = 'port';
        targetIdx = Number(event.hit.slice(5));
      } else if (event.hit.startsWith('lid:')) {
        targetKind = 'lid';
        targetIdx = Number(event.hit.slice(4));
      }
    }
    if (targetKind === 'port' && targetIdx >= 0 && targetIdx < plan.ports.length) {
      const ports = plan.ports.filter((_, i) => i !== targetIdx);
      return {
        patch: { ports: writePorts(ports) },
        state: { ...state, selKind: undefined, selIndex: -1, drag: undefined },
        select: { ports: -1 },
      };
    }
    if (targetKind === 'lid' && targetIdx >= 0 && targetIdx < plan.lidCuts.length) {
      const cuts = plan.lidCuts.filter((_, i) => i !== targetIdx);
      return {
        patch: { lidCuts: writeLidCuts(cuts) },
        state: { ...state, selKind: undefined, selIndex: -1, drag: undefined },
        select: { lidCuts: -1 },
      };
    }
    return null;
  }

  // Pointer down: select layer, port, lid cutout, or start dragging a handle
  if (event.type === 'down') {
    const hit = event.hit ?? '';
    if (hit === 'layer-prev') {
      return { state: { ...state, layerNum: Math.max(1, state.layerNum - 1), drag: undefined } };
    }
    if (hit === 'layer-next') {
      return { state: { ...state, layerNum: Math.min(plan.layers.length, state.layerNum + 1), drag: undefined } };
    }
    if (hit.startsWith('layer:')) {
      const num = clamp(Number(hit.slice(6)) || 1, 1, plan.layers.length);
      return { state: { ...state, layerNum: num, selKind: undefined, selIndex: -1, drag: undefined }, select: { ports: -1, lidCuts: -1 } };
    }
    if (hit.startsWith('port:')) {
      const idx = Number(hit.slice(5));
      if (idx >= 0 && idx < plan.ports.length) {
        return {
          state: {
            ...state,
            selKind: 'port',
            selIndex: idx,
            drag: surface.view === 'top' ? { kind: 'port-move', index: idx, startX: event.x, startY: event.y, orig: { ...plan.ports[idx] } } : undefined,
          },
          select: { ports: idx, lidCuts: -1 },
        };
      }
    }
    if (hit.startsWith('port-w0:') || hit.startsWith('port-w1:')) {
      const isEnd = hit.startsWith('port-w1:');
      const idx = Number(hit.slice(8));
      if (idx >= 0 && idx < plan.ports.length) {
        return {
          state: {
            ...state,
            selKind: 'port',
            selIndex: idx,
            drag: { kind: isEnd ? 'port-w1' : 'port-w0', index: idx, startX: event.x, startY: event.y, orig: { ...plan.ports[idx] } },
          },
          select: { ports: idx, lidCuts: -1 },
        };
      }
    }
    if (hit.startsWith('port-z0:') || hit.startsWith('port-z1:')) {
      const isTop = hit.startsWith('port-z1:');
      const idx = Number(hit.slice(8));
      if (idx >= 0 && idx < plan.ports.length) {
        return {
          state: {
            ...state,
            selKind: 'port',
            selIndex: idx,
            drag: { kind: isTop ? 'port-z1' : 'port-z0', index: idx, startX: event.x, startY: event.y, orig: { ...plan.ports[idx] } },
          },
          select: { ports: idx, lidCuts: -1 },
        };
      }
    }
    if (hit.startsWith('lid:')) {
      const idx = Number(hit.slice(4));
      if (idx >= 0 && idx < plan.lidCuts.length) {
        return {
          state: {
            ...state,
            selKind: 'lid',
            selIndex: idx,
            drag: { kind: 'lid-move', index: idx, startX: event.x, startY: event.y, orig: { ...plan.lidCuts[idx] } },
          },
          select: { lidCuts: idx, ports: -1 },
        };
      }
    }
    if (hit.startsWith('lid-w:') || hit.startsWith('lid-h:')) {
      const isH = hit.startsWith('lid-h:');
      const idx = Number(hit.slice(6));
      if (idx >= 0 && idx < plan.lidCuts.length) {
        return {
          state: {
            ...state,
            selKind: 'lid',
            selIndex: idx,
            drag: { kind: isH ? 'lid-h' : 'lid-w', index: idx, startX: event.x, startY: event.y, orig: { ...plan.lidCuts[idx] } },
          },
          select: { lidCuts: idx, ports: -1 },
        };
      }
    }
    // Clicked empty background: deselect
    return { state: { ...state, selKind: undefined, selIndex: -1, drag: undefined }, select: { ports: -1, lidCuts: -1 } };
  }

  // Double-click on a layer in 'side' view switches directly to inspecting that layer
  if (event.type === 'dblclick' && surface.view === 'side' && event.hit?.startsWith('layer:')) {
    const num = clamp(Number(event.hit.slice(6)) || 1, 1, plan.layers.length);
    return { view: 'layer', state: { ...state, layerNum: num, drag: undefined } };
  }

  // Dragging handles
  if (event.type === 'move' && event.drag && state.drag) {
    const d = state.drag;
    const snap = (v: number) => (event.alt ? Math.round(v * 10) / 10 : roundHalf(v));

    if (d.kind === 'port-move' || d.kind === 'port-w0' || d.kind === 'port-w1') {
      const orig = d.orig as SidePort;
      const ports = plan.ports.map((x) => ({ ...x }));
      const pt = ports[d.index];
      if (!pt) return null;
      const horiz = orig.side === 'top' || orig.side === 'bottom';
      const edgeLen = horiz ? plan.pcbW : plan.pcbD;
      const delta = horiz ? event.x - d.startX : event.y - d.startY;
      if (d.kind === 'port-move') {
        let nextPos = snap(orig.pos + delta);
        if (!event.alt && Math.abs(nextPos - edgeLen / 2) < 1.2) nextPos = roundHalf(edgeLen / 2);
        pt.pos = clamp(nextPos, 0, edgeLen);
      } else {
        const sign = d.kind === 'port-w1' ? 1 : -1;
        const newW = clamp(snap(orig.w + 2 * sign * delta), 2, edgeLen);
        pt.w = newW;
      }
      return { patch: { ports: writePorts(ports) } };
    }

    if (d.kind === 'port-z0' || d.kind === 'port-z1') {
      const orig = d.orig as SidePort;
      const ports = plan.ports.map((x) => ({ ...x }));
      const pt = ports[d.index];
      if (!pt) return null;
      // Surface y increases downward, Z increases upward
      const dz = -(event.y - d.startY);
      if (d.kind === 'port-z1') {
        pt.z1 = Math.max(pt.z0 + 1, snap(orig.z1 + dz));
      } else {
        pt.z0 = Math.min(pt.z1 - 1, snap(orig.z0 + dz));
      }
      return { patch: { ports: writePorts(ports) } };
    }

    if (d.kind === 'lid-move' || d.kind === 'lid-w' || d.kind === 'lid-h') {
      const orig = d.orig as LidCutout;
      const cuts = plan.lidCuts.map((x) => ({ ...x }));
      const c = cuts[d.index];
      if (!c) return null;
      if (d.kind === 'lid-move') {
        const pcbPt = localToPcb(event.x, event.y, plan.pcbW, plan.pcbD);
        let nx = snap(pcbPt.x);
        let ny = snap(pcbPt.y);
        if (!event.alt && Math.abs(nx - plan.pcbW / 2) < 1.2) nx = roundHalf(plan.pcbW / 2);
        if (!event.alt && Math.abs(ny - plan.pcbD / 2) < 1.2) ny = roundHalf(plan.pcbD / 2);
        c.x = clamp(nx, -plan.wallW, plan.pcbW + plan.wallW);
        c.y = clamp(ny, -plan.wallW, plan.pcbD + plan.wallW);
      } else if (d.kind === 'lid-w') {
        const center = pcbToLocal(orig.x, orig.y, plan.pcbW, plan.pcbD);
        c.w = clamp(snap(Math.max(2, 2 * Math.abs(event.x - center.x))), 2, plan.outerW);
        if (c.shape === 'round') c.h = c.w;
      } else {
        const center = pcbToLocal(orig.x, orig.y, plan.pcbW, plan.pcbD);
        c.h = clamp(snap(Math.max(2, 2 * Math.abs(event.y - center.y))), 2, plan.outerD);
      }
      return { patch: { lidCuts: writeLidCuts(cuts) } };
    }
  }

  if (event.type === 'up' && state.drag) {
    return { state: { ...state, drag: undefined } };
  }

  return null;
}
