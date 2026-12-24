// Byte tests for the NewlyDraw driver. etchray-reference.json was written by EtchRay's er-newly crate
// (github.com/waltersenekal/EtchRay, commit a3b429f: build_job, build_rapid_move, build_frame, Controller::run_job,
// home, pause, resume, stop) for the layers below.
// Run after building: npm run pack -- plugins/newly-driver
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const dir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const spec = JSON.parse(readFileSync(resolve(dir, 'plugin.json'), 'utf8')).plugins[0];
const REF = JSON.parse(readFileSync(resolve(dir, 'test/etchray-reference.json'), 'utf8'));
function load() {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync(resolve(dir, 'dist/driver.js'), 'utf8'), ctx);
  const own = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  return Object.fromEntries(['encodeCommand', 'decode', 'encodeJob'].map((k) => [k, (x) => own(ctx.plugin[k](x))]));
}

const SETTINGS = {
  default: {},
  'pwm-flip': { pwm: true, pwmFrequency: 5, maxPower: 50, flipX: true, movingSpeed: 30, cutDc: 80, moveDc: 40 },
  'swap-flipy': { swapXY: true, flipY: true, movingSpeed: 350 },
};
const device = (settings = {}, bed = [300, 200]) => ({ name: 'Newly', bedW: bed[0], bedH: bed[1], baud: 0, transport: 'usb', settings });

// Machine mm (top-left home, y down): [speed mm/s, [[points], power %]…]
const sq = (x, y, w) => [[x, y], [x + w, y], [x + w, y + w], [x, y + w], [x, y]];
const poly = Array.from({ length: 25 }, (_, i) => { const a = (i * Math.PI) / 12; return [150 + 30 * Math.cos(a), 100 + 30 * Math.sin(a)]; });
const LAYERS = {
  rect: [[15, [[sq(20, 20, 10), 100]]]],
  two: [
    [20, [[sq(5, 150, 40), 60], [[[61.3, 170.7], [90, 199]], 35.5]]],
    [100, [[poly, 100], [[[0, 0], [300, 0]], 12]]],
    [4.2, [[[[1, 1], [2, 2], [2.5, 7]], 80]]],
  ],
};

/** The layers as an app job: y up from the front, a travel to each path's start, then its points as cuts */
function job(layers, settings, bed = [300, 200]) {
  const col = { x: [], y: [], s: [], f: [], layer: [], z: [], dwell: [], dwellS: [] };
  layers.forEach(([, paths], li) => paths.forEach(([pts, power]) => pts.forEach(([x, y], k) => {
    col.x.push(x); col.y.push(bed[1] - y); col.s.push(k > 0 ? power / 100 : 0); col.f.push(0); col.layer.push(li); col.z.push(0); col.dwell.push(0); col.dwellS.push(0);
  })));
  const ls = layers.map(([speed], i) => ({ index: i, name: `C0${i}`, color: '#000000', speed: speed * 60, power: 0.5, minPower: 0, passes: 1, air: false }));
  return { api: 1, name: 'n', moves: col, layers: ls, bed: { w: bed[0], h: bed[1] }, start: { x: 0, y: 0 }, startFrom: 'absolute', returnHome: false, device: device(settings, bed) };
}
const text = (program) => program.map((o) => Buffer.from(o.send, 'hex').toString('latin1')).join('');
const ascii = (s) => Buffer.from(s, 'latin1').toString('hex');

test('job streams equal EtchRay (MeerK40t rectangle fixture, PWM, mirrored and swapped axes)', () => {
  for (const c of REF.cases) {
    const P = load();
    P.encodeCommand({ cmd: 'connect', device: device(SETTINGS[c.settings], c.bed) });
    const out = P.encodeJob(job(LAYERS[c.name], SETTINGS[c.settings], c.bed));
    assert.equal(text(out.program), c.stream, `${c.settings} ${c.name}`);
    assert.ok(out.estimatedMs > 3000, 'the app waits for the time estimate');
  }
  // The rectangle is also MeerK40t's test fixture
  assert.equal(REF.cases[0].stream.slice(0, 40), 'ZZZFile0;VP100;VK100;SP2;VQ20;VJ10;VS10;');
});

test('a large job goes out in 4 KB writes like EtchRay', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  const zig = Array.from({ length: 3000 }, (_, i) => [10 + (i % 2), 10 + i * 0.05]);
  const out = P.encodeJob(job([[20, [[zig, 50]]]], {}));
  assert.equal(text(out.program), REF.big.stream);
  assert.deepEqual(out.program.map((o) => o.send.length / 2), REF.big.packets);
  // About 3000 mm of zigzag at 20 mm/s, and some slack
  assert.ok(out.estimatedMs > 150000 && out.estimatedMs < 200000, String(out.estimatedMs));
});

test('rapid moves and frames from where the head is equal EtchRay', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  assert.equal(text(P.encodeCommand({ cmd: 'move', x: 50, y: 170, feed: 6000 }).program), REF.moves[0]);
  assert.equal(text(P.encodeCommand({ cmd: 'move', x: 10, y: 10, feed: 6000 }).program), REF.moves[1]);
  // Frames from home: EtchRay counts from the unrounded point it was sent to, this driver from where the board is
  // (whole mils), which differs by a mil now and then after other moves
  P.encodeCommand({ cmd: 'home' });
  const rect = (a, b) => [[a[0], 200 - a[1]], [b[0], 200 - a[1]], [b[0], 200 - b[1]], [a[0], 200 - b[1]], [a[0], 200 - a[1]]];
  assert.equal(text(P.encodeCommand({ cmd: 'frame', path: rect([10, 10], [60, 40]), feed: 6000, device: device() }).program), REF.frames[0]);
  // Mirrored X: home is on the right, so EtchRay's move from machine (300, 0) is a move from home
  const Q = load();
  Q.encodeCommand({ cmd: 'connect', device: device(SETTINGS['pwm-flip']) });
  assert.equal(text(Q.encodeCommand({ cmd: 'move', x: 250, y: 180, feed: 6000 }).program), REF.moves[2]);
  // Swapped and mirrored Y: EtchRay's frame from machine (0, 200), which is the board's home
  const R = load();
  R.encodeCommand({ cmd: 'connect', device: device(SETTINGS['swap-flipy']) });
  assert.equal(text(R.encodeCommand({ cmd: 'frame', path: rect([10.5, 10], [60, 140.25]), feed: 6000, device: device() }).program), REF.frames[1]);
});

test('jog, home, pause, resume and stop', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  P.encodeCommand({ cmd: 'move', x: 50, y: 170, feed: 6000 });
  // 10 mm right and 10 mm towards the back: 394 mils, y first
  assert.equal(text(P.encodeCommand({ cmd: 'jog', dx: 10, dy: 10, feed: 6000 }).program), 'ZZZFile0;VP100;VK100;SP2;VQ20;VJ10;VS10;PR;PU-394,394;ZED;');
  assert.deepEqual([P.encodeCommand({ cmd: 'home' }).send, P.encodeCommand({ cmd: 'pause' }).send, P.encodeCommand({ cmd: 'resume' }).send], REF.realtime.slice(0, 3).map(ascii));
  assert.equal(spec.driver.stopSequence, ascii(REF.realtime[3]));
  // After a stopped job: home first
  P.encodeJob(job(LAYERS.rect, {}));
  P.encodeCommand({ cmd: 'jobEnd', ok: false });
  assert.throws(() => P.encodeCommand({ cmd: 'move', x: 1, y: 1, feed: 6000 }), /Home the Newly board first/);
  P.encodeCommand({ cmd: 'home' });
  assert.equal(text(P.encodeCommand({ cmd: 'move', x: 50, y: 170, feed: 6000 }).program), REF.moves[0]);
  assert.throws(() => P.encodeCommand({ cmd: 'move', x: 301, y: 1, feed: 6000 }), /outside the 300.0 × 200.0 mm bed/);
});

test('power per cut: a change of power starts a new path where the last one ended', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  const j = job([[20, [[[[10, 10], [20, 10], [30, 10]], 50]]]], {});
  j.moves.s[2] = 1;
  const t = text(P.encodeJob(j).program);
  assert.match(t, /SP1;DA26;VS182;PR;PD0,393;DA51;PD0,394;ZED;/);
});

test('manifest: experimental, length announcement on the interrupt endpoints, no status', () => {
  assert.equal(spec.driver.experimental, true);
  assert.deepEqual(spec.driver.transport.usb.announce, { out: '01', in: '81', bytes: 2, ok: '01', retries: 10 });
  assert.ok(!spec.driver.capabilities.includes('status'));
});
