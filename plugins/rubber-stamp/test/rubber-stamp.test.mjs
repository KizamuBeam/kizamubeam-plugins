import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const src = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'rubber-stamp-'));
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

// Boolean and offset stubs that record what the tool asks for and answer with the first operand (geometry of the
// real operations is the app's; here the order of operations and the plate are checked)
const calls = [];
host.boolean = (q) => (calls.push(q.op), q.a);
host.offset = (q) => (calls.push(`offset ${q.delta}`), q.subs);
const P = defaults();
const L = { closed: true, nodes: [{ x: 10, y: 10 }, { x: 14, y: 10 }, { x: 14, y: 26 }, { x: 22, y: 26 }, { x: 22, y: 30 }, { x: 10, y: 30 }] };

test('mirror: same bounds, left and right swapped, turning direction kept', () => {
  const [m] = M.mirrorX([L], 16);
  assert.deepEqual(M.bounds([m]), M.bounds([L]));
  assert.ok(m.nodes.some((n) => n.x === 22 && n.y === 10));
  const area = (s) => s.nodes.reduce((a, p, i) => { const q = s.nodes[(i + 1) % s.nodes.length]; return a + p.x * q.y - q.x * p.y; }, 0);
  assert.equal(Math.sign(area(m)), Math.sign(area(L)));
});

test('plates: rectangle grown by the margin, ellipse and circle through its corners', () => {
  const b = M.bounds([L]);
  const rect = M.bounds(M.plate({ ...P, margin: 3 }, [L], b));
  near(rect.x1 - rect.x0, 12 + 6, 1e-9);
  near(rect.y1 - rect.y0, 20 + 6, 1e-9);
  const e = M.bounds(M.plate({ ...P, shape: 'ellipse', margin: 3 }, [L], b));
  near(e.x1 - e.x0, 18 * Math.SQRT2, 1e-3);
  near(e.y1 - e.y0, 26 * Math.SQRT2, 1e-3);
  const c = M.bounds(M.plate({ ...P, shape: 'circle', margin: 3 }, [L], b));
  near(c.x1 - c.x0, 2 * (Math.hypot(6, 10) + 3), 1e-3);
});

test('raised stamp: shoulder grown by its width, background = plate minus the grown design', () => {
  calls.length = 0;
  const s = M.stamp(P, [{ subs: [L] }]);
  assert.deepEqual(calls, ['union', 'offset 0.8', 'difference', 'intersection', 'difference']);
  near(s.size.w, 18);
  near(s.size.h, 26);
  calls.length = 0;
  M.stamp({ ...P, shoulder: 0, border: true }, [{ subs: [L] }]);
  assert.deepEqual(calls, ['union', 'offset -1.2', 'difference', 'union', 'difference']);
});

test('negative stamp engraves the design itself; apply lists the objects', () => {
  calls.length = 0;
  M.stamp({ ...P, mode: 'negative' }, [{ subs: [L] }]);
  assert.deepEqual(calls, ['union', 'intersection']);
  const r = M.apply(P, [{ id: 'a', subs: [L] }]);
  assert.equal(r.objects.length, 3);
  assert.ok(r.objects.every((o) => o.from === 'a'));
  assert.equal(M.apply({ ...P, cutLine: false, shoulder: 0 }, [{ id: 'a', subs: [L] }]).objects.length, 1);
  assert.equal(M.apply(P, [{ id: 'a', subs: [{ closed: false, nodes: [{ x: 0, y: 0 }, { x: 5, y: 0 }] }] }]).issues[0].code, 'no-closed');
});
