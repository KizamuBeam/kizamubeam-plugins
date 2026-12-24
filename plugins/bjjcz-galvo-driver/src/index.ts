// BJJCZ (LMC) galvo driver (experimental), for the boards EZCAD2 drives (USB 9588:9899). The protocol is ported
// from EtchRay's er-galvo crate (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later, by Walter Senekal),
// which built it from the open-source balor project and MeerK40t's galvo driver. Neither this port nor EtchRay's
// galvo code has been run on a board by us yet.
//
// Every command is 12 bytes: six little-endian u16 words (opcode and five parameters); the board answers each
// immediate command with 8 bytes (four words). A job is a list of marking commands sent in packets of 256 commands
// (0xC00 bytes, padded with end-of-list), each once the board reports it is ready; the list starts executing once
// more than two packets are queued. Field coordinates: 0x8000 is the centre, 65535 units span the lens field.
import { defineDriver, fromHex, type DriverDevice, type DriverJob, type DriverOp, type DriverOpDelay, type DriverStep } from '../../../sdk/ts/index';

type Op = DriverOp | DriverOpDelay;
type Command = number[];

// Immediate commands
const ENABLE_LASER = 0x0004;
const EXECUTE_LIST = 0x0005;
const SET_PWM_PULSE_WIDTH = 0x0006;
const GET_VERSION = 0x0007;
const GET_SERIAL_NO = 0x0009;
const GET_LIST_STATUS = 0x000a;
const GOTO_XY = 0x000d;
const WRITE_COR_LINE = 0x0010;
const RESET_LIST = 0x0012;
const RESTART_LIST = 0x0013;
const WRITE_COR_TABLE = 0x0015;
const SET_CONTROL_MODE = 0x0016;
const SET_DELAY_MODE = 0x0017;
const SET_END_OF_LIST = 0x0019;
const SET_FIRST_PULSE_KILLER = 0x001a;
const SET_LASER_MODE = 0x001b;
const SET_TIMING = 0x001c;
const SET_STANDBY = 0x001d;
const SET_PWM_HALF_PERIOD = 0x001e;
const STOP_EXECUTE = 0x001f;
const STOP_LIST = 0x0020;
const WRITE_PORT = 0x0021;
const WRITE_ANALOG_PORT_1 = 0x0022;
const SET_FPK_PARAM_2 = 0x002e;
const SET_FLY_RES = 0x0032;
const FIBER_SET_MO = 0x0033;
const ENABLE_Z = 0x003a;
const RESET = 0x0040;
// List commands
const LIST_JUMP_TO = 0x8001;
const LIST_END_OF_LIST = 0x8002;
const LIST_DELAY_TIME = 0x8004;
const LIST_MARK_TO = 0x8005;
const LIST_JUMP_SPEED = 0x8006;
const LIST_LASER_ON_DELAY = 0x8007;
const LIST_LASER_OFF_DELAY = 0x8008;
const LIST_MARK_FREQ = 0x800a;
const LIST_MARK_POWER_RATIO = 0x800b;
const LIST_MARK_SPEED = 0x800c;
const LIST_JUMP_DELAY = 0x800d;
const LIST_POLYGON_DELAY = 0x800f;
const LIST_WRITE_PORT = 0x8011;
const LIST_MARK_CURRENT = 0x8012;
const LIST_QSWITCH_PERIOD = 0x801b;
const LIST_READY_MARK = 0x8051;

/** Status bits in word 3 of the GET_VERSION reply */
const STATUS_BUSY = 0x04;
const STATUS_READY = 0x20;
/** Port bits: laser output, red pointer */
const PORT_LASER = 0x0001;
const PORT_LIGHT = 0x0100;
const LIST_COMMANDS = 0x100;

/** Board initialisation values (EtchRay's defaults, as EZCAD2 commonly sets them) */
const BOARD = { firstPulseKiller: 200, pwmHalfPeriod: 125, pwmPulseWidth: 125, standby: [2000, 20], timing: 1, delayMode: 1, laserMode: 1, controlMode: 0, fpk2: [0xffb, 1, 409, 100], flyRes: [0, 99, 1000, 25] };

export const command = (op: number, params: number[] = []): Command => {
  const c = [op, 0, 0, 0, 0, 0];
  params.slice(0, 5).forEach((p, i) => (c[i + 1] = p & 0xffff));
  return c;
};
const HEX2 = Array.from({ length: 256 }, (_, i) => (i < 16 ? '0' : '') + i.toString(16));
/** A command as hex, without building byte arrays (a large job has tens of thousands) */
const cmdHex = (c: Command) => {
  let out = '';
  for (const w of c) out += HEX2[w & 0xff] + HEX2[(w >> 8) & 0xff];
  return out;
};
const u16 = (v: number) => Math.min(65535, Math.max(0, Math.floor(v)));
const signedDelay = (us: number) => {
  const v = Math.round(us);
  return [Math.min(65535, Math.abs(v)), v >= 0 ? 0x0000 : 0x8000];
};

/** The list split into 0xC00-byte packets (hex), the last padded with end-of-list */
export function listPackets(commands: Command[]): string[] {
  const pad = cmdHex(command(LIST_END_OF_LIST));
  const out: string[] = [];
  for (let i = 0; i < commands.length; i += LIST_COMMANDS) {
    const part = commands.slice(i, i + LIST_COMMANDS).map(cmdHex);
    while (part.length < LIST_COMMANDS) part.push(pad);
    out.push(part.join(''));
  }
  return out;
}

interface Settings {
  source: 'fiber' | 'co2' | 'uv';
  lens: number;
  frequency: number;
  flipX: boolean;
  flipY: boolean;
  swapXY: boolean;
  jumpSpeed: number;
  lightSpeed: number;
  laserOnDelay: number;
  laserOffDelay: number;
  polygonDelay: number;
  jumpDelayLong: number;
  jumpDelayShort: number;
  jumpDistanceLong: number;
  moDelay: number;
  frameLoops: number;
}

export function settingsOf(d: DriverDevice): Settings {
  const s = d.settings;
  const num = (k: string, def: number) => (typeof s[k] === 'number' && Number.isFinite(s[k]) ? (s[k] as number) : def);
  const bool = (k: string, def: boolean) => (typeof s[k] === 'boolean' ? (s[k] as boolean) : def);
  const src = s.source === 'co2' || s.source === 'uv' ? s.source : 'fiber';
  return {
    source: src,
    // The work area is the lens field
    lens: Math.max(1, d.bedW),
    frequency: num('frequency', 30),
    flipX: bool('flipX', false),
    flipY: bool('flipY', true),
    swapXY: bool('swapXY', true),
    jumpSpeed: num('jumpSpeed', 2000),
    lightSpeed: num('lightSpeed', 3000),
    laserOnDelay: num('laserOnDelay', 100),
    laserOffDelay: num('laserOffDelay', 100),
    polygonDelay: num('polygonDelay', 100),
    jumpDelayLong: 200,
    jumpDelayShort: 8,
    jumpDistanceLong: 10,
    moDelay: num('moDelay', 8),
    frameLoops: Math.max(1, Math.round(num('frameLoops', 10))),
  };
}

const unitsPerMm = (s: Settings) => 65535 / Math.max(1, s.lens);
/** mm/s to the board's speed units */
const speed = (s: Settings, mmS: number) => Math.min(65535, Math.floor(Math.abs((mmS * unitsPerMm(s)) / 1000)));

/** Field mm (top-left origin, Y down) to galvo units; null outside the field */
export function toGalvo(s: Settings, x: number, y: number): [number, number] | null {
  const half = s.lens / 2;
  let [cx, cy] = [x - half, y - half];
  if (s.flipX) cx = -cx;
  if (s.flipY) cy = -cy;
  if (s.swapXY) [cx, cy] = [cy, cx];
  const k = unitsPerMm(s);
  const [gx, gy] = [0x8000 + cx * k, 0x8000 + cy * k];
  const inside = (v: number) => v >= -1 && v <= 65536;
  if (!inside(gx) || !inside(gy)) return null;
  // Rust's f64::round rounds half away from zero; the values here are positive
  const r = (v: number) => Math.min(65535, Math.max(0, Math.floor(v + 0.5)));
  return [r(gx), r(gy)];
}

/** Tracks the beam and writes jumps and marks with their distances and jump delays */
class Pen {
  at: [number, number] | null = null;
  jumpDelay: number | null = null;
  skipped = 0;
  constructor(private s: Settings, private out: Command[]) {}
  private dist(g: [number, number]) {
    return this.at ? Math.sqrt((g[0] - this.at[0]) ** 2 + (g[1] - this.at[1]) ** 2) : 65535;
  }
  private to(p: [number, number]) {
    const g = toGalvo(this.s, p[0], p[1]);
    if (!g) this.skipped++;
    return g && !(this.at && this.at[0] === g[0] && this.at[1] === g[1]) ? g : null;
  }
  jump(p: [number, number]) {
    const g = this.to(p);
    if (!g) return;
    const d = this.dist(g);
    const long = d > this.s.jumpDistanceLong * unitsPerMm(this.s);
    const delay = Math.min(65535, Math.max(0, Math.round(long ? this.s.jumpDelayLong : this.s.jumpDelayShort)));
    if (this.jumpDelay !== delay) {
      this.out.push(command(LIST_JUMP_DELAY, [delay, 0]));
      this.jumpDelay = delay;
    }
    this.out.push(command(LIST_JUMP_TO, [g[0], g[1], 0, u16(Math.min(65535, d))]));
    this.at = g;
  }
  mark(p: [number, number]) {
    const g = this.to(p);
    if (!g) return;
    const d = this.dist(g);
    this.out.push(command(LIST_MARK_TO, [g[0], g[1], 0, u16(Math.min(65535, d))]));
    this.at = g;
  }
}

/** Speed, power, frequency and delays of a layer (power in percent, speed in mm/s) */
function layerSettings(s: Settings, mmS: number, power: number, out: Command[]) {
  const f = Math.max(1, s.frequency);
  const pw = Math.min(100, Math.max(0, power));
  if (s.source === 'fiber') {
    out.push(command(LIST_QSWITCH_PERIOD, [Math.round(20000 / f) & 0xffff]));
    out.push(command(LIST_MARK_CURRENT, [Math.round((pw * 4095) / 100)]));
  } else {
    out.push(command(LIST_MARK_FREQ, [Math.round(10000 / f) & 0xffff]));
    out.push(command(LIST_MARK_POWER_RATIO, [Math.min(65535, Math.round((200 * pw) / f))]));
  }
  out.push(command(LIST_MARK_SPEED, [speed(s, mmS)]));
  out.push(command(LIST_LASER_ON_DELAY, signedDelay(s.laserOnDelay)));
  out.push(command(LIST_LASER_OFF_DELAY, signedDelay(s.laserOffDelay)));
  out.push(command(LIST_POLYGON_DELAY, [u16(s.polygonDelay / 10)]));
}

/** The marking list of a job: ready, (fiber) MO delay, port, jump speed, then the moves layer by layer */
export function jobList(job: DriverJob, s: Settings): Command[] {
  const out: Command[] = [command(LIST_READY_MARK)];
  if (s.source === 'fiber') out.push(command(LIST_DELAY_TIME, [u16(Math.round(s.moDelay * 100))]));
  out.push(command(LIST_WRITE_PORT, [PORT_LASER]), command(LIST_JUMP_SPEED, [speed(s, s.jumpSpeed)]));
  const pen = new Pen(s, out);
  const m = job.moves;
  const bedH = job.device.bedH;
  let layer: number | null = null;
  for (let i = 0; i < m.x.length; i++) {
    const li = m.layer[i] ?? 0;
    if (li !== layer) {
      const l = job.layers.find((x) => x.index === li);
      layerSettings(s, (l?.speed ?? 1200) / 60, (l?.power ?? 0) * 100, out);
      layer = li;
    }
    const p: [number, number] = [m.x[i], bedH - m.y[i]];
    if (i > 0 && m.s[i] > 0) pen.mark(p);
    else pen.jump(p);
  }
  out.push(command(LIST_END_OF_LIST));
  return out;
}

/** A red-light list tracing the outline `loops` times */
export function lightList(s: Settings, outline: [number, number][]): Command[] {
  const out: Command[] = [command(LIST_READY_MARK), command(LIST_WRITE_PORT, [PORT_LIGHT]), command(LIST_JUMP_SPEED, [speed(s, s.lightSpeed)])];
  const pen = new Pen(s, out);
  for (let k = 0; k < s.frameLoops; k++) for (const p of outline) pen.jump(p);
  out.push(command(LIST_END_OF_LIST));
  return out;
}

/** One immediate command and its 8-byte reply */
const step = (op: number, params: number[] = []): DriverStep => ({ send: cmdHex(command(op, params)), replyBytes: 8, replyMs: 500 });
const ops = (op: number, params: number[] = []): Op[] => [{ send: cmdHex(command(op, params)) }, { read: 8, ms: 500 }];

/** Upload a list and start it: execution begins once more than two packets are queued, or after the last */
export function runList(port: number, commands: Command[]): Op[] {
  const out: Op[] = [...ops(RESET_LIST), ...ops(WRITE_PORT, [port])];
  const ready = { poll: step(GET_VERSION) as DriverStep & { replyBytes: number }, at: 6, mask: STATUS_READY, value: STATUS_READY, everyMs: 5, ms: 60000, error: 'The galvo board is not ready for more data' };
  let executing = false;
  listPackets(commands).forEach((p, i) => {
    out.push(ready, { send: p });
    if (i + 1 > 2 && !executing) {
      out.push(...ops(EXECUTE_LIST));
      executing = true;
    }
  });
  out.push(...ops(SET_END_OF_LIST, [0]));
  if (!executing) out.push(...ops(EXECUTE_LIST));
  return out;
}

/** The board's start-up, as EZCAD2 (and balor, MeerK40t, EtchRay) send it: identity correction table, modes, port off */
export function initSteps(): DriverStep[] {
  const st: DriverStep[] = [step(GET_SERIAL_NO), step(GET_VERSION), step(RESET, [1]), step(WRITE_COR_TABLE, [1])];
  // 65 × 65 zero offsets; all but the first line are the same command
  const line = step(WRITE_COR_LINE, [0, 0, 1]);
  st.push(step(WRITE_COR_LINE, [0, 0, 0]));
  for (let i = 1; i < 65 * 65; i++) st.push(line);
  st.push(
    step(ENABLE_LASER), step(SET_CONTROL_MODE, [BOARD.controlMode]), step(SET_LASER_MODE, [BOARD.laserMode]), step(SET_DELAY_MODE, [BOARD.delayMode]),
    step(SET_TIMING, [BOARD.timing]), step(SET_STANDBY, BOARD.standby), step(SET_FIRST_PULSE_KILLER, [BOARD.firstPulseKiller]),
    step(SET_PWM_HALF_PERIOD, [BOARD.pwmHalfPeriod]), step(SET_PWM_PULSE_WIDTH, [BOARD.pwmPulseWidth]), step(FIBER_SET_MO, [0]),
    step(SET_FPK_PARAM_2, BOARD.fpk2), step(SET_FLY_RES, BOARD.flyRes), step(ENABLE_Z), step(WRITE_ANALOG_PORT_1, [0x07ff]), step(ENABLE_Z),
    step(WRITE_PORT, [0]),
  );
  return st;
}

/** The four words of an 8-byte reply */
const words = (rx: string) => {
  const b = fromHex(rx);
  return b.length < 8 ? null : [0, 1, 2, 3].map((i) => b[i * 2] | (b[i * 2 + 1] << 8));
};

let cfg: Settings | null = null;
let bedH = 110;
/** Where the beam was last pointed (app mm); the board does not report it */
let at: [number, number] | null = null;

function connect(d: DriverDevice) {
  cfg = settingsOf(d);
  bedH = d.bedH;
}

function goto(x: number, y: number) {
  const g = toGalvo(cfg!, x, bedH - y);
  if (!g) throw new Error('The point is outside the lens field');
  at = [x, y];
  return step(GOTO_XY, g);
}

defineDriver({
  encodeCommand(c) {
    switch (c.cmd) {
      case 'connect':
        connect(c.device);
        at = null;
        return { steps: initSteps() };
      case 'status':
        return { steps: [step(GET_VERSION), step(GET_LIST_STATUS)] };
      case 'jog': {
        const [x, y] = at ?? [cfg!.lens / 2, bedH / 2];
        return goto(Math.min(cfg!.lens, Math.max(0, x + c.dx)), Math.min(bedH, Math.max(0, y + c.dy)));
      }
      case 'move':
        return goto(c.x, c.y);
      case 'home':
        return goto(cfg!.lens / 2, bedH / 2);
      case 'pause':
        return step(STOP_LIST);
      case 'resume':
        return step(RESTART_LIST);
      case 'frame': {
        connect(c.device);
        return { program: runList(PORT_LIGHT, lightList(cfg!, c.path.map(([x, y]) => [x, bedH - y]))) };
      }
      case 'jobEnd':
        // Source and pointer off
        return { steps: [step(FIBER_SET_MO, [0]), step(WRITE_PORT, [0])] };
    }
    return null;
  },

  decode(r) {
    if (r.cmd === 'connect') {
      const serial = words(r.rxs[0] ?? '');
      if (!serial || !words(r.rxs[1] ?? '')) return { ok: false, message: 'No answer from the galvo board. On Windows it needs the WinUSB driver (Zadig) instead of the EZCAD driver.' };
      return { ok: true, message: `BJJCZ galvo, serial ${serial.map((w) => w.toString(16).padStart(4, '0')).join('')}` };
    }
    if (r.cmd !== 'status') return null;
    const v = words(r.rxs[0] ?? '');
    const l = words(r.rxs[1] ?? '');
    if (!v || !l) return null;
    const state = l[3] & 0x08 ? 'Hold' : v[3] & STATUS_BUSY ? 'Run' : 'Idle';
    return at ? { state, pos: at } : { state };
  },

  encodeJob(job) {
    connect(job.device);
    const list = jobList(job, cfg!);
    if (!list.some((c) => c[0] === LIST_MARK_TO)) throw new Error('The job is empty');
    // Saving: the raw list packets (no file format of the board's own)
    if (job.device.transport === 'file') return { data: listPackets(list).join('') };
    const program: Op[] = [];
    // Master oscillator on; jobEnd turns it off
    if (cfg!.source === 'fiber') program.push(...ops(FIBER_SET_MO, [1]));
    program.push(...runList(PORT_LASER, list));
    return { program };
  },
});
