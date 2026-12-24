// Byte tests for the LaserPecker 2 driver. The expected bytes were written by EtchRay's er-lp2 crate
// (github.com/waltersenekal/EtchRay, commit bdb1007, protocol.rs and job.rs), whose protocol was worked out from USB
// captures of the LP2 app and tested on the machine. Run after building: npm run pack -- plugins/laserpecker-lp2-driver
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const dir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(resolve(dir, 'plugin.json'), 'utf8'));
const spec = manifest.plugins[0];
const ctx = vm.createContext({});
vm.runInContext(readFileSync(resolve(dir, 'dist/driver.js'), 'utf8'), ctx);
// Answers are copied into this realm (deepEqual tells objects from another vm context apart)
const own = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const P = Object.fromEntries(['encodeCommand', 'decode', 'encodeJob'].map((k) => [k, (x) => own(ctx.plugin[k](x))]));

// From EtchRay: gcode_file for a square at full power and a line at half power, job id a11643a7
const FILE = '200258019ca11643a700000013006400c800fe0000000000000000000000000000004b697a616d754265616d00000000000000000000000000000000000000004739300a4732310a4d384631313736304d3553300a4731533235350a4631323030300a4d303553300a4730205831302e303030205932302e3030300a4d3033533235350a4731205833302e303030205932302e3030300a4731205833302e303030205934302e3530300a4731205831302e303030205934302e3530300a4731205831302e303030205932302e3030300a4d303553300a4730205835302e323530205936302e3030300a4d3033533132380a4731205837302e303030205936312e3132350a4d303553300a4d30350a';
const START = 'aabb1901012803a11643a7000a001400010007d001003c0000010302'; // start(job, power 40, speed 3, corner (10, 20) mm, 1 pass, 20 mm)
const PREVIEW = 'aabb1102020258019b006400c800040107d00302'; // preview(Rectangle, (10, 20) … (70, 61.125), power 1, 20 mm)
const BEGIN = 'aabb0905010000010e000015'; // begin_file(size of FILE)
const HOLD = 'aabb190104006500000000000000000000000000000000000001006b';
const CONTINUE = 'aabb1901020065000000000000000000000000000000000000010069';
const STATUS = 'aabb080000000000000000';

const device = (transport) => ({ name: 'LP2', bedW: 100, bedH: 100, baud: 460800, transport, settings: { previewSeconds: 10, previewPower: 1 } });
// App coordinates: front left = 0,0, so field y (from the top) = 100 - y
const SQUARE = [[0, 100, 0], [10, 80, 0], [30, 80, 0.4], [30, 59.5, 0.4], [10, 59.5, 0.4], [10, 80, 0.4], [50.25, 40, 0], [70, 38.875, 0.2]];
function job(points, transport, layers = [{ index: 0, name: 'C00', color: '#000000', speed: 900, power: 0.4, minPower: 0, passes: 1, air: false }]) {
  const col = (k) => points.map((p) => p[k]);
  const n = points.map(() => 0);
  return {
    api: 1, name: 'KizamuBeam',
    moves: { x: col(0), y: col(1), s: col(2), f: points.map(() => 900), layer: points.map((p) => p[3] ?? 0), z: n, dwell: n, dwellS: n },
    layers, bed: { w: 100, h: 100 }, start: { x: 0, y: 0 }, startFrom: 'absolute', returnHome: false, device: device(transport),
  };
}
const sends = (program) => program.filter((o) => o.send).map((o) => o.send);

test('the saved file equals EtchRay byte for byte', () => {
  assert.equal(P.encodeJob(job(SQUARE, 'file')).data, FILE);
});

test('the upload follows the LP2 app: block, idle, announce, header, paced body, stored, idle, start', () => {
  const { program } = P.encodeJob(job(SQUARE, 'serial'));
  const s = sends(program);
  assert.deepEqual(s.slice(0, 4), [STATUS, 'aabb080001000000000001', 'aabb08ff000000000000ff', BEGIN]);
  // Header alone, then the body (here less than one 2048-byte chunk)
  assert.equal(s[4], FILE.slice(0, 128));
  assert.equal(s[5], FILE.slice(128));
  assert.deepEqual(s.slice(6), ['aabb08ff000000000000ff', START]);
  const expects = program.filter((o) => o.expect).map((o) => o.expect);
  assert.deepEqual(expects, ['ff00', '050101', '050201', 'ff00', '0101']);
  assert.deepEqual(program.find((o) => o.expect === '050101').reject, ['050100']);
  assert.equal(program.find((o) => o.expect === '050201').ms, 60000);
  assert.ok(!program.some((o) => o.poll), 'one file: the app waits for the end itself');
});

test('a long body goes in 2048-byte chunks about 100 ms apart', () => {
  const zig = [[0, 100, 0]];
  for (let i = 0; i < 400; i++) zig.push([10 + (i % 2) * 80, 90 - i * 0.2, 0.4]);
  const { program } = P.encodeJob(job(zig, 'serial'));
  const i = program.findIndex((o) => o.expect === '050101');
  const body = [];
  for (let k = i + 2; !program[k].expect; k++) body.push(program[k]);
  const chunks = body.filter((o) => o.send);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.slice(0, -1).every((c) => c.send.length === 4096));
  assert.equal(body.filter((o) => o.delayMs === 100).length, chunks.length - 1);
});

test('one file per layer, the next uploaded once the previous has run', () => {
  const two = [...SQUARE.slice(0, 6).map((p) => [...p, 0]), [50.25, 40, 0, 1], [70, 38.875, 0.5, 1]];
  const layers = [
    { index: 0, name: 'C00', color: '#000000', speed: 900, power: 0.4, minPower: 0, passes: 1, air: false },
    { index: 1, name: 'C01', color: '#ff0000', speed: 6000, power: 1, minPower: 0, passes: 1, air: false },
  ];
  const { program } = P.encodeJob(job(two, 'serial', layers));
  const starts = sends(program).filter((h) => h.startsWith('aabb190101'));
  assert.equal(starts.length, 2);
  // power 40 %, speed 900 mm/min = 3 %; then 100 %, 6000 mm/min = 17 %
  assert.deepEqual(starts.map((h) => h.slice(10, 14)), ['2803', '6411']);
  const polls = program.filter((o) => o.poll);
  assert.equal(polls.length, 2);
  assert.deepEqual([polls[0].state, polls[0].not], ['Idle', true]);
  assert.deepEqual([polls[1].state, polls[1].live], ['Idle', true]);
  assert.ok(program.indexOf(polls[1]) < program.findIndex((o) => o.send === starts[1]));
  assert.throws(() => P.encodeJob(job(two, 'file', layers)), /one layer/);
});

test('frame: the preview rectangle as EtchRay sends it, ended after the set time', () => {
  const path = [[10, 80], [70, 80], [70, 38.875], [10, 38.875], [10, 80]];
  const { program } = P.encodeCommand({ cmd: 'frame', path, feed: 6000, device: device('serial') });
  assert.equal(program[0].send, PREVIEW);
  assert.deepEqual(program.slice(2).map((o) => o.delayMs ?? o.send ?? o.expect), [10000, 'aabb08ff000000000000ff', 'ff00']);
  const forever = P.encodeCommand({ cmd: 'frame', path, feed: 6000, device: { ...device('serial'), settings: { previewSeconds: 0, previewPower: 1 } } });
  assert.equal(forever.program.length, 2);
});

test('pause, resume, status and the stop sequence', () => {
  assert.equal(P.encodeCommand({ cmd: 'pause' }).send, HOLD);
  assert.equal(P.encodeCommand({ cmd: 'resume' }).send, CONTINUE);
  assert.equal(P.encodeCommand({ cmd: 'status' }).send, STATUS);
  // Stop: end the job, then idle (also ends a preview)
  const end = 'aabb190103006500000000000000000000000000000000000001006a';
  assert.equal(spec.driver.stopSequence, end + 'aabb08ff000000000000ff');
  assert.equal(spec.driver.experimental, true);
});

const frameHex = (p) => {
  const sum = p.reduce((s, b) => (s + b) & 0xffff, 0);
  return [0xaa, 0xbb, p.length + 2, ...p, sum >> 8, sum & 0xff].map((b) => b.toString(16).padStart(2, '0')).join('');
};
const statusReply = (state, error = 0) => frameHex([0x00, state, 0, 50, 40, 3, error, ...new Array(22).fill(0)]);

test('status replies: engraving, idle, preview, alarms, a paused job, garbage', () => {
  const st = (rx) => P.decode({ cmd: 'status', rx, rxs: [rx] });
  assert.deepEqual(st(statusReply(0x01)), { state: 'Run' });
  assert.deepEqual(st(statusReply(0x06)), { state: 'Idle' });
  assert.deepEqual(st(statusReply(0x02)), { state: 'Idle' });
  assert.equal(st(statusReply(0x01, 3)).state, 'Alarm');
  assert.equal(st(statusReply(0x05)).state, 'Alarm');
  // The FF 00 the LP2 sends when a job ends may come first
  assert.deepEqual(st('aabb08ff000000000000ff' + statusReply(0x06)), { state: 'Idle' });
  assert.equal(st(''), null);
  assert.equal(st(statusReply(0x06).slice(0, -2) + '00'), null, 'bad checksum');
  P.encodeCommand({ cmd: 'pause' });
  assert.deepEqual(st(statusReply(0x07)), { state: 'Hold' });
  P.encodeCommand({ cmd: 'resume' });
  assert.deepEqual(st(statusReply(0x07)), { state: 'Run' });
});

test('connect introduces itself like the LP2 app and needs an answer', () => {
  const c = P.encodeCommand({ cmd: 'connect', device: device('serial') });
  assert.deepEqual(c.steps.map((s) => s.send.slice(6, 10)), ['0003', '0008', '0005', '0002', '0000']);
  assert.equal(P.decode({ cmd: 'connect', rx: '', rxs: [] }).ok, false);
  assert.equal(P.decode({ cmd: 'connect', rx: statusReply(6), rxs: [] }).ok, true);
});

test('the device preset uses this driver at 460800 baud on the 100 × 100 mm field', () => {
  const d = manifest.devices[0];
  assert.deepEqual([d.fw, d.driver, d.conn, d.baud, d.bedW, d.bedH], ['plugin', spec.id, 'serial', 460800, 100, 100]);
});
