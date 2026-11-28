import { mm } from '../../../sdk/ts';
import { buildShapeContour } from './shapes';
import { buildLegacyEdgeNodes, pickTabShape } from './tabs';
import type { InternalEdge, P, PieceDef, PieceEdgeRef, PuzzleLayout, V } from './types';

/**
 * Rectangular grid layout (cols × rows).
 * When uniquePieces === false and shape !== 'mixed', matches v1 jigsaw geometry identically.
 */
export function buildRectLayout(p: P, rnd: () => number, legacyMode = false): PuzzleLayout {
  const W = p.width;
  const H = p.height;
  const cols = p.cols;
  const rows = p.rows;
  const cw = W / cols;
  const ch = H / rows;
  const cell = Math.min(cw, ch);
  const j = p.jitter / 100;

  // Grid corners; inner ones move slightly with jitter, border ones slide only along the border
  const grid: V[][] = [];
  const vId = (r: number, c: number) => r * (cols + 1) + c;
  for (let r = 0; r <= rows; r++) {
    const line: V[] = [];
    for (let c = 0; c <= cols; c++) {
      const dx = c > 0 && c < cols ? (rnd() - 0.5) * j * 0.2 * cw : 0;
      const dy = r > 0 && r < rows ? (rnd() - 0.5) * j * 0.2 * ch : 0;
      line.push([-W / 2 + c * cw + dx, -H / 2 + r * ch + dy]);
    }
    grid.push(line);
  }

  const tabW = (cell * p.tab) / 100;
  const edges: InternalEdge[] = [];
  const hEdgeIds: number[][] = Array.from({ length: rows + 1 }, () => new Array(cols).fill(-1));
  const vEdgeIds: number[][] = Array.from({ length: rows }, () => new Array(cols + 1).fill(-1));

  const makeEdge = (
    vA: number,
    vB: number,
    a: V,
    b: V,
    pieceA: number,
    pieceB: number,
    chainGroup: number,
  ): number => {
    const id = edges.length;
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const side: 1 | -1 = rnd() < 0.5 ? 1 : -1;
    const pos = 0.5 + (rnd() - 0.5) * j * 0.3;
    const wScale = 1 + (rnd() - 0.5) * j * 0.3;
    const hScale = 1 + (rnd() - 0.5) * j * 0.3;
    const skew = legacyMode ? 0 : (rnd() - 0.5) * j * 0.16;
    const tabShape = pickTabShape(p.shape, rnd);
    const e: InternalEdge = {
      id,
      vA,
      vB,
      a,
      b,
      length: L,
      pieceA,
      pieceB,
      side,
      pos,
      wScale,
      hScale,
      skew,
      tabShape,
      hasTab: true,
      cornerAngle: Math.PI / 2,
      baseTabW: tabW,
      endMargin: 0.14,
      chainGroup,
    };
    if (legacyMode) {
      const c = L * pos;
      const w = tabW * wScale;
      const h = tabW * 0.8 * hScale;
      e.buildNodes = () => buildLegacyEdgeNodes(a, b, tabShape, side, c, w, h);
    }
    edges.push(e);
    return id;
  };

  // Horizontal interior edges (rows 1..rows-1)
  for (let r = 1; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const topPiece = (r - 1) * cols + c;
      const botPiece = r * cols + c;
      hEdgeIds[r][c] = makeEdge(vId(r, c), vId(r, c + 1), grid[r][c], grid[r][c + 1], topPiece, botPiece, r);
    }
  }
  // Vertical interior edges (cols 1..cols-1)
  for (let c = 1; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      const leftPiece = r * cols + (c - 1);
      const rightPiece = r * cols + c;
      vEdgeIds[r][c] = makeEdge(vId(r, c), vId(r + 1, c), grid[r][c], grid[r + 1][c], leftPiece, rightPiece, rows + c);
    }
  }

  // Piece definitions (CW in screen y-down coords: top -> right -> bottom -> left)
  const pieces: PieceDef[] = [];
  let perimeterPieces = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const q = [grid[r][c], grid[r][c + 1], grid[r + 1][c + 1], grid[r + 1][c]];
      const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4;
      const cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
      const boundary: PieceEdgeRef[] = [];
      // Top edge: (r, c) -> (r, c+1)
      if (r === 0) {
        boundary.push({ border: true, length: Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]) });
      } else {
        const eid = hEdgeIds[r][c];
        boundary.push({ border: false, edgeId: eid, forward: true, length: edges[eid].length });
      }
      // Right edge: (r, c+1) -> (r+1, c+1)
      if (c === cols - 1) {
        boundary.push({ border: true, length: Math.hypot(q[2][0] - q[1][0], q[2][1] - q[1][1]) });
      } else {
        const eid = vEdgeIds[r][c + 1];
        boundary.push({ border: false, edgeId: eid, forward: true, length: edges[eid].length });
      }
      // Bottom edge: (r+1, c+1) -> (r+1, c)  (reverse of horizontal edge)
      if (r === rows - 1) {
        boundary.push({ border: true, length: Math.hypot(q[3][0] - q[2][0], q[3][1] - q[2][1]) });
      } else {
        const eid = hEdgeIds[r + 1][c];
        boundary.push({ border: false, edgeId: eid, forward: false, length: edges[eid].length });
      }
      // Left edge: (r+1, c) -> (r, c)  (reverse of vertical edge)
      if (c === 0) {
        boundary.push({ border: true, length: Math.hypot(q[0][0] - q[3][0], q[0][1] - q[3][1]) });
      } else {
        const eid = vEdgeIds[r][c];
        boundary.push({ border: false, edgeId: eid, forward: false, length: edges[eid].length });
      }
      if (r === 0 || r === rows - 1 || c === 0 || c === cols - 1) perimeterPieces++;
      pieces.push({ id: r * cols + c, center: [cx, cy], boundary });
    }
  }

  return {
    outer: buildShapeContour(p, 0),
    outerW: W,
    outerH: H,
    edges,
    pieces,
    pieceSizeLabel: `${mm(cw)} × ${mm(ch)} mm`,
    minCell: cell,
    perimeterPieces,
  };
}
