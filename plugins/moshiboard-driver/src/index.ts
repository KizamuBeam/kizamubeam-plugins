// Moshiboard driver (experimental) for CO2 lasers with a Moshiboard MS10105 V4.xx (USB 1a86:5512, a CH341 in EPP
// mode, like the K40's Lihuiyu boards). The programs are ported from EtchRay's er-moshi crate
// (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later, by Walter Senekal), adapted there from MeerK40t (MIT);
// see moshi.ts. Neither this port nor EtchRay's Moshiboard code is known to have run on a board.
//
// Each layer is one program: wait until the board is ready (status 205), address byte 0x82, the program in EPP
// writes, address byte 0x80, wait until it reports ready again. The board has no software power control (the
// machine's knob sets it) and no pause.
import { defineDriver, fromHex, hex, type DriverDevice, type DriverJob, type DriverOp, type DriverStep } from '../../../sdk/ts/index';
import { EPILOGUE_BYTE, MAX_SPEED_MM_S, PROLOGUE_BYTE, STOP_BYTE, eppWrites, frameProgram, layerProgram, moveProgram, programWrites, toMils, type Orientation, type Step } from './moshi';

const OK = 205;
const PROCESSING = 207;
const ERROR = 237;
const RESET = 239;
/** Codes a Lihuiyu (K40) board sends and a Moshiboard doesn't */
const LIHUIYU_CODES = [206, 238, 236, 204];

const STATUS: DriverStep & { replyBytes: number } = { send: 'a0', replyBytes: 6, replyMs: 1500 };

/** Stop: the emergency-stop address byte; the app writes it without a plugin call */
export const STOP_SEQUENCE = hex(eppWrites([STOP_BYTE], true)[0]);

interface Settings extends Orientation {
  travelSpeed: number;
}

export function settingsOf(d: DriverDevice): Settings {
  const s = d.settings;
  const t = typeof s.travelSpeed === 'number' && Number.isFinite(s.travelSpeed) ? s.travelSpeed : 40;
  return { flipX: s.flipX === true, flipY: s.flipY === true, swapXY: s.swapXY === true, travelSpeed: Math.min(MAX_SPEED_MM_S, Math.max(1, t)) };
}

/** Waits until the board reports 205; error and reset end the job */
const waitOk = (ms: number, live: boolean, error: string): DriverOp => ({ poll: STATUS, at: 1, value: OK, fail: [ERROR, RESET], live, everyMs: 50, ms, error });

/** One program as EtchRay sends it: ready, prologue, data, a status read, epilogue, finished */
export function programOps(program: number[]): DriverOp[] {
  return [
    waitOk(10000, false, 'The Moshiboard does not get ready'),
    { send: hex(eppWrites([PROLOGUE_BYTE], true)[0]) },
    ...programWrites(program).map((w) => ({ send: hex(w) })),
    // A status read before the epilogue, as MeerK40t does
    { send: STATUS.send },
    { read: 6, ms: 1500 },
    { send: hex(eppWrites([EPILOGUE_BYTE], true)[0]) },
    waitOk(600000, true, 'The Moshiboard did not finish'),
  ];
}

let cfg: Settings = { flipX: false, flipY: false, swapXY: false, travelSpeed: 40 };
let bed: [number, number] = [300, 200];
/** Head position in machine mm (top-left home, y down); unknown means home */
let at: [number, number] | null = null;
let running = false;

function connect(d: DriverDevice) {
  cfg = settingsOf(d);
  bed = [Math.max(1, d.bedW), Math.max(1, d.bedH)];
}

/** App mm (front left = 0,0) to machine mm (top-left home, y down), refused outside the bed */
function toMachine(x: number, y: number): [number, number] {
  if (!(Number.isFinite(x) && Number.isFinite(y)) || x < -0.001 || y < -0.001 || x > bed[0] + 0.001 || y > bed[1] + 0.001) {
    throw new Error(`Point (${x.toFixed(3)}, ${y.toFixed(3)}) mm is outside the ${bed[0].toFixed(1)} × ${bed[1].toFixed(1)} mm bed`);
  }
  return [x, bed[1] - y];
}

const mils = (p: [number, number]) => toMils(p, bed, cfg);

function goto(p: [number, number]): { program: DriverOp[] } {
  const ops = programOps(moveProgram(mils(p), cfg.travelSpeed));
  at = p;
  return { program: ops };
}

/** The job's moves as layers: consecutive moves on one layer, at its speed */
export function layersOf(job: DriverJob): { speed: number; steps: Step[]; last: [number, number] }[] {
  const m = job.moves;
  const out: { speed: number; steps: Step[]; last: [number, number] }[] = [];
  let layer: number | null = null;
  for (let i = 0; i < m.x.length; i++) {
    const li = m.layer[i] ?? 0;
    if (li !== layer || !out.length) {
      const l = job.layers.find((x) => x.index === li);
      const speed = (l?.speed ?? 1200) / 60;
      if (speed > MAX_SPEED_MM_S) throw new Error(`${speed.toFixed(0)} mm/s is faster than the Moshiboard allows (${MAX_SPEED_MM_S} mm/s)`);
      out.push({ speed, steps: [], last: [0, 0] });
      layer = li;
    }
    const p = toMachine(m.x[i], m.y[i]);
    const cur = out[out.length - 1];
    cur.steps.push({ cut: i > 0 && m.s[i] > 0, to: mils(p) });
    cur.last = p;
  }
  return out.filter((l) => l.steps.some((s) => s.cut));
}

defineDriver({
  encodeCommand(c) {
    switch (c.cmd) {
      case 'connect':
        connect(c.device);
        at = null;
        running = false;
        // Drop status replies a previous session left unread, then ask once
        return { steps: [{ send: '', replyBytes: 64, replyMs: 30 }, STATUS] };
      case 'status':
        return STATUS;
      case 'home':
        return goto([0, 0]);
      case 'move':
        return goto(toMachine(c.x, c.y));
      case 'jog': {
        const [x, y] = at ?? [0, 0];
        return goto([Math.min(bed[0], Math.max(0, x + c.dx)), Math.min(bed[1], Math.max(0, y - c.dy))]);
      }
      case 'frame': {
        if (c.path.length < 2) return null;
        const pts = c.path.map(([x, y]) => toMachine(x, y));
        at = pts[pts.length - 1];
        return { program: programOps(frameProgram(pts.map(mils), cfg.travelSpeed)) };
      }
      case 'jobEnd':
        running = false;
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
      if (c === null || c === 0) return { ok: false, message: 'No answer from the Moshiboard. On Windows it needs the WinUSB driver (Zadig) instead of the CH341 driver; on Linux a udev rule.' };
      if (LIHUIYU_CODES.includes(c)) return { ok: false, message: 'This looks like a Lihuiyu M2/M3 Nano (K40), not a Moshiboard: use the K40 driver.' };
      if (c === ERROR || c === RESET) return { ok: true, message: `Moshiboard connected, but it reports ${c === ERROR ? 'an error' : 'a reset'} (${c}).` };
      return { ok: true, message: 'Moshiboard connected. Set the power on the machine: the board has no software power control.' };
    }
    if (r.cmd !== 'status') return null;
    const c = code(r.rx);
    if (c === null || c === 0) return null;
    let state: 'Idle' | 'Run' | 'Alarm';
    if (c === OK) state = running ? 'Run' : 'Idle';
    else if (c === PROCESSING) state = 'Run';
    else if (c === ERROR || c === RESET) state = 'Alarm';
    else return { message: `Moshiboard status code ${c}` };
    const [x, y] = at ?? [0, 0];
    const out: { state: typeof state; pos: [number, number]; message?: string } = { state, pos: [x, bed[1] - y] };
    if (state === 'Alarm') out.message = c === ERROR ? 'The Moshiboard reports an error (237)' : 'The Moshiboard is resetting (239)';
    return out;
  },

  encodeJob(job) {
    connect(job.device);
    const layers = layersOf(job);
    if (!layers.length) throw new Error('The job is empty');
    // Saving: the layers' programs one after the other, as the board stores them (.mos)
    if (job.device.transport === 'file') return { data: hex(layers.flatMap((l) => layerProgram(l.steps, l.speed, cfg.travelSpeed))) };
    const program = layers.flatMap((l) => programOps(layerProgram(l.steps, l.speed, cfg.travelSpeed)));
    at = layers[layers.length - 1].last;
    running = true;
    return { program };
  },
});
