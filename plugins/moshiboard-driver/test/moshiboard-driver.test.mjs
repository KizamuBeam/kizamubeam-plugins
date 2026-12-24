// Byte tests for the Moshiboard driver. etchray-reference.json was written by EtchRay's er-moshi crate
// (github.com/waltersenekal/EtchRay, commit a3b429f: Controller::build_programs, run_job, goto, home, frame, stop
// against a recording transport) for the layers below, on a 300 × 200 mm bed.
// Run after building: npm run pack -- plugins/moshiboard-driver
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
  'flip-swap': { flipX: true, swapXY: true, travelSpeed: 80 },
  'flip-y': { flipY: true, travelSpeed: 12 },
};
const device = (settings = {}) => ({ name: 'Moshi', bedW: 300, bedH: 200, baud: 0, transport: 'usb', settings });

// The reference layers in machine mm (top-left home, y down): [speed mm/s, [[points], laser]…]
const sq = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s], [x, y]];
const poly = Array.from({ length: 25 }, (_, i) => { const a = (i * Math.PI) / 12; return [150 + 30 * Math.cos(a), 100 + 30 * Math.sin(a)]; });
const LAYERS = {
  rect: [[15, [[sq(20, 20, 10), true]]]],
  'two-layers': [
    [20, [[sq(5, 150, 40), true], [[[60, 160], [61.3, 160], [61.3, 170.7]], false], [[[61.3, 170.7], [90, 199]], true]]],
    [100, [[poly, true], [[[0, 0], [300, 0]], true]]],
  ],
  'fast-slow': [[0.4, [[[[1, 1], [2, 2]], true]]], [256, [[[[10, 1], [299.99, 1]], true]]]],
};

/** The layers as an app job: y up from the front, a travel to each path's start, then its points */
function job(layers, settings) {
  const col = { x: [], y: [], s: [], f: [], layer: [], z: [], dwell: [], dwellS: [] };
  layers.forEach(([, paths], li) => paths.forEach(([pts, laser]) => pts.forEach(([x, y], k) => {
    col.x.push(x); col.y.push(200 - y); col.s.push(k > 0 && laser ? 0.5 : 0); col.f.push(0); col.layer.push(li); col.z.push(0); col.dwell.push(0); col.dwellS.push(0);
  })));
  const ls = layers.map(([speed], i) => ({ index: i, name: `C0${i}`, color: '#000000', speed: speed * 60, power: 0.5, minPower: 0, passes: 1, air: false }));
  return { api: 1, name: 'm', moves: col, layers: ls, bed: { w: 300, h: 200 }, start: { x: 0, y: 0 }, startFrom: 'absolute', returnHome: false, device: device(settings) };
}

/** What the program writes, without the status requests EtchRay also writes (a0) */
const writes = (program) => program.flatMap((o) => (o.send !== undefined && o.send !== 'a0' ? [o.send] : []));
const refWrites = (w) => w.filter((x) => x !== 'a0');

test('job programs and their EPP writes equal EtchRay', () => {
  for (const c of REF.cases) {
    const P = load();
    P.encodeCommand({ cmd: 'connect', device: device(SETTINGS[c.settings]) });
    const { program } = P.encodeJob(job(LAYERS[c.name], SETTINGS[c.settings]));
    assert.deepEqual(writes(program), refWrites(c.writes), `${c.settings} ${c.name}`);
    // Per program: wait for 205 (error and reset end it), prologue, data, status read, epilogue, wait for 205
    const waits = program.filter((o) => o.poll);
    assert.equal(waits.length, 2 * c.programs.length);
    for (const w of waits) assert.deepEqual([w.poll.send, w.at, w.value, w.fail], ['a0', 1, 205, [237, 239]]);
    assert.equal(waits.filter((w) => w.live).length, c.programs.length);
    assert.ok(program.some((o) => o.read === 6));
  }
});

test('move, home, frame and stop equal EtchRay', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  assert.deepEqual(writes(P.encodeCommand({ cmd: 'move', x: 50, y: 170, feed: 6000 }).program), refWrites(REF.move));
  assert.deepEqual(writes(P.encodeCommand({ cmd: 'home' }).program), refWrites(REF.home));
  const corners = [[10, 10], [60, 10], [60, 40], [10, 40], [10, 10]].map(([x, y]) => [x, 200 - y]);
  assert.deepEqual(writes(P.encodeCommand({ cmd: 'frame', path: corners, feed: 6000, device: device() }).program), refWrites(REF.frame));
  assert.equal(spec.driver.stopSequence, REF.stop.join(''));
  const Q = load();
  Q.encodeCommand({ cmd: 'connect', device: device({ flipX: true, travelSpeed: 300 }) });
  assert.deepEqual(writes(Q.encodeCommand({ cmd: 'move', x: 299, y: 200, feed: 6000 }).program), refWrites(REF.moveFlip));
});

test('jog moves from where the head is; points outside the bed and too fast layers are refused', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  P.encodeCommand({ cmd: 'move', x: 50, y: 170, feed: 6000 });
  // 10 mm right and 10 mm back (+y in the app is away from the front, towards the top-left home)
  const Q = load();
  Q.encodeCommand({ cmd: 'connect', device: device() });
  assert.deepEqual(writes(P.encodeCommand({ cmd: 'jog', dx: 10, dy: 10, feed: 6000 }).program), writes(Q.encodeCommand({ cmd: 'move', x: 60, y: 180, feed: 6000 }).program));
  assert.throws(() => P.encodeCommand({ cmd: 'move', x: 301, y: 10, feed: 6000 }), /outside the 300.0 × 200.0 mm bed/);
  assert.throws(() => P.encodeJob(job([[300, [[sq(20, 20, 10), true]]]], {})), /faster than the Moshiboard allows/);
  assert.throws(() => P.encodeJob(job([[30, [[[[1, 1], [2, 2]], false]]]], {})), /empty/);
});

test('status codes become states; connect refuses a K40 board and no answer', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device() });
  const st = (c) => P.decode({ cmd: 'status', rx: `ff${c.toString(16)}00000000`, rxs: [] });
  assert.equal(st(205).state, 'Idle');
  assert.equal(st(207).state, 'Run');
  assert.equal(st(237).state, 'Alarm');
  assert.equal(st(239).state, 'Alarm');
  const con = (c) => P.decode({ cmd: 'connect', rx: '', rxs: ['', c === null ? '' : `ff${c.toString(16)}00000000`] });
  assert.equal(con(205).ok, true);
  assert.equal(con(null).ok, false);
  assert.match(con(206).message, /K40 driver/);
  P.encodeJob(job(LAYERS.rect, {}));
  assert.equal(st(205).state, 'Run');
  P.encodeCommand({ cmd: 'jobEnd', ok: true });
  assert.equal(st(205).state, 'Idle');
});

test('manifest: experimental, CH341 like the K40, no pause', () => {
  assert.equal(spec.driver.experimental, true);
  assert.deepEqual(spec.driver.transport.usb.ids, [{ vid: '1a86', pid: '5512' }]);
  assert.deepEqual(spec.driver.transport.usb.init, [{ request: 'b1', value: 0x0102 }]);
  assert.ok(!spec.driver.capabilities.includes('pause'));
});
