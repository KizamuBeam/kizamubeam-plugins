import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const src = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'rhinestone-template-'));
await esbuild({ stdin: { contents: "export * from './index';", resolveDir: src, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'm.mjs'), logLevel: 'error' });
// Host functions are stubbed per test; the SDK keeps a reference to this object
const host = {};
globalThis.host = host;
const M = await import(pathToFileURL(join(dir, 'm.mjs')).href);
rmSync(dir, { recursive: true, force: true });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);
function samples(s, n = 16) {
  const out = [];
  const N = s.nodes.length, segs = s.closed ? N : N - 1;
  for (let i = 0; i < segs; i++) {
    const a = s.nodes[i], b = s.nodes[(i + 1) % N];
    const c1 = a.cout ?? a, c2 = b.cin ?? b;
    for (let k = 0; k <= n; k++) {
      const t = k / n, m = 1 - t;
      out.push({ x: m * m * m * a.x + 3 * m * m * t * c1.x + 3 * m * t * t * c2.x + t * t * t * b.x, y: m * m * m * a.y + 3 * m * m * t * c1.y + 3 * m * t * t * c2.y + t * t * t * b.y });
    }
  }
  return out;
}
const bbox = (subs) => {
  const pts = subs.flatMap((s) => samples(s));
  return { x0: Math.min(...pts.map((p) => p.x)), x1: Math.max(...pts.map((p) => p.x)), y0: Math.min(...pts.map((p) => p.y)), y1: Math.max(...pts.map((p) => p.y)) };
};
const defaults = (file) => {
  const m = JSON.parse(readFileSync(resolve(src, '..', 'plugin.json'), 'utf8'));
  return Object.fromEntries(m.plugins[0].params.map((p) => [p.key, p.def]));
};

// Region stubs for axis-aligned rectangles only: loops as given, union = both, offset shrinks each rectangle
const rectOf = (p) => {
  const xs = p.filter((_, i) => i % 2 === 0), ys = p.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
host.region = (q) => {
  if (q.op === 'loops') return q.loops;
  if (q.op === 'union') return [...q.a, ...q.b];
  if (q.op === 'offset') return q.a.map(rectOf).filter(([x0, y0, x1, y1]) => x1 - x0 + 2 * q.delta > 0 && y1 - y0 + 2 * q.delta > 0).map(([x0, y0, x1, y1]) => {
    const d = -q.delta;
    return [x0 + d, y0 + d, x1 - d, y0 + d, x1 - d, y1 - d, x0 + d, y1 - d];
  });
  throw new Error('op ' + q.op);
};
const square = (x, y, s) => ({ closed: true, nodes: [{ x, y }, { x: x + s, y }, { x: x + s, y: y + s }, { x, y: y + s }] });
const P = { ...defaults(), frame: false };

test('stones evenly along a closed outline and with one at each end of a line', () => {
  const ring = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }, { x: 0, y: 40 }];
  const out = [];
  M.along(ring, true, 4, out);
  assert.equal(out.length, 40);
  near(Math.hypot(out[1].x - out[0].x, out[1].y - out[0].y), 4);
  const line = [];
  M.along([{ x: 0, y: 0 }, { x: 30, y: 0 }], false, 4, line);
  assert.equal(line.length, 8);
  near(line[0].x, 0);
  near(line[7].x, 30);
});

test('defaults: SS10 with 0.4 mm allowance and 1 mm gap on a 42 mm square', () => {
  const L = M.layout(P, [{ subs: [square(0, 0, 42)] }]);
  near(L.hole, 3.2);
  near(L.pitch, 4.2);
  // 168 mm outline at a pitch of 4.2 mm: 40 stones, all on the outline, one on each corner
  assert.equal(L.centres.length, 40);
  for (const c of L.centres) assert.ok(Math.min(Math.abs(c.x), Math.abs(c.x - 42), Math.abs(c.y), Math.abs(c.y - 42)) < 1e-6);
});

test('stones that would crowd a corner are left out', () => {
  // 40 mm square: 38 steps of 4.21 mm, two pairs meet across corners closer than 0.85 pitch
  const L = M.layout(P, [{ subs: [square(0, 0, 40)] }]);
  assert.equal(L.centres.length, 36);
  for (let i = 0; i < L.centres.length; i++)
    for (let j = 0; j < i; j++) assert.ok(Math.hypot(L.centres[i].x - L.centres[j].x, L.centres[i].y - L.centres[j].y) >= 0.85 * 4.2);
});

test('two rows, and fills: honeycomb denser than the square grid, all stones inside', () => {
  const two = M.layout({ ...P, rows: 2 }, [{ subs: [square(0, 0, 40)] }]);
  assert.ok(two.centres.length > 60);
  const hex = M.layout({ ...P, layout: 'fill' }, [{ subs: [square(0, 0, 40)] }]);
  const grid = M.layout({ ...P, layout: 'grid' }, [{ subs: [square(0, 0, 40)] }]);
  assert.ok(hex.centres.length > grid.centres.length);
  for (const c of [...hex.centres, ...grid.centres]) assert.ok(c.x >= 1.6 - 1e-9 && c.x <= 38.4 + 1e-9 && c.y >= 1.6 - 1e-9 && c.y <= 38.4 + 1e-9);
  // Square grid: 37.8 mm of room at a pitch of 4.2 mm gives 9 × 9 stones
  assert.equal(grid.centres.length, 81);
});

test('stones closer than 0.85 pitch are dropped', () => {
  const kept = M.thin([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 5, y: 0 }], 4);
  assert.deepEqual(kept.map((p) => p.x), [0, 5]);
});

test('apply: holes, frame, kept design, errors', () => {
  const r = M.apply({ ...P, frame: true }, [{ id: 'a', subs: [square(0, 0, 42)] }]);
  assert.equal(r.objects.length, 2);
  assert.equal(r.objects[0].subs.length, 40);
  const f = bbox(r.objects[1].subs);
  near(f.x1 - f.x0, 42 + 3.2 + 20, 1e-3);
  assert.equal(M.apply({ ...P, keepDesign: true }, [{ id: 'a', subs: [square(0, 0, 40)] }]).objects.length, 2);
  assert.equal(M.apply(P, [{ id: 'a', subs: [] }]).issues[0].code, 'no-shapes');
  assert.equal(M.apply({ ...P, layout: 'fill', inset: 30 }, [{ id: 'a', subs: [square(0, 0, 40)] }]).issues[0].code, 'no-room');
  assert.equal(M.apply({ ...P, layout: 'grid', stone: 'custom', stoneSize: 1, allowance: 0, gap: 0 }, [{ id: 'a', subs: [square(0, 0, 400)] }]).issues[0].code, 'too-many');
});
