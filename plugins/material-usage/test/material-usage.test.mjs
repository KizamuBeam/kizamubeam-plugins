// Node tests for plugins/material-usage: the bundled analyzer (built like the pack: one IIFE) runs in a fresh VM
// context on a hand-made analyzer input: two closed rectangles and an open line on a cut layer, one image on an
// engrave layer, both layers with the same material. Run: node --test plugins/material-usage/test/material-usage.test.mjs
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
const path = (id, layer, subs, kind = 'path') => {
  const pts = subs.flatMap((s) => s.nodes);
  const bounds = { x0: Math.min(...pts.map((p) => p.x)), y0: Math.min(...pts.map((p) => p.y)), x1: Math.max(...pts.map((p) => p.x)), y1: Math.max(...pts.map((p) => p.y)) };
  return { id, kind, layer, bounds, subs };
};
const PLY = { name: 'Plywood 3 mm', thickness: 3, kerf: 0.15 };
const layer = (index, name, extra = {}) => ({ index, name, output: true, mode: 'line', layerType: 'cut', speed: 600, power: 80, minPower: 0, passes: 1, interval: null, air: true, material: PLY, ...extra });
const LAYERS = [layer(0, 'Cut'), layer(1, 'Engrave', { mode: 'fill', layerType: 'engrave', interval: 0.1 })];
const IMAGE = { id: '4', kind: 'image', layer: 1, bounds: { x0: 0, y0: 50, x1: 80, y1: 110 }, image: { widthMm: 80, heightMm: 60, pxW: 945, pxH: 709, dpi: 300, darkShare: 0.42, meanGray: 151 } };
const OBJECTS = [
  path('1', 0, [rect(0, 0, 40, 30)]),
  path('2', 0, [rect(50, 0, 70, 20)]),
  path('3', 0, [{ closed: false, nodes: [{ x: 0, y: 40 }, { x: 30, y: 40 }] }]),
  IMAGE,
];
const DEF = Object.fromEntries(manifest.params.map((s) => [s.key, s.def]));
const input = (p = {}, objects = OBJECTS, layers = LAYERS) => ({ params: { ...DEF, ...p }, scope: 'page', objects, layers });
const info = (r) => Object.fromEntries(r.info.map(([k, v]) => [k.code, v.values.v]));
const codes = (r) => (r.issues ?? []).map((i) => i.code).sort();

test('manifest: analyzer with paths and images, three scopes, no context', () => {
  assert.equal(manifest.type, 'analyzer');
  assert.deepEqual(manifest.accepts, ['paths', 'images']);
  assert.deepEqual(manifest.scopes, ['selection', 'page', 'document']);
  assert.equal(manifest.context, undefined);
});

test('one material: areas, one 600 × 400 sheet, utilisation and waste', () => {
  const r = apply(input());
  assert.deepEqual(codes(r), []);
  assert.equal(r.marks, undefined);
  assert.equal(r.table.columns.length, 8);
  // Outline: 1200 + 400 + 0 (open line) + 4800 (image); bounding area the same (the line's box has no area)
  assert.deepEqual(r.table.rows, [['Plywood 3 mm', 4, 4, 6400, 6400, 1, 2.67, 233600]]);
  assert.deepEqual(info(r), { 'info.objects': 4, 'info.parts': 4, 'info.outline': 6400, 'info.sheets': 1, 'info.utilisation': 2.67, 'info.waste': 233600 });
});

test('shelf packing on a small sheet: 100 × 80 with 2 mm spacing needs two sheets; sheet price gives costs', () => {
  // Boxes + spacing 82×62, 42×32, 22×22, 32×2 on 102×82: the image fills sheet 1 (the line fits beside it turned),
  // the two rectangles share sheet 2
  const r = apply(input({ sheetWidth: 100, sheetHeight: 80, sheetPrice: 12.5 }));
  assert.equal(r.table.columns.length, 10);
  assert.deepEqual(r.table.rows, [['Plywood 3 mm', 4, 4, 6400, 6400, 2, 40, 9600, 6.25, 25]]);
  assert.equal(info(r)['info.cost'], 25);
});

test('rotation lets a tall part fit; without it the part is too big, marked and not counted', () => {
  const tall = [path('t', 0, [rect(0, 0, 30, 70)])];
  const turned = apply(input({ sheetWidth: 100, sheetHeight: 40, spacing: 0 }, tall));
  assert.deepEqual(codes(turned), []);
  assert.equal(turned.table.rows[0][5], 1);
  const fixed = apply(input({ sheetWidth: 100, sheetHeight: 40, spacing: 0, rotate: false }, tall));
  assert.deepEqual(codes(fixed), ['too-big']);
  assert.deepEqual(fixed.issues[0].values, { n: 1 });
  assert.deepEqual(fixed.marks, [{ id: 't', level: 'warn' }]);
  assert.equal(fixed.table.rows[0][5], 0);
});

test('objects inside a part belong to it unless switched off', () => {
  const objects = [...OBJECTS, path('5', 0, [rect(5, 5, 15, 10)], 'text')];
  const on = apply(input({}, objects));
  assert.deepEqual(on.table.rows[0].slice(0, 4), ['Plywood 3 mm', 5, 4, 6400]);
  const off = apply(input({ nested: false }, objects));
  assert.deepEqual(off.table.rows[0].slice(0, 4), ['Plywood 3 mm', 5, 5, 6450]);
});

test('materials are separate rows sorted by name, no material last; non-output layers left out', () => {
  const layers = [layer(0, 'Cut', { material: { name: 'Acrylic 3 mm', thickness: 3, kerf: 0.1 } }), layer(1, 'Engrave', { material: null }), layer(2, 'Guide', { output: false })];
  const objects = [...OBJECTS, path('6', 2, [rect(0, 0, 500, 500)])];
  const r = apply(input({}, objects, layers));
  assert.deepEqual(r.table.rows.map((row) => [row[0], row[1], row[3]]), [['Acrylic 3 mm', 3, 1600], [{ code: 'material.none' }, 1, 4800]]);
  assert.equal(info(r)['info.skipped'], 1);
  assert.equal(info(r)['info.sheets'], 2);
});

test('empty input is an error; two runs give identical results', () => {
  assert.deepEqual(codes(apply(input({}, []))), ['empty']);
  const p = { sheetWidth: 100, sheetHeight: 80 };
  assert.equal(JSON.stringify(load()(input(p))), JSON.stringify(load()(input(p))));
});

test('every text code the plugin emits has en, de and it texts', () => {
  const layers = [layer(0, 'Cut', { material: null }), layer(1, 'Engrave', { output: false })];
  const results = [
    apply(input({ sheetPrice: 5 })), apply(input({}, [])), apply(input({ sheetWidth: 10, sheetHeight: 10 })),
    apply(input({}, OBJECTS, layers)), apply(input({}, [IMAGE], layers)),
  ];
  const found = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      if (typeof v.code === 'string') found.add(v.code);
      Object.values(v).forEach(walk);
    }
  };
  walk(results);
  for (const c of ['too-big', 'no-output', 'info.skipped', 'material.none', 'col.cost']) assert.ok(found.has(c), c);
  for (const lang of ['en', 'de', 'it']) {
    for (const c of found) assert.ok(manifest.texts[lang][c], `${lang}: ${c}`);
    for (const s of manifest.params) {
      assert.ok(manifest.texts[lang][s.key], `${lang}: ${s.key}`);
      if (s.title) assert.ok(manifest.texts[lang][s.title], `${lang}: ${s.title}`);
    }
  }
});
