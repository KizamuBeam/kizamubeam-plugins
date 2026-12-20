// Node tests for plugins/shape-meander: the bundled fill pattern (built like the pack: one IIFE) runs in a fresh VM
// context on a 40 × 30 mm rectangle. Run: node --test plugins/shape-meander/test/shape-meander.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8')).plugins[0];
const out = await build({ entryPoints: [root + 'src/index.ts'], bundle: true, format: 'iife', platform: 'neutral', target: 'es2020', write: false, logLevel: 'error' });
const code = out.outputFiles[0].text;
const sandbox = {};
sandbox.globalThis = sandbox;
vm.runInNewContext(code, sandbox);
const apply = (input) => JSON.parse(JSON.stringify(sandbox.plugin.apply(input)));

const defaults = Object.fromEntries(manifest.params.map((p) => [p.key, p.def]));
const RECT = [[[0, 0, 40, 0, 40, 30, 0, 30]]];
const run = (params = {}, interval = 0.8, areas = RECT) => apply({ params: { ...defaults, ...params }, areas, interval, seed: 1 });

/** Smallest distance between points of different paths that lie inside the area (sampled) */
function minGap(paths, step = 0.2) {
  const pts = [];
  paths.forEach((p, k) => {
    const a = p.pts;
    for (let i = 0; i + 3 < a.length; i += 2) {
      const n = Math.max(1, Math.ceil(Math.hypot(a[i + 2] - a[i], a[i + 3] - a[i + 1]) / step));
      for (let t = 0; t < n; t++) {
        const x = a[i] + ((a[i + 2] - a[i]) * t) / n, y = a[i + 1] + ((a[i + 3] - a[i + 1]) * t) / n;
        if (x > 2 && x < 38 && y > 2 && y < 28) pts.push([x, y, k, i]);
      }
    }
  });
  return pts;
}

test('every shape gives paths with finite coordinates', () => {
  for (const shape of manifest.params.find((p) => p.key === 'shape').options) {
    const r = run({ shape });
    assert.ok(!r.issues?.length, `${shape}: ${JSON.stringify(r.issues)}`);
    assert.ok(r.paths.length > 5, shape);
    for (const p of r.paths) {
      assert.equal(p.pts.length % 2, 0);
      assert.ok(p.pts.length >= 4);
      assert.ok(p.pts.every(Number.isFinite), shape);
    }
  }
});

test('every shape name has texts in en and de', () => {
  const t = manifest.texts;
  for (const o of manifest.params.find((p) => p.key === 'shape').options) {
    assert.ok(t.en[`shape.${o}`], o);
    assert.ok(t.de[`shape.${o}`], o);
  }
});

test('the same input gives the same paths, also for random turns', () => {
  for (const layout of ['offset', 'grid', 'alternate', 'random']) {
    assert.deepEqual(run({ layout }), run({ layout }), layout);
  }
});

test('the area is covered evenly: lines about one interval apart, no big empty patches', () => {
  const S = 0.8;
  const r = run({}, S);
  // Grid of probe points inside the area: each must have a line within one interval
  const pts = minGap(r.paths, 0.1);
  const cell = new Map();
  for (const [x, y] of pts) {
    const key = `${Math.floor(x / S)},${Math.floor(y / S)}`;
    cell.set(key, true);
  }
  let empty = 0, total = 0;
  for (let x = 3; x < 37; x += S) for (let y = 3; y < 27; y += S) {
    total++;
    let near = false;
    for (let dx = -1; dx <= 1 && !near; dx++) for (let dy = -1; dy <= 1 && !near; dy++) {
      if (cell.has(`${Math.floor(x / S) + dx},${Math.floor(y / S) + dy}`)) near = true;
    }
    if (!near) empty++;
  }
  assert.ok(empty / total < 0.02, `${empty} of ${total} probes far from any line`);
});

test('lines keep apart: neighbouring paths are not closer than half an interval', () => {
  const S = 1;
  const r = run({ shape: 'circle', size: 10, gap: 1 }, S);
  const pts = minGap(r.paths, 0.25);
  const grid = new Map();
  for (const p of pts) {
    const key = `${Math.floor(p[0] / S)},${Math.floor(p[1] / S)}`;
    (grid.get(key) ?? grid.set(key, []).get(key)).push(p);
  }
  let close = 0;
  for (const p of pts) {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const q of grid.get(`${Math.floor(p[0] / S) + dx},${Math.floor(p[1] / S) + dy}`) ?? []) {
        if (q[2] !== p[2] && Math.hypot(q[0] - p[0], q[1] - p[1]) < 0.45 * S) close++;
      }
    }
  }
  // Hairpin ends and the meeting points of ripples may touch now and then, but not along whole lines
  assert.ok(close / pts.length < 0.03, `${close} close pairs of ${pts.length}`);
});

test('inside each circle the line winds inwards in one piece (hairpins)', () => {
  const r = run({ shape: 'circle', size: 10, gap: 1 }, 1);
  const lengths = r.paths.map((p) => {
    let L = 0;
    for (let i = 0; i + 3 < p.pts.length; i += 2) L += Math.hypot(p.pts[i + 2] - p.pts[i], p.pts[i + 3] - p.pts[i + 1]);
    return L;
  });
  // Rings 1 mm apart inside a 5 mm radius: about 2π (5 + 4 + 3 + 2 + 1) ≈ 94 mm in one path, minus the cuts
  const long = lengths.filter((L) => L > 75 && L < 100);
  assert.ok(long.length >= 6, `paths of one circle: ${long.length}`);
});

test('too small shapes and too large areas give errors instead of paths', () => {
  const small = run({ size: 2 }, 1);
  assert.equal(small.paths.length, 0);
  assert.equal(small.issues[0].code, 'too-small');
  assert.equal(small.issues[0].values.mm, 3);
  const big = run({}, 0.1, [[[0, 0, 1000, 0, 1000, 1000, 0, 1000]]]);
  assert.equal(big.paths.length, 0);
  assert.equal(big.issues[0].code, 'too-many');
});

test('every issue code has English and German texts', () => {
  for (const code of ['too-small', 'too-many']) {
    assert.ok(manifest.texts.en[code], code);
    assert.ok(manifest.texts.de[code], code);
  }
});
