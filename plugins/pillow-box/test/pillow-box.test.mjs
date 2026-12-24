import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const src = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'pillow-box-'));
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

host.context = (what) => (what === 'workArea' ? { width: 400, height: 300 } : null);
const P = defaults();

test('net: two panels and the glue tab, lens ends as deep as asked', () => {
  const n = M.net(P);
  near(n.w, 2 * 70 + 12);
  near(n.h, 110 + 2 * 16);
  const b = bbox(n.cut);
  near(b.x1 - b.x0, n.w, 1e-6);
  near(b.y1 - b.y0, n.h, 1e-3);
  // Two straight side folds and four curved end folds, each bulging 16 mm into its panel
  assert.equal(n.folds.length, 6);
  for (const f of n.folds.slice(2)) {
    const fb = bbox([f]);
    near(fb.x1 - fb.x0, 70, 1e-6);
    near(fb.y1 - fb.y0, 16, 1e-3);
  }
});

test('end arcs are circular: the middle of each arc lies on the circle through its ends', () => {
  const n = M.net(P);
  const pts = samples(n.folds[2], 64);
  const R = (35 * 35 + 16 * 16) / (2 * 16);
  const a = pts[0], z = pts[pts.length - 1];
  const cx = (a.x + z.x) / 2, cy = a.y + 16 - R;
  for (const p of pts) near(Math.hypot(p.x - cx, p.y - cy), R, 0.01);
});

test('fold styles, window and problems', () => {
  const score = M.generate(P).parts[0];
  assert.equal(score.subs.length, 1);
  assert.equal(score.marks.length, 6);
  const perf = M.generate({ ...P, folds: 'perforate' }).parts[0];
  assert.ok(perf.subs.length > 50 && !perf.marks);
  assert.ok(perf.subs.slice(1).every((s) => !s.closed));
  assert.equal(M.generate({ ...P, folds: 'none' }).parts[0].marks, undefined);
  assert.equal(M.generate({ ...P, window: 'heart' }).parts[0].subs.length, 2);
  assert.deepEqual(M.validate({ ...P, depth: 40 }).map((i) => i.code), ['depth-too-large']);
  assert.deepEqual(M.validate({ ...P, window: 'circle', windowSize: 65 }).map((i) => i.code), ['window-too-large']);
  assert.deepEqual(M.validate({ ...P, width: 200, length: 300 }).map((i) => i.code), ['too-big']);
});

test('rigid material: living hinge cuts over the whole net, curved end folds stay as marks', () => {
  const calls = [];
  host.hinge = (q) => (calls.push(q), { v: 1, subs: [{ closed: false, nodes: [{ x: 0, y: 0 }, { x: 0, y: 5 }] }], info: [{ code: 'hinge-info', values: { n: 1 } }] });
  const part = M.generate({ ...P, material: 'wood' }).parts[0];
  assert.equal(calls.length, 1);
  assert.equal(calls[0].orient, 'vertical');
  assert.equal(calls[0].kind, 'diamond');
  assert.deepEqual(calls[0].area, M.net(P).cut);
  assert.equal(part.subs.length, 2);
  assert.equal(part.marks.length, 4);
  host.hinge = () => ({ v: 1, error: { code: 'hinge-too-small', values: {} } });
  assert.deepEqual(M.validate({ ...P, material: 'wood' }).map((i) => i.code), ['hinge-too-small']);
  assert.throws(() => M.generate({ ...P, material: 'wood' }), /hinge-too-small/);
});
