// NewlyDraw ("Newly") command streams, ported from EtchRay's er-newly crate (https://github.com/waltersenekal/EtchRay,
// GPL-3.0-or-later, by Walter Senekal), which adapted it from MeerK40t's meerk40t/newly package
// (https://github.com/meerk40t/meerk40t, MIT): HPGL-like text, relative moves in mils (y before x), files framed by
// "ZZZFile0;" … "ZED;". Names follow er-newly's protocol.rs.

export const MIL_PER_MM = 1000 / 25.4;
/** The board takes at most 4 KB per USB packet */
export const MAX_PACKET = 0x1000;

export interface Settings {
  /** Highest power (%) the tube is driven at; layer power scales below it */
  maxPower: number;
  pwm: boolean;
  /** PWM frequency (kHz) */
  pwmFrequency: number;
  /** Cutting and moving currents (VP, VK) */
  cutDc: number;
  moveDc: number;
  /** Travel and frame speed (mm/s) */
  movingSpeed: number;
  flipX: boolean;
  flipY: boolean;
  swapXY: boolean;
}

export const DEFAULTS: Settings = { maxPower: 20, pwm: false, pwmFrequency: 2, cutDc: 100, moveDc: 100, movingSpeed: 100, flipX: false, flipY: false, swapXY: false };

/** Rust's f64::round: half away from zero */
export const roundHalfAway = (v: number) => (v < 0 ? -Math.round(-v) : Math.round(v));

/** Piecewise vector speed value (VS) for mm/s */
export function mapVectorSpeed(speed: number): number {
  const s = Math.max(0, speed);
  if (s >= 93) return roundHalfAway(s * 0.1);
  if (s >= 15) return 162 + roundHalfAway(s);
  if (s >= 5) return 147 + roundHalfAway(s * 2);
  if (s >= 1) return 127 + roundHalfAway(s * 5);
  return 127 + roundHalfAway(s * 10);
}

export const mapRasterSpeed = (speed: number) => Math.max(1, roundHalfAway(speed / 10));

/** Power in percent (0 … 100) to DA, below the maximum power setting */
// As MeerK40t: power in tenths of a percent, then a fraction of 1000
export const mapPower = (s: Settings, percent: number) => Math.min(255, Math.max(0, roundHalfAway(Math.min(1, Math.max(0, (percent * 10) / 1000)) * s.maxPower * 2.55)));

/** Default speed chart: [speed threshold, acceleration length, corner speed] */
const SPEED_CHART: [number, number, number][] = [[100, 8, 20], [200, 10, 20], [300, 14, 20], [400, 16, 20], [500, 18, 20]];

function chartForSpeed(speed: number): [number, number] {
  for (const [threshold, accel, corner] of SPEED_CHART) if (threshold > speed) return [corner, accel];
  const [, accel, corner] = SPEED_CHART[SPEED_CHART.length - 1];
  return [corner, accel];
}

type Mode = 'move' | 'frame' | 'vector';

/** MeerK40t's NewlyController state: settings are written only when they change */
export class State {
  data = '';
  last: [number, number] = [0, 0];
  private relative: boolean | null = null;
  private mode: Mode | null = null;
  private cutDc: number | null = null;
  private moveDc: number | null = null;
  private pen: number | null = null;
  private power: number | null = null;
  private pwm: number | null = null;
  private speed: number | null = null;
  private corner: number | null = null;
  private accel: number | null = null;

  constructor(private s: Settings) {}

  clear() {
    this.relative = this.mode = this.cutDc = this.moveDc = this.pen = this.power = this.pwm = this.speed = this.corner = this.accel = null;
  }

  push(text: string) {
    this.data += text;
  }

  private cmd(name: string, value: number) {
    this.push(`${name}${value};`);
  }

  private commit(mode: Mode, pen: number, power: number | null, speed: number, relative: boolean) {
    if (this.mode !== mode) {
      this.mode = mode;
      this.speed = this.power = this.corner = this.accel = null;
    }
    if (this.s.pwm && this.pwm !== this.s.pwmFrequency) {
      this.pwm = this.s.pwmFrequency;
      this.cmd('PL', this.pwm);
    }
    if (this.cutDc !== this.s.cutDc) {
      this.cutDc = this.s.cutDc;
      this.cmd('VP', this.cutDc);
    }
    if (this.moveDc !== this.s.moveDc) {
      this.moveDc = this.s.moveDc;
      this.cmd('VK', this.moveDc);
    }
    if (this.pen !== pen) {
      this.pen = pen;
      this.cmd('SP', pen);
    }
    if (power !== null) {
      const mapped = mapPower(this.s, power);
      if (this.power !== mapped) {
        this.power = mapped;
        this.cmd('DA', mapped);
      }
    }
    if (mode !== 'vector') {
      const [corner, accel] = chartForSpeed(speed);
      if (this.corner !== corner) {
        this.corner = corner;
        this.cmd('VQ', corner);
      }
      if (this.accel !== accel) {
        this.accel = accel;
        this.cmd('VJ', accel);
      }
    }
    if (this.speed !== speed) {
      this.speed = speed;
      this.cmd('VS', mode === 'vector' ? mapVectorSpeed(speed) : mapRasterSpeed(speed));
    }
    if (this.relative !== relative) {
      this.relative = relative;
      this.push(relative ? 'PR;' : 'PA;');
    }
  }

  private step(op: 'PU' | 'PD', target: [number, number]) {
    const dx = roundHalfAway(target[0] - this.last[0]);
    const dy = roundHalfAway(target[1] - this.last[1]);
    if (dx === 0 && dy === 0) return;
    // Newly takes y before x
    this.push(`${op}${dy},${dx};`);
    this.last = [this.last[0] + dx, this.last[1] + dy];
  }

  private still(target: [number, number]) {
    return roundHalfAway(target[0] - this.last[0]) === 0 && roundHalfAway(target[1] - this.last[1]) === 0;
  }

  moveCommit(target: [number, number]) {
    this.commit('move', 2, null, this.s.movingSpeed, true);
    this.step('PU', target);
  }

  goto(target: [number, number]) {
    if (!this.still(target)) this.moveCommit(target);
  }

  mark(power: number, speed: number, target: [number, number]) {
    this.commit('vector', 1, power, speed, true);
    this.step('PD', target);
  }

  frameMark(target: [number, number]) {
    if (this.still(target)) return;
    this.commit('frame', 0, 0, this.s.movingSpeed, true);
    this.step('PD', target);
  }
}

/** Machine mm (top-left home, y down) to board mils, unrounded */
export function toMils(s: Settings, bed: [number, number], p: [number, number]): [number, number] {
  let [x, y] = p;
  if (s.flipX) x = bed[0] - x;
  if (s.flipY) y = bed[1] - y;
  if (s.swapXY) [x, y] = [y, x];
  return [x * MIL_PER_MM, y * MIL_PER_MM];
}

/** A path in machine mm with its power in percent */
export interface Path {
  points: [number, number][];
  power: number;
}

export interface Layer {
  speedMmS: number;
  paths: Path[];
}

export function checkPoint(bed: [number, number], [x, y]: [number, number]) {
  if (!(Number.isFinite(x) && Number.isFinite(y)) || x < -0.001 || y < -0.001 || x > bed[0] + 0.001 || y > bed[1] + 0.001) {
    throw new Error(`Point (${x.toFixed(3)}, ${y.toFixed(3)}) mm is outside the ${bed[0].toFixed(1)} × ${bed[1].toFixed(1)} mm bed`);
  }
}

/**
 * A job (er-newly build_job): a rapid move to the job's bounding box, the box traced with the laser off (DW), then
 * the paths, then the file started (ZG0). `from` is where the head is, in mils (EtchRay: always home).
 */
export function buildJob(s: Settings, bed: [number, number], layers: Layer[], from: [number, number] = [0, 0]): { text: string; end: [number, number] } {
  const converted: { speed: number; paths: { pts: [number, number][]; power: number }[] }[] = [];
  let min: [number, number] = [Infinity, Infinity];
  let max: [number, number] = [-Infinity, -Infinity];
  for (const l of layers) {
    const paths: { pts: [number, number][]; power: number }[] = [];
    for (const path of l.paths) {
      if (path.points.length < 2) continue;
      const pts = path.points.map((p) => {
        checkPoint(bed, p);
        const m = toMils(s, bed, p);
        min = [Math.min(min[0], m[0]), Math.min(min[1], m[1])];
        max = [Math.max(max[0], m[0]), Math.max(max[1], m[1])];
        return m;
      });
      paths.push({ pts, power: Math.min(100, Math.max(0, path.power)) });
    }
    if (paths.length) converted.push({ speed: l.speedMmS, paths });
  }
  if (!converted.length) throw new Error('The job is empty');
  const outline: [number, number][] = [[min[0], min[1]], [max[0], min[1]], [max[0], max[1]], [min[0], max[1]]];
  const st = new State(s);
  st.last = from;
  const start = outline[0];
  if (roundHalfAway(start[0] - from[0]) !== 0 || roundHalfAway(start[1] - from[1]) !== 0) {
    st.push('ZZZFile0;');
    st.moveCommit(start);
    st.push('ZED;');
    st.clear();
  }
  st.push('ZZZFile0;DW;');
  for (const p of outline) st.frameMark(p);
  st.frameMark(outline[0]);
  st.goto(start);
  st.push('ZED;GZ;');
  st.clear();
  for (const l of converted) {
    const speed = Math.min(1000, Math.max(0.1, l.speed));
    for (const p of l.paths) {
      st.goto(p.pts[0]);
      for (const q of p.pts.slice(1)) st.mark(p.power, speed, q);
    }
  }
  st.push('ZED;');
  // Start the file, as MeerK40t does by default
  st.push('ZZZFile0;ZG0;ZED;');
  return { text: st.data, end: st.last };
}

/** A rapid move from `from` (mils) to a point (er-newly build_rapid_move) */
export function buildRapidMove(s: Settings, bed: [number, number], from: [number, number], to: [number, number]): { text: string; end: [number, number] } {
  checkPoint(bed, to);
  const st = new State(s);
  st.last = from;
  st.push('ZZZFile0;');
  st.moveCommit(toMils(s, bed, to));
  st.push('ZED;');
  return { text: st.data, end: st.last };
}

/** The rectangle min … max traced with the laser off, after a rapid move to its first corner (er-newly build_frame) */
export function buildFrame(s: Settings, bed: [number, number], from: [number, number], min: [number, number], max: [number, number]): { text: string; end: [number, number] } {
  checkPoint(bed, min);
  checkPoint(bed, max);
  const corners = ([min, [max[0], min[1]], max, [min[0], max[1]]] as [number, number][]).map((p) => toMils(s, bed, p));
  const st = new State(s);
  st.last = from;
  st.push('ZZZFile0;');
  st.moveCommit(corners[0]);
  st.push('ZED;');
  st.clear();
  st.push('ZZZFile0;DW;');
  for (const c of corners) st.frameMark(c);
  st.frameMark(corners[0]);
  st.push('ZED;');
  return { text: st.data, end: st.last };
}

export const realtime = (command: string) => `ZZZFile0;${command};ZED;`;
