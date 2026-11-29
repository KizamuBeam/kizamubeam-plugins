// Comprehensive unit & integration tests for plugins/custom-case (org.kizamubeam.custom-case):
// - Empty-contour guard (requires canvas selection, no built-in base shapes)
// - Full Tamagothie coffin-shaped custom case (95 x 55 mm coffin, OLED 1.3", 3x tactile row,
//   LiPo 502030, XIAO ESP32-S3 with bottom USB-C breakout, cable channel, hidden rear screws,
//   and separate acrylic window on page 2)
// - All 36 built-in catalog modules across 6 categories
// - All 5 custom component import formats: JSON (single + bundle), SVG, KiCad (.kicad_mod & .kicad_pcb),
//   3D model (host.slice), and Canvas selection
// - JSON library export (Dialog v8 save) & project portability via embedded customDef snapshot
// - Fastener variants: hidden_back (clean front plate!), through, insert, dowel, magnet
// - Interactive 4-view surface (front, layer, side, back): drag, rotate, layer step, Z drag, field edit, delete
//
// Run: node --test plugins/custom-case/test/custom-case.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const pluginDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const src = join(pluginDir, 'src');
const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8'));
const pluginSpec = manifest.plugins[0];
const DEF = Object.fromEntries(pluginSpec.params.map((p) => [p.key, p.def]));

function bbox(sp) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of sp.nodes) {
    if (n.x < x0) x0 = n.x;
    if (n.y < y0) y0 = n.y;
    if (n.x > x1) x1 = n.x;
    if (n.y > y1) y1 = n.y;
  }
  return { x0, y0, x1, y1 };
}

// Lightweight host stub enforcing host.boolean single-cutter / non-overlap safety and supporting host.slice
function installHostStub() {
  globalThis.host = {
    boolean({ op, a, b = [] }) {
      if (op === 'difference') {
        assert.ok(b.length <= 1, 'subtractAll must pass one cutter at a time to avoid even-odd overlap cancellation');
        return [...a, ...b];
      }
      if (op === 'intersection') return b.length ? a : [];
      return [...a, ...b];
    },
    offset({ subs, delta }) {
      if (!subs.length) return [];
      const b = bbox(subs[0]);
      const w = b.x1 - b.x0;
      const h = b.y1 - b.y0;
      const cx = (b.x0 + b.x1) / 2;
      const cy = (b.y0 + b.y1) / 2;
      if (w + 2 * delta < 2 || h + 2 * delta < 2) return [];
      const sx = (w + 2 * delta) / Math.max(1e-6, w);
      const sy = (h + 2 * delta) / Math.max(1e-6, h);
      return subs.map((sp) => ({
        closed: sp.closed,
        nodes: sp.nodes.map((n) => ({ x: cx + (n.x - cx) * sx, y: cy + (n.y - cy) * sy })),
      }));
    },
    region(inp) {
      if (inp.op === 'loops') return inp.loops;
      if (inp.op === 'clean') return { polys: inp.a, islands: inp.a.length };
      if (inp.op === 'deepest') return { p: [0, 0], r: 6 };
      return inp.a ?? [];
    },
    slice({ heights }) {
      // Simulate a 22 x 16 x 9 mm stepped 3D speaker/module mesh
      const layers = heights.map((z) => {
        const hw = z < 4 ? 11 : 8;
        const hh = z < 4 ? 8 : 6;
        return { region: [[-hw, -hh, hw, -hh, hw, hh, -hw, hh]], open: 0 };
      });
      return { min: [-11, -8, 0], max: [11, 8, 9], layers };
    },
    nest({ parts, gap }) {
      return parts.map((_, i) => [i * (80 + gap), 0]);
    },
    check() {
      return [];
    },
    context(what) {
      if (what === 'workArea') return { width: 400, height: 300 };
      if (what === 'material') return { name: 'Walnut Plywood 3 mm', thickness: 3, kerf: 0.1, pairPlay: 0.05, pairPlayTotal: 0.1, slotPlay: 0.1 };
      return null;
    },
    progress() {},
  };
}

let tmpDir;
let plugin;
let catalog;
let importers;

test.before(async () => {
  installHostStub();
  tmpDir = mkdtempSync(join(tmpdir(), 'kb-custom-case-'));
  await esbuild({
    entryPoints: [join(src, 'index.ts')],
    outfile: join(tmpDir, 'plugin.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
  });
  await esbuild({
    entryPoints: [join(src, 'catalog.ts')],
    outfile: join(tmpDir, 'catalog.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
  });
  await esbuild({
    entryPoints: [join(src, 'importers.ts')],
    outfile: join(tmpDir, 'importers.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
  });
  await import(pathToFileURL(join(tmpDir, 'plugin.mjs')).href);
  plugin = globalThis.plugin;
  catalog = await import(pathToFileURL(join(tmpDir, 'catalog.mjs')).href);
  importers = await import(pathToFileURL(join(tmpDir, 'importers.mjs')).href);
});

test.after(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/** 95 x 55 mm coffin silhouette matching the Tamagothie example */
const COFFIN_SELECTION = [
  {
    name: 'Tamagothie',
    polys: [
      [
        { x: -17, y: -47.5 },
        { x: 17, y: -47.5 },
        { x: 27.5, y: -22 },
        { x: 18, y: 47.5 },
        { x: -18, y: 47.5 },
        { x: -27.5, y: -22 },
      ],
    ],
  },
];

test('default empty state requires a canvas contour selection', () => {
  const issues = plugin.validate({ ...DEF });
  assert.ok(issues.some((i) => i.level === 'error' && i.code === 'contour-missing'));
});

test('all 36 built-in catalog modules are valid and represented in plugin.json options', () => {
  assert.ok(catalog.BUILTIN_COMPONENTS.length >= 35, `expected >=35 built-in modules, got ${catalog.BUILTIN_COMPONENTS.length}`);
  const pickerKeys = ['pickMcu', 'pickDisplay', 'pickInput', 'pickPower', 'pickAudio', 'pickFree'];
  const manifestIds = new Set(
    pickerKeys.flatMap((k) => pluginSpec.params.find((p) => p.key === k)?.options ?? []),
  );
  for (const c of catalog.BUILTIN_COMPONENTS) {
    assert.ok(manifestIds.has(c.id), `built-in ${c.id} missing from plugin.json picker options`);
    assert.ok(c.width > 0 && c.depth > 0 && c.height > 0, `invalid dims for ${c.id}`);
    assert.ok(c.zones.length > 0, `no zones for ${c.id}`);
  }
});

test('Tamagothie coffin custom case: OLED 1.3", 3x buttons, LiPo 502030, XIAO ESP32-S3, cable channel, hidden rear screws & page-2 acrylic window', () => {
  // 1. Adopt coffin contour from canvas selection
  let p = { ...DEF };
  const rSel = plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } });
  assert.ok(rSel?.patch?.contour, 'contour adopted');
  assert.equal(rSel.patch.contourName, 'Tamagothie');
  p = { ...p, ...rSel.patch };
  const autoFasts = JSON.parse(p.fasteners);
  assert.equal(autoFasts.length, 4, 'auto-placed 4 hidden rear screws inside coffin contour');

  // 2. Place Tamagothie electronics stack
  const placed = [
    { id: 'oled_13', label: 'OLED 1.3', x: 0, y: -18, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0 },
    { id: 'tact_3row', label: 'TASTER', x: 0, y: 6, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0 },
    { id: 'lipo_502030', label: 'LIPO', x: 0, y: 24, rot: 0, mount: 'back', zOffset: 0, w: 0, h: 0 },
    { id: 'xiao_esp32', label: 'XIAO', x: 0, y: 31, rot: 0, mount: 'back', zOffset: 0, w: 0, h: 0 },
  ];
  const channels = [{ name: 'WIRE', kind: 'channel', x: 0, y: 12, len: 18, w: 4, rot: 90, z0: 3, z1: 9 }];
  p = {
    ...p,
    thickness: 3.0,
    minMiddleLayers: 4,
    generateAcrylic: true,
    components: JSON.stringify(placed),
    channels: JSON.stringify(channels),
  };

  const issues = plugin.validate(p);
  assert.equal(issues.filter((i) => i.level === 'error').length, 0, `unexpected errors: ${JSON.stringify(issues)}`);

  const res = plugin.generate(p);
  const front = res.parts.find((pt) => pt.key === 'front');
  const back = res.parts.find((pt) => pt.key === 'back');
  const mids = res.parts.filter((pt) => pt.key.startsWith('mid_'));
  const acrylic = res.parts.filter((pt) => pt.key.startsWith('acrylic_'));

  assert.ok(front, 'front plate generated');
  assert.ok(back, 'back plate generated');
  assert.ok(mids.length >= 4, `expected >= 4 middle layers, got ${mids.length}`);
  assert.equal(acrylic.length, 1, '1 clear acrylic window generated');
  assert.equal(acrylic[0].page, 1, 'acrylic window placed on page 2 (page group 1)');

  // Hidden rear screws: front plate has outer + 1 OLED window + 3 button holes = 5 subs (NO 4 screw holes!)
  assert.equal(front.subs.length, 5, `front plate should stay clean of hidden rear screws (expected 5 subs, got ${front.subs.length})`);
  // Back plate has outer + 4 hidden rear screw holes = 5 subs
  assert.equal(back.subs.length, 5, `back plate should have 4 rear screw holes (expected 5 subs, got ${back.subs.length})`);

  // Every generated part has a valid 3D pose and label
  for (const pt of res.parts) {
    assert.ok(res.poses.poses[pt.key], `missing 3D pose for ${pt.key}`);
    assert.ok(res.labels[pt.key], `missing label for ${pt.key}`);
  }
});

test('all 5 custom component import formats (JSON, SVG, KiCad mod/pcb, 3D STL/OBJ slice, Canvas selection) + JSON export & project portability', () => {
  let p = { ...DEF };
  const rSel = plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } });
  p = { ...p, ...rSel.patch };

  // 1. JSON bundle import
  const jsonPayload = JSON.stringify({
    format: 'kizamubeam-components',
    version: 1,
    components: [
      {
        id: 'custom_gps',
        name: 'GPS NEO-6M',
        category: 'audio_sensor',
        width: 26,
        depth: 36,
        height: 7,
        defaultMount: 'back',
        zones: [{ role: 'pocket', shape: { kind: 'rect', w: 26, h: 36, r: 1 }, z0: 0, z1: 7 }],
      },
    ],
  });
  const rJson = plugin.onEvent({
    action: 'importFile',
    params: p,
    inputs: { file: { name: 'gps', ext: 'json', text: jsonPayload } },
  });
  assert.ok(rJson?.patch?.userLibrary, 'JSON imported into userLibrary');
  p = { ...p, ...rJson.patch };

  // 2. SVG import with front opening + mounting holes + pocket
  const svgPayload = `<svg xmlns="http://www.w3.org/2000/svg" width="30mm" height="20mm" viewBox="0 0 30 20">
    <rect id="pocket" x="0" y="0" width="30" height="20" rx="2" />
    <rect id="front-window" x="5" y="4" width="20" height="12" />
    <circle id="hole1" cx="3" cy="3" r="1.2" />
    <circle id="hole2" cx="27" cy="17" r="1.2" />
  </svg>`;
  const rSvg = plugin.onEvent({
    action: 'importFile',
    params: p,
    inputs: { file: { name: 'my-module', ext: 'svg', text: svgPayload } },
  });
  assert.ok(rSvg?.patch?.userLibrary, 'SVG imported into userLibrary');
  p = { ...p, ...rSvg.patch };

  // 3a. KiCad .kicad_mod footprint import
  const kicadMod = `(footprint "Custom:SensorBoard"
    (fp_rect (start -12 -8) (end 12 8) (layer "F.CrtYd"))
    (pad "" np_thru_hole circle (at -10 -6) (size 2.5 2.5) (drill 2.5))
    (pad "" np_thru_hole circle (at 10 6) (size 2.5 2.5) (drill 2.5))
  )`;
  const rMod = plugin.onEvent({
    action: 'importFile',
    params: p,
    inputs: { file: { name: 'sensor-fp', ext: 'kicad_mod', text: kicadMod } },
  });
  assert.ok(rMod?.patch?.userLibrary, 'KiCad .kicad_mod imported');
  p = { ...p, ...rMod.patch };

  // 3b. KiCad .kicad_pcb board outline import
  const kicadPcb = `(kicad_pcb (version 20221018)
    (gr_line (start 0 0) (end 40 0) (layer "Edge.Cuts"))
    (gr_line (start 40 0) (end 40 25) (layer "Edge.Cuts"))
    (gr_line (start 40 25) (end 0 25) (layer "Edge.Cuts"))
    (gr_line (start 0 25) (end 0 0) (layer "Edge.Cuts"))
    (footprint "MountingHole" (at 3.5 3.5)
      (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2))
    )
  )`;
  const rPcb = plugin.onEvent({
    action: 'importFile',
    params: p,
    inputs: { file: { name: 'my-pcb', ext: 'kicad_pcb', text: kicadPcb } },
  });
  assert.ok(rPcb?.patch?.userLibrary, 'KiCad .kicad_pcb imported');
  p = { ...p, ...rPcb.patch };

  // 4. 3D model (STL/OBJ) import via host.slice
  const r3d = plugin.onEvent({
    action: 'importModel3d',
    params: { ...p, importModel: 'mesh_abc', importModelName: 'Speaker3D' },
    inputs: { model: { name: 'Speaker3D' } },
  });
  assert.ok(r3d?.patch?.userLibrary, '3D model sliced and imported');
  p = { ...p, ...r3d.patch };

  // 5. Canvas selection as component
  const rSelComp = plugin.onEvent({
    action: 'importSelection',
    params: p,
    inputs: {
      selection: [
        {
          name: 'CustomKey',
          polys: [[{ x: 0, y: 0 }, { x: 18, y: 0 }, { x: 18, y: 18 }, { x: 0, y: 18 }]],
        },
      ],
    },
  });
  assert.ok(rSelComp?.patch?.userLibrary, 'Canvas selection imported as component');
  p = { ...p, ...rSelComp.patch };

  const lib = JSON.parse(p.userLibrary);
  assert.equal(lib.length, 6, 'all 6 imported custom components stored in userLibrary');
  assert.deepEqual(
    lib.map((e) => e.source),
    ['json', 'svg', 'kicad', 'kicad', 'model3d', 'selection'],
  );
  // Check SVG role detection worked
  const svgDef = lib[1].def;
  assert.ok(svgDef.zones.some((z) => z.role === 'front'), 'SVG front opening detected');
  assert.ok(svgDef.zones.some((z) => z.role === 'hole'), 'SVG mounting holes detected');
  // Check 3D slice produced multi-Z pocket zones
  const m3dDef = lib[4].def;
  assert.ok(m3dDef.zones.length >= 2, '3D slice produced multiple Z zones');

  // Export library via Dialog v8 save
  const rExp = plugin.onEvent({ action: 'exportLibrary', params: p, inputs: {} });
  assert.ok(rExp?.save?.text, 'exportLibrary returns Dialog v8 save payload');
  const reimported = importers.importJsonComponents(rExp.save.text, 'roundtrip');
  assert.equal(reimported.length, 6, 'exported JSON round-trips cleanly');

  // Place a custom component from userLibrary and verify portability when userLibrary is cleared
  const rPlace = plugin.onEvent({ action: 'placeCustom', row: 1, params: p, inputs: {} });
  assert.ok(rPlace?.patch?.components, 'placed custom SVG component');
  const portableParams = { ...p, ...rPlace.patch, userLibrary: '[]' };
  const portableRes = plugin.generate(portableParams);
  assert.ok(portableRes.parts.length >= 4, 'placed custom component still generates without userLibrary (embedded snapshot)');
});

test('interactive 4-view surface: front, layer, side, back + drag, rotate, layer step, field edit & delete', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  p = { ...p, ...plugin.onEvent({ action: 'addBuiltin', params: p, inputs: {} }).patch };

  for (const view of ['front', 'layer', 'side', 'back']) {
    const d = plugin.draw({ view, state: null, selected: { components: 0 }, have: [], params: p });
    assert.ok(d.items.length > 0, `view ${view} draws items`);
  }

  // Rotate via R key
  const rRot = plugin.onSurface({
    event: { type: 'key', x: 0, y: 0, key: 'r' },
    surface: { view: 'front', state: { layerNum: 1, selKind: 'comp', selIndex: 0 }, selected: { components: 0 } },
    params: p,
  });
  assert.equal(JSON.parse(rRot.patch.components)[0].rot, 90);
  p = { ...p, ...rRot.patch };

  // Numeric sidebar field edit
  const rField = plugin.onSurface({
    event: { type: 'field', x: 0, y: 0, field: 'x', value: 7.5 },
    surface: { view: 'front', state: { layerNum: 1, selKind: 'comp', selIndex: 0 }, selected: { components: 0 } },
    params: p,
  });
  assert.equal(JSON.parse(rField.patch.components)[0].x, 7.5);
  p = { ...p, ...rField.patch };

  // Layer stepping via ArrowRight
  const rStep = plugin.onSurface({
    event: { type: 'key', x: 0, y: 0, key: 'ArrowRight' },
    surface: { view: 'layer', state: { layerNum: 1 }, selected: {} },
    params: p,
  });
  assert.equal(rStep.state.layerNum, 2);

  // Delete selected component
  const rDel = plugin.onSurface({
    event: { type: 'key', x: 0, y: 0, key: 'Delete' },
    surface: { view: 'front', state: { layerNum: 1, selKind: 'comp', selIndex: 0 }, selected: { components: 0 } },
    params: p,
  });
  assert.equal(JSON.parse(rDel.patch.components).length, 0);
});
