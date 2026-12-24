// BSL / SeaCAD galvo driver (experimental) for DBK2JP boards (USB 04b4:1004), used by some cheaper fiber, CO2 and
// UV galvo lasers. The protocol and the controller are ported from EtchRay (https://github.com/waltersenekal/EtchRay,
// GPL-3.0-or-later, by Walter Senekal), whose er-bsl crate is CtrlBSL by gamerpaddy (WTFPL); see bsl.ts. CtrlBSL ran on
// one board (CO2 and fiber); this port has not run on any.
//
// The board has no job memory to speak of: vectors are streamed and paced in time, the host keeping the board's
// queue about 150 ms ahead (er-galvo's CHUNK and LEAD_US). Each vector carries its duration in microseconds.
import { defineDriver, fromHex, type DriverDevice, type DriverJob, type DriverOp as Op1, type DriverOpDelay, type DriverStep } from '../../../sdk/ts/index';

type DriverOp = Op1 | DriverOpDelay;
import {
  CMD_CLEAR_CACHE, CMD_ENCRYPT_STATE, CMD_JUMP, CMD_LASER_GATE, CMD_MARK, CMD_RESET, CMD_RUN, CMD_STATUS, FREQ_RANGE, MOPA_SPI_MASK, UNLOCK_FRAMES,
  cmd, header, laserOffBlob, redLight, select, type Kind, type LaserState,
} from './bsl';

const CTRL = '06';
const REPLY = '88';
const DATA = '02';
/** Commands per write to 0x02 */
export const CHUNK = 256;
/** How far the board's queue is kept ahead of the host (µs) */
const LEAD_US = 150000;

interface Settings {
  source: Kind;
  lens: number;
  frequency: number;
  flipX: boolean;
  flipY: boolean;
  swapXY: boolean;
  jumpSpeed: number;
  lightSpeed: number;
  laserOffDelay: number;
  jumpDelayLong: number;
  jumpDelayShort: number;
  jumpDistanceLong: number;
  pulseWidth: number;
  frameLoops: number;
}

export function settingsOf(d: DriverDevice): Settings {
  const s = d.settings;
  const num = (k: string, def: number) => (typeof s[k] === 'number' && Number.isFinite(s[k]) ? (s[k] as number) : def);
  const bool = (k: string, def: boolean) => (typeof s[k] === 'boolean' ? (s[k] as boolean) : def);
  const source: Kind = s.source === 'co2' || s.source === 'uv' ? s.source : 'fiber';
  return {
    source,
    // The work area is the lens field
    lens: Math.max(1, d.bedW),
    frequency: num('frequency', source === 'uv' ? 30 : 20),
    flipX: bool('flipX', false),
    flipY: bool('flipY', true),
    swapXY: bool('swapXY', true),
    jumpSpeed: Math.max(1, num('jumpSpeed', 2000)),
    lightSpeed: Math.max(1, num('lightSpeed', 3000)),
    laserOffDelay: num('laserOffDelay', 100),
    jumpDelayLong: 200,
    jumpDelayShort: 8,
    jumpDistanceLong: 10,
    pulseWidth: source === 'fiber' ? Math.round(Math.min(65535, Math.max(0, num('pulseWidth', 0)))) : 0,
    frameLoops: Math.max(1, Math.round(num('frameLoops', 10))),
  };
}

type G = [number, number];

/** Field mm (top-left origin, y down) to galvo counts, 0x8000 the centre; null outside the field (er-galvo to_galvo) */
export function toGalvo(s: Settings, x: number, y: number): G | null {
  const half = s.lens / 2;
  let [cx, cy] = [x - half, y - half];
  if (s.flipX) cx = -cx;
  if (s.flipY) cy = -cy;
  if (s.swapXY) [cx, cy] = [cy, cx];
  const k = 65535 / Math.max(1, s.lens);
  const [gx, gy] = [0x8000 + cx * k, 0x8000 + cy * k];
  const inside = (v: number) => v >= -1 && v <= 65536;
  if (!inside(gx) || !inside(gy)) return null;
  const r = (v: number) => Math.min(65535, Math.max(0, Math.floor(v + 0.5)));
  return [r(gx), r(gy)];
}

const clampU16 = (v: number) => Math.min(65535, Math.max(0, Math.round(v)));

/** A session command on 0x06 and its reply on 0x88, as er-bsl's ask (the reply drained, not checked) */
const ask = (id: number): DriverOp[] => [{ send: cmd(id), ep: CTRL }, { delayMs: 40 }, { read: 12, ms: 1200, ep: REPLY }];
const askStep = (id: number, delayMs = 40): DriverStep => ({ send: cmd(id), ep: CTRL, replyBytes: 12, replyEp: REPLY, replyMs: 1200, delayMs });

/** er-bsl laser_off: silence every output, then clear the queue and reset */
export const laserOff = (st: LaserState): DriverOp[] => [{ send: laserOffBlob(st), ep: DATA }, { delayMs: 50 }, ...ask(CMD_CLEAR_CACHE), ...ask(CMD_RESET)];
/** er-bsl abort, after the stop sequence (the gate): clear, reset, run, reset */
const ABORT: DriverOp[] = [CMD_CLEAR_CACHE, CMD_RESET, CMD_RUN, CMD_RESET].flatMap(ask);
const ARM: DriverOp[] = [CMD_CLEAR_CACHE, CMD_RESET, CMD_RUN].flatMap(ask);

/** The status request (0x0101): byte 2 bit 5 set = ready, clear while the queue executes */
const STATUS = askStep(CMD_STATUS, 0);

/** The stop sequence: the laser gate closed; the rest of er-bsl's abort follows in jobEnd */
export const STOP_SEQUENCE = cmd(CMD_LASER_GATE);

class Controller {
  /** Last galvo position, when known */
  at: G | null = null;
  constructor(public s: Settings) {}

  private mmPerCount() {
    return Math.max(1, this.s.lens) / 65535;
  }

  distanceMm(a: G, b: G) {
    const k = this.mmPerCount();
    return Math.hypot((b[0] - a[0]) * k, (b[1] - a[1]) * k);
  }

  durationUs(a: G, b: G, mmS: number) {
    return Math.min(65535, Math.max(1, Math.round((this.distanceMm(a, b) / Math.max(1, mmS)) * 1e6)));
  }

  /** a → b in pieces of at most 65 535 µs at mmS */
  split(a: G, b: G, mmS: number): [G, G][] {
    const n = Math.max(1, Math.ceil((this.distanceMm(a, b) / Math.max(1, mmS)) * 1e6 / 65535));
    const out: [G, G][] = [];
    let from = a;
    for (let k = 1; k <= n; k++) {
      const to: G = k === n ? b : [Math.round(a[0] + ((b[0] - a[0]) * k) / n), Math.round(a[1] + ((b[1] - a[1]) * k) / n)];
      out.push([from, to]);
      from = to;
    }
    return out;
  }

  fullFieldUs() {
    return Math.min(65535, Math.max(1, Math.round((Math.max(1, this.s.lens) / Math.max(1, this.s.jumpSpeed)) * 1e6)));
  }

  jumpDelay(a: G, b: G) {
    return clampU16(this.distanceMm(a, b) > this.s.jumpDistanceLong ? this.s.jumpDelayLong : this.s.jumpDelayShort);
  }

  /** Zero power, for moves and the pointer */
  quiet(): LaserState {
    const st = select(this.s.source);
    st.powerPct = 0;
    if (st.laser.byte) st.powerByte = 0;
    st.mo = false;
    st.tickle = false;
    return st;
  }

  layerState(powerPct: number): LaserState {
    const st = select(this.s.source);
    const f = Math.max(1, this.s.frequency);
    if (f < FREQ_RANGE[0] || f > FREQ_RANGE[1]) throw new Error(`${f} kHz is outside the board's range ${FREQ_RANGE[0]} … ${FREQ_RANGE[1]} kHz`);
    st.freqKhz = f;
    const power = Math.min(100, Math.max(0, powerPct));
    st.powerPct = power;
    const fiber = this.s.source === 'fiber';
    if (fiber) {
      st.powerByte = Math.min(255, Math.max(0, Math.trunc((power * 255) / 100)));
      if (this.s.pulseWidth > 0) {
        st.mopaNs = this.s.pulseWidth;
        // Keep the MOPA SPI lines clear in the power byte
        st.powerByte &= ~MOPA_SPI_MASK & 0xff;
      }
    }
    st.mo = fiber;
    st.tickle = this.s.source === 'co2';
    return st;
  }

  /** Job::begin: arm, then the header and the opening jump (delay 500 µs) */
  begin(st: LaserState, start: G, us: number): DriverOp[] {
    return [...ARM, { send: header(st) + cmd(CMD_JUMP, us, start[0], start[1], 0, 500), ep: DATA }];
  }

  /** Writes in chunks of 256 commands, paced like er-galvo stream_commands: the queue kept ~150 ms ahead */
  stream(cmds: [string, number][], extraUs: number): DriverOp[] {
    if (!cmds.length && extraUs === 0) return [];
    const ops: DriverOp[] = [];
    let queued = extraUs;
    let waited = 0;
    const wait = (targetUs: number) => {
      const ms = Math.max(0, Math.floor(targetUs / 1000) - waited);
      waited += ms;
      // A delay op waits at most 60 s
      for (let left = ms; left > 0; left -= 60000) ops.push({ delayMs: Math.min(left, 60000) });
    };
    for (let i = 0; i < cmds.length; i += CHUNK) {
      const chunk = cmds.slice(i, i + CHUNK);
      ops.push({ send: chunk.map((c) => c[0]).join(''), ep: DATA });
      queued += chunk.reduce((t, c) => Math.min(0xffffffff, t + c[1]), 0);
      wait(Math.max(0, queued - Math.min(LEAD_US, queued * 0.25)));
    }
    wait(queued + 20000);
    return ops;
  }

  /** A layer: header and opening jump, then jumps between paths and marks along them */
  layer(paths: [G[], boolean][], speedMmS: number, powerPct: number): DriverOp[] {
    const st = this.layerState(powerPct);
    const first = paths[0][0][0];
    const startUs = this.at ? this.durationUs(this.at, first, this.s.jumpSpeed) : this.fullFieldUs();
    const ops = this.begin(st, first, startUs);
    this.at = first;
    const cmds: [string, number][] = [];
    for (const [pts, laser] of paths) {
      const p0 = pts[0];
      if (!this.at || this.at[0] !== p0[0] || this.at[1] !== p0[1]) {
        const from = this.at ?? p0;
        const us = this.durationUs(from, p0, this.s.jumpSpeed);
        const delay = this.jumpDelay(from, p0);
        cmds.push([cmd(CMD_JUMP, us, p0[0], p0[1], 0, delay), us + delay]);
        this.at = p0;
      }
      for (let i = 1; i < pts.length; i++) {
        const [a0, b0] = [pts[i - 1], pts[i]];
        // A vector lasts at most 65.535 ms: longer ones go in equal pieces (EtchRay sends them whole, faster than
        // asked)
        const pieces = this.split(a0, b0, laser ? speedMmS : this.s.jumpSpeed);
        pieces.forEach(([a, b], k) => {
          if (laser) {
            const us = this.durationUs(a, b, speedMmS);
            const delay = i === pts.length - 1 && k === pieces.length - 1 ? clampU16(this.s.laserOffDelay) : 0;
            cmds.push([cmd(CMD_MARK, us, b[0], b[1], 0, delay), us + delay]);
          } else {
            const us = this.durationUs(a, b, this.s.jumpSpeed);
            const delay = this.jumpDelay(a, b);
            cmds.push([cmd(CMD_JUMP, us, b[0], b[1], 0, delay), us + delay]);
          }
        });
        this.at = b0;
      }
    }
    return [...ops, ...this.stream(cmds, startUs)];
  }

  /** er-galvo goto: quiet header and one jump, wait for it, silence the board */
  goto(g: G): DriverOp[] {
    const us = this.at ? this.durationUs(this.at, g, this.s.jumpSpeed) : this.fullFieldUs();
    const st = this.quiet();
    const ops = [...this.begin(st, g, us), { delayMs: Math.ceil(us / 1000) + 5 }, ...laserOff(st)];
    this.at = g;
    return ops;
  }

  /** er-galvo light: the red pointer along the outline, `loops` times */
  light(pts: G[], loops: number): DriverOp[] {
    const st = this.quiet();
    const ops: DriverOp[] = [...ARM, { send: redLight(st, true), ep: DATA }];
    const cmds: [string, number][] = [];
    for (let k = 0; k < loops; k++) {
      for (const p of pts) {
        if (this.at && this.at[0] === p[0] && this.at[1] === p[1]) continue;
        const from = this.at ?? p;
        const us = this.at ? this.durationUs(from, p, this.s.lightSpeed) : this.fullFieldUs();
        const delay = this.jumpDelay(from, p);
        cmds.push([cmd(CMD_JUMP, us, p[0], p[1], 0, delay), us + delay]);
        this.at = p;
      }
    }
    return [...ops, ...this.stream(cmds, 0)];
  }
}

let ctl = new Controller(settingsOf({ name: '', bedW: 110, bedH: 110, baud: 0, transport: 'usb', settings: {} } as DriverDevice));
let bedH = 110;
/** Head position in app mm, for jog */
let pos: [number, number] | null = null;

function connect(d: DriverDevice) {
  const at = ctl.at;
  ctl = new Controller(settingsOf(d));
  ctl.at = at;
  bedH = d.bedH;
}

/** App mm (front left = 0,0) to galvo counts */
function galvo(x: number, y: number): G {
  const g = toGalvo(ctl.s, x, bedH - y);
  if (!g) throw new Error('The point is outside the lens field');
  return g;
}

/**
 * The job's moves as er-galvo layers of paths: a cut path starts where the move before it ended; two or more travels
 * in a row are a laser-off path (jumps), a single travel only the jump to the next cut path.
 */
export function layersOf(job: DriverJob, s: Settings, h: number): { speed: number; power: number; paths: [G[], boolean][] }[] {
  const m = job.moves;
  const out: { speed: number; power: number; paths: [G[], boolean][] }[] = [];
  let layer: number | null = null;
  let run: G[] = [];
  let laser = false;
  let last: G | null = null;
  const close = () => {
    if (out.length && run.length >= 2) out[out.length - 1].paths.push([run, laser]);
    run = [];
  };
  for (let i = 0; i < m.x.length; i++) {
    // Points outside the field are left out, as EtchRay does
    const g = toGalvo(s, m.x[i], h - m.y[i]);
    if (!g) continue;
    const li = m.layer[i] ?? 0;
    const cut = i > 0 && m.s[i] > 0;
    // A travel to where the beam already is adds nothing
    if (!cut && last && last[0] === g[0] && last[1] === g[1] && li === layer) continue;
    if (li !== layer || !out.length) {
      close();
      const l = job.layers.find((x) => x.index === li);
      out.push({ speed: (l?.speed ?? 1200) / 60, power: (l?.power ?? 0) * 100, paths: [] });
      layer = li;
    }
    if (cut !== laser || !run.length) {
      close();
      laser = cut;
      if (cut && last) run.push(last);
    }
    run.push(g);
    last = g;
  }
  close();
  return out.filter((l) => l.paths.some(([, on]) => on));
}

defineDriver({
  encodeCommand(c) {
    switch (c.cmd) {
      case 'connect': {
        connect(c.device);
        const st = ctl.quiet();
        // A quiet board (er-bsl laser_off), reset, then the unlock replay and the encryption state twice (er-bsl
        // ensure_unlocked; EtchRay replays only while the board reports locked, the latch is sticky and a repeat
        // costs nothing)
        return {
          steps: [
            { send: laserOffBlob(st), ep: DATA, delayMs: 50 },
            askStep(CMD_CLEAR_CACHE), askStep(CMD_RESET),
            askStep(CMD_RESET), askStep(CMD_CLEAR_CACHE), askStep(CMD_RESET),
            askStep(CMD_ENCRYPT_STATE),
            ...UNLOCK_FRAMES.map(([gap, f]): DriverStep => ({ send: f, ep: CTRL, replyBytes: 12, replyEp: REPLY, replyMs: 800, delayMs: Math.round(gap * 1000) })),
            askStep(CMD_ENCRYPT_STATE, 60), askStep(CMD_ENCRYPT_STATE),
          ],
        };
      }
      case 'status':
        return STATUS;
      case 'home':
        pos = [ctl.s.lens / 2, bedH / 2];
        return { program: ctl.goto(galvo(pos[0], pos[1])) };
      case 'move':
        pos = [c.x, c.y];
        return { program: ctl.goto(galvo(c.x, c.y)) };
      case 'jog': {
        const [x, y] = pos ?? [ctl.s.lens / 2, bedH / 2];
        pos = [x + c.dx, y + c.dy];
        return { program: ctl.goto(galvo(pos[0], pos[1])) };
      }
      case 'frame': {
        const pts = c.path.map(([x, y]) => toGalvo(ctl.s, x, bedH - y)).filter((g): g is G => !!g);
        if (pts.length < 2) throw new Error('The outline is outside the lens field');
        return { program: ctl.light(pts, ctl.s.frameLoops) };
      }
      case 'jobEnd': {
        const st = ctl.quiet();
        if (c.ok) return { program: laserOff(st) };
        // After Stop or an error: the rest of er-bsl's abort, then silence; the beam's position is unknown
        ctl.at = null;
        return { program: [...ABORT, ...laserOff(st)] };
      }
    }
    return null;
  },

  decode(r) {
    /** The reply to `id`, the last one that echoes it */
    const reply = (rxs: string[], id: number) => {
      const want = id.toString(16).padStart(4, '0');
      for (let i = rxs.length - 1; i >= 0; i--) if (rxs[i].startsWith(want)) return fromHex(rxs[i]);
      return null;
    };
    if (r.cmd === 'connect') {
      if (!r.rxs.some((x) => x.length)) return { ok: false, message: 'No answer from the BSL board. On Windows it needs the WinUSB driver (Zadig) instead of the CYUSB3 driver; on Linux a udev rule.' };
      const enc = reply(r.rxs, CMD_ENCRYPT_STATE);
      if (!enc || enc.length < 8 || enc[7] !== 2) return { ok: false, message: 'The BSL board did not unlock (its encryption LED stays red): reconnect it and try again.' };
      return { ok: true, message: 'BSL board connected and unlocked.' };
    }
    if (r.cmd !== 'status') return null;
    const st = reply([r.rx], CMD_STATUS);
    // A late reply to another command: wait for the next one
    if (!st || st.length < 3) return null;
    const out: { state: 'Idle' | 'Run'; pos?: [number, number] } = { state: st[2] & 0x20 ? 'Idle' : 'Run' };
    if (pos) out.pos = pos;
    return out;
  },

  encodeJob(job) {
    connect(job.device);
    const layers = layersOf(job, ctl.s, bedH);
    if (!layers.length) throw new Error('The job is empty (or outside the lens field)');
    if (job.device.transport === 'file') {
      // Saving: what goes to endpoint 0x02 (headers and vectors, 12-byte commands), for inspection; the board has no
      // job file
      const c = new Controller(ctl.s);
      const ops = layers.flatMap((l) => c.layer(l.paths, l.speed, l.power));
      return { data: ops.flatMap((o) => ('send' in o && o.ep === DATA ? [o.send] : [])).join('') };
    }
    const program = layers.flatMap((l) => ctl.layer(l.paths, l.speed, l.power));
    return { program };
  },
});
