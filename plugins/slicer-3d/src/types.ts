import type { Issue, Part, Pose, Pt, SubPath, Text, V3 } from '../../../sdk/ts';

export type Technique = 'stacked' | 'interlocked' | 'radial' | 'curve' | 'folded' | 'plaque' | 'lattice';
export type BuiltinModel = 'torus' | 'sphere' | 'cube' | 'cylinder' | 'pyramid' | 'cone';
export type ModelSource = BuiltinModel | 'imported';
export type Axis3 = 'x' | 'y' | 'z';
export type Face6 = 'bottom' | 'top' | 'front' | 'back' | 'left' | 'right';
export type StackSample = 'mid' | 'outer' | 'inner';
export type DowelType = 'none' | 'dowel' | 'peg' | 'spacer';
export type DowelShape = 'round' | 'square' | 'hex' | 'cross' | 'slot';
export type DowelMode = 'aligned' | 'random' | 'custom';
export type FoldJoint = 'seam' | 'tab' | 'laced' | 'rivet' | 'strip' | 'rib';
export type FoldLineStyle = 'score' | 'perf';
export type PlaqueLayout = 'parallel' | 'radial' | 'crossed';
export type PlaqueShape = 'rounded' | 'rect' | 'circle' | 'ellipse' | 'hex' | 'shield' | 'silhouette';
export type LatticeAxes = 'xyz' | 'xy' | 'xz' | 'yz';
export type SpacingPreset = 'uniform' | 'center' | 'edges' | 'ends' | 'model';
export type SurfaceView = 'xz' | 'yz' | 'xy' | 'spacing';

export interface SlicerParams {
  [key: string]: number | string | boolean;
  // Model resource & name (populated by KizamuBeam model3d input)
  model: string;
  name: string;
  // Step 1: Model & Technique
  modelSource: ModelSource;
  technique: Technique;
  up: 'z' | 'y';
  rotX: number;
  rotY: number;
  rotZ: number;
  size: number;
  hollowWall: number;
  // Shared orientation
  axis: Axis3;
  // Stacked
  stackSample: StackSample;
  stackGap: number;
  stackShift: number;
  ringMode: boolean;
  ringWall: number;
  ringSolidEnds: boolean;
  dowelType: DowelType;
  dowelShape: DowelShape;
  dowelDia: number;
  dowelMode: DowelMode;
  dowelCount: number;
  hideDowels: boolean;
  // Interlocked
  countA: number;
  countB: number;
  gridAngle: number;
  notchRatio: number;
  slotFlare: number;
  // Radial
  radialCount: number;
  radialRings: number;
  coreDia: number;
  centerHole: number;
  fanAngle: number;
  // Curve ribs
  curveRibs: number;
  spineInset: number;
  // Folded panels
  facetSize: number;
  foldJoint: FoldJoint;
  foldLineStyle: FoldLineStyle;
  tabWidth: number;
  ribWidth: number;
  windowInset: number;
  // Plaque
  plaqueBack: Face6;
  plaqueSink: number;
  plaqueLayout: PlaqueLayout;
  plaqueCount: number;
  plaqueCountB: number;
  plaqueShape: PlaqueShape;
  plaqueMargin: number;
  plaqueThickness: number;
  toothWidth: number;
  // Band lattice
  latticeAxes: LatticeAxes;
  latticeCount: number;
  latticeWall: number;
  // Step 2: Interactive & spacing
  varySpacing: boolean;
  spacingPreset: SpacingPreset;
  spacingData: string; // JSON: SpacingPoint[]
  dowelsData: string; // JSON: DowelPoint[]
  axesData: string; // JSON: RadialAxisDef[]
  curvesData: string; // JSON: CurveSectionDef[]
  // Step 3: Material & fit
  fromMaterial: boolean;
  thickness: number;
  kerf: number;
  play: number;
  maxPiece: number;
  minArea: number;
  minFinger: number;
  density: number;
  fitTest: boolean;
  fitStep: number;
  // Step 4: Output & checks
  labels: boolean;
  labelSize: number;
  arrows: boolean;
  hideLabels: boolean;
  codePrefix: string;
  puzzleMode: boolean;
  planSheet: boolean;
  distributePages: boolean;
  allowRotate: boolean;
  partGap: number;
  autoFix: boolean;
}

/** Control point of the interactive spacing curve: t in [0, 1], weight in [0.2, 3.0] (higher = wider gap) */
export interface SpacingPoint {
  t: number;
  w: number;
}

/** Custom dowel position in the stacked-slice cross-section plane (u, v in mm) */
export interface DowelPoint {
  u: number;
  v: number;
}

/** Radial axis definition in rotated world coordinates (mm) */
export interface RadialAxisDef {
  /** Base point on axis */
  p0: V3;
  /** End point on axis */
  p1: V3;
  /** Optional override slice count (0 = use global radialCount) */
  slices?: number;
  /** Optional override ring count (0 = use global radialRings) */
  rings?: number;
}

/** Curve section / branch for curve-ribs technique */
export interface CurveSectionDef {
  id: string;
  role: 'body' | 'branch';
  view: 'xz' | 'yz' | 'xy';
  pts: [number, number][];
  offset: number;
  ribs: number;
  radius: number;
  extend: number;
}

export interface Frame3 {
  u: V3;
  v: V3;
  w: V3;
}

export interface BuiltPart {
  key: string;
  label: string;
  /** Raw cut outlines in part local coordinates (mm, y down) */
  subs: SubPath[];
  /** Engraving marks (labels, arrows, score lines, dowel numbers) */
  marks: SubPath[];
  /** 3D pose in rotated world coordinates */
  pose: Pose;
  /** Page group (0 = main, 1 = secondary thickness/backplate, 2 = fit-test) */
  page?: number;
  /** Cut area in mm² (for weight & coverage calculation) */
  areaMm2: number;
  /** Material thickness used by this part (mm) */
  thickness: number;
  /** Assembly order index (lower = assemble first) */
  order: number;
  /** Group id for connectivity / floating check */
  group?: string;
  /** Optional metadata for assembly plan */
  connectsTo?: string[];
}

export interface TechniqueResult {
  parts: BuiltPart[];
  issues: Issue[];
  /** Estimated fraction [0..1] of model height/volume covered by generated parts */
  coverage: number;
  /** Number of open mesh chains encountered during slicing */
  openChains: number;
  /** Number of disconnected / floating part clusters */
  floatingCount: number;
  /** Summary note for assembly plan */
  assemblySteps: string[];
  /** Optional extra info rows */
  extraInfo?: [Text, Text][];
}

export interface PlanSheet {
  title: string;
  lines: Pt[][];
  labels: { x: number; y: number; text: string; size: number }[];
  steps: string[];
}

export interface WorldModel {
  id: string;
  /** True when using one of the bundled procedural 3D models (sliced in-plugin instead of host.slice) */
  isBuiltin: boolean;
  /** Original mesh vertices transformed to upright + scaled + centered + rotated (X right, Y back, Z up, bottom at Z=0) */
  pos: Float32Array;
  tri: Uint32Array;
  /** Bounding box in rotated world space */
  min: V3;
  max: V3;
  dims: V3;
  /** Center of unrotated world model (0, 0, H_unrot/2) */
  baseCenter: V3;
  /** 3x3 rotation matrix rows (world_rot = R * (world_base - baseCenter) + baseCenter + zShift) */
  rot: [V3, V3, V3];
  /** Vertical shift so min.z === 0 after rotation */
  zShift: number;
  /** Approximate mesh surface area / volume */
  volumeMm3: number;
}

export type BuiltOutput = {
  parts: Part[];
  poses: Record<string, Pose>;
  labels: Record<string, Text>;
  issues: Issue[];
  info: [Text, Text][];
  plan?: PlanSheet;
};
