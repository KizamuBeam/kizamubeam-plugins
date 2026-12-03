// Node tests for plugins/parts-list: the bundled analyzer (built like the pack: one IIFE) runs in a fresh VM context
// on a hand-made analyzer input: two closed rectangles and an open line on a cut layer, one image on an engrave
// layer. Run: node --test plugins/parts-list/test/parts-list.test.mjs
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

function load() {
  const host = { context: () => { throw new Error('host-bad-input'); } };
  const sandbox = { host };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  return (input) => JSON.parse(JSON.stringify(sandbox.plugin.apply(input)));
}
const apply = load();

const rect = (x0, y0, x1, y1) => ({ closed: true, nodes: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] });
const K = 0.5522847498307934;
const circle = (cx, cy, r) => ({
  closed: true,
  nodes: [[1, 0], [0, 1], [-1, 0], [0, -1]].map(([dx, dy]) => ({
    x: cx + r * dx, y: cy + r * dy,
    cin: { x: cx + r * dx + K * r * dy, y: cy + r * dy - K * r * dx },
    cout: { x: cx + r * dx - K * r * dy, y: cy + r * dy + K * r * dx },
  })),
});
const box = (subs) => {
  const pts = subs.flatMap((s) => s.nodes);
  return { x0: Math.min(...pts.map((p) => p.x)), y0: Math.min(...pts.map((p) => p.y)), x1: Math.max(...pts.map((p) => p.x)), y1: Math.max(...pts.map((p) => p.y)) };
};
const path = (id, layer, subs, kind = 'path') => ({ id, kind, layer, bounds: box(subs), subs });
const PLY = { name: 'Plywood 3 mm', thickness: 3, kerf: 0.15 };
const LAYERS = [
  { index: 0, name: 'Cut', output: true, mode: 'line', layerType: 'cut', speed: 600, power: 80, minPower: 0, passes: 2, interval: null, air: true, material: PLY },
  { index: 1, name: 'Engrave', output: true, mode: 'fill', layerType: 'engrave', speed: 6000, power: 30, minPower: 0, passes: 1, interval: 0.1, air: false, material: PLY },
];
const IMAGE = { id: '4', kind: 'image', layer: 1, bounds: { x0: 0, y0: 50, x1: 80, y1: 110 }, image: { widthMm: 80, heightMm: 60, pxW: 945, pxH: 709, dpi: 300, darkShare: 0.42, meanGray: 151 } };
const OBJECTS = [
  IMAGE,
  path('1', 0, [rect(0, 0, 40, 30)]),
  path('2', 0, [rect(50, 0, 70, 20)]),
  path('3', 0, [{ closed: false, nodes: [{ x: 0, y: 40 }, { x: 30, y: 40 }] }]),
];
const DEF = Object.fromEntries(manifest.params.map((s) => [s.key, s.def]));
const input = (p = {}, objects = OBJECTS, layers = LAYERS) => ({ params: { ...DEF, ...p }, scope: 'selection', objects, layers });
const info = (r) => Object.fromEntries(r.info.map(([k, v]) => [k.code, v.values.v]));
const near = (a, b, eps) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`);

test('manifest: analyzer with paths and images, three scopes, no context', () => {
  assert.equal(manifest.type, 'analyzer');
  assert.deepEqual(manifest.accepts, ['paths', 'images']);
  assert.deepEqual(manifest.scopes, ['selection', 'page', 'document']);
  assert.equal(manifest.context, undefined);
});

test('one row per object, sorted by layer, sizes, areas, lengths and material', () => {
  const r = apply(input());
  assert.deepEqual(r.issues, []);
  assert.equal(r.marks, undefined);
  assert.equal(r.table.columns.length, 10);
  assert.deepEqual(r.table.rows, [
    [1, 1, { code: 'kind.path' }, 'Cut', 40, 30, 1200, 140, { code: 'state.closed' }, 'Plywood 3 mm'],
    [2, 1, { code: 'kind.path' }, 'Cut', 20, 20, 400, 80, { code: 'state.closed' }, 'Plywood 3 mm'],
    [3, 1, { code: 'kind.path' }, 'Cut', 30, 0, 0, 30, { code: 'state.open' }, 'Plywood 3 mm'],
    [4, 1, { code: 'kind.image' }, 'Engrave', 80, 60, 4800, 0, { code: 'state.none' }, 'Plywood 3 mm'],
  ]);
  assert.deepEqual(info(r), { 'info.objects': 4, 'info.rows': 4, 'info.length': 250, 'info.area': 6400 });
});

test('identical parts are grouped with a count; same size on another layer stays apart', () => {
  const objects = [...OBJECTS, path('5', 0, [rect(100, 0, 120.005, 20)]), path('6', 1, [rect(100, 40, 120, 60)]), path('7', 0, [rect(0, 0, 20, 20.02)])];
  const r = apply(input({ sort: 'input' }, objects));
  const rows = r.table.rows.map((row) => [row[1], row[3], row[4], row[5]]);
  assert.deepEqual(rows, [
    [1, 'Engrave', 80, 60],
    [1, 'Cut', 40, 30],
    [2, 'Cut', 20, 20],
    [1, 'Cut', 30, 0],
    [1, 'Engrave', 20, 20],
    [1, 'Cut', 20, 20.02],
  ]);
  assert.equal(info(r)['info.objects'], 7);
  assert.equal(info(r)['info.rows'], 6);
  const flat = apply(input({ group: false, sort: 'input' }, objects));
  assert.equal(flat.table.rows.length, 7);
  assert.ok(flat.table.rows.every((row) => row[1] === 1));
});

test('sort by size puts the largest bounding box first', () => {
  const r = apply(input({ sort: 'size' }));
  assert.deepEqual(r.table.rows.map((row) => [row[0], row[4], row[5]]), [[1, 80, 60], [2, 40, 30], [3, 20, 20], [4, 30, 0]]);
});

test('holes subtract, islands in holes add; Bézier circles measured closely', () => {
  const ring = path('8', 0, [rect(0, 0, 40, 30), rect(10, 10, 20, 20), rect(12, 12, 18, 18)]);
  const disc = path('9', 0, [circle(100, 100, 10)]);
  const mixed = path('10', 0, [rect(0, 0, 10, 10), { closed: false, nodes: [{ x: 0, y: 20 }, { x: 10, y: 20 }] }]);
  const r = apply(input({ sort: 'input' }, [ring, disc, mixed], [{ ...LAYERS[0], name: '', material: null }]));
  const [a, b, c] = r.table.rows;
  assert.equal(a[6], 1200 - 100 + 36);
  assert.equal(a[7], 140 + 40 + 24);
  assert.deepEqual(a[3], { code: 'layer.n', values: { n: 1 } });
  assert.deepEqual(a[9], { code: 'material.none' });
  near(b[6], Math.PI * 100, 0.2);
  near(b[7], 2 * Math.PI * 10, 0.05);
  assert.deepEqual(c[8], { code: 'state.mixed' });
  assert.equal(c[6], 100);
});

test('empty input is an error; two runs give identical results', () => {
  assert.deepEqual(apply(input({}, [])).issues.map((i) => i.code), ['empty']);
  assert.equal(JSON.stringify(load()(input({ sort: 'size' }))), JSON.stringify(load()(input({ sort: 'size' }))));
});

test('every text code the plugin emits has en, de and it texts', () => {
  const objects = [...OBJECTS, path('5', 0, [rect(0, 0, 10, 10), { closed: false, nodes: [{ x: 0, y: 20 }, { x: 10, y: 20 }] }], 'text'), path('6', 0, [rect(0, 0, 5, 5)], 'gen')];
  const results = [apply(input({}, objects)), apply(input({}, [])), apply(input({}, objects, [{ ...LAYERS[0], name: '', material: null }]))];
  const found = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      if (typeof v.code === 'string') found.add(v.code);
      Object.values(v).forEach(walk);
    }
  };
  walk(results);
  found.add('truncated');
  for (const lang of ['en', 'de', 'it']) {
    for (const c of found) assert.ok(manifest.texts[lang][c], `${lang}: ${c}`);
    for (const s of manifest.params) {
      assert.ok(manifest.texts[lang][s.key], `${lang}: ${s.key}`);
      if (s.title) assert.ok(manifest.texts[lang][s.title], `${lang}: ${s.title}`);
      for (const o of s.options ?? []) assert.ok(manifest.texts[lang][`${s.key}.${o}`], `${lang}: ${s.key}.${o}`);
    }
  }
});
