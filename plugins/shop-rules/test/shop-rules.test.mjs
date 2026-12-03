// Node tests for plugins/shop-rules (analyzer): loads the built dist/shop-rules.js in a sandbox with
// host.context("workArea") and host.context("material") stubbed, and checks every rule on a hand-made job
// (duplicate, open line on a cut layer, tiny shape, small hole, object outside the work area, low-DPI image, layer
// without output, many nodes), the table, marks, the summary and determinism.
// Run: npm run pack -- plugins/shop-rules && node --test plugins/shop-rules/test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const dir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(resolve(dir, 'plugin.json'), 'utf8'));
const spec = manifest.plugins[0];
const code = readFileSync(resolve(dir, 'dist/shop-rules.js'), 'utf8');

const WORK = { width: 300, height: 200 };
function load(ctx = { workArea: WORK, material: null }) {
  const calls = [];
  const sandbox = { host: { context: (what) => (calls.push(what), ctx[what] ?? null) } };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  // The app gets the answer as JSON; the round trip also gives plain objects of this realm for deepEqual
  return { plugin: { apply: (input) => JSON.parse(JSON.stringify(sandbox.plugin.apply(input))) }, calls };
}
const defaults = (o = {}) => ({ ...Object.fromEntries(spec.params.map((p) => [p.key, p.def])), ...o });
const sq = (x, y, w, h) => ({ closed: true, nodes: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] });
const path = (id, layer, subs, bounds) => ({ id, kind: 'path', layer, bounds, subs });
const b = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });

const LAYERS = [
  { index: 0, name: 'Cut', output: true, mode: 'line', layerType: 'cut', speed: 600, power: 80, minPower: 0, passes: 1, interval: null, air: true, material: { name: 'Plywood 3 mm', thickness: 3, kerf: 0.15 } },
  { index: 1, name: 'Engrave', output: true, mode: 'fill', layerType: 'engrave', speed: 3000, power: 30, minPower: 0, passes: 1, interval: 0.1, air: false, material: null },
  { index: 2, name: 'Off', output: false, mode: 'line', layerType: 'cut', speed: 600, power: 80, minPower: 0, passes: 1, interval: null, air: true, material: null },
];
// A closed shape 10 mm wide whose top is a Bézier bulge 3 mm high (its handles reach 4 mm): flattened bounds 10 × 3
const bulge = {
  closed: true,
  nodes: [{ x: 100, y: 50, cout: { x: 100, y: 46 } }, { x: 110, y: 50, cin: { x: 110, y: 46 } }],
};
const many = { closed: true, nodes: Array.from({ length: 24 }, (_, i) => ({ x: 150 + 10 * Math.cos((i * Math.PI) / 12), y: 100 + 10 * Math.sin((i * Math.PI) / 12) })) };
const OBJECTS = [
  path('A', 0, [sq(10, 10, 20, 20), sq(15, 15, 0.5, 0.5)], b(10, 10, 30, 30)),
  path('B', 0, [sq(10, 10, 20, 20), sq(15, 15, 0.5, 0.5)], b(10, 10, 30.005, 30)),
  path('C', 0, [{ closed: false, nodes: [{ x: 40, y: 10 }, { x: 60, y: 10 }] }], b(40, 10, 60, 10)),
  path('D', 0, [sq(70, 10, 0.2, 0.2)], b(70, 10, 70.2, 10.2)),
  path('E', 0, [sq(290, 10, 20, 20)], b(290, 10, 310, 30)),
  { id: 'F', kind: 'image', layer: 1, bounds: b(10, 50, 60, 100), image: { widthMm: 50, heightMm: 50, pxW: 197, pxH: 197, dpi: 100, darkShare: 0.4, meanGray: 150 } },
  path('G', 2, [sq(10, 120, 20, 20)], b(10, 120, 30, 140)),
  path('H', 1, [bulge], b(100, 47, 110, 50)),
  path('I', 1, [many], b(140, 90, 160, 110)),
];
const run = (params = {}, objects = OBJECTS, ctx) =>
  load(ctx).plugin.apply({ params: defaults(params), scope: 'selection', objects, layers: LAYERS });
const found = (r, rule) => r.table.rows.filter((row) => row[0].code === `rule.${rule}`).map((row) => row[2].values.id);
const rowOf = (r, rule, id) => r.table.rows.find((row) => row[0].code === `rule.${rule}` && row[2].values.id === id);
const issue = (r, rule) => r.issues.find((i) => i.code === `issue.${rule}`);
const infoOf = (r, code) => r.info.find(([k]) => k.code === code)?.[1];

test('manifest: analyzer fields, every code has en/de/it texts', () => {
  assert.equal(spec.type, 'analyzer');
  assert.deepEqual(spec.accepts, ['paths', 'images']);
  assert.deepEqual(spec.scopes, ['selection', 'page', 'document']);
  assert.deepEqual(spec.context, ['workArea', 'material']);
  assert.equal(manifest.minApp, '2.9.18');
  for (const lang of ['en', 'de', 'it']) {
    assert.deepEqual(Object.keys(spec.texts[lang]).sort(), Object.keys(spec.texts.en).sort(), lang);
    for (const p of spec.params) assert.ok(spec.texts[lang][p.key], `${lang} ${p.key}`);
  }
  const codes = new Set();
  const walk = (x) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') {
      if (typeof x.code === 'string') codes.add(x.code);
      Object.values(x).forEach(walk);
    }
  };
  walk(run({ maxNodes: 10 }));
  walk(run({}, [], { workArea: null }));
  for (const c of codes) assert.ok(spec.texts.en[c], `missing text ${c}`);
});

test('every rule finds its objects with the defaults', () => {
  const r = run();
  assert.deepEqual(found(r, 'outside'), ['E']);
  assert.deepEqual(found(r, 'open-cut'), ['C']);
  assert.deepEqual(found(r, 'duplicate'), ['B']);
  // Auto detail size on the cut layer: 2 × kerf 0.15 = 0.3 mm
  assert.deepEqual(found(r, 'detail'), ['D']);
  assert.deepEqual(found(r, 'hole'), ['A', 'B']);
  assert.deepEqual(found(r, 'tiny'), ['D']);
  assert.deepEqual(found(r, 'image-dpi'), ['F']);
  assert.deepEqual(found(r, 'nodes'), []);
  assert.deepEqual(found(r, 'non-output'), ['G']);
  assert.deepEqual(rowOf(r, 'duplicate', 'B')[4], { code: 'd.duplicate', values: { id: 'A' } });
  assert.deepEqual(rowOf(r, 'detail', 'D')[4], { code: 'd.detail', values: { n: 1, size: { code: 'mm', values: { v: 0.2 } }, min: { code: 'mm', values: { v: 0.3 } } } });
  assert.deepEqual(rowOf(r, 'hole', 'A')[4], { code: 'd.hole', values: { n: 1, size: { code: 'mm', values: { v: 0.5 } } } });
  assert.deepEqual(rowOf(r, 'outside', 'E')[4], { code: 'd.outside', values: { x0: 290, y0: 10, x1: 310, y1: 30 } });
  assert.deepEqual(rowOf(r, 'outside', 'E')[3], { code: 'layer', values: { index: '0', name: 'Cut' } });
  assert.deepEqual(rowOf(r, 'image-dpi', 'F')[4], { code: 'd.dpi', values: { dpi: 100 } });
  assert.deepEqual(rowOf(r, 'outside', 'E')[1], { code: 'level.error' });
  assert.deepEqual(r.table.columns.map((c) => c.code), ['col.rule', 'col.level', 'col.object', 'col.layer', 'col.detail']);
  for (const row of r.table.rows) assert.equal(row.length, 5);
  assert.deepEqual(issue(r, 'outside'), { key: 'outside', level: 'error', code: 'issue.outside', values: { n: 1 } });
  assert.deepEqual(issue(r, 'hole'), { key: 'holeMin', level: 'warn', code: 'issue.hole', values: { n: 2 } });
  assert.equal(issue(r, 'non-output'), undefined, 'issues have no info level');
  assert.deepEqual(infoOf(r, 'rule.non-output'), '1');
  for (const i of r.issues) assert.ok(i.level === 'warn' || i.level === 'error', i.code);
  assert.deepEqual(r.marks, [
    { id: 'A', level: 'warn' }, { id: 'B', level: 'warn' }, { id: 'C', level: 'warn' }, { id: 'D', level: 'warn' },
    { id: 'E', level: 'error' }, { id: 'F', level: 'warn' }, { id: 'G', level: 'info' },
  ]);
  assert.deepEqual(infoOf(r, 'info.objects'), '9');
  assert.deepEqual(infoOf(r, 'info.checks'), '9');
  assert.deepEqual(infoOf(r, 'info.findings'), String(r.table.rows.length));
  assert.deepEqual(infoOf(r, 'info.work-area'), { code: 'd.size', values: { w: 300, h: 200 } });
  assert.deepEqual(infoOf(r, 'info.result'), { code: 'result.fail' });
});

test('thresholds: Bézier outlines are measured flattened, node limit, DPI, auto detail without kerf', () => {
  // The bulge is 3 mm high (its handles reach 4 mm)
  assert.deepEqual(found(run({ detailMin: 3.1 }), 'detail').includes('H'), true);
  assert.deepEqual(found(run({ detailMin: 2.9 }), 'detail').includes('H'), false);
  const r = run({ maxNodes: 20 });
  assert.deepEqual(found(r, 'nodes'), ['I']);
  assert.deepEqual(rowOf(r, 'nodes', 'I')[4], { code: 'd.nodes', values: { n: 24 } });
  assert.deepEqual(found(run({ minDpi: 100 }), 'image-dpi'), []);
  // Same tiny shape on the fill layer (no material): 0.5 mm default; with a material context kerf 0.1: 0.2 mm
  const tiny = [path('T', 1, [sq(0, 0, 0.25, 0.25)], b(0, 0, 0.25, 0.25))];
  assert.deepEqual(found(run({}, tiny), 'detail'), ['T']);
  assert.deepEqual(found(run({}, tiny, { workArea: WORK, material: { kerf: 0.1 } }), 'detail'), []);
});

test('switches turn rules off; unknown work area; empty job passes nothing', () => {
  const off = Object.fromEntries(['detail', 'hole', 'tiny', 'openCut', 'duplicate', 'outside', 'nonOutput', 'imageDpi', 'nodes'].map((k) => [k, false]));
  const r = run(off);
  assert.equal(r.table.rows.length, 0);
  assert.deepEqual(r.marks, []);
  assert.deepEqual(infoOf(r, 'info.checks'), '0');
  assert.deepEqual(infoOf(r, 'info.result'), { code: 'result.pass' });
  // Only info findings still pass
  assert.deepEqual(infoOf(run({ ...off, nonOutput: true }), 'info.result'), { code: 'result.pass' });
  const noArea = run({}, OBJECTS, { workArea: null });
  assert.deepEqual(found(noArea, 'outside'), []);
  assert.equal(noArea.issues.find((i) => i.code === 'no-work-area').level, 'warn');
  assert.deepEqual(infoOf(noArea, 'info.checks'), '8');
  assert.equal(run({}, []).issues[0].code, 'nothing');
});

test('duplicates need the same layer and node count; contexts requested; deterministic', () => {
  const a = path('X', 0, [sq(0, 0, 5, 5)], b(0, 0, 5, 5));
  assert.deepEqual(found(run({}, [a, { ...a, id: 'Y', layer: 1 }]), 'duplicate'), []);
  assert.deepEqual(found(run({}, [a, { ...a, id: 'Y', subs: [sq(0, 0, 5, 5), sq(1, 1, 1, 1)] }]), 'duplicate'), []);
  assert.deepEqual(found(run({}, [a, { ...a, id: 'Y', bounds: b(0, 0, 5.02, 5) }]), 'duplicate'), []);
  assert.deepEqual(found(run({}, [a, { ...a, id: 'Y' }, { ...a, id: 'Z' }]), 'duplicate'), ['Y', 'Z']);
  const { plugin, calls } = load();
  const input = { params: defaults(), scope: 'page', objects: OBJECTS, layers: LAYERS };
  const one = JSON.stringify(plugin.apply(input));
  assert.deepEqual(calls, ['workArea', 'material']);
  assert.equal(JSON.stringify(load().plugin.apply(input)), one);
});
