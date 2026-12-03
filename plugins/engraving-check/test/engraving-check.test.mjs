// Node tests for plugins/engraving-check (analyzer): loads the built dist/engraving-check.js in a sandbox with
// host.context("estimate") stubbed, and checks DPI against the line interval, contrast from the gray data, dark
// share, layer checks, fill areas and lines, engrave time shares, table, marks and determinism.
// Run: npm run pack -- plugins/engraving-check && node --test plugins/engraving-check/test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const dir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(resolve(dir, 'plugin.json'), 'utf8'));
const spec = manifest.plugins[0];
const code = readFileSync(resolve(dir, 'dist/engraving-check.js'), 'utf8');

const ESTIMATE = {
  seconds: 612.4, laserSeconds: 455, travelSeconds: 120.2, engraveSeconds: 300, cutSeconds: 155, cutLength: 2124.4, rapidLength: 840,
  bounds: { x0: 0, y0: 0, x1: 100, y1: 100 },
  layers: [{ layer: 0, name: 'Cut', seconds: 155 }, { layer: 1, name: 'Engrave', seconds: 100 }],
  energy: { kWh: 0.031, cost: 0.02, currency: 'EUR' },
};

function load(estimate = ESTIMATE) {
  const calls = [];
  const sandbox = { host: { context: (what) => (calls.push(what), what === 'estimate' ? estimate : null) } };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  // The app gets the answer as JSON; the round trip also gives plain objects of this realm for deepEqual
  return { plugin: { apply: (input) => JSON.parse(JSON.stringify(sandbox.plugin.apply(input))) }, calls };
}
const defaults = (o = {}) => ({ ...Object.fromEntries(spec.params.map((p) => [p.key, p.def])), ...o });
const gray = (w, h, f) => {
  const b = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b[y * w + x] = f(x, y);
  return { width: w, height: h, data: b.toString('base64') };
};
const image = (id, layer, x, y, w, h, meta) => ({
  id, kind: 'image', layer, bounds: { x0: x, y0: y, x1: x + w, y1: y + h },
  image: { widthMm: w, heightMm: h, pxW: 100, pxH: 100, ...meta },
});
const sq = (x, y, w, h) => ({ closed: true, nodes: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] });

const LAYERS = [
  { index: 0, name: 'Cut', output: true, mode: 'line', layerType: 'cut', speed: 600, power: 80, minPower: 0, passes: 1, interval: null, air: true, material: null },
  { index: 1, name: 'Engrave', output: true, mode: 'fill', layerType: 'engrave', speed: 3000, power: 30, minPower: 0, passes: 1, interval: 0.1, air: false, material: null },
  { index: 2, name: 'Off', output: false, mode: 'fill', layerType: 'engrave', speed: 3000, power: 30, minPower: 0, passes: 1, interval: 0.1, air: false, material: null },
];
const OBJECTS = [
  // Half black, half white at 300 DPI on a 0.1 mm interval (254 lines/inch): fine
  image('A', 1, 0, 0, 40, 30, { dpi: 300, darkShare: 0.5, meanGray: 128, gray: gray(20, 10, (x) => (x < 10 ? 0 : 255)) }),
  // 100 DPI, flat gray and nearly all dark
  image('B', 1, 50, 0, 10, 10, { dpi: 100, darkShare: 0.95, meanGray: 128, gray: gray(8, 8, () => 128) }),
  // On the cut layer and nearly white
  image('C', 0, 70, 0, 10, 10, { dpi: 300, darkShare: 0.01, meanGray: 250 }),
  // On a layer without output
  image('D', 2, 0, 50, 10, 10, { dpi: 300, darkShare: 0.5, meanGray: 128 }),
  // Far more resolution than the interval engraves
  image('E', 1, 20, 50, 10, 10, { dpi: 1000, darkShare: 0.5, meanGray: 128 }),
  // Filled square 10 × 20 with a 4 × 4 hole on the fill layer
  { id: 'F', kind: 'path', layer: 1, bounds: { x0: 40, y0: 40, x1: 50, y1: 60 }, subs: [sq(40, 40, 10, 20), sq(43, 43, 4, 4)] },
  // A cut outline: not engraved by fill, ignored
  { id: 'G', kind: 'path', layer: 0, bounds: { x0: 0, y0: 80, x1: 10, y1: 90 }, subs: [sq(0, 80, 10, 10)] },
];
const run = (params = {}, objects = OBJECTS, estimate = ESTIMATE) =>
  load(estimate).plugin.apply({ params: defaults(params), scope: 'selection', objects, layers: LAYERS });
const rowOf = (r, id) => r.table.rows.find((row) => row[0].values.id === id);
const col = (r, key) => r.table.columns.findIndex((c) => c.code === `col.${key}`);
const issue = (r, code) => r.issues.find((i) => i.code === code);

test('manifest: analyzer fields, every code has en/de/it texts', () => {
  assert.equal(spec.type, 'analyzer');
  assert.deepEqual(spec.accepts, ['images', 'paths']);
  assert.equal(spec.imagePixels, true);
  assert.deepEqual(spec.scopes, ['selection', 'page', 'document']);
  assert.deepEqual(spec.context, ['estimate']);
  assert.equal(manifest.minApp, '2.9.18');
  for (const lang of ['en', 'de', 'it']) {
    const t = spec.texts[lang];
    assert.deepEqual(Object.keys(t).sort(), Object.keys(spec.texts.en).sort(), lang);
    for (const p of spec.params) assert.ok(t[p.key], `${lang} ${p.key}`);
  }
  const r = run({ ignoreNonOutput: false });
  const codes = new Set();
  const walk = (x) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') {
      if (typeof x.code === 'string') codes.add(x.code);
      Object.values(x).forEach(walk);
    }
  };
  walk(r);
  for (const c of codes) assert.ok(spec.texts.en[c], `missing text ${c}`);
});

test('images: DPI against lines per inch, contrast, dark share, cut layer', () => {
  const r = run();
  assert.equal(r.table.columns.length, 12);
  for (const row of r.table.rows) assert.equal(row.length, 12);
  const a = rowOf(r, 'A');
  assert.equal(a[col(r, 'dpi')], 300);
  assert.equal(a[col(r, 'lpi')], 254);
  assert.equal(a[col(r, 'dark')], 50);
  assert.equal(a[col(r, 'contrast')], 100);
  assert.deepEqual(a[col(r, 'size')], { code: 'size', values: { w: 40, h: 30 } });
  assert.deepEqual(a[col(r, 'layer')], { code: 'layer', values: { index: '1', name: 'Engrave' } });
  assert.deepEqual(a[col(r, 'verdict')], { code: 'verdict.ok' });
  const b = rowOf(r, 'B');
  assert.equal(b[col(r, 'contrast')], 0);
  assert.deepEqual(b[col(r, 'notes')], [{ code: 'note.low-dpi' }, { code: 'sep' }, { code: 'note.low-contrast' }, { code: 'sep' }, { code: 'note.too-dark' }]);
  assert.deepEqual(b[col(r, 'verdict')], { code: 'verdict.warn' });
  const c = rowOf(r, 'C');
  assert.deepEqual(c[col(r, 'contrast')], { code: 'na' });
  assert.deepEqual(c[col(r, 'lpi')], { code: 'na' });
  assert.deepEqual(c[col(r, 'notes')], [{ code: 'note.cut-layer' }, { code: 'sep' }, { code: 'note.too-light' }]);
  assert.deepEqual(c[col(r, 'verdict')], { code: 'verdict.error' });
  assert.deepEqual(rowOf(r, 'E')[col(r, 'notes')], [{ code: 'note.wasted-dpi' }]);
  assert.equal(rowOf(r, 'D'), undefined, 'non-output layer skipped by default');
  assert.equal(rowOf(r, 'G'), undefined, 'cut outline ignored');
  assert.deepEqual(issue(r, 'issue.low-dpi'), { key: 'minDpiFactor', level: 'warn', code: 'issue.low-dpi', values: { n: 1 } });
  assert.deepEqual(issue(r, 'issue.low-contrast'), { key: 'minContrast', level: 'warn', code: 'issue.low-contrast', values: { n: 1 } });
  assert.equal(issue(r, 'issue.cut-layer').level, 'error');
  assert.equal(issue(r, 'issue.wasted-dpi'), undefined, 'issues have no info level');
  assert.deepEqual(r.info.find(([k]) => k.code === 'info.wasted-dpi'), [{ code: 'info.wasted-dpi' }, '1']);
  for (const i of r.issues) assert.ok(i.level === 'warn' || i.level === 'error', i.code);
  assert.equal(issue(r, 'issue.too-dark').values.n, 1);
  assert.equal(issue(r, 'issue.too-light').values.n, 1);
  assert.deepEqual(r.marks, [{ id: 'B', level: 'warn' }, { id: 'C', level: 'error' }, { id: 'E', level: 'info' }]);
});

test('parameters: DPI factor and contrast thresholds, non-output layers', () => {
  // 300 DPI < 254 × 1.25
  assert.equal(issue(run({ minDpiFactor: 1.25 }), 'issue.low-dpi').values.n, 2);
  assert.equal(issue(run({ minContrast: 0 }), 'issue.low-contrast'), undefined);
  const r = run({ ignoreNonOutput: false });
  assert.deepEqual(rowOf(r, 'D')[col(r, 'notes')], [{ code: 'note.no-output' }]);
  assert.equal(issue(r, 'issue.no-output').values.n, 1);
  const skipped = run().info.find(([k]) => k.code === 'info.skipped');
  assert.deepEqual(skipped, [{ code: 'info.skipped' }, '1']);
});

test('filled shape: even-odd area, fill lines, layer time shared by area', () => {
  const r = run();
  const f = rowOf(r, 'F');
  assert.equal(f[col(r, 'area')], 184);
  assert.equal(f[col(r, 'lines')], 200);
  assert.deepEqual(f[col(r, 'dpi')], { code: 'na' });
  // Layer 1: 100 s over A 1200 mm², B 100, E 100, F 184
  const total = 1200 + 100 + 100 + 184;
  assert.equal(rowOf(r, 'A')[col(r, 'time')], Math.round((100 * 1200) / total * 10) / 10);
  assert.equal(f[col(r, 'time')], Math.round((100 * 184) / total * 10) / 10);
  // C on the cut layer gets its whole layer time
  assert.equal(rowOf(r, 'C')[col(r, 'time')], 155);
  assert.deepEqual(r.info.find(([k]) => k.code === 'info.job'), [{ code: 'info.job' }, { code: 'duration', values: { m: '10', s: '12' } }]);
  assert.deepEqual(r.info.find(([k]) => k.code === 'info.engrave'), [{ code: 'info.engrave' }, { code: 'duration', values: { m: '4', s: '15' } }]);
  assert.deepEqual(r.info.at(-1), [{ code: 'info.result' }, { code: 'verdict.error' }]);
});

test('contrast uses the 5th and 95th percentile of the gray values', () => {
  // A gradient 0 … 99 over 100 pixels: 5th percentile 4, 95th 94
  const r = run({}, [image('H', 1, 0, 0, 10, 10, { dpi: 300, darkShare: 0.5, meanGray: 50, gray: gray(100, 1, (x) => x) })]);
  assert.equal(rowOf(r, 'H')[col(r, 'contrast')], Math.round((90 / 255) * 100));
});

test('no estimate, nothing to check, estimate context requested, deterministic', () => {
  const none = run({}, OBJECTS, null);
  assert.equal(issue(none, 'no-estimate').level, 'warn');
  assert.deepEqual(rowOf(none, 'A')[col(none, 'time')], { code: 'na' });
  assert.equal(issue(run({}, [OBJECTS[6]]), 'nothing').level, 'warn');
  const { plugin, calls } = load();
  const input = { params: defaults(), scope: 'document', objects: OBJECTS, layers: LAYERS };
  const one = JSON.stringify(plugin.apply(input));
  assert.deepEqual(calls, ['estimate']);
  assert.equal(JSON.stringify(load().plugin.apply(input)), one);
});
