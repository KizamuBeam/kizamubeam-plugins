// LHYMICRO-GL, the language of the Lihuiyu M2/M3 Nano boards in stock K40 CO2 lasers, and its USB packets.
// Ported from EtchRay's er-k40 crate (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later, by Walter Senekal),
// which adapted it from Tlaku (https://github.com/jahziel1/tlaku, MIT) and MeerK40t (https://github.com/meerk40t/meerk40t,
// MIT); the CRC-8 is the one MeerK40t uses (table by Arjen Lentz, BSD-2-Clause). Names follow er-k40.
//
// Coordinates: the board counts mils (1/1000 inch) away from its home corner (top left on a stock K40); x grows to
// the right ("B", back "T"), y to the front ("R", back "L"). A job is text: rapid jumps "I…S1P" with the laser off,
// and compact programs "I<speed code>N<directions>S1E … FNSE-" in which the head moves at the program's speed with
// the laser switched on ("D") and off ("U"). The text goes to the board in 30-byte packets with a CRC.

export const MM_PER_MIL = 0.0254;
const DEFAULT_D_RATIO = 0.261199033289;

export type Board = 'A' | 'B' | 'B1' | 'B2' | 'M' | 'M1' | 'M2' | 'M3';
export const BOARDS: Board[] = ['A', 'B', 'B1', 'B2', 'M', 'M1', 'M2', 'M3'];
const hasDiagonal = (b: Board) => !(b === 'A' || b === 'B' || b === 'M');

/** Rust's f64::round: half away from zero */
export const roundHalfAway = (v: number) => (v < 0 ? -Math.round(-v) : Math.round(v));
export const mmToMil = (mm: number) => roundHalfAway(mm / MM_PER_MIL);
export const milToMm = (mil: number) => mil * MM_PER_MIL;

// ---------- speed codes (er-k40 speed.rs) ----------

function accelerationForSpeed(mmS: number): number {
  if (mmS <= 25.4) return 1;
  if (mmS <= 60) return 2;
  return mmS < 127 ? 3 : 4;
}

const defaultSuffixC = (b: Board, mmS: number) => (b === 'B2' || b === 'M2' || b === 'M3') && mmS < 7;

function equation(board: Board, accel: number, suffixC: boolean): [number, number] {
  let b = accel === 3 ? 896 : accel === 4 ? 1024 : 784;
  if (board === 'A' || board === 'B' || board === 'B1') return [b, 2000];
  let m = 12120;
  if (board === 'B2') {
    m *= 2;
    if (suffixC) return [b, m / 12];
  } else {
    b = accel === 3 ? 5632 : accel === 4 ? 6144 : 5120;
    if (suffixC) return [8, m / 12];
  }
  return [b, m];
}

const periodMs = (mmS: number) => 25.4 / mmS;
const pad3 = (n: number) => String(n).padStart(3, '0');
/** A 16-bit value as two three-digit numbers */
export const encode16 = (value: number) => pad3(Math.floor(value / 256) & 0xffffff) + pad3(value & 0xff);

/** The speed code of a vector program ("CV…"); throws when the speed is too slow for the board */
export function speedCode(board: Board, mmS: number): string {
  if (!(Number.isFinite(mmS) && mmS > 0)) throw new Error(`Invalid speed ${mmS} mm/s`);
  const suffixC = defaultSuffixC(board, mmS);
  let accel = accelerationForSpeed(mmS);
  if (suffixC) accel = 1;
  const [b, m] = equation(board, accel, suffixC);
  const value = 65536 - (m * periodMs(mmS) + b);
  if (value < 0) throw new Error(`${mmS} mm/s is too slow for this board (at least ${((25.4 * m) / (65536 - b)).toFixed(2)} mm/s)`);
  const encoded = encode16(Math.trunc(value));
  if (!hasDiagonal(board)) return suffixC ? `CV${encoded}1C` : `CV${encoded}${accel}`;
  const step = Math.min(Math.floor(mmS) + 1, 128);
  const d = Math.min(65535, Math.max(0, (DEFAULT_D_RATIO * m * periodMs(mmS)) / step));
  const encodedD = encode16(Math.trunc(d));
  return suffixC ? `CV${encoded}1${pad3(step)}${encodedD}C` : `CV${encoded}${accel}${pad3(step)}${encodedD}`;
}

// ---------- text (er-k40 encode/program.rs) ----------

/** A distance in the board's alphabet: a-y = 1-25, |a-|z = 26-51, z = 255, 52 … 254 as three digits */
export function distance(v: number): string {
  let s = '';
  if (v >= 255) {
    s += 'z'.repeat(Math.floor(v / 255));
    v %= 255;
  }
  if (v === 0) return s;
  if (v <= 25) return s + String.fromCharCode(96 + v);
  if (v <= 51) return s + '|' + String.fromCharCode(97 + v - 26);
  return s + pad3(v);
}

/** A rapid jump with the laser off: I, x, y, S1P (and IS2P to unlock the rail without autolock) */
export function rapidText(dx: number, dy: number, autolock = true): string {
  let s = 'I';
  if (dx !== 0) s += (dx > 0 ? 'B' : 'T') + distance(Math.abs(dx));
  if (dy !== 0) s += (dy > 0 ? 'R' : 'L') + distance(Math.abs(dy));
  s += 'S1P\n';
  if (!autolock) s += 'IS2P\n';
  return s;
}

/** Bresenham steps (Zingl) grouped into straight or diagonal runs of one direction */
export function lineRuns(dx: number, dy: number): [number, number][] {
  const [sx, sy] = [Math.sign(dx), Math.sign(dy)];
  const [adx, ady] = [Math.abs(dx), Math.abs(dy)];
  let err = adx - ady;
  let [x, y] = [0, 0];
  const runs: [number, number][] = [];
  let last: [number, number] | null = null;
  while (x !== dx || y !== dy) {
    const e2 = 2 * err;
    const step: [number, number] = [0, 0];
    if (e2 >= -ady) {
      err -= ady;
      x += sx;
      step[0] = sx;
    }
    if (e2 <= adx) {
      err += adx;
      y += sy;
      step[1] = sy;
    }
    if (last && last[0] === step[0] && last[1] === step[1] && runs.length) {
      runs[runs.length - 1][0] += step[0];
      runs[runs.length - 1][1] += step[1];
    } else {
      runs.push([step[0], step[1]]);
      last = step;
    }
  }
  return runs;
}

// ---------- encoder (er-k40 encode/encoder.rs, encode/mod.rs) ----------

export type Move = { kind: 'travel'; to: [number, number] } | { kind: 'cut'; to: [number, number]; power: number };
/** Moves sharing a speed: mm, bottom-left origin, y up (as the app's work area) */
export interface Block {
  speedMmMin: number;
  moves: Move[];
}

export interface EncodeConfig {
  board: Board;
  bed: [number, number];
  /** Where the head is (mils from home) */
  start: [number, number];
  maxSpeedMmS: number;
  /** A travel shorter than this (mils) stays inside the program with the laser off */
  minJogMil: number;
  autolock: boolean;
}

export interface Program {
  stream: string;
  end: [number, number];
}

const BED_EPS_MM = MM_PER_MIL;

class Encoder {
  out = '';
  pos: [number, number];
  program = false;
  pending: [number, number] | null = null;
  code: string | null = null;
  leftward = false;
  topward = false;
  xEngaged = false;
  yEngaged = false;
  laser = false;
  constructor(private cfg: EncodeConfig) {
    this.pos = [cfg.start[0], cfg.start[1]];
  }
  private isRight = () => this.xEngaged && !this.yEngaged && !this.leftward;
  private isLeft = () => this.xEngaged && !this.yEngaged && this.leftward;
  private isBottom = () => !this.xEngaged && this.yEngaged && !this.topward;
  private isTop = () => !this.xEngaged && this.yEngaged && this.topward;
  private setLaser(on: boolean) {
    if (on && !this.laser) {
      this.out += 'D';
      this.laser = true;
    } else if (!on && this.laser) {
      this.out += 'U';
      this.laser = false;
    }
  }
  private rapidTo(to: [number, number]) {
    const [dx, dy] = [to[0] - this.pos[0], to[1] - this.pos[1]];
    if (dx === 0 && dy === 0) return;
    this.out += rapidText(dx, dy, this.cfg.autolock);
    this.pos = to;
  }
  flushPending() {
    if (this.pending) {
      const t = this.pending;
      this.pending = null;
      this.rapidTo(t);
    }
  }
  private enterProgram(code: string, target: [number, number]) {
    const [dx, dy] = [target[0] - this.pos[0], target[1] - this.pos[1]];
    const first = lineRuns(dx, dy)[0] ?? [0, 0];
    this.leftward = first[0] <= 0;
    this.topward = first[1] <= 0;
    const horizontalMajor = Math.abs(dx) >= Math.abs(dy);
    this.out += 'I' + code + 'N';
    const xDir = this.leftward ? 'T' : 'B';
    const yDir = this.topward ? 'L' : 'R';
    if (horizontalMajor) {
      this.out += yDir + xDir;
      this.xEngaged = true;
      this.yEngaged = false;
    } else {
      this.out += xDir + yDir;
      this.xEngaged = false;
      this.yEngaged = true;
    }
    this.out += 'S1E';
    this.program = true;
    this.laser = false;
    this.code = code;
  }
  exitProgram() {
    if (!this.program) return;
    this.setLaser(false);
    this.out += 'FNSE-\n';
    this.program = false;
    this.code = null;
  }
  private octant(dx: number, dy: number, on: boolean) {
    if (dx === 0 && dy === 0) return;
    if (Math.abs(dx) === Math.abs(dy)) {
      this.xEngaged = true;
      this.yEngaged = true;
      if (dx > 0) {
        if (this.leftward) {
          this.out += 'B';
          this.leftward = false;
        }
      } else if (!this.leftward) {
        this.out += 'T';
        this.leftward = true;
      }
      if (dy > 0) {
        if (this.topward) {
          this.out += 'R';
          this.topward = false;
        }
      } else if (!this.topward) {
        this.out += 'L';
        this.topward = true;
      }
      this.out += 'M';
      this.setLaser(on);
      this.out += distance(Math.abs(dy));
    } else if (dx !== 0) {
      if (dx > 0) {
        if (!this.isRight()) {
          this.out += 'B';
          this.leftward = false;
        }
      } else if (!this.isLeft()) {
        this.out += 'T';
        this.leftward = true;
      }
      this.xEngaged = true;
      this.yEngaged = false;
      this.setLaser(on);
      this.out += distance(Math.abs(dx));
    } else {
      if (dy > 0) {
        if (!this.isBottom()) {
          this.out += 'R';
          this.topward = false;
        }
      } else if (!this.isTop()) {
        this.out += 'L';
        this.topward = true;
      }
      this.xEngaged = false;
      this.yEngaged = true;
      this.setLaser(on);
      this.out += distance(Math.abs(dy));
    }
  }
  private programMove(to: [number, number], on: boolean) {
    const [dx, dy] = [to[0] - this.pos[0], to[1] - this.pos[1]];
    for (const [rx, ry] of lineRuns(dx, dy)) this.octant(rx, ry, on);
    this.pos = to;
  }
  cut(to: [number, number], on: boolean, code: string) {
    const same = to[0] === this.pos[0] && to[1] === this.pos[1];
    if (same && !this.pending) return;
    if (!this.program) {
      this.flushPending();
      if (to[0] === this.pos[0] && to[1] === this.pos[1]) return;
      this.enterProgram(code, to);
    }
    this.programMove(to, on);
  }
  travel(to: [number, number]) {
    const from = this.pending ?? this.pos;
    if (to[0] === from[0] && to[1] === from[1]) return;
    if (this.program) {
      const [dx, dy] = [to[0] - this.pos[0], to[1] - this.pos[1]];
      if (Math.sqrt(dx * dx + dy * dy) < this.cfg.minJogMil) {
        this.programMove(to, false);
        return;
      }
      this.exitProgram();
    }
    this.pending = to;
  }
}

/** Machine mm from the home corner (top left): x, and y measured from the back */
export const toMachineMm = (p: [number, number], bed: [number, number]): [number, number] => [p[0], bed[1] - p[1]];

/** Encodes blocks into LHYMICRO-GL text; throws on a speed the board can't run or a point outside the bed */
export function encode(blocks: Block[], cfg: EncodeConfig): Program {
  const toMil = (p: [number, number]): [number, number] => {
    const m = toMachineMm(p, cfg.bed);
    return [mmToMil(m[0]), mmToMil(m[1])];
  };
  const codes = blocks.map((b) => {
    if (!(Number.isFinite(b.speedMmMin) && b.speedMmMin > 0)) throw new Error('A layer has no speed');
    const mmS = b.speedMmMin / 60;
    if (mmS > cfg.maxSpeedMmS) throw new Error(`${mmS.toFixed(1)} mm/s is faster than the K40 allows (${cfg.maxSpeedMmS} mm/s)`);
    for (const mv of b.moves) {
      const m = toMachineMm(mv.to, cfg.bed);
      if (m[0] < -BED_EPS_MM || m[1] < -BED_EPS_MM || m[0] > cfg.bed[0] + BED_EPS_MM || m[1] > cfg.bed[1] + BED_EPS_MM) {
        throw new Error(`Point (${mv.to[0]}, ${mv.to[1]}) mm is outside the bed`);
      }
    }
    return speedCode(cfg.board, mmS);
  });
  const enc = new Encoder(cfg);
  blocks.forEach((b, i) => {
    if (enc.program && enc.code !== codes[i]) enc.exitProgram();
    for (const mv of b.moves) {
      if (mv.kind === 'travel') enc.travel(toMil(mv.to));
      else enc.cut(toMil(mv.to), mv.power > 0, codes[i]);
    }
  });
  enc.exitProgram();
  enc.flushPending();
  return { stream: enc.out, end: enc.pos };
}

/** An .egv file (K40 Whisperer, MeerK40t): a text header, then the stream */
export const egvFile = (stream: string, creator = 'KizamuBeam') =>
  `Document type : LHYMICRO-GL file\nFile version: 1.0.01\nCopyright: Unknown\nCreator-Software: ${creator}\n\n%0%0%0%0%\n${stream}`;

// ---------- packets (er-k40 packet.rs, crc.rs) ----------

export const PAYLOAD_LEN = 30;
const PAD = 0x46; // 'F'
const EPP_WRITE = 0xa6;
const EPP_BLOCK = 31;

const CRC_LOW: number[] = [];
const CRC_HIGH: number[] = [];
{
  const crcByte = (c: number) => {
    for (let i = 0; i < 8; i++) c = c & 1 ? (c >> 1) ^ 0x8c : c >> 1;
    return c;
  };
  for (let i = 0; i < 16; i++) {
    CRC_LOW.push(crcByte(i));
    CRC_HIGH.push(crcByte(i << 4));
  }
}
export function crc8(data: ArrayLike<number>): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    crc = CRC_LOW[crc & 0x0f] ^ CRC_HIGH[crc >> 4];
  }
  return crc;
}

/** One packet: 30 payload bytes and whether the board must finish everything before the next */
export interface Frame {
  payload: number[];
  waitFinish: boolean;
}

export const frameFromText = (text: string, waitFinish = false): Frame => {
  const payload = new Array(PAYLOAD_LEN).fill(PAD);
  for (let i = 0; i < text.length; i++) payload[i] = text.charCodeAt(i);
  return { payload, waitFinish };
};

/** The bytes on the wire: 0, payload, CRC, written in EPP blocks of 31 bytes after 0xA6 (34 bytes) */
export function wire(f: Frame): number[] {
  const logical = [0, ...f.payload, crc8(f.payload)];
  const out: number[] = [];
  for (let i = 0; i < logical.length; i += EPP_BLOCK) out.push(EPP_WRITE, ...logical.slice(i, i + EPP_BLOCK));
  return out;
}

const allowed = (c: string) => /^[A-Za-z0-9|@]$/.test(c);

/** The stream cut into packets: per line, a "-" at the end makes the last packet wait for the board to finish */
export function frameStream(stream: string): Frame[] {
  const frames: Frame[] = [];
  const lines = stream.split('\n');
  // A text without a final newline still ends its last line
  if (lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    let content = line;
    let wait = false;
    if (content.endsWith('-')) {
      content = content.slice(0, -1);
      wait = true;
    }
    for (const c of content) {
      if (c === '-') throw new Error('"-" inside a line');
      if (!allowed(c)) throw new Error(`Byte ${JSON.stringify(c)} is not part of LHYMICRO-GL`);
    }
    if (!content.length) {
      if (wait && frames.length) frames[frames.length - 1].waitFinish = true;
      continue;
    }
    const n = Math.ceil(content.length / PAYLOAD_LEN);
    for (let i = 0; i < n; i++) frames.push(frameFromText(content.slice(i * PAYLOAD_LEN, (i + 1) * PAYLOAD_LEN), wait && i + 1 === n));
    if (!wait && content.length % PAYLOAD_LEN === 0) frames.push(frameFromText(''));
  }
  return frames;
}

/** M3 Nano hardware PWM: "AT1 m n" in a zero-filled packet */
export function atPwmFrame(powerScale: number, powerPct: number): Frame {
  const scale = Math.min(100, Math.max(0, powerScale));
  const internal = Math.min(1000, Math.max(0, Math.min(100, Math.max(0, powerPct)) * 10));
  const value = (internal * scale) / 100;
  const m = Math.min(255, Math.max(0, Math.floor(value / 254)));
  const n = Math.min(255, Math.max(0, Math.floor(value % 254)));
  const payload = new Array(PAYLOAD_LEN).fill(0);
  payload.splice(0, 5, 0x41, 0x54, 0x31, m, n);
  return { payload, waitFinish: false };
}

export const pauseToggleFrame = () => frameFromText('PN');
export const stopFrames = () => [frameFromText('I'), frameFromText('IUS1P')];
