// Byte tests for the BSL / SeaCAD galvo driver. etchray-reference.json was written by EtchRay's er-galvo BSL
// controller over er-bsl (github.com/waltersenekal/EtchRay, commit a3b429f: laser_off, ensure_unlocked with a board
// that reports locked once, status, run_job, goto, light, abort) against a recording transport: "w06:<hex>" is a
// write to endpoint 0x06, "r88" a read of a reply. The lens field is 110 mm.
// Run after building: npm run pack -- plugins/bsl-galvo-driver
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
const device = (settings = {}) => ({ name: 'BSL', bedW: 110, bedH: 110, baud: 0, transport: 'usb', settings });
const CO2 = { source: 'co2', frequency: 20, frameLoops: 2 };
const FIBER = { source: 'fiber', frequency: 30, pulseWidth: 200, laserOffDelay: 250, jumpSpeed: 3000 };
const UV = { source: 'uv', frequency: 35, flipX: true, swapXY: false };

/** What a program or steps write and read, in the reference's notation (waits left out) */
const log = (ops) => ops.flatMap((o) => {
  const out = [];
  if (o.send !== undefined && o.send !== '') out.push(`w${o.ep ?? '06'}:${o.send}`);
  if (o.read !== undefined || o.replyBytes) out.push(`r${o.ep && o.read !== undefined ? o.ep : o.replyEp ?? '88'}`);
  return out;
});

// Field mm (top-left, y down) → app mm (y up)
const app = ([x, y]) => [x, 110 - y];
const sq = (x, y, w) => [[x, y], [x + w, y], [x + w, y + w], [x, y + w], [x, y]];

/** Layers of [speed mm/s, power %, [[points], laser]…] in field mm as an app job: a travel to each path's start */
function job(layers, settings) {
  const col = { x: [], y: [], s: [], f: [], layer: [], z: [], dwell: [], dwellS: [] };
  layers.forEach(([, , paths], li) => paths.forEach(([pts, laser]) => pts.forEach((p, k) => {
    const [x, y] = app(p);
    col.x.push(x); col.y.push(y); col.s.push(laser && k > 0 ? 0.5 : 0); col.f.push(0); col.layer.push(li); col.z.push(0); col.dwell.push(0); col.dwellS.push(0);
  })));
  const ls = layers.map(([speed, power], i) => ({ index: i, name: `C0${i}`, color: '#000000', speed: speed * 60, power: power / 100, minPower: 0, passes: 1, air: false }));
  return { api: 1, name: 'b', moves: col, layers: ls, bed: { w: 110, h: 110 }, start: { x: 0, y: 0 }, startFrom: 'absolute', returnHome: false, device: device(settings) };
}

test('connect: a quiet board, reset, the unlock replay and the encryption state, as EtchRay', () => {
  const P = load();
  const c = P.encodeCommand({ cmd: 'connect', device: device(CO2) });
  assert.deepEqual(log(c.steps), REF.connect);
  const rxs = c.steps.map(() => '');
  rxs[rxs.length - 1] = '0102002e0000000200000000';
  assert.equal(P.decode({ cmd: 'connect', rx: rxs.join(''), rxs }).ok, true);
  rxs[rxs.length - 1] = '0102002e0000000000000000';
  assert.match(P.decode({ cmd: 'connect', rx: rxs.join(''), rxs }).message, /did not unlock/);
  assert.equal(P.decode({ cmd: 'connect', rx: '', rxs: rxs.map(() => '') }).ok, false);
});

test('status: byte 2 bit 5 is ready; a late reply to another command is skipped', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device(CO2) });
  assert.deepEqual(log([P.encodeCommand({ cmd: 'status' })]), REF.status);
  assert.equal(P.decode({ cmd: 'status', rx: '01012e000000000000000000', rxs: [] }).state, 'Idle');
  assert.equal(P.decode({ cmd: 'status', rx: '01010e000000000000000000', rxs: [] }).state, 'Run');
  assert.equal(P.decode({ cmd: 'status', rx: '01052e000000000000000000', rxs: [] }), null);
});

test('jobs, moves, the red-pointer frame and stop write what EtchRay writes (CO2)', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device(CO2) });
  const layers = [
    [2000, 50, [[sq(10, 10, 30), true], [[[60, 60], [61, 61]], false], [[[61, 61], [100, 20.5], [2.25, 107]], true]]],
    [3500, 80, [[sq(50, 50, 5), true]]],
  ];
  const { program } = P.encodeJob(job(layers, CO2));
  // EtchRay silences the board at the end of run_job; here jobEnd does it
  const end = P.encodeCommand({ cmd: 'jobEnd', ok: true }).program;
  assert.deepEqual(log([...program, ...end]), REF.jobCo2);
  const [x, y] = app([55, 55]);
  assert.deepEqual(log(P.encodeCommand({ cmd: 'move', x, y, feed: 6000 }).program), REF.gotoCo2);
  const frame = P.encodeCommand({ cmd: 'frame', path: sq(20, 30, 40).map(app), feed: 6000, device: device(CO2) });
  assert.deepEqual(log([...frame.program, ...P.encodeCommand({ cmd: 'jobEnd', ok: true }).program]), REF.lightCo2);
  // Stop: the gate on 0x06 (the app writes the stop sequence and reads the reply), then the rest of the abort
  const stop = P.encodeCommand({ cmd: 'jobEnd', ok: false }).program;
  assert.deepEqual([`w06:${spec.driver.stopSequence}`, 'r88', ...log(stop)], REF.abort);
});

test('fiber with a MOPA pulse width, and UV in several paced chunks, as EtchRay', () => {
  const F = load();
  F.encodeCommand({ cmd: 'connect', device: device(FIBER) });
  const [x, y] = app([10, 20]);
  assert.deepEqual(log(F.encodeCommand({ cmd: 'move', x, y, feed: 6000 }).program), REF.gotoFiber);
  const fj = F.encodeJob(job([[1500, 60, [[[[10, 20], [90, 20], [90, 95.5]], true], [[[5, 5], [6, 5]], true]]]], FIBER)).program;
  assert.deepEqual(log([...fj, ...F.encodeCommand({ cmd: 'jobEnd', ok: true }).program]), REF.jobFiber);
  const U = load();
  U.encodeCommand({ cmd: 'connect', device: device(UV) });
  const zig = Array.from({ length: 600 }, (_, i) => [20 + (i % 2) * 0.5, 20 + i * 0.1]);
  const uj = U.encodeJob(job([[4000, 33.3, [[zig, true]]]], UV)).program;
  assert.deepEqual(log([...uj, ...U.encodeCommand({ cmd: 'jobEnd', ok: true }).program]), REF.jobUv);
  // Three chunks of 256, 256 and 87 commands, each followed by a wait that keeps the board ~150 ms ahead
  const sends = uj.filter((o) => o.ep === '02');
  assert.deepEqual(sends.slice(1).map((o) => o.send.length / 24), [256, 256, 87]);
  const waits = uj.filter((o) => o.delayMs !== undefined).slice(3 + 0).map((o) => o.delayMs);
  assert.ok(waits.every((w) => w >= 0 && w <= 60000));
});

test('pacing follows er-galvo: the queue stays 150 ms (or a quarter) ahead, then the last vector plus 20 ms', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device(CO2) });
  const { program } = P.encodeJob(job([[1000, 50, [[[[10, 50], [60, 50]], true]]]], CO2));
  const after = program.slice(program.findLastIndex((o) => o.ep === '02') + 1).map((o) => o.delayMs);
  // start jump (full field at 2000 mm/s = 55 000 µs) + mark 50 mm at 1000 mm/s = 50 000 µs + laser-off delay 100 µs
  const queued = 55000 + 50000 + 100;
  const first = Math.floor((queued - Math.min(150000, queued * 0.25)) / 1000);
  assert.deepEqual(after, [first, Math.floor((queued + 20000) / 1000) - first]);
});

test('a vector longer than 65.535 ms goes in equal pieces', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device(CO2) });
  // 50 mm at 100 mm/s = 500 ms: 8 marks of 62.5 ms, the laser-off delay on the last
  const { program } = P.encodeJob(job([[100, 50, [[[[10, 50], [60, 50]], true]]]], CO2));
  const marks = program.filter((o) => o.ep === '02').slice(1).flatMap((o) => o.send.match(/.{24}/g)).filter((c) => c.startsWith('0243'));
  assert.equal(marks.length, 8);
  const us = marks.map((c) => parseInt(c.slice(4, 8), 16));
  assert.ok(us.every((u) => Math.abs(u - 62500) < 30), us.join(' '));
  assert.deepEqual(marks.map((c) => parseInt(c.slice(20, 24), 16)), [0, 0, 0, 0, 0, 0, 0, 100]);
});

test('jog moves from the last point; points outside the lens field are left out', () => {
  const P = load();
  P.encodeCommand({ cmd: 'connect', device: device(CO2) });
  P.encodeCommand({ cmd: 'move', x: 50, y: 50, feed: 6000 });
  const j = log(P.encodeCommand({ cmd: 'jog', dx: 5, dy: 0, feed: 6000 }).program);
  const Q = load();
  Q.encodeCommand({ cmd: 'connect', device: device(CO2) });
  Q.encodeCommand({ cmd: 'move', x: 50, y: 50, feed: 6000 });
  assert.deepEqual(j, log(Q.encodeCommand({ cmd: 'move', x: 55, y: 50, feed: 6000 }).program));
  assert.throws(() => P.encodeCommand({ cmd: 'move', x: 200, y: 50, feed: 6000 }), /outside the lens field/);
  assert.throws(() => P.encodeJob(job([[100, 50, [[[[200, 50], [300, 50]], true]]]], CO2)), /empty/);
  assert.throws(() => load().encodeJob(job([[100, 50, [[[[10, 50], [60, 50]], true]]]], { source: 'co2', frequency: 45 })), /outside the board's range/);
});

test('manifest: experimental, commands on 0x06/0x88, data on 0x02, halted endpoints cleared', () => {
  assert.equal(spec.driver.experimental, true);
  const u = spec.driver.transport.usb;
  assert.deepEqual([u.out, u.in, u.endpoints, u.clearHalt], ['06', '88', ['02'], true]);
  assert.ok(!spec.driver.capabilities.includes('pause'));
});
