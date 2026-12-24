import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const src = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'monogram-'));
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

// Boolean stub: union answers both operands (enough to count parts and check the layout)
host.boolean = (q) => [...q.a, ...(q.b ?? [])];
host.offset = (q) => q.subs;
const P = defaults();

test('classic layout: side letters at the ratio of the large one, centred on it', () => {
  assert.deepEqual(M.letters(P), [{ ch: 'A', h: 36 }, { ch: 'W', h: 60 }, { ch: 'M', h: 36 }]);
  assert.deepEqual(M.letters({ ...P, style: 'single' }), [{ ch: 'W', h: 60 }]);
  assert.equal(M.letters({ ...P, style: 'equal', middle: '' }).length, 2);
  const L = M.setLetters(P);
  assert.equal(L.groups.length, 3);
  const big = bbox(L.groups[1]), side = bbox(L.groups[0]);
  near(big.y1 - big.y0, 60, 0.5);
  near(side.y1 - side.y0, 36, 0.5);
  near((side.y0 + side.y1) / 2, (big.y0 + big.y1) / 2, 0.5);
  const all = bbox(L.subs);
  near((all.x0 + all.x1) / 2, 0, 0.5);
});

test('frames: the letters reach into a circle by the (negative) gap, others enclose them', () => {
  const m = M.monogram(P);
  // Band of 3 mm: outer and inner outline
  assert.equal(m.frame.length, 2);
  const reach = Math.max(...m.letters.flatMap((s) => samples(s)).map((p) => Math.hypot(p.x, p.y)));
  near(m.outerSize, reach - 2 + 3, 0.05);
  for (const frame of ['square', 'diamond', 'hexagon']) {
    const f = M.monogram({ ...P, frame, frameGap: 2 });
    const inner = bbox([f.frame[1]]), l = bbox(f.letters);
    assert.ok(inner.x0 < l.x0 && inner.x1 > l.x1 && inner.y0 < l.y0 && inner.y1 > l.y1, frame);
  }
  assert.equal(M.monogram({ ...P, frame: 'double' }).frame.length, 4);
});

test('outputs and problems', () => {
  assert.equal(M.generate(P).parts.length, 1);
  const layered = M.generate({ ...P, output: 'layered' });
  assert.deepEqual(layered.parts.map((p) => p.key), ['monogram', 'plate']);
  assert.ok(layered.parts[1].at.x > bbox(layered.parts[0].subs).x1);
  assert.equal(M.validate({ ...P, first: '', last: '', middle: '' })[0].code, 'no-letters');
  assert.ok(M.validate({ ...P, last: 'Winter' }).some((i) => i.code === 'one-letter'));
  assert.ok(M.validate({ ...P, output: 'engrave', last: '€' }).some((i) => i.code === 'missing-char'));
});
