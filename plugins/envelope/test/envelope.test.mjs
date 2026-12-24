import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const src = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'envelope-'));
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

test('C6: pocket 162 × 114 mm, flaps by their percentages, folds around the pocket', () => {
  assert.deepEqual(M.pocket(P), { w: 162, h: 114 });
  const n = M.net(P);
  near(n.w, 162 * 1.32, 1e-6);
  // The pointed flap's rounded tip ends a little short of 45 % of the height
  assert.ok(n.h < 114 * 1.95 && n.h > 114 * 1.95 - 3);
  near(M.net({ ...P, flap: 'straight' }).h, 114 * 1.95, 1e-6);
  const b = bbox(n.cut);
  near(b.x1 - b.x0, n.w, 1e-6);
  near(b.y1 - b.y0, n.h, 0.01);
  const fb = bbox(n.folds);
  near(fb.x1 - fb.x0, 162);
  near(fb.y1 - fb.y0, 114);
});

test('custom size: card plus room; every flap shape gives one closed outline', () => {
  assert.deepEqual(M.pocket({ ...P, size: 'custom', width: 148, height: 105, room: 4 }), { w: 152, h: 109 });
  for (const flap of ['pointed', 'straight', 'round']) {
    const n = M.net({ ...P, flap });
    assert.equal(n.cut.length, 1);
    assert.ok(n.cut[0].closed);
    near(bbox(n.cut).y1 - bbox(n.cut).y0, n.h, 0.01);
  }
});

test('fold styles and problems', () => {
  assert.equal(M.generate(P).parts[0].marks.length, 4);
  assert.ok(M.generate({ ...P, folds: 'perforate' }).parts[0].subs.length > 40);
  assert.deepEqual(M.validate({ ...P, flap: 'round', flapDepth: 90 }).map((i) => i.code), ['round-too-deep']);
  assert.deepEqual(M.validate({ ...P, flapDepth: 20, bottomFlap: 30 }).map((i) => i.code), ['flaps-short']);
  assert.deepEqual(M.validate({ ...P, size: 'c5' }).map((i) => i.code), ['too-big']);
});
