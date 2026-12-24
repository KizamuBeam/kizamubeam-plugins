// Byte tests for the K40 (Lihuiyu M2/M3 Nano) driver. etchray-reference.json was written by EtchRay's er-k40 crate
// (github.com/waltersenekal/EtchRay, commit a3b429f: encode, Program::frames, Frame::wire, speed_code, stop_frames,
// pause_toggle_frame, at_pwm_frame, rapid_text) for the toolpaths described in each case, on a 300 × 200 mm bed.
// Run after building: npm run pack -- plugins/k40-nano-driver
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const dir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(resolve(dir, 'plugin.json'), 'utf8'));
const spec = manifest.plugins[0];
const REF = JSON.parse(readFileSync(resolve(dir, 'test/etchray-reference.json'), 'utf8'));
function load() {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync(resolve(dir, 'dist/driver.js'), 'utf8'), ctx);
  const own = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  return Object.fromEntries(['encodeCommand', 'decode', 'encodeJob'].map((k) => [k, (x) => own(ctx.plugin[k](x))]));
}

const device = (settings = {}, transport = 'usb') => ({ name: 'K40', bedW: 300, bedH: 200, baud: 0, transport, settings: { board: 'M2', pwm: false, powerScale: 30, ...settings } });
const SQUARE = [1200, [[20, 180, 0], [60, 180, 50], [60, 140, 50], [20, 140, 50], [20, 180, 50]]];
const POLY = [3000, [[180, 100, 0], ...Array.from({ length: 24 }, (_, k) => { const a = ((k + 1) * Math.PI) / 12; return [150 + 30 * Math.cos(a), 100 + 30 * Math.sin(a), 80]; })]];
const DIAG = [600, [[10, 10, 0], [40, 40, 100], [41, 40, 0], [70, 12.5, 100], [250, 30, 0], [280, 30, 30]]];
const SLOW = [240, [[100, 190, 0], [110, 190.5, 20], [110, 185, 20]]];
const LONG = [6000, [[1, 199, 0], [299, 199, 100], [299, 1, 100], [1, 1, 100]]];
const CASES = { square: ['M2', [SQUARE]], 'two-blocks': ['M2', [SQUARE, POLY, DIAG]], 'diag-b2': ['B2', [DIAG, SLOW]], 'from-elsewhere-m3': ['M3', [SLOW, SQUARE]], 'board-a': ['A', [[1800, POLY[1]]]], 'long-line': ['M2', [LONG]] };

/** EtchRay's toolpath blocks as an app job: one layer per block, power 0 … 1 */
function job(blocks, settings = {}, transport = 'usb') {
  const col = { x: [], y: [], s: [], f: [], layer: [], z: [], dwell: [], dwellS: [] };
  const layers = blocks.map(([speed], i) => ({ index: i, name: `C0${i}`, color: '#000000', speed, power: 0.5, minPower: 0, passes: 1, air: false }));
  blocks.forEach(([, moves], li) => moves.forEach(([x, y, p]) => {
    col.x.push(x); col.y.push(y); col.s.push(p / 100); col.f.push(0); col.layer.push(li); col.z.push(0); col.dwell.push(0); col.dwellS.push(0);
  }));
  return { api: 1, name: 'k', moves: col, layers, bed: { w: 300, h: 200 }, start: { x: 0, y: 0 }, startFrom: 'absolute', returnHome: false, device: device(settings, transport) };
}
const ascii = (h) => Buffer.from(h, 'hex').toString('latin1');
const EGV_HEAD = 'Document type : LHYMICRO-GL file\nFile version: 1.0.01\nCopyright: Unknown\nCreator-Software: KizamuBeam\n\n%0%0%0%0%\n';

test('the LHYMICRO-GL stream equals EtchRay for every board and case (as .egv)', () => {
  const P = load();
  for (const c of REF.cases.filter((c) => c.name !== 'from-elsewhere-m3')) {
    const [board, blocks] = CASES[c.name];
    const out = P.encodeJob(job(blocks, { board }, 'file'));
    assert.equal(ascii(out.data), EGV_HEAD + c.stream, c.name);
  }
});

test('speed codes equal EtchRay', () => {
  const P = load();
  for (const s of REF.speeds) {
    const j = job([[s.mmS * 60, [[10, 10, 0], [20, 10, 100]]]], { board: s.board }, 'file');
    if (s.code === null) {
      assert.throws(() => P.encodeJob(j), /too slow/, `${s.board} ${s.mmS}`);
      continue;
    }
    const m = ascii(P.encodeJob(j).data).match(/I(CV[0-9C]+)N/);
    assert.equal(m?.[1], s.code, `${s.board} ${s.mmS} mm/s`);
  }
  assert.throws(() => P.encodeJob(job([[141 * 60, [[10, 10, 0], [20, 10, 100]]]], {}, 'file')), /faster than the K40 allows/);
});

test('a job: home first, then each packet confirmed through the status, a finish wait after "-"', () => {
  for (const c of REF.cases) {
    const P = load();
    const [board, blocks] = CASES[c.name];
    P.encodeCommand({ cmd: 'connect', device: device({ board }) });
    assert.throws(() => P.encodeJob(job(blocks, { board })), /Home the K40 first/);
    P.encodeCommand({ cmd: 'home' });
    if (c.name === 'from-elsewhere-m3') P.encodeCommand({ cmd: 'move', x: 2000 * 0.0254, y: 200 - 1500 * 0.0254, feed: 6000 });
    const { program } = P.encodeJob(job(blocks, { board }));
    const want = c.frames.flatMap((f) => (f.wait ? [f.wire, 'finish'] : [f.wire]));
    assert.deepEqual(program.map((o) => o.packet ?? (o.poll ? 'finish' : '?')), want, c.name);
    const pk = program[0];
    assert.deepEqual([pk.poll.send, pk.poll.replyBytes, pk.at, pk.ready, pk.resend, pk.fail], ['a0', 6, 1, [206, 236, 204], [207], [239]]);
    const fin = program.find((o) => o.poll && !o.packet);
    assert.deepEqual([fin.at, fin.mask, fin.value, fin.live], [1, 0xdf, 0xcc, true]);
    // 236 & 0xdf and 204 & 0xdf are both 0xcc
    assert.equal(236 & 0xdf, 0xcc);
    assert.equal(204 & 0xdf, 0xcc);
    // The head is where the job ended: a move back home is the rapid jump from there
    const back = P.encodeCommand({ cmd: 'move', x: 0, y: 200, feed: 6000 });
    const [ex, ey] = c.end;
    if (ex || ey) assert.ok(ascii(back.program[0].packet.replace(/^a600/, '').slice(0, 60)).startsWith('I' + (ex ? 'T' : 'L')), c.name);
  }
});

test('rapid moves, home, pause and the stop sequence equal EtchRay', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  assert.throws(() => P.encodeCommand({ cmd: 'move', x: 10, y: 10, feed: 6000 }), /Home the K40 first/);
  assert.deepEqual(P.encodeCommand({ cmd: 'home' }).program.map((o) => o.packet), REF.misc.home);
  const at = (mx, my) => [mx * 0.0254, 200 - my * 0.0254];
  let m;
  // The reference rapid texts, as relative jumps from (1000, 1000) mils
  for (const [i, [dx, dy]] of [[500, -300], [-12, 7], [0, 1000], [255, 0]].entries()) {
    P.encodeCommand({ cmd: 'home' });
    P.encodeCommand({ cmd: 'move', x: at(1000, 1000)[0], y: at(1000, 1000)[1], feed: 6000 });
    m = P.encodeCommand({ cmd: 'move', x: at(1000 + dx, 1000 + dy)[0], y: at(1000 + dx, 1000 + dy)[1], feed: 6000 });
    assert.equal(ascii(m.program[0].packet.slice(4, 64)).replace(/F+$/, '') + '\n', REF.misc.rapid[i]);
  }
  assert.equal(P.encodeCommand({ cmd: 'pause' }).send, REF.misc.pause);
  assert.equal(P.encodeCommand({ cmd: 'resume' }).send, REF.misc.pause);
  assert.equal(spec.driver.stopSequence, REF.misc.stop.join(''));
});

test('M3 hardware PWM sets the power before each layer', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device({ board: 'M3', pwm: true, powerScale: 30 }) });
  P.encodeCommand({ cmd: 'home' });
  const j = job([SQUARE, DIAG], { board: 'M3', pwm: true, powerScale: 30 });
  j.layers[0].power = 0.4;
  j.layers[1].power = 1;
  const { program } = P.encodeJob(j);
  const packets = program.filter((o) => o.packet).map((o) => o.packet);
  const pwm40 = REF.misc.pwm[0]; // scale 30 %, power 40 %
  assert.equal(packets[0], pwm40);
  assert.equal(packets.filter((p) => p.startsWith('a6004154')).length, 2);
  // Without PWM (or on an M2) no AT1 packet
  const Q = load();
  Q.encodeCommand({ cmd: 'connect', device: device({ board: 'M2', pwm: true }) });
  Q.encodeCommand({ cmd: 'home' });
  assert.ok(!Q.encodeJob(job([SQUARE], { board: 'M2', pwm: true })).program.some((o) => o.packet?.startsWith('a6004154')));
});

test('status codes become states, connect refuses a Moshiboard and no answer', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  const st = (code) => P.decode({ cmd: 'status', rx: `ff${code.toString(16)}00000000`, rxs: [] });
  assert.equal(st(206).state, 'Idle');
  assert.equal(st(238).state, 'Run');
  assert.equal(st(236).state, 'Idle');
  assert.equal(st(204).state, 'Idle');
  assert.equal(st(239).state, 'Alarm');
  assert.equal(P.decode({ cmd: 'status', rx: '', rxs: [''] }), null);
  const con = (code) => P.decode({ cmd: 'connect', rx: '', rxs: ['', code === null ? '' : `ff${code.toString(16)}00000000`] });
  assert.equal(con(206).ok, true);
  assert.equal(con(null).ok, false);
  assert.match(con(205).message, /Moshiboard/);
  // A job running: 206 (room for packets) still means running, until the board reports it finished
  P.encodeCommand({ cmd: 'home' });
  P.encodeJob(job([SQUARE]));
  assert.equal(st(206).state, 'Run');
  assert.equal(st(236).state, 'Idle');
  assert.equal(st(206).state, 'Idle');
  // After a stop the position is unknown again
  P.encodeCommand({ cmd: 'jobEnd', ok: false });
  assert.throws(() => P.encodeCommand({ cmd: 'jog', dx: 1, dy: 0, feed: 3000 }), /Home the K40 first/);
});

test('manifest: experimental, CH341 init request, egv files', () => {
  assert.equal(spec.driver.experimental, true);
  assert.deepEqual(spec.driver.transport.usb.init, [{ request: 'b1', value: 0x0102 }]);
  assert.equal(spec.driver.file.ext, 'egv');
});
