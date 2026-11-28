// Jigsaw puzzle generator (#307 + multi-shape & unique-piece extension):
// Interlocking wooden puzzles in 8 shapes (rectangle, hexagon, circle, oval, triangle, octagon, star, heart),
// single continuous shared cut lines (zero double cuts), rotation-invariant unique piece geometry,
// matching outer frame, optional solid backing tray, optional multi-page material split, 3D poses, and piece numbers.
import { definePlugin, mm, random, strokeText, type Issue, type Part, type Pose, type SubPath, type Text } from '../../../sdk/ts';
import { chainInternalEdges } from './chaining';
import { buildHeartLayout } from './layoutHeart';
import { buildHexLayout } from './layoutHex';
import { buildRadialLayout } from './layoutRadial';
import { buildRectLayout } from './layoutRect';
import { buildStarLayout, buildTriangleLayout } from './layoutTri';
import { buildShapeContour, shapeDimensions } from './shapes';
import type { BoardShape, P, PuzzleLayout } from './types';
import { ensureUniquePieces, evaluateUniqueness } from './uniqueness';

const SQRT3 = Math.sqrt(3);

function flatPose(z: number): Pose {
  return { o: [0, 0, z], u: [1, 0, 0], v: [0, -1, 0], n: [0, 0, 1] };
}

function estimateMinCell(p: P): { cell: number; countKey: string } {
  switch (p.boardShape as BoardShape) {
    case 'rect':
      return { cell: Math.min(p.width / p.cols, p.height / p.rows), countKey: 'cols' };
    case 'hexagon':
      return { cell: p.width / (2 * p.rings + 1), countKey: 'rings' };
    case 'circle': {
      const dr = p.width / (2 * (p.rings + 1));
      return { cell: Math.min(dr, (2 * Math.PI * dr) / 6), countKey: 'rings' };
    }
    case 'oval': {
      const dr = Math.min(p.width, p.height) / (2 * (p.rings + 1));
      return { cell: Math.min(dr, (2 * Math.PI * dr) / 6), countKey: 'rings' };
    }
    case 'octagon': {
      const dr = p.width / (2 * (p.rings + 1));
      const minArc = 2 * dr * Math.tan(Math.PI / 8);
      return { cell: Math.min(dr, minArc), countKey: 'rings' };
    }
    case 'triangle':
      return { cell: ((p.width / p.triRows) * SQRT3) / 3, countKey: 'triRows' };
    case 'star':
      return { cell: p.width / (6 * p.starRings), countKey: 'starRings' };
    case 'heart':
      return { cell: p.width / p.cols, countKey: 'cols' };
  }
}

function supportsCorner(shape: BoardShape): boolean {
  return shape === 'rect' || shape === 'hexagon' || shape === 'triangle' || shape === 'octagon';
}

function maxCornerRadius(p: P): number {
  const { w, h } = shapeDimensions(p);
  switch (p.boardShape as BoardShape) {
    case 'rect':
      return Math.min(w, h) / 4;
    case 'hexagon': {
      // Half side length of flat-top hex is w / 4; corner fillet tangent d = r / sqrt(3) <= w / 4 * 0.9
      return (w / 4) * SQRT3 * 0.45;
    }
    case 'octagon': {
      const side = w * Math.tan(Math.PI / 8);
      return (side * 0.45) * Math.tan((3 * Math.PI) / 8);
    }
    case 'triangle': {
      // Tangent d = r * sqrt(3) <= w * 0.45
      return (w * 0.45) / SQRT3;
    }
    default:
      return 0;
  }
}

function subBBox(s: SubPath): { minX: number; maxX: number; minY: number; maxY: number; w: number; h: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const expand = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  const n = s.nodes.length;
  const segs = s.closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = s.nodes[i];
    const b = s.nodes[(i + 1) % n];
    expand(a.x, a.y);
    if (!a.cout && !b.cin) continue;
    const c1 = a.cout ?? a;
    const c2 = b.cin ?? b;
    for (let k = 1; k < 8; k++) {
      const t = k / 8;
      const mt = 1 - t;
      const x = mt * mt * mt * a.x + 3 * mt * mt * t * c1.x + 3 * mt * t * t * c2.x + t * t * t * b.x;
      const y = mt * mt * mt * a.y + 3 * mt * mt * t * c1.y + 3 * mt * t * t * c2.y + t * t * t * b.y;
      expand(x, y);
    }
  }
  if (n > 0) expand(s.nodes[n - 1].x, s.nodes[n - 1].y);
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
}

function buildLayout(p: P, rnd: () => number): PuzzleLayout {
  switch (p.boardShape as BoardShape) {
    case 'rect': {
      const legacy = !p.uniquePieces && p.shape !== 'mixed';
      return buildRectLayout(p, rnd, legacy);
    }
    case 'hexagon':
      return buildHexLayout(p, rnd);
    case 'circle':
    case 'oval':
    case 'octagon':
      return buildRadialLayout(p, rnd);
    case 'triangle':
      return buildTriangleLayout(p, rnd);
    case 'star':
      return buildStarLayout(p, rnd);
    case 'heart':
      return buildHeartLayout(p, rnd);
  }
}

definePlugin<P>({
  migrate({ params, from }) {
    if (from < 2) {
      return {
        boardShape: 'rect',
        rings: 4,
        triRows: 6,
        starRings: 2,
        uniquePieces: false,
        frameClearance: 0.1,
        backing: false,
        separateFramePage: false,
        ...params,
      };
    }
    return params;
  },

  validate(p) {
    const out: Issue[] = [];
    const { cell, countKey } = estimateMinCell(p);
    if (cell < 8) {
      out.push({ key: countKey, level: 'error', code: 'pieces-too-small', values: { min: 8 } });
    }
    if (supportsCorner(p.boardShape) && p.corner > 0) {
      const maxR = maxCornerRadius(p);
      if (p.corner > maxR) {
        out.push({ key: 'corner', level: 'error', code: 'corner-too-large' });
      } else if (p.corner > cell * 0.6) {
        out.push({ key: 'corner', level: 'warn', code: 'corner-cuts-pieces' });
      }
    }
    if (p.boardShape === 'oval') {
      const ratio = Math.max(p.width, p.height) / Math.max(1, Math.min(p.width, p.height));
      if (ratio > 3.5) {
        out.push({ key: 'height', level: 'warn', code: 'oval-stretched' });
      }
    }
    if (p.numbers && p.numberSize > cell * 0.32) {
      out.push({ key: 'numberSize', level: 'warn', code: 'numbers-large' });
    }
    return out;
  },

  generate(p) {
    const rnd = random(p.seed);
    const layout = buildLayout(p, rnd);

    const uniq = p.uniquePieces
      ? ensureUniquePieces(layout.pieces, layout.edges, p.shape, p.jitter, rnd)
      : evaluateUniqueness(layout.pieces, layout.edges);

    const internalSubs = chainInternalEdges(layout.edges);
    const subs: SubPath[] = [layout.outer, ...internalSubs];

    const puzzle: Part = { key: 'puzzle', subs, at: { x: 0, y: 0 }, page: 0 };
    if (p.numbers) {
      const marks: SubPath[] = [];
      for (let i = 0; i < layout.pieces.length; i++) {
        const [x, y] = layout.pieces[i].center;
        marks.push(...strokeText(String(i + 1), p.numberSize, { x, y, align: 'center', valign: 'middle' }));
      }
      puzzle.marks = marks;
    }

    const parts: Part[] = [puzzle];
    const poses: Record<string, Pose> = {};
    const gap = 10;
    const puzzleBox = subBBox(layout.outer);

    if (p.frame) {
      const frameOuter = buildShapeContour(p, p.frameWidth);
      const frameInner = buildShapeContour(p, p.frameClearance);
      const frameBox = subBBox(frameOuter);
      const framePage = p.separateFramePage ? 1 : 0;
      const frameX = framePage === 0 ? puzzleBox.maxX - frameBox.minX + gap : 0;

      parts.push({
        key: 'frame',
        subs: [frameOuter, frameInner],
        at: { x: frameX, y: 0 },
        page: framePage,
      });

      if (p.backing) {
        const backOuter = buildShapeContour(p, p.frameWidth);
        const backX = frameX + frameBox.w + gap;
        parts.push({
          key: 'backing',
          subs: [backOuter],
          at: { x: backX, y: 0 },
          page: framePage,
        });
        poses.backing = flatPose(0);
        poses.puzzle = flatPose(3);
        poses.frame = flatPose(3);
      } else {
        poses.puzzle = flatPose(0);
        poses.frame = flatPose(0);
      }
    } else {
      poses.puzzle = flatPose(0);
    }

    const cut = parts.reduce((acc, part) => acc + part.subs.reduce((s, sp) => s + pathLength(sp), 0), 0);

    const info: [Text, Text][] = [
      ['pieces', String(layout.pieces.length)],
      ['size', `${mm(layout.outerW)} × ${mm(layout.outerH)} mm`],
      ['piece-size', layout.pieceSizeLabel],
    ];
    if (p.uniquePieces) {
      info.push(['unique-pieces', `${uniq.unique} / ${uniq.total}`]);
    }
    info.push(['cut-length', `${mm(cut / 1000)} m`]);

    const label: Text =
      p.boardShape === 'rect'
        ? { code: 'label', values: { cols: p.cols, rows: p.rows } }
        : {
            code: 'label.shaped',
            values: {
              shape: { code: `boardShape.${p.boardShape}` },
              pieces: layout.pieces.length,
            },
          };

    return {
      parts,
      info,
      label,
      poses: { poses },
    };
  },
});

/** Approximate length of a path (Bézier segments sampled) */
function pathLength(s: SubPath): number {
  let sum = 0;
  const n = s.nodes.length;
  const segs = s.closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = s.nodes[i];
    const b = s.nodes[(i + 1) % n];
    const c1 = a.cout ?? a;
    const c2 = b.cin ?? b;
    let prev = { x: a.x, y: a.y };
    for (let k = 1; k <= 8; k++) {
      const t = k / 8;
      const mt = 1 - t;
      const x = mt * mt * mt * a.x + 3 * mt * mt * t * c1.x + 3 * mt * t * t * c2.x + t * t * t * b.x;
      const y = mt * mt * mt * a.y + 3 * mt * mt * t * c1.y + 3 * mt * t * t * c2.y + t * t * t * b.y;
      sum += Math.hypot(x - prev.x, y - prev.y);
      prev = { x, y };
    }
  }
  return sum;
}
