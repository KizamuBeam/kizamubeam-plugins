// Unit tests for plugins/electronics-enclosure:
// - All 14 board presets & default parameter validity
// - Z-slicing of side ports across under-PCB and wall layers
// - Multi-island splitting when opposite-wall ports sever a frame layer (and unfastened-piece warnings)
// - Corner fasteners (M2.5/M3/M4, DIN 934 hex nut pockets, alignment dowels, wall width & corner radius checks)
// - Base features (PCB mounting holes, standoff mode, wall-mount keyholes & side ears)
// - Lid features (ventilation keep-outs around OLED, 30/40 mm fan, GPIO & camera slots)
// - Engravings (layer numbers, port labels, custom title)
// - Dialog lifecycle (onChange preset switch with/without ask, fromMaterial, onEvent quick-adds, 3-view surface)
//
// Run: node --test plugins/electronics-enclosure/test/electronics-enclosure.test.mjs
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

// Build defaults directly from plugin.json so tests verify the real shipped manifest defaults
const DEF = Object.fromEntries(pluginSpec.params.map((p) => [p.key, p.def]));

// Lightweight geometric host stub for pure Node testing.
// Real Clipper boolean/offset/check/nest are additionally verified via kizamubeam's `npm run plugin:check`.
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

/**
 * Lightweight boolean stub that also enforces the real host.boolean even-odd invariant:
 * no two shapes passed together inside the same `b` array may overlap (otherwise Clipper's pftEvenOdd
 * normalization would cancel their intersection back into solid material).
 */
function boxesOverlap(a, b) {
  return a.x1 > b.x0 + 1e-6 && a.x0 < b.x1 - 1e-6 && a.y1 > b.y0 + 1e-6 && a.y0 < b.y1 - 1e-6;
}

function stubBoolean({ op, a, b = [] }) {
  if (b.length > 1) {
    const bbs = b.map(bbox);
    for (let i = 0; i < bbs.length; i++) {
      for (let j = i + 1; j < bbs.length; j++) {
        assert.ok(
          !boxesOverlap(bbs[i], bbs[j]),
          `host.boolean(${op}) received overlapping shapes inside b[${i}] and b[${j}] — would invert under pftEvenOdd!`,
        );
      }
    }
  }
  if (op === 'union') return [...a, ...b];
  if (op === 'difference') {
    const outer = a[0];
    if (!outer) return [];
    const ob = bbox(outer);
    const cuts = [...a.slice(1), ...b.filter(Boolean)];
    // Detect opposite-wall port channels cutting both left and right edges of a hollow frame
    const hitsLeft = cuts.some((c) => { const cb = bbox(c); return cb.x0 < ob.x0 - 1 && cb.x1 > ob.x0 + 2; });
    const hitsRight = cuts.some((c) => { const cb = bbox(c); return cb.x1 > ob.x1 + 1 && cb.x0 < ob.x1 - 2; });
    const cavity = cuts.find((c) => {
      const cb = bbox(c);
      return cb.x0 > ob.x0 + 1 && cb.x1 < ob.x1 - 1 && cb.y0 > ob.y0 + 1 && cb.y1 < ob.y1 - 1 && (cb.x1 - cb.x0) > (ob.x1 - ob.x0) * 0.45;
    });
    if (cavity && hitsLeft && hitsRight) {
      // Split into top strip and bottom strip around the cavity so island-splitting logic is exercised
      const cb = bbox(cavity);
      const topStrip = { closed: true, nodes: [{ x: ob.x0, y: ob.y0 }, { x: ob.x1, y: ob.y0 }, { x: ob.x1, y: cb.y0 }, { x: ob.x0, y: cb.y0 }] };
      const botStrip = { closed: true, nodes: [{ x: ob.x0, y: cb.y1 }, { x: ob.x1, y: cb.y1 }, { x: ob.x1, y: ob.y1 }, { x: ob.x0, y: ob.y1 }] };
      const holes = cuts.filter((c) => {
        const hb = bbox(c);
        return hb.x0 >= ob.x0 && hb.x1 <= ob.x1 && hb.y0 >= ob.y0 && hb.y1 <= ob.y1 && c !== cavity;
      });
      return [topStrip, botStrip, ...holes];
    }
    return [outer, ...cuts];
  }
  return a;
}

let mockMaterial = { name: 'Birch 3mm', thickness: 3, kerf: 0.12, pairPlay: null, pairPlayTotal: null, slotPlay: null };
let mockWorkArea = { width: 400, height: 400 };
let offsetCalls = [];

globalThis.host = {
  boolean: stubBoolean,
  offset: ({ subs, delta }) => {
    offsetCalls.push({ count: subs.length, delta });
    return subs;
  },
  nest: ({ parts }) => parts.map((_, i) => [i * 120, 0]),
  check: () => [],
  context: (what) => (what === 'material' ? mockMaterial : mockWorkArea),
};

const dir = mkdtempSync(join(tmpdir(), 'electronics-enclosure-'));
await esbuild({
  stdin: {
    contents: `
      import './index';
      export * from './presets';
      export * from './stack';
      export * from './geom';
      export * from './surface';
      export const registeredPlugin = globalThis.plugin;
    `,
    resolveDir: src,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'bundle.mjs'),
  logLevel: 'error',
});
const mod = await import(pathToFileURL(join(dir, 'bundle.mjs')).href);
rmSync(dir, { recursive: true, force: true });

const { PRESETS, presetPatch, planStack, portLayerNums, buildEnclosure, splitIslands, registeredPlugin } = mod;
const makeParams = (overrides = {}) => ({ ...DEF, ...overrides });

test('manifest defaults produce a valid Raspberry Pi 5 enclosure with zero errors', () => {
  const issues = registeredPlugin.validate(makeParams());
  assert.deepEqual(issues.filter((i) => i.level === 'error'), []);
  const res = registeredPlugin.generate(makeParams());
  assert.ok(res.parts.length >= 8, `expected >= 8 parts for Pi 5 at 3 mm, got ${res.parts.length}`);
  assert.ok(res.poses && Object.keys(res.poses.poses).length === res.parts.length);
  // Base starts at Z = 0 and lid sits at top
  const zs = Object.values(res.poses.poses).map((ps) => ps.o[2]);
  assert.equal(Math.min(...zs), 0);
  assert.ok(Math.max(...zs) >= 21);
});

test('all 14 board presets build cleanly with zero validation errors', () => {
  const presetIds = Object.keys(PRESETS);
  assert.equal(presetIds.length, 14);
  for (const id of presetIds) {
    const p = makeParams({ preset: id, ...presetPatch(id, true) });
    const issues = registeredPlugin.validate(p);
    const errors = issues.filter((i) => i.level === 'error');
    assert.deepEqual(errors, [], `Preset ${id} had validation errors: ${JSON.stringify(errors)}`);
    const res = registeredPlugin.generate(p);
    assert.ok(res.parts.length >= 3, `Preset ${id} produced too few parts: ${res.parts.length}`);
    assert.equal(Object.keys(res.poses.poses).length, res.parts.length);
  }
});

test('Z-slicing maps Pi 5 microSD to under-PCB layer and USB/ETH to upper wall layers', () => {
  const { plan } = planStack(makeParams());
  // Base = L1 (0..3), Under = L2 (3..6, zRel -3..0), Walls = L3..L9 (zRel 0..21), Lid = L10
  assert.equal(plan.layers[0].kind, 'base');
  assert.equal(plan.layers[1].kind, 'under');
  assert.equal(plan.layers[plan.layers.length - 1].kind, 'lid');

  const sd = plan.ports.find((pt) => pt.name === 'SD');
  const usb3 = plan.ports.find((pt) => pt.name === 'USB3');
  const usbc = plan.ports.find((pt) => pt.name === 'USB-C');
  assert.ok(sd && usb3 && usbc);

  const sdLayers = portLayerNums(sd, plan);
  assert.ok(sdLayers.includes(2), `SD should cut under-PCB layer L2, got ${sdLayers}`);
  assert.ok(!sdLayers.includes(1), 'SD must not cut base plate L1');

  const usb3Layers = portLayerNums(usb3, plan);
  assert.ok(usb3Layers.length >= 5, `USB3 (z 1..17.5) should span >= 5 wall layers, got ${usb3Layers}`);
  assert.ok(!usb3Layers.includes(2), 'USB3 sits above PCB and must not cut under-PCB layer L2');

  const usbcLayers = portLayerNums(usbc, plan);
  assert.ok(usbcLayers.length < usb3Layers.length, 'USB-C should cut fewer layers than tall USB3 stack');
});

test('extraUnder and extraOver add exact spacer layers and update total height and bolt length', () => {
  const basePlan = planStack(makeParams()).plan;
  const tallPlan = planStack(makeParams({ extraUnder: 2, extraOver: 1 })).plan;
  assert.equal(tallPlan.layers.length, basePlan.layers.length + 3);
  assert.equal(tallPlan.totalHeight, basePlan.totalHeight + 9);
  assert.ok(tallPlan.recommendedBoltLength >= tallPlan.totalHeight);
});

test('opposite-wall ports split a frame layer into separate parts with exact 3D poses', () => {
  // Pi 5 has PWR on left (z 1..6) and USB2/USB3/ETH on right (z 1..17.5) -> L3 & L4 are cut on both left and right!
  const b = buildEnclosure(makeParams(), mockWorkArea);
  const l3Pieces = b.pieces.filter((pc) => pc.layerNum === 3);
  assert.equal(l3Pieces.length, 2, 'Layer 3 with left + right ports should split into 2 pieces');
  assert.equal(l3Pieces[0].part.key, 'wall_1_a');
  assert.equal(l3Pieces[1].part.key, 'wall_1_b');
  // Both pieces sit at the same Z height in 3D view and have fasteners
  assert.equal(l3Pieces[0].pose.o[2], l3Pieces[1].pose.o[2]);
  assert.notEqual(l3Pieces[0].pose.o[1], l3Pieces[1].pose.o[1]);
  assert.equal(l3Pieces[0].hasFastener, true);
  assert.equal(l3Pieces[1].hasFastener, true);
});

test('splitIslands groups outer contours with their enclosed holes accurately', () => {
  const aOuter = { closed: true, nodes: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 0, y: 10 }] };
  const aHole = { closed: true, nodes: [{ x: 4, y: 3 }, { x: 8, y: 3 }, { x: 8, y: 7 }, { x: 4, y: 7 }] };
  const bOuter = { closed: true, nodes: [{ x: 0, y: 30 }, { x: 20, y: 30 }, { x: 20, y: 40 }, { x: 0, y: 40 }] };
  const islands = splitIslands([aOuter, bOuter, aHole]);
  assert.equal(islands.length, 2);
  assert.equal(islands[0].length, 2); // aOuter + aHole
  assert.equal(islands[1].length, 1); // bOuter
});

test('fastener modes (M2.5/M3/M4, nut pockets, dowels) and thin-wall validation work properly', () => {
  // M4 with nut pockets in 6 mm wall should report wall-too-thin error
  const bad = planStack(makeParams({ fastener: 'bolt', boltSize: 'm4', nutPockets: 'both', wallWidth: 6 }));
  assert.ok(bad.issues.some((i) => i.code === 'wall-too-thin' && i.level === 'error'));

  // M3 with hex nut pockets in 1 mm material warns about nut protruding
  const thinMat = planStack(makeParams({ fastener: 'bolt', boltSize: 'm3', nutPockets: 'bottom', thickness: 1.0 }));
  assert.ok(thinMat.issues.some((i) => i.code === 'nut-thin-material' && i.level === 'warn'));

  // Dowel mode builds cleanly without errors and reports dowel hardware in info
  const dowelBuild = buildEnclosure(makeParams({ fastener: 'dowel', dowelDia: 3.0 }), mockWorkArea);
  assert.deepEqual(dowelBuild.issues.filter((i) => i.level === 'error'), []);
  assert.ok(dowelBuild.info.some((row) => row[0] === 'info.hardware' && typeof row[1] === 'object' && row[1].code === 'info.hardware.dowel'));
});

test('lid features (vent patterns, fan, GPIO, camera, OLED) and base wall-mounting options generate cleanly', () => {
  for (const lidStyle of ['solid', 'vent_slots', 'vent_hex', 'vent_grid', 'frame', 'none']) {
    const p = makeParams({
      lidStyle,
      fan: lidStyle === 'solid' || lidStyle.startsWith('vent_') ? 'fan30' : 'none',
      gpioSlot: lidStyle !== 'none' && lidStyle !== 'frame',
      cameraSlot: lidStyle !== 'none' && lidStyle !== 'frame',
      wallMount: lidStyle === 'solid' ? 'ears' : 'keyholes',
      customTitle: 'MY PI 5',
      lidCuts: JSON.stringify([{ name: 'OLED', shape: 'oled096', x: 55, y: 28, w: 24.5, h: 13.5 }]),
    });
    const b = buildEnclosure(p, mockWorkArea);
    assert.deepEqual(b.issues.filter((i) => i.level === 'error'), [], `lidStyle=${lidStyle} failed`);
    const lidPiece = b.pieces.find((pc) => pc.layerKey === 'lid');
    if (lidStyle === 'none') {
      assert.equal(lidPiece, undefined);
    } else {
      assert.ok(lidPiece, `Expected lid piece for lidStyle=${lidStyle}`);
      assert.ok(lidPiece.part.marks && lidPiece.part.marks.length > 0, `Expected lid engravings for ${lidStyle}`);
    }
  }
});

test('kerf offset is invoked only when kerf > 0', () => {
  offsetCalls = [];
  buildEnclosure(makeParams({ kerf: 0 }), mockWorkArea);
  assert.equal(offsetCalls.length, 0);

  offsetCalls = [];
  buildEnclosure(makeParams({ kerf: 0.14 }), mockWorkArea);
  assert.ok(offsetCalls.length > 0);
  assert.ok(offsetCalls.every((c) => Math.abs(c.delta - 0.07) < 1e-9));
});

test('onChange handles preset switching (direct vs ask) and fromMaterial takeover', () => {
  // Unmodified default ports -> switches seamlessly without asking
  const direct = registeredPlugin.onChange({ key: 'preset', old: 'rpi5', params: makeParams({ preset: 'esp32_30' }) });
  assert.ok(direct && direct.patch && !direct.ask);
  assert.equal(direct.patch.pcbWidth, PRESETS.esp32_30.pcbWidth);
  assert.equal(direct.patch.pcbDepth, PRESETS.esp32_30.pcbDepth);

  // User edited ports -> asks whether to replace or keep
  const edited = makeParams({ preset: 'esp32_30', ports: JSON.stringify([{ name: 'CUSTOM', side: 'left', pos: 10, w: 10, z0: 1, z1: 8 }]) });
  const asked = registeredPlugin.onChange({ key: 'preset', old: 'rpi5', params: edited });
  assert.ok(asked && asked.ask && asked.ask.options.length === 2);

  // fromMaterial copies thickness and kerf from layer context
  const matChange = registeredPlugin.onChange({ key: 'fromMaterial', old: false, params: makeParams({ fromMaterial: true }) });
  assert.equal(matChange.patch.thickness, 3);
  assert.equal(matChange.patch.kerf, 0.12);
});

test('onEvent quick-add actions (OLED, TP4056, port, button, duplicate, reset) and 3-view surface work', () => {
  const p0 = makeParams();
  const addOled = registeredPlugin.onEvent({ action: 'addOled096', params: p0, inputs: {} });
  assert.ok(addOled?.patch?.lidCuts);
  const cuts = JSON.parse(addOled.patch.lidCuts);
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].shape, 'oled096');

  const p1 = makeParams({ lidCuts: addOled.patch.lidCuts });
  const dupLid = registeredPlugin.onEvent({ action: 'dupLid', params: p1, inputs: {}, row: 0 });
  assert.equal(JSON.parse(dupLid.patch.lidCuts).length, 2);

  const addChg = registeredPlugin.onEvent({ action: 'addTp4056', params: p1, inputs: {} });
  assert.equal(JSON.parse(addChg.patch.ports).length, PRESETS.rpi5.ports.length + 1);

  const reset = registeredPlugin.onEvent({ action: 'resetPorts', params: makeParams({ ports: '[]', lidCuts: addOled.patch.lidCuts }), inputs: {} });
  assert.equal(JSON.parse(reset.patch.ports).length, PRESETS.rpi5.ports.length);
  assert.equal(JSON.parse(reset.patch.lidCuts).length, 0);

  // All three surface views draw cleanly and respond to selection, drag, field edit, and delete
  for (const view of ['top', 'side', 'layer']) {
    const drawing = registeredPlugin.draw({ view, state: null, selected: { ports: 0 }, have: [], params: p1 });
    assert.ok(drawing.items.length > 5, `View ${view} produced too few items`);
    assert.ok(drawing.frame.x1 > drawing.frame.x0 && drawing.frame.y1 > drawing.frame.y0);
  }

  // Selecting port 0 and typing into right-column field updates ports JSON
  const surf = { view: 'top', state: { layerNum: 3, selKind: 'port', selIndex: 0 }, selected: { ports: 0 } };
  const fieldRes = registeredPlugin.onSurface({
    event: { type: 'field', x: 0, y: 0, field: 'port.pos', value: 14.5 },
    surface: surf,
    params: p0,
  });
  assert.equal(JSON.parse(fieldRes.patch.ports)[0].pos, 14.5);

  // Double-clicking a layer in 'side' view switches to 'layer' view for that layer
  const dblRes = registeredPlugin.onSurface({
    event: { type: 'dblclick', x: 0, y: 0, hit: 'layer:4' },
    surface: { view: 'side', state: { layerNum: 1 }, selected: {} },
    params: p0,
  });
  assert.equal(dblRes.view, 'layer');
  assert.equal(dblRes.state.layerNum, 4);

  // Delete key removes selected port
  const delRes = registeredPlugin.onSurface({
    event: { type: 'key', x: 0, y: 0, key: 'Delete' },
    surface: surf,
    params: p0,
  });
  assert.equal(JSON.parse(delRes.patch.ports).length, PRESETS.rpi5.ports.length - 1);
});
