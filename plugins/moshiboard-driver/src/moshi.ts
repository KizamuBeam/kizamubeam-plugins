// Moshiboard (MS10105 V4.xx) vector programs, ported from EtchRay's er-moshi crate
// (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later, by Walter Senekal), which adapted it from MeerK40t's
// meerk40t/moshi module (https://github.com/meerk40t/meerk40t, MIT). Names follow er-moshi.
//
// A program: speed header, offset, absolute moves and cuts in mils (relative to the offset, little-endian 16 bit),
// seven termination bytes. The board's command bytes come from MeerK40t's swizzle table.

/** First swizzled byte of each command group (MeerK40t swizzle_table[row][0]) */
const CMD = [0x00, 0x08, 0x80, 0x88, 0x02, 0x0a, 0x82, 0x8a, 0x20, 0x28, 0xa0, 0xa8, 0x22, 0x2a, 0xa2, 0xaa];
/** Second swizzled byte of the absolute cut (swizzle_table[15][1]) */
const CUT_ABS = 0xd5;
const SET_OFFSET = 0;
const TERMINATION = 2;
const VECTOR_SPEED = 5;
const MOVE_ABS = 7;
const ESTOP = 1;
const EPILOGUE = 2;
const PROLOGUE = 6;

export const PROLOGUE_BYTE = CMD[PROLOGUE];
export const EPILOGUE_BYTE = CMD[EPILOGUE];
export const STOP_BYTE = CMD[ESTOP];

export const MAX_SPEED_MM_S = 256;
const MIL_PER_MM = 1000 / 25.4;

/** Rust's f64::round: half away from zero */
export const roundHalfAway = (v: number) => (v < 0 ? -Math.round(-v) : Math.round(v));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class Builder {
  data: number[] = [];
  private offset: [number, number] = [0, 0];

  private u8(v: number) {
    this.data.push(clamp(v, 0, 255));
  }

  private i16le(v: number) {
    const n = clamp(v, -32768, 32767) & 0xffff;
    this.data.push(n & 0xff, n >> 8);
  }

  /** Speed and rapid speed in mm/s (1 … 256) */
  vectorSpeed(speed: number, normal: number) {
    this.data.push(CMD[VECTOR_SPEED]);
    this.u8(clamp(roundHalfAway(speed), 1, 256) - 1);
    this.u8(clamp(roundHalfAway(normal), 1, 256) - 1);
  }

  setOffset(z: number, x: number, y: number) {
    this.offset = [x, y];
    this.data.push(CMD[SET_OFFSET]);
    this.i16le(z);
    this.i16le(x);
    this.i16le(y);
  }

  moveAbs(x: number, y: number) {
    this.data.push(CMD[MOVE_ABS]);
    this.point(x, y);
  }

  cutAbs(x: number, y: number) {
    this.data.push(CUT_ABS);
    this.point(x, y);
  }

  private point(x: number, y: number) {
    this.i16le(Math.max(0, x) - this.offset[0]);
    this.i16le(Math.max(0, y) - this.offset[1]);
  }

  termination() {
    for (let i = 0; i < 7; i++) this.data.push(CMD[TERMINATION]);
  }
}

export interface Orientation {
  flipX: boolean;
  flipY: boolean;
  swapXY: boolean;
}

/** Machine mm (top-left home, y down) to board mils */
export function toMils(p: [number, number], bed: [number, number], o: Orientation): [number, number] {
  let [x, y] = p;
  if (o.flipX) x = bed[0] - x;
  if (o.flipY) y = bed[1] - y;
  if (o.swapXY) [x, y] = [y, x];
  return [roundHalfAway(x * MIL_PER_MM), roundHalfAway(y * MIL_PER_MM)];
}

/** One step of a layer: a move (laser off) or a cut, in mils */
export interface Step {
  cut: boolean;
  to: [number, number];
}

/** A layer's program: offset at the smallest coordinates, consecutive duplicates dropped (er-moshi build_programs) */
export function layerProgram(steps: Step[], speedMmS: number, travelMmS: number): number[] {
  const minX = Math.min(...steps.map((s) => s.to[0]));
  const minY = Math.min(...steps.map((s) => s.to[1]));
  const b = new Builder();
  b.vectorSpeed(clamp(speedMmS, 1, MAX_SPEED_MM_S), clamp(travelMmS, 1, MAX_SPEED_MM_S));
  b.setOffset(0, Math.max(0, minX), Math.max(0, minY));
  let at: [number, number] | null = null;
  for (const s of steps) {
    if (at && at[0] === s.to[0] && at[1] === s.to[1]) continue;
    if (s.cut) b.cutAbs(s.to[0], s.to[1]);
    else b.moveAbs(s.to[0], s.to[1]);
    at = s.to;
  }
  b.termination();
  return b.data;
}

/** A rapid move to one point (er-moshi build_move) */
export function moveProgram(target: [number, number], travelMmS: number): number[] {
  const b = new Builder();
  const speed = clamp(travelMmS, 1, MAX_SPEED_MM_S);
  b.vectorSpeed(speed, speed);
  b.setOffset(0, Math.abs(Math.min(0, target[0])), Math.abs(Math.min(0, target[1])));
  b.moveAbs(Math.max(0, target[0]), Math.max(0, target[1]));
  b.termination();
  return b.data;
}

/** A frame: moves only, offset at the smallest corner (er-moshi frame) */
export function frameProgram(points: [number, number][], travelMmS: number): number[] {
  const b = new Builder();
  const speed = clamp(travelMmS, 1, MAX_SPEED_MM_S);
  b.vectorSpeed(speed, speed);
  b.setOffset(0, Math.max(0, Math.min(...points.map((p) => p[0]))), Math.max(0, Math.min(...points.map((p) => p[1]))));
  for (const [x, y] of points) b.moveAbs(x, y);
  b.termination();
  return b.data;
}

/** EPP writes: data (0xA6) or address (0xA7) prefix, at most 31 bytes after it; programs go in 32-byte chunks */
export function eppWrites(data: number[], address = false): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < data.length; i += 31) out.push([address ? 0xa7 : 0xa6, ...data.slice(i, i + 31)]);
  return out;
}

export function programWrites(program: number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < program.length; i += 32) out.push(...eppWrites(program.slice(i, i + 32)));
  return out;
}
