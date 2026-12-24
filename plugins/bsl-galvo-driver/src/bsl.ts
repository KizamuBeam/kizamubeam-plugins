// BSL / SeaCAD DBK2JP galvo boards (Cypress FX2LP, USB 04b4:1004): commands, laser header, unlock replay.
// Ported from EtchRay (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later, by Walter Senekal): its er-bsl crate
// is CtrlBSL (https://github.com/gamerpaddy/CtrlBSL, WTFPL, by gamerpaddy, commit 2023b72), its er-galvo/src/bsl.rs
// the controller this driver follows. Names follow er-bsl.
//
// Every command is 12 bytes, big-endian: an id, then five parameters. Session commands go to endpoint 0x06 and are
// answered on 0x88 (one reply each, echoing the id); everything that configures a job goes inline to 0x02 ahead of
// the vectors: the board acknowledges parameters sent to 0x06 and then ignores them.

export const CMD_STATUS = 0x0101;
export const CMD_ENCRYPT_STATE = 0x0102;
export const CMD_RUN = 0x0104;
export const CMD_RESET = 0x0105;
export const CMD_CLEAR_CACHE = 0x0106;
export const CMD_LASER_TYPE = 0x0211;
export const CMD_POWER = 0x0210;
export const CMD_TICK = 0x0217;
export const CMD_LASER_GATE = 0x0208;
export const CMD_JUMP = 0x0241;
export const CMD_MARK = 0x0243;
/** 0x0211 parameter 1 bit 8: the MO / PA enable */
const MO_ENABLE = 0x0100;
/** 0x0206 with parameter 0 = 0xA501: a MOPA pulse width in ns */
const MOPA_SPI_HDR = 0xa501;
/** The MOPA SPI lines are also bits 1 and 2 of the parallel power word */
export const MOPA_SPI_MASK = 0x06;
/** Timebase of every period and width */
const FPGA_CLK_KHZ = 48000;

const hex2 = (v: number) => (v & 0xffff).toString(16).padStart(4, '0');
/** A 12-byte command as hex */
export const cmd = (id: number, p0 = 0, p1 = 0, p2 = 0, p3 = 0, p4 = 0) => [id, p0, p1, p2, p3, p4].map(hex2).join('');

const round = (v: number) => (v < 0 ? -Math.round(-v) : Math.round(v));

function packPower(freqKhz: number, powerByte: number, widthUs: number, wait: number): string {
  const period = round(FPGA_CLK_KHZ / freqKhz);
  const width = round(widthUs * 48) & 0xffff;
  const fbyte = round(freqKhz * 0.5) & 0xff;
  const p1 = ((period >> 8) & 0xff) | (fbyte << 8);
  const p2 = ((width >> 8) & 0xff) | ((period & 0xff) << 8);
  const p3 = (powerByte & 0xff) | ((width & 0xff) << 8);
  return cmd(CMD_POWER, 0, p1, p2, p3, wait);
}

/** 0x0210, power as a percentage (PWM duty on the marking line) */
export function setPower0210(freqKhz: number, pct: number, wait = 0): string {
  const dutyUs = (pct / 100) * (1000 / freqKhz);
  const pbyte = Math.trunc(Math.trunc(pct * 255) / 100) & 0xff;
  return packPower(freqKhz, pbyte, dutyUs, wait);
}

/** 0x0210 with an 8-bit parallel power word (fiber); duty on the marking line from dutyPct */
export const setPowerRaw = (freqKhz: number, byte: number, wait: number, dutyPct: number) => packPower(freqKhz, byte, (dutyPct / 100) * (1000 / freqKhz), wait);

export type Kind = 'co2' | 'fiber' | 'uv';

export interface Laser {
  code: number;
  /** Power as a parallel byte (fiber) instead of PWM duty */
  byte: boolean;
  freqKhz: number;
  tickle: boolean;
}

/** er-bsl laser.rs: type code (high byte of 0x0211 parameter 0), power, default frequency, tickle */
export const LASERS: Record<Kind, Laser> = {
  co2: { code: 0x22, byte: false, freqKhz: 20, tickle: true },
  fiber: { code: 0x11, byte: true, freqKhz: 20, tickle: false },
  uv: { code: 0x33, byte: false, freqKhz: 30, tickle: false },
};
const TICK_KHZ = 5;
const TICK_US = 1;
export const FREQ_RANGE: [number, number] = [1, 40];

/** What a job's header sets (er-bsl Job: select, then configure) */
export interface LaserState {
  laser: Laser;
  freqKhz: number;
  powerPct: number;
  powerByte: number;
  mopaNs: number | null;
  mo: boolean;
  tickle: boolean;
}

/** Job::select: the laser's defaults */
export const select = (kind: Kind): LaserState => {
  const l = LASERS[kind];
  return { laser: l, freqKhz: l.freqKhz, powerPct: 50, powerByte: 0x80, mopaNs: null, mo: false, tickle: l.tickle };
};

const tick = (st: LaserState) => cmd(CMD_TICK, st.tickle ? 0x0100 : 0, round(FPGA_CLK_KHZ / TICK_KHZ), round(TICK_US * 48), 0, 0);

/** The parameter header that goes ahead of a job's vectors on 0x02 */
export function header(st: LaserState): string {
  const pwr = st.laser.byte ? setPowerRaw(st.freqKhz, st.powerByte, 0, st.powerPct) : setPower0210(st.freqKhz, st.powerPct, 0);
  let h = cmd(CMD_LASER_TYPE, st.laser.code << 8, st.mo ? MO_ENABLE : 0) + pwr;
  if (st.mopaNs !== null) h += cmd(0x0206, MOPA_SPI_HDR, st.mopaNs & 0xffff);
  return h + tick(st) + cmd(CMD_LASER_GATE);
}

/** The red pointer on (0x0211 low byte 0x22) with the job's power and tickle */
export const redLight = (st: LaserState, on: boolean) =>
  cmd(CMD_LASER_TYPE, (st.laser.code << 8) | (on ? 0x22 : 0)) + setPower0210(st.freqKhz, st.powerPct, 0) + tick(st) + cmd(CMD_LASER_GATE);

/** Every laser output off: marking PWM, tickle, gate (er-bsl laser_off's 0x02 write) */
export const laserOffBlob = (st: LaserState) => cmd(CMD_LASER_TYPE, st.laser.code << 8) + cmd(CMD_POWER) + cmd(CMD_TICK) + cmd(CMD_LASER_GATE);

/**
 * The unlock (encryption LED red to green): the ATSHA204A authentication chip on the board answers a captured
 * challenge again. CtrlBSL's minimal set, frames 10, 11 and 12 of its capture: the SHA-256 digest (0x0C5D), the
 * MAC command (0x0C5C), the transmit token; each on 0x06, answered on 0x88, then the gap in seconds (the chip needs
 * 40 … 120 ms per command and answers from stale registers when rushed).
 */
export const UNLOCK_FRAMES: [number, string][] = [
  [0.102, '0c5d000009d6956a72d6622e779074242405fc5cbfee96b17460b9af8cc7323408a05959'],
  [0.06, '0c5c77270800000036215a9f208a3a8c1ca354d8e78898392cc22f256e35c7bc79c23842fbb3d9cd29e2'],
  [0.081, '0c5c8888'],
];
