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
      if (op === 'union') {
        assert.ok(b.length <= 1, 'unionAll must pass one shape at a time to avoid even-odd overlap cancellation');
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
      if (inp.op === 'clean') return { polys: inp.a, islands: globalThis.__mockIslands ?? 1 };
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
let contourMod;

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
  await esbuild({
    entryPoints: [join(src, 'contour.ts')],
    outfile: join(tmpDir, 'contour.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
  });
  await import(pathToFileURL(join(tmpDir, 'plugin.mjs')).href);
  plugin = globalThis.plugin;
  catalog = await import(pathToFileURL(join(tmpDir, 'catalog.mjs')).href);
  importers = await import(pathToFileURL(join(tmpDir, 'importers.mjs')).href);
  contourMod = await import(pathToFileURL(join(tmpDir, 'contour.mjs')).href);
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

test('v1.1 (1) pinheader & plug-boot clearances toggle cleanly', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  const placed = [
    { id: 'oled_13', label: 'OLED', x: 0, y: -15, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0 },
    { id: 'xiao_esp32', label: 'XIAO', x: 0, y: 31, rot: 0, mount: 'back', zOffset: 0, w: 0, h: 0 },
  ];
  const base = { ...p, thickness: 3.0, minMiddleLayers: 4, fasteners: '[]', components: JSON.stringify(placed) };

  const resOn = plugin.generate({ ...base, pinClearance: true });
  const resOff = plugin.generate({ ...base, pinClearance: false });

  const sumMidSubs = (res) => res.parts.filter((pt) => pt.key.startsWith('mid_')).reduce((s, pt) => s + pt.subs.length, 0);
  assert.ok(
    sumMidSubs(resOn) > sumMidSubs(resOff),
    `expected more middle-layer cutouts with pinClearance=true (${sumMidSubs(resOn)} vs ${sumMidSubs(resOff)})`,
  );
  // Check OLED catalog actually carries a tagged pinheader relief zone
  const oled = catalog.BUILTIN_COMPONENTS.find((c) => c.id === 'oled_13');
  assert.ok(oled.zones.some((z) => z.tag === 'pinheader'), 'oled_13 has tagged pinheader relief zone');
});

test('v1.1 (2) removable back-cover pry notch (auto with magnets / explicit) & lanyard eyelet + cord slot', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  const base = { ...p, thickness: 3.0, minMiddleLayers: 3, components: '[]' };

  // With hidden_back screws and backNotch=auto -> no notch on back plate (outer + 4 holes = 5 subs)
  const resScrew = plugin.generate({ ...base, backNotch: 'auto', lanyard: 'none' });
  const backScrew = resScrew.parts.find((pt) => pt.key === 'back');
  assert.equal(backScrew.subs.length, 5, 'auto backNotch stays off when using hidden_back screws');

  // Switch fasteners to magnets -> auto backNotch activates automatically (+1 cutout on back plate)
  const magFasts = JSON.parse(base.fasteners).map((f) => ({ ...f, kind: 'magnet', size: 'mag5', nut: 'none' }));
  const resMag = plugin.generate({ ...base, fasteners: JSON.stringify(magFasts), backNotch: 'auto', lanyard: 'none' });
  const backMag = resMag.parts.find((pt) => pt.key === 'back');
  assert.equal(backMag.subs.length, 6, 'auto backNotch adds pry-notch cutout when magnets are used');

  // Explicit backNotch='top' works with screws too
  const resExplicit = plugin.generate({ ...base, backNotch: 'top', lanyard: 'none' });
  const backExplicit = resExplicit.parts.find((pt) => pt.key === 'back');
  assert.equal(backExplicit.subs.length, 6, 'explicit backNotch=top cuts notch on back plate');

  // Lanyard eyelet at top_left cuts through-hole on front + back and through-hole + cord slot on every middle layer
  const resLan = plugin.generate({ ...base, backNotch: 'none', lanyard: 'top_left', lanyardDia: 4.5 });
  const frontLan = resLan.parts.find((pt) => pt.key === 'front');
  const backLan = resLan.parts.find((pt) => pt.key === 'back');
  const midLan = resLan.parts.find((pt) => pt.key === 'mid_1');
  const frontNoLan = resScrew.parts.find((pt) => pt.key === 'front');
  const midNoLan = resScrew.parts.find((pt) => pt.key === 'mid_1');
  assert.equal(frontLan.subs.length, frontNoLan.subs.length + 1, 'lanyard cuts through-hole in front plate');
  assert.equal(backLan.subs.length, backScrew.subs.length + 1, 'lanyard cuts through-hole in back plate');
  assert.equal(midLan.subs.length, midNoLan.subs.length + 2, 'lanyard cuts hole + internal cord slot in middle layers');
});

test('v1.1 (3) magnetic snapping & live guide lines (with Shift bypass)', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  const placed = [
    { id: 'oled_13', label: 'A', x: -8, y: -15, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0 },
    { id: 'tact_6x6', label: 'B', x: 5, y: 10, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0 },
  ];
  const fasts = [
    { name: 'S1', kind: 'hidden_back', size: 'm25', nut: 'inner', x: -16, y: 20 },
    { name: 'S2', kind: 'hidden_back', size: 'm25', nut: 'inner', x: 10, y: 12 },
  ];
  p = { ...p, components: JSON.stringify(placed), fasteners: JSON.stringify(fasts) };

  // Start dragging component 1 (B)
  const down = plugin.onSurface({
    event: { type: 'down', x: 5, y: 10, hit: 'comp:1' },
    surface: { view: 'front', state: { layerNum: 1 }, selected: {} },
    params: p,
  });
  // Drag close to X=0 and component 0's Y=-15 -> should snap to (0, -15) with 2 guide lines
  const drag = plugin.onSurface({
    event: { type: 'move', drag: true, x: 1.2, y: -13.9 },
    surface: { view: 'front', state: down.state, selected: { components: 1 } },
    params: p,
  });
  const moved = JSON.parse(drag.patch.components)[1];
  assert.equal(moved.x, 0, 'snapped X to centreline X=0');
  assert.equal(moved.y, -15, 'snapped Y to component 0 centre');
  assert.ok((drag.state.guides?.length ?? 0) >= 2, 'live snapping guide lines recorded in state');

  // Verify guide lines are rendered during draw()
  const drawn = plugin.draw({ view: 'front', state: drag.state, selected: { components: 1 }, have: [], params: { ...p, ...drag.patch } });
  assert.ok(
    drawn.items.some((it) => it.type === 'line' && it.dash && it.style === 'accent'),
    'surface draw emits dashed accent guide lines while snapping',
  );

  // Shift bypasses magnetic snapping
  const dragShift = plugin.onSurface({
    event: { type: 'move', drag: true, x: 1.2, y: -13.9, shift: true },
    surface: { view: 'front', state: down.state, selected: { components: 1 } },
    params: p,
  });
  const shifted = JSON.parse(dragShift.patch.components)[1];
  assert.equal(shifted.x, 1.2, 'Shift disables X snap');
  assert.equal(shifted.y, -13.9, 'Shift disables Y snap');
  assert.equal(dragShift.state.guides.length, 0, 'no guide lines while Shift held');

  // Fastener mirror snap: dragging S2 near (+16, +20) mirrors S1 (-16, +20)
  const fDown = plugin.onSurface({
    event: { type: 'down', x: 10, y: 12, hit: 'fast:1' },
    surface: { view: 'front', state: { layerNum: 1 }, selected: {} },
    params: p,
  });
  const fDrag = plugin.onSurface({
    event: { type: 'move', drag: true, x: 15.1, y: 21.0 },
    surface: { view: 'front', state: fDown.state, selected: { fasteners: 1 } },
    params: p,
  });
  const snappedFast = JSON.parse(fDrag.patch.fasteners)[1];
  assert.equal(snappedFast.x, 16, 'fastener snapped to mirrored X=+16');
  assert.equal(snappedFast.y, 20, 'fastener snapped to mirrored Y=+20');
});

test('v1.1 (4) align component & channel to nearest slanted contour edge (row action + E key)', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  // Slanted upper-right coffin edge runs from (17, -47.5) to (27.5, -22) -> angle ~67.6°
  const placed = [
    { id: 'xiao_esp32', label: 'XIAO', x: 18, y: -32, rot: 0, mount: 'back', zOffset: 0, w: 0, h: 0 },
    { id: 'lipo_502030', label: 'LIPO', x: 18, y: -32, rot: 0, mount: 'back', zOffset: 0, w: 0, h: 0 },
  ];
  const channels = [
    { name: 'PORT', kind: 'port', x: 18, y: -32, len: 10, w: 8, rot: 0, z0: 3, z1: 9 },
    { name: 'CH', kind: 'channel', x: 18, y: -32, len: 14, w: 4, rot: 0, z0: 3, z1: 9 },
  ];
  p = { ...p, components: JSON.stringify(placed), channels: JSON.stringify(channels) };

  // Align XIAO (has port on local +Y) via rowAction -> port should point outward perpendicular to slanted edge
  const rXiao = plugin.onEvent({ action: 'alignCompEdge', row: 0, params: p, inputs: {} });
  const xiaoRot = JSON.parse(rXiao.patch.components)[0].rot;
  assert.ok(xiaoRot % 90 !== 0, `XIAO aligned to slanted edge with non-orthogonal angle (got ${xiaoRot}°)`);

  // Align LiPo (no port) via E key -> aligns parallel to slanted edge
  const rLipo = plugin.onSurface({
    event: { type: 'key', x: 0, y: 0, key: 'e' },
    surface: { view: 'front', state: { layerNum: 1, selKind: 'comp', selIndex: 1 }, selected: { components: 1 } },
    params: p,
  });
  const lipoRot = JSON.parse(rLipo.patch.components)[1].rot;
  assert.ok(lipoRot % 90 !== 0, `LiPo aligned parallel to slanted edge (got ${lipoRot}°)`);

  // Align port channel vs internal cable channel: they should differ by ~90°
  const rPort = plugin.onEvent({ action: 'alignChEdge', row: 0, params: p, inputs: {} });
  const rCh = plugin.onEvent({ action: 'alignChEdge', row: 1, params: p, inputs: {} });
  const portRot = JSON.parse(rPort.patch.channels)[0].rot;
  const chRot = JSON.parse(rCh.patch.channels)[1].rot;
  const diff = Math.abs((((portRot - chRot) % 180) + 180) % 180);
  assert.ok(Math.abs(diff - 90) <= 1.5, `port (${portRot}°) and channel (${chRot}°) differ by ~90°`);
});

test('v1.1 (5) 2-point cable channel endpoint dragging (chA / chB)', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  // Channel from (-10, 0) to (+10, 0): centre (0, 0), len 20, rot 0
  const channels = [{ name: 'C1', kind: 'channel', x: 0, y: 0, len: 20, w: 4, rot: 0, z0: 3, z1: 9 }];
  p = { ...p, channels: JSON.stringify(channels) };

  // Start drag on endpoint B (+10, 0) -> anchor A must stay at (-10, 0)
  const down = plugin.onSurface({
    event: { type: 'down', x: 10, y: 0, hit: 'chB:0' },
    surface: { view: 'front', state: { layerNum: 1 }, selected: {} },
    params: p,
  });
  assert.equal(down.state.drag.kind, 'channel-b');
  assert.equal(down.state.drag.anchorX, -10);
  assert.equal(down.state.drag.anchorY, 0);

  // Drag endpoint B to (-10, 20) with Shift (no snap) -> midpoint (-10, 10), len 20, rot 90°
  const drag = plugin.onSurface({
    event: { type: 'move', drag: true, x: -10, y: 20, shift: true },
    surface: { view: 'front', state: down.state, selected: { channels: 0 } },
    params: p,
  });
  const ch = JSON.parse(drag.patch.channels)[0];
  assert.equal(ch.x, -10);
  assert.equal(ch.y, 10);
  assert.equal(ch.len, 20);
  assert.equal(ch.rot, 90);

  // Verify draw() exposes both endpoint handles chA:0 and chB:0
  const drawn = plugin.draw({ view: 'front', state: { layerNum: 1 }, selected: { channels: 0 }, have: [], params: { ...p, ...drag.patch } });
  const handleIds = new Set(drawn.items.filter((it) => it.type === 'handle').map((h) => h.id));
  assert.ok(handleIds.has('chA:0') && handleIds.has('chB:0') && handleIds.has('ch:0'), 'channel exposes centre + both endpoint handles');
});

test('v1.1 (6) true contour rendering on surface views (zones, holes, lanyard & back notch)', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  // Custom hexagonal component to verify true polygon rendering instead of a 4-vertex bbox rectangle
  const hexDef = {
    id: 'hex_mod',
    name: 'Hex Module',
    category: 'free',
    width: 20,
    depth: 20,
    height: 5,
    defaultMount: 'front',
    zones: [
      {
        role: 'pocket',
        shape: {
          kind: 'poly',
          pts: [
            [10, 0], [5, 8.66], [-5, 8.66], [-10, 0], [-5, -8.66], [5, -8.66],
          ],
        },
        z0: 0,
        z1: 5,
      },
      { role: 'hole', shape: { kind: 'circle', d: 3 }, x: 0, y: 0, z0: 0, z1: 5 },
    ],
  };
  const placed = [
    { id: 'oled_13', label: 'OLED', x: 0, y: -15, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0 },
    { id: 'hex_mod', label: 'HEX', x: 0, y: 15, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0, customDef: hexDef },
  ];
  p = { ...p, components: JSON.stringify(placed), lanyard: 'top_right', backNotch: 'bottom', pinClearance: true };

  const frontDraw = plugin.draw({ view: 'front', state: null, selected: {}, have: [], params: p });
  const backDraw = plugin.draw({ view: 'back', state: null, selected: {}, have: [], params: p });

  // Hex component emits a 6-vertex closed polygon (true contour, not a 4-vertex bbox)
  assert.ok(
    frontDraw.items.some((it) => it.type === 'line' && it.closed && it.id === 'comp:1' && it.pts.length === 6),
    'front view draws true 6-vertex component polygon',
  );
  // Lanyard eyelet (16-pt closed loop) + OLED mounting holes + hex centre hole emitted as closed loops
  const closedLoops = frontDraw.items.filter((it) => it.type === 'line' && it.closed);
  assert.ok(closedLoops.length >= 10, `expected >= 10 closed loops (contour + zones + holes + lanyard), got ${closedLoops.length}`);
  assert.ok(
    frontDraw.items.some((it) => it.type === 'line' && it.closed && it.style === 'accent' && it.pts.length === 16),
    'front view previews lanyard eyelet circle',
  );
  // Back view includes pry-notch preview loop in warn style
  assert.ok(
    backDraw.items.some((it) => it.type === 'line' && it.closed && it.style === 'warn' && it.pts.length === 16),
    'back view previews back-cover pry notch',
  );
});

test('v1.1 (7) true circular & elliptical arcs in SVG path and KiCad gr_arc/fp_arc', () => {
  // SVG rounded D-shape using elliptical arc command `A`
  const svgArc = `<svg xmlns="http://www.w3.org/2000/svg" width="40mm" height="20mm" viewBox="0 0 40 20">
    <path id="pocket" d="M 10 0 L 30 0 A 10 10 0 0 1 30 20 L 10 20 A 10 10 0 0 1 10 0 Z" />
  </svg>`;
  const svgDef = importers.importSvgComponent(svgArc, 'pill-arc');
  assert.ok(svgDef, 'SVG arc component parsed');
  assert.ok(Math.abs(svgDef.width - 40) < 0.3, `pill width ~40 mm (got ${svgDef.width})`);
  assert.ok(Math.abs(svgDef.depth - 20) < 0.3, `pill depth ~20 mm (got ${svgDef.depth})`);
  const svgPoly = svgDef.zones.find((z) => z.shape.kind === 'poly');
  assert.ok(svgPoly && svgPoly.shape.pts.length >= 16, `SVG arcs sampled smoothly (got ${svgPoly?.shape.pts.length} pts)`);
  // Verify right semicircle midpoint lies at X=+20, Y=0 (radius 10 around centre (+10, 0))
  assert.ok(
    svgPoly.shape.pts.some(([x, y]) => Math.abs(x - 20) < 0.5 && Math.abs(y) < 1.5),
    'SVG arc passes through true semicircle apex (+20, 0)',
  );

  // KiCad 6+ 3-point gr_arc semicircle board outline (radius 10 around (10, 10))
  const kicad6 = `(kicad_pcb (version 20221018)
    (gr_line (start 0 10) (end 20 10) (layer "Edge.Cuts"))
    (gr_arc (start 20 10) (mid 10 0) (end 0 10) (layer "Edge.Cuts"))
  )`;
  const k6Def = importers.importKiCadComponent(kicad6, 'semi-k6');
  assert.ok(k6Def, 'KiCad 6+ 3-point arc PCB parsed');
  const k6Poly = k6Def.zones.find((z) => z.role === 'pocket' && z.shape.kind === 'poly');
  assert.ok(k6Poly && k6Poly.shape.pts.length >= 10, `KiCad 6+ arc sampled into smooth curve (${k6Poly?.shape.pts.length} pts)`);
  assert.ok(Math.abs(k6Def.width - 20) < 0.5 && Math.abs(k6Def.depth - 10) < 0.5, 'KiCad 6+ semicircle bounds ~20x10 mm');

  // KiCad 5 center+start+angle fp_arc rounded corner
  const kicad5 = `(module "Custom:ArcCorner"
    (fp_line (start 0 0) (end 10 0) (layer "F.CrtYd"))
    (fp_arc (start 10 10) (end 10 0) (angle 90) (layer "F.CrtYd"))
    (fp_line (start 20 10) (end 20 20) (layer "F.CrtYd"))
    (fp_line (start 20 20) (end 0 20) (layer "F.CrtYd"))
    (fp_line (start 0 20) (end 0 0) (layer "F.CrtYd"))
  )`;
  const k5Def = importers.importKiCadComponent(kicad5, 'corner-k5');
  assert.ok(k5Def, 'KiCad 5 center+angle arc footprint parsed');
  const k5Poly = k5Def.zones.find((z) => z.role === 'pocket' && z.shape.kind === 'poly');
  assert.ok(k5Poly && k5Poly.shape.pts.length >= 10, `KiCad 5 arc sampled into smooth curve (${k5Poly?.shape.pts.length} pts)`);
  assert.ok(Math.abs(k5Def.width - 20) < 0.5 && Math.abs(k5Def.depth - 20) < 0.5, 'KiCad 5 rounded corner bounds ~20x20 mm');
});

test('v1.2 hollow interior modes (hollow_tabs & hollow_cradle) + per-component hold overrides', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  // Mix of v1.0/v1.1 component (omitting `hold` -> defaults to 'auto') and explicit per-component hold overrides
  const placed = [
    { id: 'oled_13', label: 'OLED', x: 0, y: -18, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0 }, // legacy missing hold -> auto
    { id: 'tact_3row', label: 'BTN', x: 0, y: 6, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0, hold: 'tabs_shelf' },
    { id: 'lipo_502030', label: 'LIPO', x: 0, y: 24, rot: 0, mount: 'back', zOffset: 0, w: 0, h: 0, hold: 'cradle' },
    { id: 'xiao_esp32', label: 'XIAO', x: 0, y: 31, rot: 0, mount: 'back', zOffset: 0, w: 0, h: 0, hold: 'tabs' },
    { id: 'led_5mm', label: 'LED', x: -12, y: -32, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0, hold: 'none' },
  ];
  const base = {
    ...p,
    thickness: 3.0,
    minMiddleLayers: 4,
    shellWall: 3.5,
    ribWidth: 2.8,
    generateAcrylic: true,
    components: JSON.stringify(placed),
  };

  // Both hollow variants generate cleanly with single-item union/difference safety and show info.interior
  for (const style of ['hollow_tabs', 'hollow_cradle']) {
    const res = plugin.generate({ ...base, interiorStyle: style });
    const mids = res.parts.filter((pt) => pt.key.startsWith('mid_'));
    assert.ok(mids.length >= 4, `${style}: generated >= 4 hollow middle layers`);
    assert.ok(
      res.info.some(([k]) => k === 'info.interior'),
      `${style}: BOM info includes interior style`,
    );
    // Hollow shell preview dashed contour is drawn on front view
    const drawn = plugin.draw({ view: 'front', state: null, selected: {}, have: [], params: { ...base, interiorStyle: style } });
    assert.ok(
      drawn.items.some((it) => it.type === 'line' && it.closed && it.dash && it.style === 'muted'),
      `${style}: front view draws dashed hollow inner shell outline`,
    );
  }

  // Per-component hold='none' produces strictly fewer solid additions than hold='cradle_shelf'
  const singleBase = { ...p, thickness: 3.0, minMiddleLayers: 4, fasteners: '[]', generateAcrylic: false, interiorStyle: 'hollow_tabs' };
  const resNone = plugin.generate({
    ...singleBase,
    components: JSON.stringify([{ id: 'lipo_502030', label: 'B', x: 0, y: 0, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0, hold: 'none' }]),
  });
  const resCradle = plugin.generate({
    ...singleBase,
    components: JSON.stringify([{ id: 'lipo_502030', label: 'B', x: 0, y: 0, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0, hold: 'cradle' }]),
  });
  const resShelf = plugin.generate({
    ...singleBase,
    components: JSON.stringify([{ id: 'lipo_502030', label: 'B', x: 0, y: 0, rot: 0, mount: 'front', zOffset: 0, w: 0, h: 0, hold: 'cradle_shelf' }]),
  });
  const sumMids = (r) => r.parts.filter((pt) => pt.key.startsWith('mid_')).reduce((s, pt) => s + pt.subs.length, 0);
  assert.ok(sumMids(resCradle) > sumMids(resNone), 'hold=cradle adds retainer collar & bridges compared to hold=none');
  assert.ok(sumMids(resShelf) > sumMids(resCradle), 'hold=cradle_shelf adds backing support shelf & bridges on backing layer');

  // Disconnected island warning is emitted when host.region reports >1 islands on a hollow middle layer
  globalThis.__mockIslands = 2;
  try {
    const warnIssues = plugin.validate({ ...singleBase, components: JSON.stringify([]) });
    assert.ok(
      warnIssues.some((i) => i.level === 'warn' && i.code === 'hollow-island'),
      'hollow-island warning reported when layer has multiple islands',
    );
  } finally {
    globalThis.__mockIslands = 1;
  }
});

test('v1.2 obstacle-aware bridge routing avoids neighbouring component cavities', () => {
  const rect = [
    [-30, -30],
    [30, -30],
    [30, 30],
    [-30, 30],
  ];
  // Point at (10, 0) is closest to right wall (x=30), but an obstacle blocks x ∈ [14, 24], y ∈ [-10, 10]
  const obs = [{ minX: 14, maxX: 24, minY: -10, maxY: 10 }];
  const target = contourMod.chooseBridgeTarget(rect, 10, 0, obs, [0]);
  assert.ok(target, 'found bridge target');
  assert.equal(target.clear, true, 'picked an unobstructed bridge route');
  assert.ok(!contourMod.segmentHitsBox(10, 0, target.hx, target.hy, obs[0]), 'chosen bridge avoids the obstacle box');
});

test('v1.2.1 3D assembly reliability at kerf=0: host.check stays warn, circles expand, material-none stays warn', () => {
  let p = { ...DEF };
  p = { ...p, ...plugin.onEvent({ action: 'fromSelection', params: p, inputs: { selection: COFFIN_SELECTION } }).patch };
  const params3d = { ...p, kerf: 0, thickness: 3.0, interiorStyle: 'hollow_tabs' };

  // 1. Even if host.check reports check-web-cut / check-hole-lost at level=error, validate() downgrades & deduplicates to warn
  const origCheck = globalThis.host.check;
  globalThis.host.check = () => [
    { level: 'error', code: 'check-web-cut' },
    { level: 'error', code: 'check-web-cut' },
    { level: 'error', code: 'check-hole-lost', values: { k: 0.1 } },
  ];
  try {
    const issues = plugin.validate(params3d);
    assert.equal(issues.filter((i) => i.level === 'error').length, 0, 'host.check findings must not block 3D assembly');
    assert.equal(issues.filter((i) => i.code === 'check-web-cut' && i.level === 'warn').length, 1, 'check-web-cut deduplicated as warn');
    assert.equal(issues.filter((i) => i.code === 'check-hole-lost' && i.level === 'warn').length, 1, 'check-hole-lost emitted as warn');
  } finally {
    globalThis.host.check = origCheck;
  }

  // 2. 2-node Bézier circles returned by Clipper are expanded to >=3-node loops even at kerf=0 (for 3D subsPolys)
  const origBool = globalThis.host.boolean;
  globalThis.host.boolean = ({ op, a, b = [] }) => {
    const out = origBool({ op, a, b });
    if (op === 'difference' && a.length === 1) {
      // Inject a synthetic 2-node closed Bézier circle (like Clipper pathsToSubs outputs for small holes)
      out.push({
        closed: true,
        nodes: [
          { x: -1.5, y: 0, cin: { x: -1.5, y: 0.8 }, cout: { x: -1.5, y: -0.8 } },
          { x: 1.5, y: 0, cin: { x: 1.5, y: -0.8 }, cout: { x: 1.5, y: 0.8 } },
        ],
      });
    }
    return out;
  };
  try {
    const res = plugin.generate({ ...p, kerf: 0, thickness: 3.0, interiorStyle: 'pockets' });
    const back = res.parts.find((pt) => pt.key === 'back');
    assert.ok(back.subs.every((sp) => !sp.closed || sp.nodes.length > 2), 'all closed loops have >2 nodes at kerf=0 for 3D view');
  } finally {
    globalThis.host.boolean = origBool;
  }

  // 3. fromMaterial=true on a layer without assigned material emits warn (not error) so 3D view still stacks
  const origCtx = globalThis.host.context;
  globalThis.host.context = (what) => (what === 'material' ? null : origCtx(what));
  try {
    const matIssues = plugin.validate({ ...params3d, fromMaterial: true });
    assert.equal(matIssues.filter((i) => i.level === 'error').length, 0, 'material-none must not block 3D assembly');
    assert.ok(matIssues.some((i) => i.code === 'material-none' && i.level === 'warn'), 'material-none reported as warn');
  } finally {
    globalThis.host.context = origCtx;
  }
});



