// NewlyDraw driver (experimental) for CO2 lasers with a Newly board (USB 0471:0999). The command streams are ported
// from EtchRay's er-newly crate (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later, by Walter Senekal),
// adapted there from MeerK40t (MIT); see newly.ts. Neither this port nor EtchRay's Newly code is known to have run
// on a board.
//
// Every USB write goes out as the board wants it: its length (2 bytes, big-endian) on interrupt endpoint 0x01, a
// confirmation byte 1 on 0x81, then the data on bulk 0x02 (the host does this, see transport.usb.announce in the
// manifest). The board reports neither position nor status: the driver counts the position from home and the app
// takes a job as done after the driver's time estimate.
import { defineDriver, hex, type DriverDevice, type DriverJob, type DriverOp } from '../../../sdk/ts/index';
import { DEFAULTS, MAX_PACKET, MIL_PER_MM, buildFrame, buildJob, buildRapidMove, checkPoint, realtime, type Layer, type Settings } from './newly';

const ascii = (s: string) => hex(Array.from(s, (c) => c.charCodeAt(0)));
/** Stop: the realtime stop; the app writes it without a plugin call */
export const STOP_SEQUENCE = ascii(realtime('ZQ'));

const num = (v: unknown, def: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def);

export function settingsOf(d: DriverDevice): Settings {
  const s = d.settings;
  return {
    maxPower: num(s.maxPower, DEFAULTS.maxPower, 1, 100),
    pwm: s.pwm === true,
    pwmFrequency: Math.round(num(s.pwmFrequency, DEFAULTS.pwmFrequency, 1, 255)),
    cutDc: Math.round(num(s.cutDc, DEFAULTS.cutDc, 0, 255)),
    moveDc: Math.round(num(s.moveDc, DEFAULTS.moveDc, 0, 255)),
    movingSpeed: num(s.movingSpeed, DEFAULTS.movingSpeed, 1, 1000),
    flipX: s.flipX === true,
    flipY: s.flipY === true,
    swapXY: s.swapXY === true,
  };
}

/** Text in packets of at most 4 KB, each its own write */
export const packets = (text: string): DriverOp[] => {
  const ops: DriverOp[] = [];
  for (let i = 0; i < text.length; i += MAX_PACKET) ops.push({ send: ascii(text.slice(i, i + MAX_PACKET)) });
  return ops;
};

let cfg: Settings = { ...DEFAULTS };
let bed: [number, number] = [300, 200];
/** Head position in board mils from home; null when unknown (after a stopped job) */
let pos: [number, number] | null = [0, 0];

function connect(d: DriverDevice) {
  cfg = settingsOf(d);
  bed = [Math.max(1, d.bedW), Math.max(1, d.bedH)];
}

const needHome = () => new Error('Home the Newly board first: after a stop it does not know where the head is');

/** App mm (front left = 0,0) to machine mm (top-left home, y down) */
const toMachine = (x: number, y: number): [number, number] => [x, bed[1] - y];

/** Board mils back to machine mm */
function milsToMachine([mx, my]: [number, number]): [number, number] {
  let [x, y] = [mx / MIL_PER_MM, my / MIL_PER_MM];
  if (cfg.swapXY) [x, y] = [y, x];
  if (cfg.flipY) y = bed[1] - y;
  if (cfg.flipX) x = bed[0] - x;
  return [x, y];
}

function send(r: { text: string; end: [number, number] }) {
  pos = r.end;
  return { program: packets(r.text) };
}

/** The job's moves as er-newly layers: a path is a travel and the cuts after it, power per path from its first cut */
export function layersOf(job: DriverJob): Layer[] {
  const m = job.moves;
  const layers: Layer[] = [];
  let layer: number | null = null;
  let path: { points: [number, number][]; power: number } | null = null;
  for (let i = 0; i < m.x.length; i++) {
    const li = m.layer[i] ?? 0;
    const p = toMachine(m.x[i], m.y[i]);
    const cut = i > 0 && m.s[i] > 0;
    if (li !== layer || !layers.length) {
      const l = job.layers.find((x) => x.index === li);
      layers.push({ speedMmS: (l?.speed ?? 1200) / 60, paths: [] });
      layer = li;
      if (cut && path) path = { points: [path.points[path.points.length - 1]], power: m.s[i] * 100 };
      else path = null;
      if (path) layers[layers.length - 1].paths.push(path);
    }
    const cur = layers[layers.length - 1];
    if (!cut) {
      path = { points: [p], power: 0 };
      cur.paths.push(path);
      continue;
    }
    if (!path) {
      path = { points: [p], power: m.s[i] * 100 };
      cur.paths.push(path);
      continue;
    }
    // A new power starts a new path, from where the last one ended
    if (path.points.length > 1 && path.power !== m.s[i] * 100) {
      path = { points: [path.points[path.points.length - 1]], power: m.s[i] * 100 };
      cur.paths.push(path);
    }
    if (path.points.length === 1) path.power = m.s[i] * 100;
    path.points.push(p);
  }
  for (const l of layers) l.paths = l.paths.filter((p) => p.points.length > 1);
  return layers.filter((l) => l.paths.length);
}

/** How long the board takes: cuts at the layer's speed, travels at the travel speed, from where the head is */
function estimateMs(layers: Layer[], start: [number, number]): number {
  let t = 0;
  let at = start;
  const go = (p: [number, number], mmS: number) => {
    t += Math.hypot(p[0] - at[0], p[1] - at[1]) / Math.max(0.1, mmS);
    at = p;
  };
  for (const l of layers) {
    for (const p of l.paths) {
      go(p.points[0], cfg.movingSpeed);
      for (const q of p.points.slice(1)) go(q, l.speedMmS);
    }
  }
  // The bounding box traced first, and some slack for acceleration
  return Math.round(t * 1000 * 1.15) + 3000;
}

defineDriver({
  encodeCommand(c) {
    switch (c.cmd) {
      case 'connect':
        connect(c.device);
        // A Newly board homes when switched on; there is nothing to ask it
        pos = [0, 0];
        return null;
      case 'home':
        pos = [0, 0];
        return { send: ascii(realtime('RS')) };
      case 'move': {
        if (!pos) throw needHome();
        return send(buildRapidMove(cfg, bed, pos, toMachine(c.x, c.y)));
      }
      case 'jog': {
        if (!pos) throw needHome();
        const [x, y] = milsToMachine(pos);
        const to: [number, number] = [Math.min(bed[0], Math.max(0, x + c.dx)), Math.min(bed[1], Math.max(0, y - c.dy))];
        return send(buildRapidMove(cfg, bed, pos, to));
      }
      case 'frame': {
        if (!pos) throw needHome();
        if (c.path.length < 2) return null;
        const pts = c.path.map(([x, y]) => toMachine(x, y));
        pts.forEach((p) => checkPoint(bed, p));
        const min: [number, number] = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1]))];
        const max: [number, number] = [Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
        return send(buildFrame(cfg, bed, pos, min, max));
      }
      case 'pause':
        return { send: ascii(realtime('ZT')) };
      case 'resume':
        return { send: ascii(realtime('ZG')) };
      case 'jobEnd':
        if (!c.ok) pos = null;
        return null;
    }
    return null;
  },

  decode(r) {
    if (r.cmd === 'connect') return { ok: true, message: 'Newly board: nothing to ask it, the driver counts the position from home.' };
    return null;
  },

  encodeJob(job) {
    connect(job.device);
    const layers = layersOf(job);
    // Saving: the command stream from home
    if (job.device.transport === 'file') return { data: ascii(buildJob(cfg, bed, layers, [0, 0]).text) };
    if (!pos) throw needHome();
    const start = milsToMachine(pos);
    const r = buildJob(cfg, bed, layers, pos);
    const estimatedMs = estimateMs(layers, start);
    return { ...send(r), estimatedMs };
  },
});
