// Types and open component schema for the Freeform Layered Custom Case plugin (org.kizamubeam.custom-case).
//
// Coordinate conventions:
// - Enclosure local 2D space: origin (0, 0) at outer contour bounding-box centre, x right, y down (mm).
// - Layer stack Z (case-relative): z = 0 is the outer front face of the front plate (Layer 1).
//   Inner cavity Z starts at zInner = 0 at the inner face of the front plate (world Z = frontThickness)
//   and increases toward the back plate.
// - 3D poses: X right, Y back, Z up, bottom of back plate at Z = 0, front plate on top (facing +Z, u=[1,0,0], v=[0,-1,0], n=[0,0,1]).
import type { Issue, Params, Part, Pose, Pt, SubPath, Text } from '../../../sdk/ts';

export type ComponentCategory = 'mcu' | 'display' | 'input' | 'power' | 'audio_sensor' | 'free' | 'custom';
export type ComponentSource = 'builtin' | 'json' | 'svg' | 'kicad' | 'model3d' | 'selection';
export type MountRef = 'front' | 'back' | 'custom';
export type ZoneRole = 'front' | 'back' | 'pocket' | 'recess' | 'hole' | 'port';
export type PortDir = 'top' | 'bottom' | 'left' | 'right';
export type PlateStyle = 'solid' | 'vent_slots' | 'vent_hex' | 'none';
export type InteriorStyle = 'pockets' | 'hollow_tabs' | 'hollow_cradle';
export type ComponentHoldMode = 'auto' | 'tabs' | 'cradle' | 'tabs_shelf' | 'cradle_shelf' | 'none';
export type BackNotchMode = 'auto' | 'bottom' | 'top' | 'left' | 'right' | 'none';
export type LanyardPos = 'none' | 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right' | 'top_center';
export type FastenerKind = 'hidden_back' | 'through' | 'insert' | 'dowel' | 'magnet';
export type FastenerSize = 'm2' | 'm25' | 'm3' | 'd3' | 'd4' | 'mag5' | 'mag6';
export type NutMode = 'none' | 'inner' | 'back' | 'front';

export type ZoneShape =
  | { kind: 'rect'; w: number; h: number; r?: number }
  | { kind: 'circle'; dia: number }
  | { kind: 'poly'; pts: [number, number][] }
  | { kind: 'holes'; pts: [number, number][]; dia: number };

/**
 * One 2D geometric zone of a component definition, in component-local coordinates
 * (origin at component centre, x right, y down, mm).
 * Z range [z0, z1] is measured in mm inward from the component's mount face (0..height by default).
 */
export interface ComponentZone {
  role: ZoneRole;
  shape: ZoneShape;
  /** Optional offset from component centre (mm) */
  x?: number;
  y?: number;
  /** Depth interval inside cavity from component mount face (mm); defaults to [0, def.height] */
  z0?: number;
  z1?: number;
  /** Breakout direction in component-local frame for role === 'port' */
  dir?: PortDir;
  /** Extra radial/side clearance (mm) beyond fitPlay */
  clearance?: number;
  /** If true, this zone scales with placed.w / placed.h (for free parametric shapes) */
  scalable?: boolean;
  /** Optional feature tag: 'pinheader' zones are toggled by the pinClearance option */
  tag?: 'pinheader';
}

/** Optional clear acrylic window spec for displays */
export interface AcrylicSpec {
  w: number;
  h: number;
  r?: number;
  x?: number;
  y?: number;
  /** Extra ledge margin around the front opening for the recessed pocket behind the front plate (mm) */
  ledge?: number;
}

/**
 * Open component definition format (format: "kizamubeam-components", version: 1).
 * Used identically for built-in catalog items, persisted user library entries,
 * project-embedded snapshots, and JSON import/export files.
 */
export interface ComponentDef {
  id: string;
  name: string;
  category: ComponentCategory;
  source?: ComponentSource;
  /** Footprint width (X) in mm */
  width: number;
  /** Footprint depth (Y) in mm */
  depth: number;
  /** Total internal Z height (mm) */
  height: number;
  /** Default mounting side */
  defaultMount: MountRef;
  zones: ComponentZone[];
  acrylicWindow?: AcrylicSpec;
  /** Optional short label for engraving / default placed name */
  shortLabel?: string;
}

/** A component instance placed inside the enclosure (row in `components` data list) */
export interface PlacedComponent {
  /** Component definition id (built-in or custom) */
  id: string;
  /** Short user label shown in list, surface and optional engraving */
  label: string;
  /** Centre X in contour-local coordinates (mm) */
  x: number;
  /** Centre Y in contour-local coordinates (mm) */
  y: number;
  /** Rotation in degrees (clockwise in Y-down 2D view) */
  rot: number;
  /** Mounting side */
  mount: MountRef;
  /** Extra Z offset in mm from the mount face */
  zOffset: number;
  /** Custom width override (mm, used by free_* shapes; 0 = use def.width) */
  w: number;
  /** Custom height/depth override (mm, used by free_* shapes; 0 = use def.depth) */
  h: number;
  /** Per-component retainer override for hollow interiors (default 'auto' follows interiorStyle) */
  hold?: ComponentHoldMode;
  /**
   * Embedded snapshot of a non-built-in ComponentDef so saved .kzb projects stay 100% portable
   * even on machines without the user's persistent library.
   */
  customDef?: ComponentDef;
}

/** A cable routing channel or free edge breakout port (row in `channels` data list) */
export interface CableChannel {
  name: string;
  kind: 'channel' | 'port';
  x: number;
  y: number;
  /** Channel length (mm); for 'port', opening width along edge */
  len: number;
  /** Channel width (mm); for 'port', depth inward from centre */
  w: number;
  /** Angle in degrees (0 = horizontal; for 'port', direction toward outer edge) */
  rot: number;
  /** Start depth from front inner face (mm) */
  z0: number;
  /** End depth from front inner face (mm) */
  z1: number;
}

/** A freeform fastener / alignment point (row in `fasteners` data list) */
export interface FastenerPoint {
  name: string;
  kind: FastenerKind;
  size: FastenerSize;
  x: number;
  y: number;
  nut: NutMode;
}

/** Entry in the app-wide persisted user component library (`userLibrary`, Dialog v8 persist: true) */
export interface UserLibEntry {
  id: string;
  name: string;
  source: ComponentSource;
  width: number;
  depth: number;
  height: number;
  def: ComponentDef;
}

export interface P extends Params {
  /** Outer closed contour as JSON [[x,y], ...] centred on (0,0) in mm */
  contour: string;
  contourName: string;
  /** Scale percentage for the imported outer contour (100 = 1:1) */
  contourScale: number;
  /** Minimum wall margin from outer contour to cavities/fasteners (mm) */
  minWall: number;
  /** Material thickness & kerf */
  fromMaterial: boolean;
  thickness: number;
  kerf: number;
  fitPlay: number;
  /** Layer stack & interior construction options */
  interiorStyle: string;
  shellWall: number;
  ribWidth: number;
  frontStyle: string;
  backStyle: string;
  backNotch: string;
  lanyard: string;
  lanyardDia: number;
  pinClearance: boolean;
  minMiddleLayers: number;
  extraLayers: number;
  generateAcrylic: boolean;
  acrylicClearance: number;
  /** Default fastener settings for auto-placement / quick-add */
  defaultFastenerKind: string;
  defaultFastenerSize: string;
  defaultFastenerNut: string;
  autoFastenerCount: number;
  /** Component picker controls (category filter + per-category built-in selector) */
  addCategory: string;
  pickMcu: string;
  pickDisplay: string;
  pickInput: string;
  pickPower: string;
  pickAudio: string;
  pickFree: string;
  /** Engraving & markings */
  layerNumbers: boolean;
  compLabels: boolean;
  portLabels: boolean;
  /** Staging resource param for Dialog v7/v8 3D component import */
  importModel: string;
  importModelName: string;
  /** Data lists */
  components: string;
  channels: string;
  fasteners: string;
  /** App-wide persisted custom component library (Dialog v8 persist: true) */
  userLibrary: string;
}

export interface FastenerSpec {
  id: FastenerSize;
  label: string;
  /** Clearance through-hole diameter (mm) */
  holeDia: number;
  /** Brass heat-set / threaded insert bore diameter (mm) */
  insertDia: number;
  /** DIN 934 hex nut across flats (mm); 0 if not a bolt */
  nutAF: number;
  /** DIN 934 nut height (mm) */
  nutH: number;
  /** Screw head / magnet outer diameter (mm) */
  headDia: number;
  isBolt: boolean;
}

export type LayerKind = 'front' | 'middle' | 'back';

export interface LayerSpec {
  /** 1-based layer number (L1 = front plate, Ln = back plate) */
  num: number;
  key: string;
  kind: LayerKind;
  /** Z range measured from front outer face (mm, increases toward back) */
  zFront0: number;
  zFront1: number;
  /** Z range relative to inner cavity start (z = 0 is inner face of front plate) */
  zCav0: number;
  zCav1: number;
  /** 3D world Z bottom and top (back plate bottom = 0, front plate on top) */
  zWorld0: number;
  zWorld1: number;
}

export interface ResolvedComponent {
  index: number;
  placed: PlacedComponent;
  def: ComponentDef;
  /** Effective width/depth (taking free_* w/h overrides into account) */
  effW: number;
  effD: number;
  /** World cavity Z interval [zCav0, zCav1] covered by this component */
  zCav0: number;
  zCav1: number;
  /** 1-based layer numbers touched by this component */
  layerNums: number[];
}

export interface CasePlan {
  contour: [number, number][];
  contourBox: { minX: number; minY: number; maxX: number; maxY: number; w: number; h: number };
  contourRadius: number;
  thickness: number;
  kerf: number;
  fitPlay: number;
  minWall: number;
  interiorStyle: InteriorStyle;
  shellWall: number;
  ribWidth: number;
  hasFront: boolean;
  hasBack: boolean;
  frontStyle: PlateStyle;
  backStyle: PlateStyle;
  /** Resolved back-plate fingernail notch point & outward normal, if active */
  backNotchPoint: { x: number; y: number; nx: number; ny: number; r: number } | null;
  /** Resolved lanyard eyelet centre, cord slot direction and hole diameter, if active */
  lanyardHole: { x: number; y: number; dia: number; nx: number; ny: number } | null;
  pinClearance: boolean;
  middleCount: number;
  cavityDepth: number;
  totalHeight: number;
  layers: LayerSpec[];
  components: ResolvedComponent[];
  channels: CableChannel[];
  fasteners: FastenerPoint[];
  acrylicCount: number;
  recommendedBoltLength: number | null;
}

export interface BuiltPiece {
  part: Part;
  pose: Pose;
  layerNum: number;
  layerKey: string;
  pieceLabel: Text;
  isAcrylic?: boolean;
  previewSubs: SubPath[];
  previewMarks: SubPath[];
  offset: Pt;
}

export interface CaseBuild {
  plan: CasePlan;
  pieces: BuiltPiece[];
  issues: Issue[];
  info: [Text, Text][];
  labels: Record<string, Text>;
  poses: Record<string, Pose>;
  distribute: boolean;
}

export interface SurfaceGuide {
  axis: 'x' | 'y';
  val: number;
}

export interface SurfaceState {
  layerNum: number;
  selKind?: 'comp' | 'channel' | 'fastener';
  selIndex?: number;
  guides?: SurfaceGuide[];
  drag?: {
    kind: 'comp-move' | 'comp-z' | 'channel-move' | 'channel-a' | 'channel-b' | 'fastener-move';
    index: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origZ: number;
    /** Anchored opposite endpoint for 2-point channel dragging */
    anchorX?: number;
    anchorY?: number;
  };
}
