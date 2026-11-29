// Interactive 4-view drawing surface for org.kizamubeam.custom-case (v1.1):
// - 'front': True-contour component preview, magnetic snapping + live alignment guides, 2-point cable channel drag,
//            drag & drop for components/channels/fasteners, R/dblclick rotate 90°, E align to nearest contour edge
// - 'layer': Single-layer cut inspector (L1..Ln) — inspect exact cutouts & webs per layer, click/arrow keys to step
// - 'side':  Cross-section / Z-stack view — inspect layers & component depths, drag components vertically to adjust zOffset
// - 'back':  Rear layout view — inspect back-mounted boards, batteries, vents, hidden rear screws, pry notch & lanyard
import { host, polygon, type Drawing, type EventResult, type Item, type Pointer, type SubPath, type Surface } from '../../../sdk/ts';
import { FASTENERS } from './catalog';
import {
  alignChannelToEdge,
  alignComponentToEdge,
  readChannels,
  readComponents,
  readFasteners,
  readUserLibrary,
  resolveDef,
  rotatedBBox,
  round2,
  roundHalf,
  writeChannels,
  writeComponents,
  writeFasteners,
} from './stack';
import type { CableChannel, CaseBuild, CasePlan, P, ResolvedComponent, SurfaceGuide, SurfaceState, ZoneShape } from './types';

const SNAP_TOL = 2.5;

function subToPts(sp: SubPath, ox = 0, oy = 0): [number, number][] {
  const out: [number, number][] = [];
  const ns = sp.nodes;
  for (let i = 0; i < ns.length; i++) {
    const a = ns[i];
    const b = ns[(i + 1) % ns.length];
    out.push([round2(a.x + ox), round2(a.y + oy)]);
    if (i === ns.length - 1 && !sp.closed) break;
    if (a.cout || b.cin) {
      const p1 = a.cout ?? a;
      const p2 = b.cin ?? b;
      for (let k = 1; k < 6; k++) {
        const t = k / 6;
        const mt = 1 - t;
        const x = mt * mt * mt * a.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * b.x;
        const y = mt * mt * mt * a.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * b.y;
        out.push([round2(x + ox), round2(y + oy)]);
      }
    }
  }
  return out;
}

function rectPts(cx: number, cy: number, w: number, h: number, rotDeg = 0): [number, number][] {
  const hw = w / 2;
  const hh = h / 2;
  const rad = (rotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const corners: [number, number][] = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  return corners.map(([x, y]) => [round2(cx + x * c - y * s), round2(cy + x * s + y * c)]);
}

function circlePts(cx: number, cy: number, r: number, segs = 20): [number, number][] {
  return Array.from({ length: segs }, (_, i) => {
    const a = (2 * Math.PI * i) / segs;
    return [round2(cx + r * Math.cos(a)), round2(cy + r * Math.sin(a))];
  });
}

/** Transform a local (x, y) point by component position & rotation, with optional X mirroring for back view */
function xformLocalPt(lx: number, ly: number, cx: number, cy: number, rotDeg: number, isBack: boolean): [number, number] {
  const rad = (rotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const wx = cx + lx * c - ly * s;
  const wy = cy + lx * s + ly * c;
  return [round2(isBack ? -wx : wx), round2(wy)];
}

/** Convert any ZoneShape (rect, circle, poly, holes) into display polyline loop(s) in surface view space */
function zoneShapeLoops(
  shape: ZoneShape,
  zx: number,
  zy: number,
  scaleW: number,
  scaleH: number,
  rc: ResolvedComponent,
  isBack: boolean,
): [number, number][][] {
  const { x: cx, y: cy, rot } = rc.placed;
  if (shape.kind === 'rect') {
    const hw = (shape.w * scaleW) / 2;
    const hh = (shape.h * scaleH) / 2;
    const pts: [number, number][] = [
      [zx - hw, zy - hh],
      [zx + hw, zy - hh],
      [zx + hw, zy + hh],
      [zx - hw, zy + hh],
    ];
    return [pts.map(([lx, ly]) => xformLocalPt(lx, ly, cx, cy, rot, isBack))];
  }
  if (shape.kind === 'circle') {
    const r = (shape.dia * ((scaleW + scaleH) / 2)) / 2;
    const pts = circlePts(zx, zy, r, 18);
    return [pts.map(([lx, ly]) => xformLocalPt(lx, ly, cx, cy, rot, isBack))];
  }
  if (shape.kind === 'poly') {
    if (shape.pts.length < 3) return [];
    return [shape.pts.map(([lx, ly]) => xformLocalPt(zx + lx * scaleW, zy + ly * scaleH, cx, cy, rot, isBack))];
  }
  if (shape.kind === 'holes') {
    const r = shape.dia / 2;
    return shape.pts.map(([hx, hy]) => circlePts(zx + hx, zy + hy, r, 12).map(([lx, ly]) => xformLocalPt(lx, ly, cx, cy, rot, isBack)));
  }
  return [];
}

/** Compute the two endpoints A and B of a cable channel in case coordinates */
export function channelEndpoints(ch: CableChannel): { ax: number; ay: number; bx: number; by: number } {
  const rad = (ch.rot * Math.PI) / 180;
  const dx = (ch.len / 2) * Math.cos(rad);
  const dy = (ch.len / 2) * Math.sin(rad);
  return {
    ax: round2(ch.x - dx),
    ay: round2(ch.y - dy),
    bx: round2(ch.x + dx),
    by: round2(ch.y + dy),
  };
}

/** Magnetic snapping for dragged coordinates against centre axes, components, and symmetric fasteners */
function magneticSnap(
  x: number,
  y: number,
  plan: CasePlan,
  excludeKind: 'comp' | 'channel' | 'fastener',
  excludeIndex: number,
): { x: number; y: number; guides: SurfaceGuide[] } {
  const xTargets: number[] = [0];
  const yTargets: number[] = [0];

  plan.components.forEach((rc, i) => {
    if (excludeKind === 'comp' && i === excludeIndex) return;
    xTargets.push(rc.placed.x);
    yTargets.push(rc.placed.y);
  });

  if (excludeKind === 'fastener') {
    plan.fasteners.forEach((f, i) => {
      if (i === excludeIndex) return;
      // Symmetric fastener snapping: align horizontally/vertically AND mirrored across centre axes!
      xTargets.push(f.x, -f.x);
      yTargets.push(f.y, -f.y);
    });
  }

  let bestX = x;
  let bestDx = SNAP_TOL;
  let snappedX: number | null = null;
  for (const tx of xTargets) {
    const d = Math.abs(x - tx);
    if (d < bestDx) {
      bestDx = d;
      bestX = tx;
      snappedX = tx;
    }
  }

  let bestY = y;
  let bestDy = SNAP_TOL;
  let snappedY: number | null = null;
  for (const ty of yTargets) {
    const d = Math.abs(y - ty);
    if (d < bestDy) {
      bestDy = d;
      bestY = ty;
      snappedY = ty;
    }
  }

  const guides: SurfaceGuide[] = [];
  if (snappedX !== null) guides.push({ axis: 'x', val: round2(snappedX) });
  if (snappedY !== null) guides.push({ axis: 'y', val: round2(snappedY) });
  return { x: roundHalf(bestX), y: roundHalf(bestY), guides };
}

function readState(raw: unknown, plan: CasePlan, selected: Record<string, number>): SurfaceState {
  const s = raw && typeof raw === 'object' ? (raw as Partial<SurfaceState>) : {};
  const maxL = Math.max(1, plan.layers.length);
  const layerNum = Math.max(1, Math.min(maxL, Number.isInteger(s.layerNum) ? (s.layerNum as number) : 1));
  let selKind = s.selKind;
  let selIndex = s.selIndex;
  if (typeof selected.components === 'number' && selected.components >= 0) {
    selKind = 'comp';
    selIndex = selected.components;
  } else if (typeof selected.channels === 'number' && selected.channels >= 0) {
    selKind = 'channel';
    selIndex = selected.channels;
  } else if (typeof selected.fasteners === 'number' && selected.fasteners >= 0) {
    selKind = 'fastener';
    selIndex = selected.fasteners;
  }
  return { layerNum, selKind, selIndex, guides: s.guides, drag: s.drag };
}

/** Build right-column numeric fields for the selected component, channel, or fastener */
function sideFields(plan: CasePlan, st: SurfaceState): Drawing['fields'] {
  if (st.selKind === 'comp' && st.selIndex !== undefined && plan.components[st.selIndex]) {
    const rc = plan.components[st.selIndex];
    const fields: NonNullable<Drawing['fields']> = [
      { id: 'x', label: { code: 'field.x' }, value: rc.placed.x, min: -400, max: 400 },
      { id: 'y', label: { code: 'field.y' }, value: rc.placed.y, min: -400, max: 400 },
      { id: 'rot', label: { code: 'field.rot' }, value: rc.placed.rot, min: 0, max: 359 },
      { id: 'zOffset', label: { code: 'field.zOffset' }, value: rc.placed.zOffset, min: 0, max: 120 },
    ];
    if (rc.def.zones.some((z) => z.scalable)) {
      fields.push({ id: 'w', label: { code: 'field.w' }, value: rc.effW, min: 1, max: 350 });
      if (rc.def.id !== 'free_round') fields.push({ id: 'h', label: { code: 'field.h' }, value: rc.effD, min: 1, max: 350 });
    }
    return fields;
  }
  if (st.selKind === 'channel' && st.selIndex !== undefined && plan.channels[st.selIndex]) {
    const ch = plan.channels[st.selIndex];
    return [
      { id: 'x', label: { code: 'field.x' }, value: ch.x, min: -400, max: 400 },
      { id: 'y', label: { code: 'field.y' }, value: ch.y, min: -400, max: 400 },
      { id: 'len', label: { code: 'field.len' }, value: ch.len, min: 1, max: 350 },
      { id: 'w', label: { code: 'field.w' }, value: ch.w, min: 1, max: 100 },
      { id: 'rot', label: { code: 'field.rot' }, value: ch.rot, min: 0, max: 359 },
      { id: 'z0', label: { code: 'field.z0' }, value: ch.z0, min: 0, max: 120 },
      { id: 'z1', label: { code: 'field.z1' }, value: ch.z1, min: 0.5, max: 140 },
    ];
  }
  if (st.selKind === 'fastener' && st.selIndex !== undefined && plan.fasteners[st.selIndex]) {
    const f = plan.fasteners[st.selIndex];
    return [
      { id: 'x', label: { code: 'field.x' }, value: f.x, min: -400, max: 400 },
      { id: 'y', label: { code: 'field.y' }, value: f.y, min: -400, max: 400 },
    ];
  }
  return undefined;
}

export function surfaceDraw(p: P, plan: CasePlan, built: CaseBuild | null, surface: Surface): Drawing {
  const st = readState(surface.state, plan, surface.selected);
  const items: Item[] = [];

  if (plan.contour.length < 3) {
    items.push({ type: 'text', x: 0, y: 0, text: { code: 'surface.noContour' }, style: 'warn', align: 'center', bubble: true });
    return { frame: { x0: -60, y0: -40, x1: 60, y1: 40 }, items };
  }

  const b = plan.contourBox;
  const pad = Math.max(12, Math.max(b.w, b.h) * 0.14);
  const frame2d = { x0: b.minX - pad, y0: b.minY - pad, x1: b.maxX + pad, y1: b.maxY + pad };
  const fields = sideFields(plan, st);

  // --------------------------------------------------------------------------- VIEW 1 & 4: FRONT / BACK
  if (surface.view === 'front' || surface.view === 'back') {
    const isBack = surface.view === 'back';
    const mx = (x: number) => (isBack ? -x : x);
    const contourPts: [number, number][] = plan.contour.map(([x, y]) => [mx(x), y]);

    // Outer contour + subtle centre crosshairs
    items.push({ type: 'line', pts: contourPts, closed: true, style: 'normal', width: 2 });
    if (plan.interiorStyle !== 'pockets') {
      try {
        const inner = host.offset({ subs: [polygon(plan.contour)], delta: -plan.shellWall, join: 'round' });
        for (const sp of inner) {
          const pts: [number, number][] = sp.nodes.map((n) => [mx(round2(n.x)), round2(n.y)]);
          if (pts.length >= 3) {
            items.push({ type: 'line', pts, closed: true, style: 'muted', dash: true, width: 1.2, alpha: 0.6 });
          }
        }
      } catch {
        /* ignore offset failure in preview */
      }
    }
    items.push({ type: 'line', pts: [[b.minX - 4, 0], [b.maxX + 4, 0]], style: 'muted', dash: true, alpha: 0.3 });
    items.push({ type: 'line', pts: [[0, b.minY - 4], [0, b.maxY + 4]], style: 'muted', dash: true, alpha: 0.3 });

    // Active magnetic snap alignment guide lines while dragging
    if (st.guides?.length) {
      for (const g of st.guides) {
        if (g.axis === 'x') {
          const gx = mx(g.val);
          items.push({ type: 'line', pts: [[gx, b.minY - pad * 0.6], [gx, b.maxY + pad * 0.6]], style: 'accent', dash: true, width: 1.4 });
        } else {
          items.push({ type: 'line', pts: [[b.minX - pad * 0.6, g.val], [b.maxX + pad * 0.6, g.val]], style: 'accent', dash: true, width: 1.4 });
        }
      }
    }

    // Preview lanyard eyelet & removable back-cover pry notch
    if (plan.lanyardHole) {
      const lh = plan.lanyardHole;
      items.push({ type: 'line', pts: circlePts(mx(lh.x), lh.y, lh.dia / 2, 16), closed: true, style: 'accent', width: 1.4 });
    }
    if (plan.backNotchPoint) {
      const bn = plan.backNotchPoint;
      items.push({
        type: 'line',
        pts: circlePts(mx(bn.x), bn.y, bn.r, 16),
        closed: true,
        style: isBack ? 'warn' : 'muted',
        dash: !isBack,
        width: isBack ? 1.6 : 1.0,
        alpha: isBack ? 0.9 : 0.45,
      });
    }

    // Cable channels & custom ports (with 2-point endpoint drag handles!)
    plan.channels.forEach((ch, idx) => {
      const sel = st.selKind === 'channel' && st.selIndex === idx;
      const rot = isBack ? -ch.rot : ch.rot;
      const pts = rectPts(mx(ch.x), ch.y, ch.kind === 'port' ? ch.w : ch.len, ch.kind === 'port' ? ch.len : ch.w, rot);
      items.push({
        type: 'line',
        pts,
        closed: true,
        style: sel ? 'accent' : 'warn',
        width: sel ? 2.2 : 1.4,
        dash: ch.kind === 'channel',
        id: `ch:${idx}`,
      });
      items.push({ type: 'handle', x: mx(ch.x), y: ch.y, id: `ch:${idx}`, style: sel ? 'accent' : 'warn', size: sel ? 5.5 : 3.5 });
      if (ch.kind === 'channel') {
        const ep = channelEndpoints(ch);
        items.push({ type: 'handle', x: mx(ep.ax), y: ep.ay, id: `chA:${idx}`, style: sel ? 'accent' : 'warn', size: sel ? 5 : 3.5 });
        items.push({ type: 'handle', x: mx(ep.bx), y: ep.by, id: `chB:${idx}`, style: sel ? 'accent' : 'warn', size: sel ? 5 : 3.5 });
      }
      if (ch.name) {
        items.push({ type: 'text', x: mx(ch.x), y: ch.y - 3, text: ch.name, style: sel ? 'accent' : 'muted', align: 'center', bubble: true });
      }
    });

    // Placed components — TRUE zone contour rendering (polys, circles, holes, acrylic recess, pinheaders, ports)
    plan.components.forEach((rc, idx) => {
      const sel = st.selKind === 'comp' && st.selIndex === idx;
      const onOtherSide = (isBack && rc.placed.mount === 'front') || (!isBack && rc.placed.mount === 'back');
      const cx = mx(rc.placed.x);
      const cy = rc.placed.y;
      const isScalable = rc.def.zones.some((z) => z.scalable);
      const scaleW = isScalable && rc.def.width > 0 ? rc.effW / rc.def.width : 1;
      const scaleH = isScalable && rc.def.depth > 0 ? rc.effD / rc.def.depth : 1;

      let drewMain = false;
      for (const z of rc.def.zones) {
        if (z.tag === 'pinheader' && !plan.pinClearance) continue;

        if (z.role === 'port') {
          const rad = ((isBack ? -rc.placed.rot : rc.placed.rot) * Math.PI) / 180;
          const dirAngle = z.dir === 'top' ? -Math.PI / 2 : z.dir === 'right' ? 0 : z.dir === 'left' ? Math.PI : Math.PI / 2;
          const a = dirAngle + rad;
          const [p0x, p0y] = xformLocalPt(z.x ?? 0, z.y ?? 0, rc.placed.x, rc.placed.y, rc.placed.rot, isBack);
          items.push({
            type: 'line',
            pts: [
              [p0x, p0y],
              [round2(p0x + Math.cos(a) * 10), round2(p0y + Math.sin(a) * 10)],
            ],
            style: 'warn',
            width: 2.2,
          });
          continue;
        }

        if (z.role === 'recess') {
          if (!p.generateAcrylic) continue;
          const loops = zoneShapeLoops(z.shape, z.x ?? 0, z.y ?? 0, 1, 1, rc, isBack);
          for (const pts of loops) {
            items.push({ type: 'line', pts, closed: true, style: 'accent', dash: true, width: 1.0, alpha: 0.6 });
          }
          continue;
        }

        const sw = z.scalable ? scaleW : 1;
        const sh = z.scalable ? scaleH : 1;
        const loops = zoneShapeLoops(z.shape, z.x ?? 0, z.y ?? 0, sw, sh, rc, isBack);
        for (const pts of loops) {
          if (z.role === 'pocket') {
            drewMain = true;
            const isPin = z.tag === 'pinheader';
            items.push({
              type: 'line',
              pts,
              closed: true,
              style: sel ? 'accent' : isPin ? 'muted' : onOtherSide ? 'muted' : 'normal',
              width: sel && !isPin ? 2.4 : isPin ? 1.0 : 1.5,
              dash: onOtherSide || isPin,
              alpha: isPin ? 0.55 : onOtherSide && !sel ? 0.65 : 1,
              ...(isPin ? {} : { id: `comp:${idx}` }),
            });
          } else if (z.role === 'front' || z.role === 'back') {
            drewMain = true;
            const matchesSide = (z.role === 'front' && !isBack) || (z.role === 'back' && isBack);
            items.push({
              type: 'line',
              pts,
              closed: true,
              style: sel ? 'accent' : matchesSide ? 'normal' : 'muted',
              width: matchesSide ? 1.4 : 1.0,
              dash: !matchesSide,
              id: `comp:${idx}`,
            });
          } else if (z.role === 'hole') {
            items.push({ type: 'line', pts, closed: true, style: sel ? 'accent' : 'muted', width: 1.0, alpha: 0.8 });
          }
        }
      }

      if (!drewMain) {
        const rot = isBack ? -rc.placed.rot : rc.placed.rot;
        items.push({
          type: 'line',
          pts: rectPts(cx, cy, rc.effW, rc.effD, rot),
          closed: true,
          style: sel ? 'accent' : 'normal',
          width: sel ? 2.4 : 1.5,
          id: `comp:${idx}`,
        });
      }

      items.push({ type: 'handle', x: cx, y: cy, id: `comp:${idx}`, style: sel ? 'accent' : 'normal', size: sel ? 6 : 4 });
      items.push({
        type: 'text',
        x: cx,
        y: cy,
        text: rc.placed.label || rc.def.shortLabel || rc.def.name.slice(0, 10),
        style: sel ? 'accent' : onOtherSide ? 'muted' : 'normal',
        align: 'center',
        bubble: true,
      });
    });

    // Fastener points
    plan.fasteners.forEach((f, idx) => {
      const sel = st.selKind === 'fastener' && st.selIndex === idx;
      const spec = FASTENERS[f.size] ?? FASTENERS.m25;
      const hiddenOnFront = !isBack && (f.kind === 'hidden_back' || f.kind === 'insert' || f.kind === 'dowel' || f.kind === 'magnet');
      const fx = mx(f.x);
      items.push({
        type: 'line',
        pts: circlePts(fx, f.y, Math.max(1.5, spec.holeDia / 2), 14),
        closed: true,
        style: sel ? 'accent' : hiddenOnFront ? 'muted' : 'normal',
        dash: hiddenOnFront,
        width: sel ? 2.2 : 1.4,
        id: `fast:${idx}`,
      });
      items.push({ type: 'handle', x: fx, y: f.y, id: `fast:${idx}`, style: sel ? 'accent' : 'muted', size: sel ? 5 : 3.5 });
    });

    // Outer dimension callout
    items.push({
      type: 'text',
      x: 0,
      y: b.minY - pad * 0.55,
      text: { code: isBack ? 'surface.backHeader' : 'surface.frontHeader', values: { w: round2(b.w), h: round2(b.h), layers: plan.layers.length } },
      style: 'muted',
      align: 'center',
      bubble: true,
    });

    return { frame: frame2d, items, ...(fields ? { fields } : {}) };
  }

  // --------------------------------------------------------------------------- VIEW 2: LAYER INSPECTOR (L1..Ln)
  if (surface.view === 'layer') {
    const layer = plan.layers.find((l) => l.num === st.layerNum) ?? plan.layers[0];
    const piece = built?.pieces.find((pc) => !pc.isAcrylic && pc.layerNum === layer?.num);

    if (piece) {
      for (const sp of piece.previewSubs) {
        items.push({ type: 'line', pts: subToPts(sp), closed: sp.closed, style: 'normal', width: 2 });
      }
      for (const mk of piece.previewMarks) {
        items.push({ type: 'line', pts: subToPts(mk), closed: mk.closed, style: 'accent', width: 1.1 });
      }
    } else {
      items.push({ type: 'line', pts: plan.contour, closed: true, style: 'muted', width: 1.5 });
    }

    // Clickable layer selector strip along the bottom
    const stripY = b.maxY + pad * 0.58;
    const nL = plan.layers.length;
    const spanW = Math.max(b.w, nL * 14);
    const stepX = nL > 1 ? spanW / (nL - 1) : 0;
    const xStart = nL > 1 ? -spanW / 2 : 0;
    for (let i = 0; i < nL; i++) {
      const l = plan.layers[i];
      const lx = round2(xStart + i * stepX);
      const active = l.num === layer?.num;
      items.push({ type: 'handle', x: lx, y: stripY, id: `pickLayer:${l.num}`, style: active ? 'accent' : 'muted', size: active ? 7 : 4.5 });
      items.push({ type: 'text', x: lx, y: stripY - 4.5, text: `L${l.num}`, style: active ? 'accent' : 'muted', align: 'center', bubble: true });
    }

    if (layer) {
      items.push({
        type: 'text',
        x: 0,
        y: b.minY - pad * 0.55,
        text: { code: 'surface.layerHeader', values: { n: layer.num, total: nL, z0: round2(layer.zFront0), z1: round2(layer.zFront1) } },
        style: 'accent',
        align: 'center',
        bubble: true,
      });
    }

    const highlight = built && piece ? [{ part: built.pieces.indexOf(piece) }] : undefined;
    return { frame: frame2d, items, ...(highlight ? { highlight } : {}) };
  }

  // --------------------------------------------------------------------------- VIEW 3: SIDE / Z-STACK CROSS SECTION
  const spanX = Math.max(b.w, 40);
  const totalH = Math.max(plan.totalHeight, 6);
  const padX = Math.max(18, spanX * 0.25);
  const padY = Math.max(8, totalH * 0.35);

  for (const l of plan.layers) {
    const active = l.num === st.layerNum;
    const pts: [number, number][] = [
      [-spanX / 2, l.zFront0],
      [spanX / 2, l.zFront0],
      [spanX / 2, l.zFront1],
      [-spanX / 2, l.zFront1],
    ];
    items.push({
      type: 'line',
      pts,
      closed: true,
      style: active ? 'accent' : l.kind === 'middle' ? 'muted' : 'normal',
      width: active ? 2 : 1.2,
      id: `pickLayer:${l.num}`,
    });
    items.push({
      type: 'text',
      x: -spanX / 2 - 4,
      y: (l.zFront0 + l.zFront1) / 2,
      text: `L${l.num}`,
      style: active ? 'accent' : 'muted',
      align: 'center',
      bubble: true,
    });
  }

  const frontOff = plan.hasFront ? plan.thickness : 0;
  plan.components.forEach((rc, idx) => {
    const sel = st.selKind === 'comp' && st.selIndex === idx;
    const box = rotatedBBox(rc.effW, rc.effD, rc.placed.rot);
    const y0 = frontOff + rc.zCav0;
    const y1 = frontOff + rc.zCav1;
    const pts: [number, number][] = [
      [rc.placed.x - box.w / 2, y0],
      [rc.placed.x + box.w / 2, y0],
      [rc.placed.x + box.w / 2, y1],
      [rc.placed.x - box.w / 2, y1],
    ];
    items.push({ type: 'line', pts, closed: true, style: sel ? 'accent' : 'warn', width: sel ? 2.4 : 1.5, id: `compZ:${idx}` });
    items.push({ type: 'handle', x: rc.placed.x, y: (y0 + y1) / 2, id: `compZ:${idx}`, style: sel ? 'accent' : 'warn', size: sel ? 6 : 4 });
    items.push({
      type: 'text',
      x: rc.placed.x,
      y: (y0 + y1) / 2,
      text: rc.placed.label || rc.def.shortLabel || `C${idx + 1}`,
      style: sel ? 'accent' : 'normal',
      align: 'center',
      bubble: true,
    });
  });

  for (const f of plan.fasteners) {
    const yStart = f.kind === 'hidden_back' || f.kind === 'insert' || f.kind === 'dowel' ? frontOff : f.kind === 'magnet' ? Math.max(0, totalH - 2 * plan.thickness) : 0;
    const yEnd = f.kind === 'dowel' ? totalH - (plan.hasBack ? plan.thickness : 0) : totalH;
    items.push({ type: 'line', pts: [[f.x, yStart], [f.x, yEnd]], style: 'muted', dash: true, width: 1.5 });
  }

  items.push({
    type: 'text',
    x: 0,
    y: -padY * 0.45,
    text: { code: 'surface.sideHeader', values: { h: round2(totalH), layers: plan.layers.length } },
    style: 'muted',
    align: 'center',
    bubble: true,
  });

  return {
    frame: { x0: -spanX / 2 - padX, y0: -padY, x1: spanX / 2 + padX, y1: totalH + padY * 0.6 },
    items,
    ...(fields ? { fields } : {}),
  };
}

export function surfaceEvent(p: P, plan: CasePlan, ev: Pointer, surface: Surface): EventResult | null {
  const st = readState(surface.state, plan, surface.selected);
  const isBack = surface.view === 'back';
  const unmirrorX = (x: number) => (isBack ? -x : x);

  // List row selection synced from the dialog
  if (ev.type === 'select' && ev.list !== undefined && typeof ev.row === 'number') {
    if (ev.list === 'components') {
      return { state: { ...st, selKind: ev.row >= 0 ? 'comp' : undefined, selIndex: ev.row >= 0 ? ev.row : undefined, drag: undefined, guides: undefined } };
    }
    if (ev.list === 'channels') {
      return { state: { ...st, selKind: ev.row >= 0 ? 'channel' : undefined, selIndex: ev.row >= 0 ? ev.row : undefined, drag: undefined, guides: undefined } };
    }
    if (ev.list === 'fasteners') {
      return { state: { ...st, selKind: ev.row >= 0 ? 'fastener' : undefined, selIndex: ev.row >= 0 ? ev.row : undefined, drag: undefined, guides: undefined } };
    }
    return null;
  }

  // Right-column direct numeric field edit
  if (ev.type === 'field' && ev.field && typeof ev.value === 'number' && st.selIndex !== undefined) {
    if (st.selKind === 'comp') {
      const list = readComponents(p.components);
      const item = list[st.selIndex];
      if (!item) return null;
      const copy = { ...item };
      if (ev.field === 'x') copy.x = round2(ev.value);
      else if (ev.field === 'y') copy.y = round2(ev.value);
      else if (ev.field === 'rot') copy.rot = round2(((ev.value % 360) + 360) % 360);
      else if (ev.field === 'zOffset') copy.zOffset = Math.max(0, round2(ev.value));
      else if (ev.field === 'w') copy.w = Math.max(1, round2(ev.value));
      else if (ev.field === 'h') copy.h = Math.max(1, round2(ev.value));
      list[st.selIndex] = copy;
      return { patch: { components: writeComponents(list) } };
    }
    if (st.selKind === 'channel') {
      const list = readChannels(p.channels);
      const item = list[st.selIndex];
      if (!item) return null;
      const copy = { ...item };
      if (ev.field === 'x') copy.x = round2(ev.value);
      else if (ev.field === 'y') copy.y = round2(ev.value);
      else if (ev.field === 'len') copy.len = Math.max(1, round2(ev.value));
      else if (ev.field === 'w') copy.w = Math.max(1, round2(ev.value));
      else if (ev.field === 'rot') copy.rot = round2(((ev.value % 360) + 360) % 360);
      else if (ev.field === 'z0') copy.z0 = Math.max(0, round2(ev.value));
      else if (ev.field === 'z1') copy.z1 = Math.max(0.5, round2(ev.value));
      list[st.selIndex] = copy;
      return { patch: { channels: writeChannels(list) } };
    }
    if (st.selKind === 'fastener') {
      const list = readFasteners(p.fasteners);
      const item = list[st.selIndex];
      if (!item) return null;
      const copy = { ...item };
      if (ev.field === 'x') copy.x = round2(ev.value);
      else if (ev.field === 'y') copy.y = round2(ev.value);
      list[st.selIndex] = copy;
      return { patch: { fasteners: writeFasteners(list) } };
    }
    return null;
  }

  // Keyboard shortcuts: R rotate 90°, E align to nearest contour edge, Delete remove, Arrows step layer
  if (ev.type === 'key' && ev.key) {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') {
      const next = Math.min(plan.layers.length, st.layerNum + 1);
      return { state: { ...st, layerNum: next } };
    }
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') {
      const prev = Math.max(1, st.layerNum - 1);
      return { state: { ...st, layerNum: prev } };
    }
    if ((ev.key === 'e' || ev.key === 'E') && st.selIndex !== undefined) {
      if (st.selKind === 'comp') {
        const list = readComponents(p.components);
        const item = list[st.selIndex];
        if (!item) return null;
        const def = resolveDef(item, readUserLibrary(p.userLibrary));
        const aligned = alignComponentToEdge(item, def, plan.contour, plan.minWall);
        if (!aligned) return null;
        list[st.selIndex] = aligned;
        return { patch: { components: writeComponents(list) }, message: { code: 'msg.alignedEdge' } };
      }
      if (st.selKind === 'channel') {
        const list = readChannels(p.channels);
        const item = list[st.selIndex];
        if (!item) return null;
        const aligned = alignChannelToEdge(item, plan.contour, plan.minWall);
        if (!aligned) return null;
        list[st.selIndex] = aligned;
        return { patch: { channels: writeChannels(list) }, message: { code: 'msg.alignedEdge' } };
      }
    }
    if ((ev.key === 'r' || ev.key === 'R') && st.selIndex !== undefined) {
      if (st.selKind === 'comp') {
        const list = readComponents(p.components);
        if (!list[st.selIndex]) return null;
        list[st.selIndex] = { ...list[st.selIndex], rot: (list[st.selIndex].rot + 90) % 360 };
        return { patch: { components: writeComponents(list) } };
      }
      if (st.selKind === 'channel') {
        const list = readChannels(p.channels);
        if (!list[st.selIndex]) return null;
        list[st.selIndex] = { ...list[st.selIndex], rot: (list[st.selIndex].rot + 90) % 360 };
        return { patch: { channels: writeChannels(list) } };
      }
    }
    if ((ev.key === 'Delete' || ev.key === 'Backspace') && st.selIndex !== undefined) {
      if (st.selKind === 'comp') {
        const list = readComponents(p.components);
        list.splice(st.selIndex, 1);
        return {
          patch: { components: writeComponents(list) },
          select: { components: -1 },
          state: { ...st, selKind: undefined, selIndex: undefined, drag: undefined, guides: undefined },
        };
      }
      if (st.selKind === 'channel') {
        const list = readChannels(p.channels);
        list.splice(st.selIndex, 1);
        return {
          patch: { channels: writeChannels(list) },
          select: { channels: -1 },
          state: { ...st, selKind: undefined, selIndex: undefined, drag: undefined, guides: undefined },
        };
      }
      if (st.selKind === 'fastener') {
        const list = readFasteners(p.fasteners);
        list.splice(st.selIndex, 1);
        return {
          patch: { fasteners: writeFasteners(list) },
          select: { fasteners: -1 },
          state: { ...st, selKind: undefined, selIndex: undefined, drag: undefined, guides: undefined },
        };
      }
    }
    return null;
  }

  // Double-click rotates a component or channel by 90°
  if (ev.type === 'dblclick' && ev.hit) {
    if (ev.hit.startsWith('comp:')) {
      const idx = Number(ev.hit.slice(5));
      const list = readComponents(p.components);
      if (list[idx]) {
        list[idx] = { ...list[idx], rot: (list[idx].rot + 90) % 360 };
        return { patch: { components: writeComponents(list) }, select: { components: idx, channels: -1, fasteners: -1 } };
      }
    }
    if (ev.hit.startsWith('ch:')) {
      const idx = Number(ev.hit.slice(3));
      const list = readChannels(p.channels);
      if (list[idx]) {
        list[idx] = { ...list[idx], rot: (list[idx].rot + 90) % 360 };
        return { patch: { channels: writeChannels(list) }, select: { channels: idx, components: -1, fasteners: -1 } };
      }
    }
    return null;
  }

  // Pointer down: pick layer or start dragging an item (including 2-point channel endpoints chA / chB)
  if (ev.type === 'down') {
    if (ev.hit?.startsWith('pickLayer:')) {
      const num = Number(ev.hit.slice(10));
      return { state: { ...st, layerNum: Math.max(1, Math.min(plan.layers.length, num)), drag: undefined, guides: undefined } };
    }
    if (ev.hit?.startsWith('comp:')) {
      const idx = Number(ev.hit.slice(5));
      const item = readComponents(p.components)[idx];
      if (!item) return null;
      return {
        select: { components: idx, channels: -1, fasteners: -1 },
        state: {
          ...st,
          selKind: 'comp',
          selIndex: idx,
          guides: undefined,
          drag: { kind: 'comp-move', index: idx, startX: ev.x, startY: ev.y, origX: item.x, origY: item.y, origZ: item.zOffset },
        },
      };
    }
    if (ev.hit?.startsWith('compZ:')) {
      const idx = Number(ev.hit.slice(6));
      const item = readComponents(p.components)[idx];
      if (!item) return null;
      return {
        select: { components: idx, channels: -1, fasteners: -1 },
        state: {
          ...st,
          selKind: 'comp',
          selIndex: idx,
          guides: undefined,
          drag: { kind: 'comp-z', index: idx, startX: ev.x, startY: ev.y, origX: item.x, origY: item.y, origZ: item.zOffset },
        },
      };
    }
    if (ev.hit?.startsWith('chA:') || ev.hit?.startsWith('chB:')) {
      const isA = ev.hit.startsWith('chA:');
      const idx = Number(ev.hit.slice(4));
      const item = readChannels(p.channels)[idx];
      if (!item) return null;
      const ep = channelEndpoints(item);
      return {
        select: { channels: idx, components: -1, fasteners: -1 },
        state: {
          ...st,
          selKind: 'channel',
          selIndex: idx,
          guides: undefined,
          drag: {
            kind: isA ? 'channel-a' : 'channel-b',
            index: idx,
            startX: ev.x,
            startY: ev.y,
            origX: isA ? ep.ax : ep.bx,
            origY: isA ? ep.ay : ep.by,
            origZ: 0,
            anchorX: isA ? ep.bx : ep.ax,
            anchorY: isA ? ep.by : ep.ay,
          },
        },
      };
    }
    if (ev.hit?.startsWith('ch:')) {
      const idx = Number(ev.hit.slice(3));
      const item = readChannels(p.channels)[idx];
      if (!item) return null;
      return {
        select: { channels: idx, components: -1, fasteners: -1 },
        state: {
          ...st,
          selKind: 'channel',
          selIndex: idx,
          guides: undefined,
          drag: { kind: 'channel-move', index: idx, startX: ev.x, startY: ev.y, origX: item.x, origY: item.y, origZ: 0 },
        },
      };
    }
    if (ev.hit?.startsWith('fast:')) {
      const idx = Number(ev.hit.slice(5));
      const item = readFasteners(p.fasteners)[idx];
      if (!item) return null;
      return {
        select: { fasteners: idx, components: -1, channels: -1 },
        state: {
          ...st,
          selKind: 'fastener',
          selIndex: idx,
          guides: undefined,
          drag: { kind: 'fastener-move', index: idx, startX: ev.x, startY: ev.y, origX: item.x, origY: item.y, origZ: 0 },
        },
      };
    }
    // Empty click clears selection
    return {
      select: { components: -1, channels: -1, fasteners: -1 },
      state: { ...st, selKind: undefined, selIndex: undefined, drag: undefined, guides: undefined },
    };
  }

  // Pointer drag move (with magnetic snapping & visual guides unless Shift is held for fine move)
  if (ev.type === 'move' && ev.drag && st.drag) {
    const dx = unmirrorX(ev.x) - unmirrorX(st.drag.startX);
    const dy = ev.y - st.drag.startY;
    const freeFine = Boolean(ev.shift);

    if (st.drag.kind === 'comp-move') {
      const list = readComponents(p.components);
      const item = list[st.drag.index];
      if (!item) return null;
      const rawX = st.drag.origX + dx;
      const rawY = st.drag.origY + dy;
      const snapped = freeFine ? { x: round2(rawX), y: round2(rawY), guides: [] } : magneticSnap(rawX, rawY, plan, 'comp', st.drag.index);
      list[st.drag.index] = { ...item, x: snapped.x, y: snapped.y };
      return { patch: { components: writeComponents(list) }, state: { ...st, guides: snapped.guides } };
    }
    if (st.drag.kind === 'comp-z') {
      const list = readComponents(p.components);
      const item = list[st.drag.index];
      if (!item) return null;
      const dir = item.mount === 'back' ? -1 : 1;
      const nextZ = Math.max(0, (freeFine ? round2 : roundHalf)(st.drag.origZ + dy * dir));
      list[st.drag.index] = { ...item, zOffset: nextZ };
      return { patch: { components: writeComponents(list) } };
    }
    if (st.drag.kind === 'channel-move') {
      const list = readChannels(p.channels);
      const item = list[st.drag.index];
      if (!item) return null;
      const rawX = st.drag.origX + dx;
      const rawY = st.drag.origY + dy;
      const snapped = freeFine ? { x: round2(rawX), y: round2(rawY), guides: [] } : magneticSnap(rawX, rawY, plan, 'channel', st.drag.index);
      list[st.drag.index] = { ...item, x: snapped.x, y: snapped.y };
      return { patch: { channels: writeChannels(list) }, state: { ...st, guides: snapped.guides } };
    }
    if ((st.drag.kind === 'channel-a' || st.drag.kind === 'channel-b') && st.drag.anchorX !== undefined && st.drag.anchorY !== undefined) {
      const list = readChannels(p.channels);
      const item = list[st.drag.index];
      if (!item) return null;
      const rawX = st.drag.origX + dx;
      const rawY = st.drag.origY + dy;
      const snapped = freeFine ? { x: round2(rawX), y: round2(rawY), guides: [] } : magneticSnap(rawX, rawY, plan, 'channel', st.drag.index);
      const ax = st.drag.kind === 'channel-a' ? snapped.x : st.drag.anchorX;
      const ay = st.drag.kind === 'channel-a' ? snapped.y : st.drag.anchorY;
      const bx = st.drag.kind === 'channel-b' ? snapped.x : st.drag.anchorX;
      const by = st.drag.kind === 'channel-b' ? snapped.y : st.drag.anchorY;
      const len = Math.max(2, round2(Math.hypot(bx - ax, by - ay)));
      const rot = round2(((Math.atan2(by - ay, bx - ax) * 180) / Math.PI + 360) % 360);
      list[st.drag.index] = { ...item, x: round2((ax + bx) / 2), y: round2((ay + by) / 2), len, rot };
      return { patch: { channels: writeChannels(list) }, state: { ...st, guides: snapped.guides } };
    }
    if (st.drag.kind === 'fastener-move') {
      const list = readFasteners(p.fasteners);
      const item = list[st.drag.index];
      if (!item) return null;
      const rawX = st.drag.origX + dx;
      const rawY = st.drag.origY + dy;
      const snapped = freeFine ? { x: round2(rawX), y: round2(rawY), guides: [] } : magneticSnap(rawX, rawY, plan, 'fastener', st.drag.index);
      list[st.drag.index] = { ...item, x: snapped.x, y: snapped.y };
      return { patch: { fasteners: writeFasteners(list) }, state: { ...st, guides: snapped.guides } };
    }
  }

  if (ev.type === 'up' && st.drag) {
    return { state: { ...st, drag: undefined, guides: undefined } };
  }

  return null;
}
