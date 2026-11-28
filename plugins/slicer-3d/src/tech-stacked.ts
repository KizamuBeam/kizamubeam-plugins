import { host, polygon, random, rect, type Issue, type Pose, type Region, type SubPath, type V3 } from '../../../sdk/ts';
import type { BuiltPart, DowelPoint, SlicerParams, TechniqueResult, WorldModel } from './types';
import {
  AXIS_FRAMES,
  distToRegionEdges,
  dowelHoleFlat,
  flatPolysToSubs,
  pointInRegion,
  polyBoundsFlat,
  regionAreaMm2,
  shiftSubs,
  sliceWorld,
  splitRegionByLength,
  v3add,
  worldRange,
} from './geom';
import { parseSpacingCurve, samplePositions } from './spacing';
import { modelCode, placePartLabel, puzzleCodeFor, singleStrokeLabel } from './labels';

export function parseDowels(raw: string): DowelPoint[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && typeof x.u === 'number' && typeof x.v === 'number' && Number.isFinite(x.u) && Number.isFinite(x.v))
      .map((x) => ({ u: x.u, v: x.v }));
  } catch {
    return [];
  }
}

export function buildStacked(wm: WorldModel, p: SlicerParams): TechniqueResult {
  const frame = AXIS_FRAMES[p.axis];
  const [wMin, wMax] = worldRange(wm, frame.w);
  const span = Math.max(0.1, wMax - wMin);
  const th = Math.max(0.2, p.thickness);
  const gap = Math.max(0, p.stackGap);
  const pitch = th + gap;

  const baseCount = Math.max(1, Math.round(span / pitch));
  const curve = parseSpacingCurve(p.spacingData);

  // Compute slice bottom positions z0 along frame.w
  let zStarts: number[];
  if (p.varySpacing && baseCount >= 2) {
    // Variable spacing positions represent slice centers, clamped to avoid overlap
    const centers = samplePositions(wMin + th / 2, wMax - th / 2, baseCount, true, curve, 0);
    zStarts = [];
    for (const c of centers) {
      const z0 = c - th / 2 + p.stackShift;
      if (zStarts.length === 0 || z0 >= zStarts[zStarts.length - 1] + th * 0.98) {
        if (z0 + th * 0.1 >= wMin && z0 <= wMax) zStarts.push(z0);
      }
    }
    if (!zStarts.length) zStarts = [wMin];
  } else {
    zStarts = [];
    const shift = p.stackShift % pitch;
    for (let i = 0; i < baseCount; i++) {
      const z0 = wMin + shift + i * pitch;
      if (z0 + th > wMin + 0.05 && z0 < wMax - 0.05) zStarts.push(z0);
    }
    if (!zStarts.length) zStarts = [wMin];
  }

  // Batch slice all required sample heights in a single native host.slice call!
  const eps = Math.min(th * 0.03, 0.02);
  const clampW = (h: number) => Math.min(wMax - eps, Math.max(wMin + eps, h));
  const heights: number[] = [];
  if (p.stackSample === 'mid') {
    for (const z0 of zStarts) heights.push(clampW(z0 + th / 2));
  } else {
    for (const z0 of zStarts) {
      heights.push(clampW(z0 + eps));
      heights.push(clampW(z0 + th - eps));
    }
  }

  const sliced = sliceWorld(wm, p, frame, heights);
  let openChains = 0;
  const rawRegions: Region[] = [];

  for (let i = 0; i < zStarts.length; i++) {
    let reg: Region;
    if (p.stackSample === 'mid') {
      const l = sliced.layers[i];
      openChains += l.open;
      reg = l.region;
    } else {
      const lo = sliced.layers[i * 2];
      const hi = sliced.layers[i * 2 + 1];
      openChains += lo.open + hi.open;
      reg =
        p.stackSample === 'outer'
          ? host.region({ op: 'union', a: lo.region, b: hi.region })
          : host.region({ op: 'intersection', a: lo.region, b: hi.region });
    }
    // Optional shell hollowing (ringMode or hollowWall)
    const wall = p.ringMode ? Math.max(2, p.ringWall) : p.hollowWall > 0 ? p.hollowWall : 0;
    const isEndCap = p.ringMode && p.ringSolidEnds && (i === 0 || i === zStarts.length - 1);
    if (wall > 0 && !isEndCap && reg.length) {
      const inner = host.region({ op: 'offset', a: reg, delta: -wall });
      if (inner.length) reg = host.region({ op: 'difference', a: reg, b: inner });
    }
    rawRegions.push(reg);
  }

  const issues: Issue[] = [];
  const parts: BuiltPart[] = [];
  const prefix = modelCode(p);
  const axisLetter = p.axis.toUpperCase();
  const minArea = Math.max(0.1, p.minArea);
  const dowelDia = Math.max(1.5, p.dowelDia);
  const minDowelMargin = Math.max(1.5, p.minFinger * 0.7);
  const customDowels = parseDowels(p.dowelsData);
  const rng = random(1337 + zStarts.length * 31);

  // Compute dowel positions per layer pair (layer i <-> layer i+1)
  interface PlacedDowel {
    u: number;
    v: number;
    code: string;
  }
  const layerDowels: PlacedDowel[][] = Array.from({ length: zStarts.length }, () => []);
  let dowelWarnings = 0;
  const pegCount = { total: 0 };

  if (p.dowelType !== 'none' && zStarts.length >= 2) {
    // For aligned mode, pick candidate points from the core intersection or mid-stack
    let alignedPts: DowelPoint[] = [];
    if (p.dowelMode === 'custom' && customDowels.length) {
      alignedPts = customDowels;
    } else if (p.dowelMode === 'aligned') {
      // Find largest common intersection across middle layers
      const midIdx = Math.floor(zStarts.length / 2);
      const baseReg = rawRegions[midIdx];
      if (baseReg && baseReg.length) {
        alignedPts = pickDowelPointsInRegion(baseReg, p.dowelCount, dowelDia / 2 + minDowelMargin, null);
      }
    }

    for (let i = 0; i < zStarts.length - 1; i++) {
      const rA = rawRegions[i];
      const rB = rawRegions[i + 1];
      if (!rA.length || !rB.length) continue;
      const overlap = host.region({ op: 'intersection', a: rA, b: rB });
      if (!overlap.length) continue;

      let candidates: DowelPoint[];
      if (p.dowelMode === 'random') {
        candidates = pickDowelPointsInRegion(overlap, p.dowelCount, dowelDia / 2 + minDowelMargin, rng);
      } else {
        candidates = alignedPts.filter((pt) => {
          if (!pointInRegion(pt.u, pt.v, overlap)) return false;
          return distToRegionEdges(pt.u, pt.v, overlap) >= dowelDia / 2 + minDowelMargin * 0.6;
        });
        if (!candidates.length && p.dowelMode === 'aligned') {
          candidates = pickDowelPointsInRegion(overlap, Math.min(2, p.dowelCount), dowelDia / 2 + minDowelMargin, null);
        }
      }

      if (!candidates.length) {
        dowelWarnings++;
      } else {
        candidates.forEach((pt, idx) => {
          const code = `${i + 1}${String.fromCharCode(97 + (idx % 26))}`;
          // Hide dowels: ensure hole is inside overlap (covered by both adjacent layers)
          if (p.hideDowels) {
            if (!pointInRegion(pt.u, pt.v, overlap)) return;
            if (distToRegionEdges(pt.u, pt.v, overlap) < dowelDia / 2 + 0.4) return;
          }
          // Avoid duplicate near-identical holes on same layer
          const addUnique = (arr: PlacedDowel[]) => {
            if (!arr.some((e) => Math.hypot(e.u - pt.u, e.v - pt.v) < dowelDia * 1.15)) {
              arr.push({ u: pt.u, v: pt.v, code });
            }
          };
          addUnique(layerDowels[i]);
          addUnique(layerDowels[i + 1]);
          pegCount.total++;
        });
      }
    }
  }

  if (dowelWarnings > 0) {
    issues.push({ key: 'dowelDia', level: 'warn', code: 'dowel-no-room', values: { n: dowelWarnings } });
  }

  // Connectivity check: check if each layer overlaps its neighbor (floating islands!)
  let emptyCount = 0;
  let floatingCount = 0;
  let multiIslandLayers = 0;
  let partSerial = 0;
  const maxPiece = p.maxPiece > 0 ? p.maxPiece : 0;
  let coveredHeight = 0;

  for (let i = 0; i < zStarts.length; i++) {
    let reg = rawRegions[i];
    if (!reg.length) {
      emptyCount++;
      continue;
    }

    // Check overlap with previous layer
    if (i > 0 && rawRegions[i - 1].length) {
      const ov = host.region({ op: 'intersection', a: reg, b: rawRegions[i - 1] });
      if (!ov.length) floatingCount++;
    }

    // Subtract dowel holes (compensated for play: positive play = slightly larger hole)
    const dList = layerDowels[i];
    if (dList.length) {
      const holeDia = Math.max(0.5, dowelDia + p.play);
      const holeLoops = dList.map((d) => dowelHoleFlat(d.u, d.v, holeDia, p.dowelShape, Math.max(0.4, th + p.play)));
      const holeReg = host.region({ op: 'loops', loops: holeLoops });
      reg = host.region({ op: 'difference', a: reg, b: holeReg });
    }

    // Apply kerf offset (+kerf/2 expands outer contours and shrinks holes)
    const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: reg, delta: p.kerf / 2 }) : reg;
    const islands = host.region({ op: 'islands', a: kerfed, minArea });
    if (!islands.length) {
      emptyCount++;
      continue;
    }
    coveredHeight += th;
    if (islands.length > 1) multiIslandLayers++;

    const nextReg = i + 1 < rawRegions.length ? rawRegions[i + 1] : null;
    const z0 = zStarts[i];

    islands.forEach((islandPolys, islIdx) => {
      // Split oversized rings/pieces if maxPiece is set
      const islReg: Region = islandPolys;
      const pieces = maxPiece > 0 ? splitRegionByLength(islReg, maxPiece, p.play, minArea) : [islReg];

      pieces.forEach((pieceReg, pcIdx) => {
        const cleaned = host.region({ op: 'clean', a: pieceReg, minArea });
        if (!cleaned.polys.length) return;
        const b = polyBoundsFlat(cleaned.polys);
        const cx = (b.x0 + b.x1) / 2;
        const cy = (b.y0 + b.y1) / 2;
        const subs = flatPolysToSubs(cleaned.polys, cx, cy, true);

        const suffix = (islands.length > 1 ? String.fromCharCode(97 + (islIdx % 26)) : '') + (pieces.length > 1 ? `.${pcIdx + 1}` : '');
        const key = `${axisLetter}-${i + 1}${suffix}`;
        const displayCode = p.puzzleMode ? puzzleCodeFor(partSerial) : prefix ? `${prefix} ${key}` : key;
        partSerial++;

        const marks: SubPath[] = [];
        if (p.labels) {
          const cover = p.hideLabels && nextReg ? nextReg : null;
          const lblMarks = placePartLabel(cleaned.polys, displayCode, p.labelSize, p.arrows, cover);
          marks.push(...shiftSubs(lblMarks, -cx, -cy));
        }
        // Engrave dowel hole codes beside each hole belonging to this piece
        if (p.labels && dList.length) {
          for (const d of dList) {
            if (d.u >= b.x0 - 2 && d.u <= b.x1 + 2 && d.v >= b.y0 - 2 && d.v <= b.y1 + 2) {
              const dMarks = singleStrokeLabel(d.code, d.u - cx, d.v - cy + dowelDia * 0.75 + 1.5, Math.min(3.2, p.labelSize * 0.7));
              marks.push(...dMarks);
            }
          }
        }

        // Exact 3D pose: point (x, y) in local coords corresponds to (x + cx, y + cy) in (frame.u, frame.v) at height z0 along frame.w
        const o: V3 = v3add(v3add(v3add([0, 0, 0], frame.u, cx), frame.v, cy), frame.w, z0);
        const pose: Pose = { o, u: frame.u, v: frame.v, n: frame.w };

        parts.push({
          key,
          label: `Schicht ${key}`,
          subs,
          marks,
          pose,
          areaMm2: regionAreaMm2(cleaned.polys),
          thickness: th,
          order: i * 10 + islIdx,
          group: `L${i + 1}`,
          connectsTo: i > 0 ? [`${axisLetter}-${i}`] : [],
        });
      });
    });
  }

  // Generate flat pegs or tabbed spacers from the same sheet if requested!
  if ((p.dowelType === 'peg' || p.dowelType === 'spacer') && pegCount.total > 0) {
    const count = Math.min(60, pegCount.total);
    const pegW = Math.max(2, dowelDia);
    const pegL = p.dowelType === 'spacer' ? Math.max(th * 2 + gap, th * 2 + 2) : Math.max(th * 2, 6);
    const shoulderW = pegW + 3;
    for (let k = 0; k < count; k++) {
      const key = p.dowelType === 'spacer' ? `SP-${k + 1}` : `PG-${k + 1}`;
      let sub: SubPath;
      if (p.dowelType === 'spacer' && gap > 0.2) {
        // Tabbed spacer: wider center of length `gap`, narrow tenons of length `th` on both ends
        const hw = pegW / 2 + p.kerf / 2;
        const sw = shoulderW / 2 + p.kerf / 2;
        const hg = gap / 2;
        const ht = hg + th;
        sub = polygon([
          [-hw, -ht], [hw, -ht], [hw, -hg], [sw, -hg],
          [sw, hg], [hw, hg], [hw, ht], [-hw, ht],
          [-hw, hg], [-sw, hg], [-sw, -hg], [-hw, -hg],
        ]);
      } else {
        sub = rect(pegW + p.kerf, pegL + p.kerf);
      }
      parts.push({
        key,
        label: p.dowelType === 'spacer' ? `Abstandhalter ${k + 1}` : `Steckstift ${k + 1}`,
        subs: [sub],
        marks: [],
        pose: { o: [wm.max[0] + 15 + (k % 8) * (shoulderW + 4), wm.min[1] + Math.floor(k / 8) * (pegL + 4), 0], u: [1, 0, 0], v: [0, -1, 0], n: [0, 0, 1] },
        areaMm2: pegW * pegL,
        thickness: th,
        order: 9000 + k,
      });
    }
  }

  if (emptyCount > 0) issues.push({ level: 'warn', code: 'empty-slices', values: { n: emptyCount } });
  if (multiIslandLayers > 0) issues.push({ level: 'warn', code: 'multi-island', values: { n: multiIslandLayers } });
  if (floatingCount > 0) issues.push({ level: 'warn', code: 'floating-parts', values: { n: floatingCount } });
  if (zStarts.length > 120) issues.push({ key: 'thickness', level: 'warn', code: 'many-slices', values: { n: zStarts.length } });

  const coverage = Math.min(1, coveredHeight / Math.max(0.1, span - gap * Math.max(0, zStarts.length - 1)));
  const steps = [
    `1. Alle ${parts.length} Schichten entlang der ${axisLetter}-Achse von ${axisLetter}-1 bis ${axisLetter}-${zStarts.length} sortieren.`,
    p.dowelType !== 'none'
      ? `2. Schichten trocken auf die ${p.dowelType === 'spacer' ? 'Abstandhalter' : p.dowelType === 'peg' ? 'Steckstifte' : 'Dübel'} (Ø ${dowelDia} mm) stecken und Ausrichtung über Pfeile prüfen.`
      : '2. Schichten anhand der Nummern und Orientierungspfeile trocken übereinander ausrichten.',
    '3. Schicht für Schicht verleimen und gleichmäßig verpressen.',
  ];

  return {
    parts,
    issues,
    coverage,
    openChains,
    floatingCount,
    assemblySteps: steps,
    extraInfo: [
      ['info.slices', `${zStarts.length}`],
      ...(p.ringMode ? [['info.ringWall', `${p.ringWall} mm`] as [string, string]] : []),
    ],
  };
}

/** Pick up to `count` well-separated dowel positions strictly inside `reg` with margin `margin` from all edges */
function pickDowelPointsInRegion(
  reg: Region,
  count: number,
  margin: number,
  rng: (() => number) | null,
): DowelPoint[] {
  const shrunk = host.region({ op: 'offset', a: reg, delta: -margin });
  if (!shrunk.length) return [];
  const out: DowelPoint[] = [];
  const b = polyBoundsFlat(shrunk);
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  if (w < 0.5 || h < 0.5) return [];

  if (count === 1) {
    const deep = host.region({ op: 'deepest', polys: shrunk });
    if (deep) return [{ u: deep.p[0], v: deep.p[1] }];
  }

  // Generate candidate grid inside shrunk region and select greedily for maximum spread
  const candidates: DowelPoint[] = [];
  const gx = 9, gy = 9;
  for (let ix = 0; ix < gx; ix++) {
    for (let iy = 0; iy < gy; iy++) {
      const jitterX = rng ? (rng() - 0.5) * 0.4 : 0;
      const jitterY = rng ? (rng() - 0.5) * 0.4 : 0;
      const u = b.x0 + ((ix + 0.5 + jitterX) / gx) * w;
      const v = b.y0 + ((iy + 0.5 + jitterY) / gy) * h;
      if (pointInRegion(u, v, shrunk)) candidates.push({ u, v });
    }
  }
  if (!candidates.length) {
    const deep = host.region({ op: 'deepest', polys: shrunk });
    return deep ? [{ u: deep.p[0], v: deep.p[1] }] : [];
  }

  // Start with point farthest from center (or random in random mode)
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
  let first = candidates[0];
  if (rng) {
    first = candidates[Math.floor(rng() * candidates.length)];
  } else {
    let bestD = -1;
    for (const c of candidates) {
      const d = Math.hypot(c.u - cx, c.v - cy);
      if (d > bestD) {
        bestD = d;
        first = c;
      }
    }
  }
  out.push(first);

  const minSep = margin * 2.2;
  while (out.length < count) {
    let best: DowelPoint | null = null;
    let bestMinD = minSep;
    for (const c of candidates) {
      let md = Infinity;
      for (const e of out) md = Math.min(md, Math.hypot(c.u - e.u, c.v - e.v));
      if (md > bestMinD) {
        bestMinD = md;
        best = c;
      }
    }
    if (!best) break;
    out.push(best);
  }
  return out;
}
