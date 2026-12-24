// Byte tests for the BJJCZ galvo driver. The expected lists were written by EtchRay's er-galvo crate
// (github.com/waltersenekal/EtchRay, commit bdb1007, protocol.rs and job.rs: encode_job, encode_light,
// list_packets, to_galvo with the default settings), itself built after balor and MeerK40t.
// Run after building: npm run pack -- plugins/bjjcz-galvo-driver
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

// EtchRay: two layers (500 mm/s at 40 %, 1000 mm/s at 80 %, 30 kHz), a square and a line, port 0x0001
const JOB_FIBER = '5180000000000000000000000480200300000000000000001180010000000000000000000680a70400000000000000001b809b0200000000000000001280660600000000000000000c80290100000000000000000780640000000000000000000880640000000000000000000f800a0000000000000000000d80c80000000000000000000180ffff01000000ffff000001802eba8c2e0000e853000005802ebaa38b0000175d00000580825ca38b0000ac5d00000580825c8c2e0000175d000005802eba8c2e0000ac5d00001b809b0200000000000000001280cc0c00000000000000000c80530200000000000000000780640000000000000000000880640000000000000000000f800a0000000000000000000d80080000000000000000000180dbb7593b0000020d00000580461774d10000d0db0000028000000000000000000000';
const JOB_CO2 = '5180000000000000000000001180010000000000000000000680a70400000000000000000a804d0100000000000000000b800b0100000000000000000c80290100000000000000000780640000000000000000000880640000000000000000000f800a0000000000000000000d80c80000000000000000000180ffff01000000ffff000001802eba8c2e0000e853000005802ebaa38b0000175d00000580825ca38b0000ac5d00000580825c8c2e0000175d000005802eba8c2e0000ac5d00000a804d0100000000000000000b80150200000000000000000c80530200000000000000000780640000000000000000000880640000000000000000000f800a0000000000000000000d80080000000000000000000180dbb7593b0000020d00000580461774d10000d0db0000028000000000000000000000';
// EtchRay: encode_light round (10,10) (100,10) (100,50) (10,10) twice, pointer port 0x0100
const LIGHT = '5180000000000000000000001180000100000000000000000680fb0600000000000000000d80c80000000000000000000180bae846170000ffff00000180bae8bae8000074d100000180a38bbae80000175d00000180bae84617000035e500000180bae8bae8000074d100000180a38bbae80000175d00000180bae84617000035e50000028000000000000000000000';
const PAD = '028000000000000000000000';

const cmd = (op, ...p) => [op, ...p, 0, 0, 0, 0, 0].slice(0, 6).map((w) => [w & 255, (w >> 8) & 255]).flat().map((b) => b.toString(16).padStart(2, '0')).join('');
const device = (settings = {}) => ({ name: 'Galvo', bedW: 110, bedH: 110, baud: 0, transport: 'usb', settings: { source: 'fiber', ...settings } });
// App coordinates: front left = 0,0, so field y (from the top) = 110 - y
const MOVES = [[0, 110, 0, 0], [20, 80, 0, 0], [60, 80, 0.4, 0], [60, 39.75, 0.4, 0], [20, 39.75, 0.4, 0], [20, 80, 0.4, 0], [25.5, 79, 0, 1], [90, 10, 0.8, 1]];
const LAYERS = [
  { index: 0, name: 'C00', color: '#000000', speed: 30000, power: 0.4, minPower: 0, passes: 1, air: false },
  { index: 1, name: 'C01', color: '#ff0000', speed: 60000, power: 0.8, minPower: 0, passes: 1, air: false },
];
function job(moves = MOVES, settings = {}, transport = 'usb') {
  const col = (k) => moves.map((p) => p[k]);
  const n = moves.map(() => 0);
  return { api: 1, name: 'g', moves: { x: col(0), y: col(1), s: col(2), f: n, layer: col(3), z: n, dwell: n, dwellS: n }, layers: LAYERS,
    bed: { w: 110, h: 110 }, start: { x: 0, y: 0 }, startFrom: 'absolute', returnHome: false, device: { ...device(settings), transport } };
}
const packets = (program) => program.filter((o) => o.send && o.send.length === 0xc00 * 2).map((o) => o.send);
const padded = (list) => list + PAD.repeat(256 - list.length / 24);

test('the marking list equals EtchRay for fiber and CO2 sources', () => {
  assert.deepEqual(packets(P.encodeJob(job()).program), [padded(JOB_FIBER)]);
  assert.deepEqual(packets(P.encodeJob(job(MOVES, { source: 'co2' })).program), [padded(JOB_CO2)]);
  assert.equal(P.encodeJob(job(MOVES, {}, 'file')).data, padded(JOB_FIBER));
});

test('upload: source on, list reset, port, a ready poll before every packet, execute after the third', () => {
  const zig = [[0, 110, 0, 0]];
  for (let i = 0; i < 700; i++) zig.push([10 + (i % 2) * 90, 100 - i * 0.1, 0.4, 0]);
  const { program } = P.encodeJob(job(zig));
  const head = program.slice(0, 6).map((o) => o.send ?? o.read);
  assert.deepEqual(head, [cmd(0x33, 1), 8, cmd(0x12), 8, cmd(0x21, 1), 8]);
  const list = packets(program);
  assert.equal(list.length, 3);
  program.forEach((o, i) => {
    if (o.send?.length === 0xc00 * 2) {
      const ready = program[i - 1];
      assert.equal(ready.poll.send, cmd(0x07));
      assert.deepEqual([ready.at, ready.mask, ready.value, ready.poll.replyBytes], [6, 0x20, 0x20, 8]);
    }
  });
  const sends = program.filter((o) => o.send).map((o) => o.send);
  const exec = sends.indexOf(cmd(0x05));
  assert.equal(sends.filter((s) => s === cmd(0x05)).length, 1);
  assert.equal(sends.slice(0, exec).filter((s) => s.length === 0xc00 * 2).length, 3);
  assert.equal(sends.at(-1), cmd(0x19, 0));
  // Every immediate command's 8-byte reply is read
  program.forEach((o, i) => o.send && o.send.length === 24 && assert.equal(program[i + 1].read, 8));
});

test('a short list executes after the end of the list', () => {
  const sends = P.encodeJob(job()).program.filter((o) => o.send).map((o) => o.send);
  assert.deepEqual(sends.slice(-2), [cmd(0x19, 0), cmd(0x05)]);
  assert.throws(() => P.encodeJob(job([[0, 110, 0, 0], [10, 10, 0, 0]])), /empty/);
});

test('frame: the red-light list equals EtchRay, laser off, pointer on', () => {
  const path = [[10, 100], [100, 100], [100, 60], [10, 100]];
  const { program } = P.encodeCommand({ cmd: 'frame', path, feed: 6000, device: device({ frameLoops: 2 }) });
  assert.deepEqual(packets(program), [padded(LIGHT)]);
  assert.equal(program.filter((o) => o.send).map((o) => o.send)[1], cmd(0x21, 0x100));
  assert.ok(!program.some((o) => o.send === cmd(0x33, 1)), 'no master oscillator for the pointer');
});

test('connect: serial and version, identity correction table, modes, port off', () => {
  const { steps } = P.encodeCommand({ cmd: 'connect', device: device() });
  assert.equal(steps.length, 4 + 65 * 65 + 16);
  assert.ok(steps.every((s) => s.replyBytes === 8));
  const s = steps.map((x) => x.send);
  assert.deepEqual(s.slice(0, 5), [cmd(0x09), cmd(0x07), cmd(0x40, 1), cmd(0x15, 1), cmd(0x10, 0, 0, 0)]);
  assert.equal(s[5], cmd(0x10, 0, 0, 1));
  assert.deepEqual(s.slice(4 + 65 * 65), [
    cmd(0x04), cmd(0x16, 0), cmd(0x1b, 1), cmd(0x17, 1), cmd(0x1c, 1), cmd(0x1d, 2000, 20), cmd(0x1a, 200), cmd(0x1e, 125), cmd(0x06, 125),
    cmd(0x33, 0), cmd(0x2e, 0xffb, 1, 409, 100), cmd(0x32, 0, 99, 1000, 25), cmd(0x3a), cmd(0x22, 0x7ff), cmd(0x3a), cmd(0x21, 0),
  ]);
  assert.equal(P.decode({ cmd: 'connect', rx: '', rxs: ['', ''] }).ok, false);
  const ok = P.decode({ cmd: 'connect', rx: '', rxs: ['0100020003000400', '0000000000002000'] });
  assert.deepEqual([ok.ok, ok.message], [true, 'BJJCZ galvo, serial 0001000200030004']);
});

test('moves point the galvo; status reads busy, ready and paused', () => {
  P.encodeCommand({ cmd: 'connect', device: device() });
  // EtchRay: to_galvo((12.3, 98.7)) = (6733, 7329) with the default lens, flip Y and swap
  assert.equal(P.encodeCommand({ cmd: 'move', x: 12.3, y: 110 - 98.7, feed: 6000 }).send, cmd(0x0d, 6733, 7329));
  assert.equal(P.encodeCommand({ cmd: 'home' }).send, cmd(0x0d, 0x8000, 0x8000));
  const st = (v, l) => P.decode({ cmd: 'status', rx: v + l, rxs: [v, l] });
  assert.deepEqual(st('0000000000002000', '0000000000000000'), { state: 'Idle', pos: [55, 55] });
  assert.equal(st('0000000000000400', '0000000000000000').state, 'Run');
  assert.equal(st('0000000000000400', '0000000000000800').state, 'Hold');
  assert.equal(st('', ''), null);
  assert.deepEqual(P.encodeCommand({ cmd: 'status' }).steps.map((x) => x.send), [cmd(0x07), cmd(0x0a)]);
  assert.equal(P.encodeCommand({ cmd: 'pause' }).send, cmd(0x20));
  assert.equal(P.encodeCommand({ cmd: 'resume' }).send, cmd(0x13));
});

test('stop, clean-up after a job, and the manifest', () => {
  assert.equal(spec.driver.stopSequence, cmd(0x1f) + cmd(0x12));
  assert.deepEqual(P.encodeCommand({ cmd: 'jobEnd', ok: true }).steps.map((x) => x.send), [cmd(0x33, 0), cmd(0x21, 0)]);
  assert.equal(spec.driver.experimental, true);
  assert.deepEqual(spec.driver.transport.usb, { ids: [{ vid: '9588', pid: '9899' }], out: '02', in: '88' });
  const d = manifest.devices[0];
  assert.deepEqual([d.fw, d.driver, d.conn, d.bedW, d.bedH], ['plugin', spec.id, 'usb', 110, 110]);
});
