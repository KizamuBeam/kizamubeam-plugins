// Types for the layered electronics enclosure generator (org.kizamubeam.electronics-enclosure).
// Coordinate conventions:
// - PCB space: origin (0, 0) at top-left of the PCB, x right, y down, width = pcbWidth, height = pcbDepth.
// - Z space (PCB-relative): z = 0 is the bottom face of the PCB; z < 0 is underneath (microSD, solder pins),
//   0..pcbThickness is the PCB itself, z > pcbThickness is components above the PCB.
// - Enclosure local 2D space (parts): origin (0, 0) at enclosure centre, x right, y down.
// - 3D poses: X right, Y back, Z up, bottom of base layer at Z = 0, u = [1,0,0], v = [0,-1,0], n = [0,0,1].
import type { Issue, Params, Part, Pose, Pt, SubPath, Text } from '../../../sdk/ts';

export type Side = 'left' | 'right' | 'top' | 'bottom';
export type LidShape = 'rect' | 'round' | 'oled096' | 'oled13';
export type FastenerKind = 'bolt' | 'dowel' | 'none';
export type BoltSize = 'm25' | 'm3' | 'm4';
export type NutPocketMode = 'none' | 'bottom' | 'top' | 'both';
export type PcbMountMode = 'none' | 'holes' | 'standoff';
export type WallMountMode = 'none' | 'keyholes' | 'ears';
export type LidStyle = 'solid' | 'vent_slots' | 'vent_hex' | 'vent_grid' | 'frame' | 'none';
export type FanSize = 'none' | 'fan30' | 'fan40';

export interface P extends Params {
  preset: string;
  pcbWidth: number;
  pcbDepth: number;
  pcbThickness: number;
  underClearance: number;
  overClearance: number;
  pcbRadius: number;
  pcbTolerance: number;
  wallWidth: number;
  cornerRadius: number;
  extraUnder: number;
  extraOver: number;
  fromMaterial: boolean;
  thickness: number;
  kerf: number;
  fastener: string;
  boltSize: string;
  nutPockets: string;
  dowelDia: number;
  fitPlay: number;
  pcbMount: string;
  wallMount: string;
  mountScrew: number;
  lidStyle: string;
  fan: string;
  gpioSlot: boolean;
  cameraSlot: boolean;
  layerNumbers: boolean;
  portLabels: boolean;
  customTitle: string;
  /** JSON-encoded SidePort[] */
  ports: string;
  /** JSON-encoded LidCutout[] */
  lidCuts: string;
}

/** A port cutout through one of the four side walls */
export interface SidePort {
  /** Short label shown in list, surface and optional lid engraving */
  name: string;
  /** Which PCB edge the port sits on */
  side: Side;
  /** Centre position along the PCB edge (mm from top-left origin: x for top/bottom, y for left/right) */
  pos: number;
  /** Opening width along the edge (mm, including practical plug clearance) */
  w: number;
  /** Bottom Z height relative to PCB bottom face (mm) */
  z0: number;
  /** Top Z height relative to PCB bottom face (mm) */
  z1: number;
}

/** A cutout or add-on module opening in the lid plate */
export interface LidCutout {
  name: string;
  shape: LidShape;
  /** Centre X in PCB coordinates (mm from PCB left edge) */
  x: number;
  /** Centre Y in PCB coordinates (mm from PCB top edge) */
  y: number;
  /** Width (for rect) or diameter (for round); ignored for fixed oled096/oled13 display sizes */
  w: number;
  /** Height (for rect); ignored for round/oled */
  h: number;
}

/** Mounting hole on a PCB (PCB coordinates from top-left) */
export interface MountHole {
  x: number;
  y: number;
  dia: number;
}

/** Optional rectangular slot on a preset (e.g. Raspberry Pi GPIO or CSI camera ribbon) */
export interface PresetSlot {
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
}

export interface BoardPreset {
  id: string;
  /** Display name used as default engraving title */
  title: string;
  pcbWidth: number;
  pcbDepth: number;
  pcbThickness: number;
  underClearance: number;
  overClearance: number;
  pcbRadius: number;
  /** Recommended default wallWidth (mm) */
  wallWidth?: number;
  holes: MountHole[];
  ports: SidePort[];
  lidCuts: LidCutout[];
  gpio?: PresetSlot;
  camera?: PresetSlot;
  /** Suggested default fan centre in PCB coords (over CPU) */
  cpuAt?: Pt;
}

export interface BoltSpec {
  id: BoltSize;
  /** Nominal screw diameter (mm) */
  nominal: number;
  /** Clearance hole diameter (mm) before fitPlay */
  holeDia: number;
  /** DIN 934 hex nut across flats (mm) */
  nutAF: number;
  /** DIN 934 hex nut thickness (mm) */
  nutH: number;
  /** Screw head outer diameter (mm) for wall width checks */
  headDia: number;
}

export type LayerKind = 'base' | 'under' | 'wall' | 'lid';

/** Planned layer in the vertical stack (index 0 = bottom base plate) */
export interface LayerSpec {
  /** 1-based layer number */
  num: number;
  /** Stable base key (e.g. 'base', 'under_1', 'wall_1', 'lid') */
  key: string;
  kind: LayerKind;
  /** World Z of bottom face of this layer (mm, base starts at 0) */
  zWorld0: number;
  /** World Z of top face (mm) */
  zWorld1: number;
  /** Z relative to PCB bottom face (mm) */
  zRel0: number;
  zRel1: number;
  /** Whether corner fasteners on this layer use hex nut pockets */
  hexNut: boolean;
  /** Indices into SidePort[] that intersect this layer */
  portIndices: number[];
}

export interface StackPlan {
  preset: BoardPreset;
  pcbW: number;
  pcbD: number;
  pcbT: number;
  pcbR: number;
  tol: number;
  cavityW: number;
  cavityD: number;
  wallW: number;
  outerW: number;
  outerD: number;
  outerR: number;
  thickness: number;
  kerf: number;
  /** World Z where the PCB bottom face sits */
  zPcbBottom: number;
  /** Total assembled enclosure height (mm) */
  totalHeight: number;
  /** 4 corner fastener centres in enclosure-local coordinates (origin at centre, y down) */
  corners: Pt[];
  /** Mounting ear centres (base plate only, if wallMount === 'ears') */
  ears: { x: number; y: number; holeDia: number; earW: number; earH: number }[];
  /** Keyhole positions in base plate (if wallMount === 'keyholes') */
  keyholes: { x: number; y: number; screwDia: number }[];
  /** PCB mounting holes in enclosure-local coordinates */
  pcbHoles: MountHole[];
  ports: SidePort[];
  lidCuts: LidCutout[];
  layers: LayerSpec[];
  bolt: BoltSpec | null;
  recommendedBoltLength: number | null;
}

export interface BuiltPiece {
  part: Part;
  pose: Pose;
  layerNum: number;
  layerKey: string;
  pieceLabel: Text;
  /** Whether this piece contains at least one corner fastener hole (relevant for split wall layers) */
  hasFastener: boolean;
  /** Raw un-offset outline/holes for crisp single-layer preview on the surface */
  previewSubs: SubPath[];
  previewMarks: SubPath[];
  /** World offset (cx, cy) of this piece's local origin relative to enclosure centre */
  offset: Pt;
}

export interface EnclosureBuild {
  plan: StackPlan;
  pieces: BuiltPiece[];
  issues: Issue[];
  info: [Text, Text][];
  labels: Record<string, Text>;
  poses: Record<string, Pose>;
  distribute: boolean;
}

export interface SurfaceState {
  /** Currently inspected layer number (1-based) in 'side' and 'layer' views */
  layerNum: number;
  /** Active selection kind on surface */
  selKind?: 'port' | 'lid';
  selIndex?: number;
  /** Drag interaction state */
  drag?: {
    kind: 'port-move' | 'port-w0' | 'port-w1' | 'port-z0' | 'port-z1' | 'lid-move' | 'lid-w' | 'lid-h';
    index: number;
    startX: number;
    startY: number;
    orig: SidePort | LidCutout;
  };
}
