// Analyzer types (plugin type "analyzer", app 2.9.18): declared here until the SDK in sdk/ts has them.
// See the analyzer section of docs/plugins.md in the main repository. Coordinates are mm, y down.
import type { Params, SubPath, Text, Issue } from '../../../sdk/ts';

export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/** Metadata of a placed image (pixels only with "imagePixels") */
export interface AnalyzeImage {
  widthMm: number;
  heightMm: number;
  pxW: number;
  pxH: number;
  dpi: number;
  darkShare: number;
  meanGray: number;
  gray?: { width: number; height: number; data: string };
}
export interface AnalyzeObject {
  id: string;
  kind: 'path' | 'text' | 'image' | 'gen';
  layer: number;
  bounds: Bounds;
  subs?: SubPath[];
  image?: AnalyzeImage;
  page?: number;
}
export interface AnalyzeLayer {
  index: number;
  name: string;
  output: boolean;
  mode: string;
  layerType: 'cut' | 'engrave' | 'mark';
  speed: number;
  power: number;
  minPower: number;
  passes: number;
  interval: number | null;
  air: boolean;
  material: { name?: string | null; thickness?: number | null; kerf?: number | null } | null;
}
export interface AnalyzeInput<P extends Params = Params> {
  params: P;
  scope: 'selection' | 'page' | 'document';
  objects: AnalyzeObject[];
  layers: AnalyzeLayer[];
}
export type Cell = Text | number;
export interface AnalyzeResult {
  issues?: Issue[];
  info?: [Text, Text][];
  table?: { columns: Text[]; rows: Cell[][] };
  marks?: { id: string; level: 'warn' | 'error' | 'info' }[];
}
/** Register an analyzer's functions with the app */
export function defineAnalyzer<P extends Params>(a: { apply(input: AnalyzeInput<P>): AnalyzeResult }) {
  (globalThis as unknown as { plugin: unknown }).plugin = a;
}
