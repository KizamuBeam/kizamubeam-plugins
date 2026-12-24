// LaserPecker 2 driver (experimental). The protocol is ported from EtchRay's er-lp2 crate
// (https://github.com/waltersenekal/EtchRay, GPL-3.0-or-later, by Walter Senekal), which worked it out from USB
// captures of the LP2's own app and tested it on the machine. This port has not been run on an LP2 yet.
//
// The LP2 has a CH340 USB serial chip at 460800 baud. Commands and replies are frames `AA BB len payload sum`:
// len counts the payload plus the two checksum bytes, sum is the 16-bit sum of the payload, big-endian.
// A job is uploaded as a file (64-byte header, then G-code text) and started with its power and speed; the LP2
// takes one file at a time, so a job of several layers is one file per layer, each uploaded once the previous one
// has finished. Coordinates are mm from the top-left corner of the 100 × 100 mm field.
import { defineDriver, fromHex, hex, type DriverDevice, type DriverJob, type DriverOp, type DriverOpDelay } from '../../../sdk/ts/index';

type Op = DriverOp | DriverOpDelay;

/** The LP2 app paces an upload: 2048-byte writes, about 100 ms apart */
const CHUNK = 2048;
const CHUNK_MS = 100;
/** Nominal top speed (mm/s) that the speed percentage refers to (EtchRay's assumption) */
const MAX_SPEED = 600;
/** Object diameter (mm) sent with previews and jobs; the LP2 app always sends this default */
const OBJECT_DIAMETER = 20;
/** Header units per mm in G-code files, and the header's dpi for them */
const PER_MM = 10;
const HEADER_LEN = 64;
const NAME_AT = 34;
/** A status request reads this much, so bytes left over from an earlier reply are swept up with it */
const STATUS_READ = { replyBytes: 128, replyMs: 250 };

const sum16 = (p: number[]) => p.reduce((s, b) => (s + b) & 0xffff, 0);
export const frame = (p: number[]) => [0xaa, 0xbb, p.length + 2, ...p, sum16(p) >> 8, sum16(p) & 0xff];
const u16 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
const query = (what: number) => frame([0x00, what, 0, 0, 0, 0]);
const idle = () => frame([0xff, 0x00, 0, 0, 0, 0]);
const diameter = (mm: number) => u16(Math.min(0xffff, Math.floor(Math.max(0, mm) * 100)));

/** Pause (4), resume (2) or end (3) the running job */
const jobState = (state: number) => {
  const p = [0x01, state, 0x00, 101];
  while (p.length < 22) p.push(0);
  p.push(0x01);
  return frame(p);
};

/** Starts the uploaded job: power and speed in percent, the job's id, its top-left corner in whole mm, passes */
export function start(job: number, power: number, speed: number, at: [number, number], passes: number) {
  return frame([
    0x01, 0x01, power, speed, ...u32(job), ...u16(at[0]), ...u16(at[1]),
    0x00, Math.min(255, Math.max(1, passes)), 0x00, ...diameter(OBJECT_DIAMETER),
    // Precision 1, fan 0, laser frequency 60 kHz, speed in mm/s 0 (the percentage counts), file on the SD card
    0x01, 0x00, 0x3c, 0x00, 0x00, 0x01,
  ]);
}

/** Frame payloads in the bytes read; stray bytes and frames with a bad checksum are skipped */
export function frames(bytes: Uint8Array): number[][] {
  const out: number[][] = [];
  let i = 0;
  while (i + 3 <= bytes.length) {
    if (bytes[i] !== 0xaa || bytes[i + 1] !== 0xbb) {
      i++;
      continue;
    }
    const len = bytes[i + 2];
    if (len < 2 || i + 3 + len > bytes.length) {
      i += 2;
      continue;
    }
    const p = Array.from(bytes.subarray(i + 3, i + 1 + len));
    if (((bytes[i + 1 + len] << 8) | bytes[i + 2 + len]) === sum16(p)) {
      out.push(p);
      i += 3 + len;
    } else i += 2;
  }
  return out;
}

const unitsDown = (mm: number) => {
  const v = Math.floor(mm * PER_MM + 1e-6);
  if (v < 0 || v > 0xffff) throw new Error('The job is outside the LaserPecker field');
  return v;
};
const unitsUp = (mm: number) => {
  const v = Math.max(1, Math.ceil(mm * PER_MM - 1e-6));
  if (v > 0xffff) throw new Error('The job is too large');
  return v;
};
const fmt = (v: number) => v.toFixed(3);

/** One file: a layer's burning paths in field mm (top-left origin), each with S 1 … 255 */
interface Part {
  layer: number;
  paths: { pts: [number, number][]; s: number }[];
}

/** FNV-1a, for a job id that is the same for the same job (the LP2 only needs one per file) */
function jobId(text: string, i: number) {
  let h = 0x811c9dc5;
  for (let k = 0; k < text.length; k++) h = Math.imul(h ^ text.charCodeAt(k), 0x01000193) >>> 0;
  return (Math.imul(h ^ i, 0x01000193) | 1) >>> 0;
}

/** A G-code file as the LP2 app writes it: header, then the paths at full on/off */
export function gcodeFile(part: Part, name: string, index: number) {
  let g = 'G90\nG21\nM8F11760M5S0\nG1S255\nF12000\nM05S0\n';
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { pts, s } of part.paths) {
    g += `G0 X${fmt(pts[0][0])} Y${fmt(pts[0][1])}\nM03S${s}\n`;
    for (const [x, y] of pts.slice(1)) g += `G1 X${fmt(x)} Y${fmt(y)}\n`;
    g += 'M05S0\n';
    for (const [x, y] of pts) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
  }
  g += 'M05\n';
  if (x0 < -1e-6 || y0 < -1e-6) throw new Error('The job is outside the LaserPecker field');
  [x0, y0] = [Math.max(0, x0), Math.max(0, y0)];
  const job = jobId(g, index);
  // The header counts the G-code: one more than its lines
  const count = g.split('\n').length;
  const head = [0x20, ...u16(unitsUp(x1 - x0)), ...u16(unitsUp(y1 - y0)), ...u32(job), ...u32(count), ...u16(unitsDown(x0)), ...u16(unitsDown(y0)), ...u16(254)];
  while (head.length < HEADER_LEN) head.push(0);
  const nm = Array.from(name, (c) => c.charCodeAt(0)).filter((c) => c >= 0x20 && c < 0x7f).slice(0, HEADER_LEN - NAME_AT - 1);
  nm.forEach((c, k) => (head[NAME_AT + k] = c));
  const body = Array.from(g, (c) => c.charCodeAt(0));
  return { bytes: [...head, ...body], job, at: [Math.floor(x0 + 1e-9), Math.floor(y0 + 1e-9)] as [number, number] };
}

/** The job's moves as one part per run of consecutive moves on the same layer that burns anything */
export function parts(job: DriverJob): Part[] {
  const m = job.moves;
  const bedH = job.device.bedH;
  const layers = new Map(job.layers.map((l) => [l.index, l]));
  const out: Part[] = [];
  let cur: Part | null = null;
  let path: { pts: [number, number][]; s: number } | null = null;
  let prev: [number, number] = [m.x[0] ?? 0, bedH - (m.y[0] ?? 0)];
  for (let i = 0; i < m.x.length; i++) {
    const p: [number, number] = [m.x[i], bedH - m.y[i]];
    const li = m.layer[i] ?? 0;
    if (m.s[i] > 0 && i > 0) {
      if (!cur || cur.layer !== li) {
        cur = { layer: li, paths: [] };
        out.push(cur);
        path = null;
      }
      const lp = layers.get(li)?.power || 1;
      const s = Math.min(255, Math.max(1, Math.round((m.s[i] / lp) * 255)));
      if (!path || path.s !== s) {
        path = { pts: [prev], s };
        cur.paths.push(path);
      }
      path.pts.push(p);
    } else path = null;
    prev = p;
  }
  return out;
}

const pct = (v: number) => Math.min(100, Math.max(1, Math.round(v)));

/** The upload of one file and its start, as EtchRay does it after the LP2 app */
function uploadAndStart(file: ReturnType<typeof gcodeFile>, power: number, speed: number): Op[] {
  const body = file.bytes.slice(HEADER_LEN);
  const ops: Op[] = [
    { send: hex(query(0x00)) },
    { read: 128, ms: 300 },
    // The LP2 app asks for this 128-byte block before every upload
    { send: hex(query(0x01)) },
    { read: 133, ms: 2000 },
    { send: hex(idle()) },
    { expect: 'ff00', ms: 2000, error: 'The LaserPecker did not answer' },
    { send: hex(frame([0x05, 0x01, ...u32(file.bytes.length), 0x00])) },
    { expect: '050101', reject: ['050100'], ms: 2000, error: 'The LaserPecker refused the file' },
    { send: hex(file.bytes.slice(0, HEADER_LEN)) },
  ];
  for (let i = 0; i < body.length; i += CHUNK) {
    if (i > 0) ops.push({ delayMs: CHUNK_MS });
    ops.push({ send: hex(body.slice(i, i + CHUNK)) });
  }
  ops.push(
    // The machine stores the file before confirming it (about 3 s in EtchRay's captures)
    { expect: '050201', reject: ['050200'], ms: 60000, error: 'The LaserPecker did not store the file' },
    // Followed by FF 01 and the size
    { read: 16, ms: 500 },
    { send: hex(idle()) },
    { expect: 'ff00', ms: 2000, error: 'The LaserPecker did not answer' },
    { send: hex(start(file.job, power, speed, file.at, 1)) },
    { expect: '0101', ms: 2000, error: 'The LaserPecker did not start the job' },
  );
  return ops;
}

let paused = false;
let previewPower = 1;
let previewSeconds = 10;

function settings(d: DriverDevice) {
  previewPower = Math.min(255, Math.max(1, Math.round(Number(d.settings.previewPower) || 1)));
  previewSeconds = Math.min(60, Math.max(0, Math.round(Number(d.settings.previewSeconds) || 0)));
}

/** The status reply among the frames read: payload 28 … 63 bytes starting with 00 */
function status(rx: string) {
  return frames(fromHex(rx)).find((p) => p[0] === 0x00 && p.length >= 28 && p.length < 64) ?? null;
}

defineDriver({
  encodeCommand(c) {
    switch (c.cmd) {
      case 'connect':
        settings(c.device);
        paused = false;
        // As the LP2 app introduces itself: version, hello, serial number, settings, status
        return { steps: [0x03, 0x08, 0x05, 0x02, 0x00].map((q) => ({ send: hex(query(q)), replyBytes: 128, replyMs: 400 })) };
      case 'status':
        return { send: hex(query(0x00)), ...STATUS_READ };
      case 'pause':
        paused = true;
        return { send: hex(jobState(4)) };
      case 'resume':
        paused = false;
        return { send: hex(jobState(2)) };
      case 'frame': {
        settings(c.device);
        const xs = c.path.map((p) => p[0]);
        const ys = c.path.map((p) => c.device.bedH - p[1]);
        const [x0, y0] = [Math.max(0, Math.min(...xs)), Math.max(0, Math.min(...ys))];
        const [x1, y1] = [Math.max(...xs), Math.max(...ys)];
        const size = (d: number) => Math.max(1, unitsDown(d));
        // Kind 2: a rectangle on a flat surface, traced by the preview light until idle is sent
        const preview = frame([0x02, 0x02, ...u16(size(x1 - x0)), ...u16(size(y1 - y0)), ...u16(unitsDown(x0)), ...u16(unitsDown(y0)), 0x00, 0x04, previewPower, ...diameter(OBJECT_DIAMETER)]);
        const ops: Op[] = [{ send: hex(preview) }, { read: 16, ms: 500 }];
        if (previewSeconds > 0) ops.push({ delayMs: previewSeconds * 1000 }, { send: hex(idle()) }, { expect: 'ff00', ms: 2000 });
        return { program: ops };
      }
      case 'jobEnd':
        paused = false;
        return null;
    }
    return null;
  },

  decode(r) {
    const all = frames(fromHex(r.rx));
    if (r.cmd === 'connect') {
      if (!all.length) return { ok: false, message: 'No answer from the LaserPecker 2: check the port, and that the LaserPecker app is not connected.' };
      return { ok: true, message: 'LaserPecker 2' };
    }
    if (r.cmd !== 'status') return null;
    const p = status(r.rx);
    if (!p) return null;
    if (p[6] === 3) return { state: 'Alarm', message: 'The LaserPecker laser is too hot (temperature alarm). Let it cool down.' };
    if (p[1] === 0x05) return { state: 'Alarm', message: 'The LaserPecker reported that the job failed.' };
    // 06 idle, 02 preview (the light frame stays on until the next command or Stop), 01 engraving
    if (p[1] === 0x06 || p[1] === 0x02) return { state: 'Idle' };
    return { state: paused ? 'Hold' : 'Run' };
  },

  encodeJob(job) {
    settings(job.device);
    const list = parts(job);
    if (!list.length) throw new Error('Nothing to engrave');
    const files = list.map((part, i) => ({ part, file: gcodeFile(part, job.name || 'KizamuBeam', i) }));
    if (job.device.transport === 'file') {
      if (files.length > 1) throw new Error('A LaserPecker 2 file holds one layer: put the design on one layer to save it');
      return { data: hex(files[0].file.bytes) };
    }
    const ops: Op[] = [];
    files.forEach(({ part, file }, i) => {
      const l = job.layers.find((x) => x.index === part.layer);
      const power = pct((l?.power ?? 1) * 100);
      const speed = pct(((l?.speed ?? 1200) / 60 / MAX_SPEED) * 100);
      ops.push(...uploadAndStart(file, power, speed));
      if (i < files.length - 1) {
        // Wait until this file runs, then until it is done, before the next one is uploaded
        const ask = { send: hex(query(0x00)), ...STATUS_READ };
        ops.push(
          { poll: ask, state: 'Idle', not: true, everyMs: 200, ms: 15000, error: 'The LaserPecker did not start the job' },
          { poll: ask, state: 'Idle', live: true, everyMs: 500, ms: 86_400_000 },
        );
      }
    });
    return { program: ops };
  },
});
