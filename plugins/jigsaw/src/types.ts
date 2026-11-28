import type { Node, SubPath } from '../../../sdk/ts';

export type BoardShape =
  | 'rect'
  | 'hexagon'
  | 'circle'
  | 'oval'
  | 'triangle'
  | 'octagon'
  | 'star'
  | 'heart';

export type TabShapeParam = 'classic' | 'round' | 'square' | 'mixed';
export type ConcreteTabShape = 'classic' | 'round' | 'square' | 'pear' | 'bell';

export interface P {
  [k: string]: number | string | boolean;
  boardShape: BoardShape;
  width: number;
  height: number;
  cols: number;
  rows: number;
  rings: number;
  triRows: number;
  starRings: number;
  seed: number;
  shape: TabShapeParam;
  tab: number;
  jitter: number;
  uniquePieces: boolean;
  corner: number;
  frame: boolean;
  frameWidth: number;
  frameClearance: number;
  backing: boolean;
  separateFramePage: boolean;
  numbers: boolean;
  numberSize: number;
}

export type V = [number, number];

/** One tab node in edge coordinates: u along the edge (mm), v across it (mm), with handles */
export interface TabNode {
  p: V;
  cin?: V;
  cout?: V;
}

/**
 * A shared internal cut edge between two adjacent puzzle pieces.
 * Geometry is rendered from these parameters after the uniqueness solver finalises them.
 */
export interface InternalEdge {
  id: number;
  /** Vertex IDs for path chaining (shared junctions have the same ID) */
  vA: number;
  vB: number;
  /** Endpoints in mm */
  a: V;
  b: V;
  /** Nominal arc/segment length in mm */
  length: number;
  /** Adjacent piece indices (or -1 if none) */
  pieceA: number;
  pieceB: number;
  /** Tab direction: +1 protrudes to the left of a->b (normal (-uy, +ux)), -1 to the right */
  side: 1 | -1;
  /** Normalized tab center along the edge (0..1) */
  pos: number;
  /** Width multiplier relative to base tab width */
  wScale: number;
  /** Height multiplier relative to base tab height */
  hScale: number;
  /** Head asymmetry skew (-0.15..+0.15) */
  skew: number;
  /** Concrete tab geometry style */
  tabShape: ConcreteTabShape;
  /** Whether this edge gets a tab (false only for very short clipped border stubs) */
  hasTab: boolean;
  /** Minimum incident corner angle in radians (used to clamp tab height inside Voronoi wedge) */
  cornerAngle: number;
  /** Base nominal tab width for this edge (mm) */
  baseTabW: number;
  /** Safe margin along edge from start/end (fraction of length, e.g. 0.14) */
  endMargin: number;
  /** Optional custom builder for curved edges (e.g. concentric circle/oval arcs) */
  buildNodes?: (edge: InternalEdge) => Node[];
  /** Optional unit start/end tangent directions for optimal path chaining */
  dirStart?: V;
  dirEnd?: V;
  /** Optional preferred chain group (e.g. grid line / ring / spoke) so cuts stay maximally continuous */
  chainGroup?: number;
  /** Optional validity guard checked before uniqueness solver commits a mutation */
  validateEdge?: (edge: InternalEdge) => boolean;
}

/** One boundary step around a piece in consistent CCW order (for uniqueness checking) */
export type PieceEdgeRef =
  | { border: true; length: number }
  | { border: false; edgeId: number; forward: boolean; length: number };

export interface PieceDef {
  id: number;
  /** Visual centroid in mm (used to place optional engraved piece numbers) */
  center: V;
  /** Ordered cyclic list of boundary edges around this piece */
  boundary: PieceEdgeRef[];
}

export interface PuzzleLayout {
  /** Closed outer perimeter cut path of the puzzle */
  outer: SubPath;
  /** Exact bounding width & height of the puzzle outer contour (mm) */
  outerW: number;
  outerH: number;
  /** All shared internal edges (each cut strictly once) */
  edges: InternalEdge[];
  /** All pieces with centroids and boundary topology */
  pieces: PieceDef[];
  /** Representative piece size string or numeric size (mm) for info & validation */
  pieceSizeLabel: string;
  /** Minimum characteristic cell dimension (mm) for validation */
  minCell: number;
  /** Number of perimeter pieces (optional metadata) */
  perimeterPieces: number;
}
