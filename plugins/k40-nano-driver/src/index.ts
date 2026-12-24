// K40 driver (experimental) for the Lihuiyu M2/M3 Nano boards in stock K40 CO2 lasers (USB 1a86:5512, a CH341 in
// EPP mode). The language and packets are ported from EtchRay's er-k40 crate (https://github.com/waltersenekal/EtchRay,
// GPL-3.0-or-later, by Walter Senekal), adapted there from Tlaku (MIT) and MeerK40t (MIT); see lhymicro.ts. Neither
// this port nor EtchRay's K40 code is known to have run on a board.
//
// The board doesn't report its position: the driver counts it from home. After connecting, and after a job was
// stopped, the head has to be homed before it moves or runs a job.
import { defineDriver, fromHex, hex, type DriverDevice, type DriverEncoded, type DriverJob, type DriverOp, type DriverStep } from '../../../sdk/ts/index';
import {
  BOARDS, MM_PER_MIL, atPwmFrame, egvFile, encode, frameStream, mmToMil, pauseToggleFrame, rapidText, stopFrames, wire,
  type Block, type Board, type Frame, type Move,
} from './lhymicro';

/** Fastest cut EtchRay and Tlaku send (mm/s) */
export const MAX_SPEED_MM_S = 140;
const STATUS_OK = 206;
const STATUS_BUSY = 238;
const STATUS_CRC = 207;
const STATUS_FINISH = 236;
const STATUS_LOW_POWER = 239;
const STATUS_M3_FINISH = 204;
const MOSHI_CODES = [205, 237];

/** The status request: 0xA0, answered with 6 bytes; byte 1 is the code */
const STATUS: DriverStep & { replyBytes: number } = { send: 'a0', replyBytes: 6, replyMs: 1500 };
/** Waits like Tlaku: 10 minutes for the board to get ready, three resends of a damaged packet */
const WAIT_MS = 600000;

/** A packet the board confirms through its status */
export const packetOp = (f: Frame): DriverOp => ({
  packet: hex(wire(f)), poll: STATUS, at: 1, ready: [STATUS_OK, STATUS_FINISH, STATUS_M3_FINISH], resend: [STATUS_CRC], fail: [STATUS_LOW_POWER],
  retries: 3, everyMs: 5, ms: WAIT_MS, error: 'The K40 did not take the data (no power, or it stays busy)',
});
/** After a packet that ends with "-": wait until the board has finished everything (236, or 204 on an M3) */
export const finishOp = (): DriverOp => ({ poll: STATUS, at: 1, mask: 0xdf, value: 0xcc, live: true, everyMs: 20, ms: WAIT_MS, error: 'The K40 did not finish moving' });

export function framesToOps(frames: Frame[]): DriverOp[] {
  const ops: DriverOp[] = [];
  for (const f of frames) {
    ops.push(packetOp(f));
    if (f.waitFinish) ops.push(finishOp());
  }
  return ops;
}

/** The stop sequence: "I" then "IUS1P" (cancel, laser off), each a packet; the app writes it without a plugin call */
export const STOP_SEQUENCE = stopFrames().map((f) => hex(wire(f))).join('');

interface Settings {
  board: Board;
  pwm: boolean;
  powerScale: number;
}

export function settingsOf(d: DriverDevice): Settings {
  const s = d.settings;
  const b = typeof s.board === 'string' ? (s.board.toUpperCase() as Board) : 'M2';
  const board = BOARDS.includes(b) ? b : 'M2';
  const scale = typeof s.powerScale === 'number' && Number.isFinite(s.powerScale) ? Math.min(100, Math.max(0, s.powerScale)) : 30;
  return { board, pwm: s.pwm === true && board === 'M3', powerScale: scale };
}

/** Job moves as blocks of one layer each (consecutive moves on the same layer), at the layer's speed */
export function blocksOf(job: DriverJob): { blocks: Block[]; power: number[] } {
  const m = job.moves;
  const blocks: Block[] = [];
  const power: number[] = [];
  let layer: number | null = null;
  for (let i = 0; i < m.x.length; i++) {
    const li = m.layer[i] ?? 0;
    if (li !== layer || !blocks.length) {
      const l = job.layers.find((x) => x.index === li);
      blocks.push({ speedMmMin: l?.speed ?? 1200, moves: [] });
      power.push((l?.power ?? 0) * 100);
      layer = li;
    }
    const to: [number, number] = [m.x[i], m.y[i]];
    const mv: Move = i > 0 && m.s[i] > 0 ? { kind: 'cut', to, power: m.s[i] * 100 } : { kind: 'travel', to };
    blocks[blocks.length - 1].moves.push(mv);
  }
  return { blocks, power };
}

let cfg: Settings = { board: 'M2', pwm: false, powerScale: 30 };
let bed: [number, number] = [300, 200];
/** Head position in mils from home; null until homed */
let pos: [number, number] | null = null;
let running = false;

function connect(d: DriverDevice) {
  cfg = settingsOf(d);
  bed = [Math.max(1, d.bedW), Math.max(1, d.bedH)];
}

const needHome = () => new Error('Home the K40 first: it does not report where the head is');

/** App mm (front left = 0,0) to mils from the top-left home, inside the bed */
function toMil(x: number, y: number): [number, number] {
  const cx = Math.min(bed[0], Math.max(0, x));
  const cy = Math.min(bed[1], Math.max(0, y));
  return [Math.max(0, mmToMil(cx)), Math.max(0, mmToMil(bed[1] - cy))];
}

function rapid(target: [number, number]): DriverEncoded {
  if (!pos) throw needHome();
  const [dx, dy] = [target[0] - pos[0], target[1] - pos[1]];
  pos = target;
  // Already there: just ask for the status
  if (dx === 0 && dy === 0) return STATUS;
  return { program: framesToOps(frameStream(rapidText(dx, dy))) };
}

/** A realtime packet (pause toggle): written once, then the status read and dropped, as Tlaku does */
const realtime = (f: Frame): DriverStep => ({ send: hex(wire(f)), replyBytes: 6, replyMs: 1500 });

/** The job as packets: per block of an M3 with hardware PWM, the power first */
export function jobProgram(job: DriverJob, s: Settings, start: [number, number], bedMm: [number, number]): { ops: DriverOp[]; stream: string; end: [number, number] } {
  const { blocks, power } = blocksOf(job);
  const base = { board: s.board, bed: bedMm, maxSpeedMmS: MAX_SPEED_MM_S, minJogMil: 256, autolock: true };
  if (!s.pwm) {
    const p = encode(blocks, { ...base, start });
    return { ops: framesToOps(frameStream(p.stream)), stream: p.stream, end: p.end };
  }
  const ops: DriverOp[] = [];
  let stream = '';
  let at = start;
  blocks.forEach((b, i) => {
    if (!b.moves.some((m) => m.kind === 'cut')) return;
    const p = encode([b], { ...base, start: at });
    ops.push(packetOp(atPwmFrame(s.powerScale, power[i])), ...framesToOps(frameStream(p.stream)));
    stream += p.stream;
    at = p.end;
  });
  return { ops, stream, end: at };
}

defineDriver({
  encodeCommand(c) {
    switch (c.cmd) {
      case 'connect':
        connect(c.device);
        pos = null;
        running = false;
        // Drop status replies a previous session left unread, then ask once
        return { steps: [{ send: '', replyBytes: 64, replyMs: 30 }, STATUS] };
      case 'status':
        return STATUS;
      case 'home':
        pos = [0, 0];
        return { program: framesToOps(frameStream('IPP\n')) };
      case 'move':
        return rapid(toMil(c.x, c.y));
      case 'jog': {
        if (!pos) throw needHome();
        const here = [pos[0] * MM_PER_MIL, bed[1] - pos[1] * MM_PER_MIL];
        return rapid(toMil(here[0] + c.dx, here[1] + c.dy));
      }
      case 'pause':
      case 'resume':
        // The same packet pauses and resumes
        return realtime(pauseToggleFrame());
      case 'jobEnd':
        running = false;
        // After a stop or a failure nobody knows where the head is
        if (!c.ok) pos = null;
        return null;
    }
    return null;
  },

  decode(r) {
    const code = (h: string) => {
      const b = fromHex(h);
      return b.length >= 2 ? b[1] : null;
    };
    if (r.cmd === 'connect') {
      const c = code(r.rxs[1] ?? '');
      if (c === null || c === 0) return { ok: false, message: 'No answer from the K40 board. On Windows it needs the WinUSB driver (Zadig) instead of the CH341 driver; on Linux a udev rule.' };
      if (MOSHI_CODES.includes(c)) return { ok: false, message: 'This looks like a Moshiboard, not a Lihuiyu M2/M3 Nano: use the Moshiboard driver.' };
      if (c === STATUS_LOW_POWER) return { ok: true, message: 'K40 connected, but it reports low power: is the laser switched on? Home it before moving.' };
      return { ok: true, message: `K40 (${cfg.board}) connected. Home it before moving: the board does not report where the head is.` };
    }
    if (r.cmd !== 'status') return null;
    const c = code(r.rx);
    if (c === null || c === 0) return null;
    let state: 'Idle' | 'Run' | 'Alarm';
    if (c === STATUS_LOW_POWER) state = 'Alarm';
    else if (c === STATUS_FINISH || c === STATUS_M3_FINISH) {
      state = 'Idle';
      running = false;
    } else if (c === STATUS_BUSY || c === STATUS_CRC) state = 'Run';
    else if (c === STATUS_OK) state = running ? 'Run' : 'Idle';
    else return { message: `K40 status code ${c}` };
    const out: { state: typeof state; pos?: [number, number]; message?: string } = { state };
    if (pos) out.pos = [pos[0] * MM_PER_MIL, bed[1] - pos[1] * MM_PER_MIL];
    if (state === 'Alarm') out.message = 'The K40 reports low power';
    return out;
  },

  encodeJob(job) {
    connect(job.device);
    if (job.device.transport === 'file') {
      // Saving: an .egv file from home, as K40 Whisperer and MeerK40t read it
      return { data: hex(Array.from(egvFile(jobProgram(job, cfg, [0, 0], bed).stream), (ch) => ch.charCodeAt(0))) };
    }
    if (!pos) throw needHome();
    const p = jobProgram(job, cfg, pos, bed);
    if (!p.ops.length) throw new Error('The job is empty');
    pos = p.end;
    running = true;
    return { program: p.ops };
  },
});
