// Comprehensive Node test suite for plugins/slicer-3d.
// Tests manifest integrity (all KizamuBeam v6 contract rules, steps, showIf, EN/DE texts),
// all 7 construction techniques on realistic 3D meshes (box, octahedron, sphere, tilted box),
// 3D poses, spacing curve monotonicity & interactivity, 4-view drawing surface & pointer events,
// material sync, Fit-Test page, assembly PlanSheet, and determinism.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const pluginDir = resolve(new URL('..', import.meta.url).pathname);
const manifest = JSON.parse(readFileSync(resolve(pluginDir, 'plugin.json'), 'utf8'));
const spec = manifest.plugins[0];
const bundleCode = readFileSync(resolve(pluginDir, 'dist/plugin.js'), 'utf8');

// ---- Synthetic 3D meshes (kzm1: encoder matching KizamuBeam's exact binary format) ----

function encodeKzm1(posArr, triArr) {
  const nv = posArr.length / 3;
  const nt = triArr.length / 3;
  const buf = Buffer.alloc(8 + nv * 12 + nt * 12);
  buf.writeUInt32LE(nv, 0);
  buf.writeUInt32LE(nt, 4);
  for (let i = 0; i < posArr.length; i++) buf.writeFloatLE(posArr[i], 8 + i * 4);
  for (let i = 0; i < triArr.length; i++) buf.writeUInt32LE(triArr[i], 8 + nv * 12 + i * 4);
  return 'kzm1:' + buf.toString('base64');
}

function makeOctahedronMesh(r = 30) {
  const pos = [
    r, 0, 0,
    -r, 0, 0,
    0, r, 0,
    0, -r, 0,
    0, 0, r,
    0, 0, -r,
  ];
  const tri = [
    4, 0, 2, 4, 2, 1, 4, 1, 3, 4, 3, 0,
    5, 2, 0, 5, 1, 2, 5, 3, 1, 5, 0, 3,
  ];
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri), data: encodeKzm1(pos, tri) };
}

function makeBoxMesh(wx = 80, wy = 50, wz = 60, tiltDeg = 0) {
  const hx = wx / 2, hy = wy / 2, hz = wz / 2;
  const raw = [
    [-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz], [-hx, hy, -hz],
    [-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz],
  ];
  const a = (tiltDeg * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  const pos = raw.flatMap(([x, y, z]) => [x * c - z * s, y, x * s + z * c]);
  const tri = [
    0, 2, 1, 0, 3, 2, // bottom
    4, 5, 6, 4, 6, 7, // top
    0, 1, 5, 0, 5, 4, // front
    2, 3, 7, 2, 7, 6, // back
    0, 4, 7, 0, 7, 3, // left
    1, 2, 6, 1, 6, 5, // right
  ];
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri), data: encodeKzm1(pos, tri) };
}

function makeSphereMesh(r = 40, latSteps = 8, lonSteps = 12) {
  const verts = [];
  verts.push([0, 0, r]); // north pole = 0
  for (let i = 1; i < latSteps; i++) {
    const phi = (Math.PI * i) / latSteps;
    for (let j = 0; j < lonSteps; j++) {
      const th = (2 * Math.PI * j) / lonSteps;
      verts.push([r * Math.sin(phi) * Math.cos(th), r * Math.sin(phi) * Math.sin(th), r * Math.cos(phi)]);
    }
  }
  const south = verts.length;
  verts.push([0, 0, -r]);
  const tri = [];
  for (let j = 0; j < lonSteps; j++) {
    const jn = (j + 1) % lonSteps;
    tri.push(0, 1 + j, 1 + jn);
  }
  for (let i = 0; i < latSteps - 2; i++) {
    const r0 = 1 + i * lonSteps;
    const r1 = 1 + (i + 1) * lonSteps;
    for (let j = 0; j < lonSteps; j++) {
      const jn = (j + 1) % lonSteps;
      tri.push(r0 + j, r1 + j, r1 + jn, r0 + j, r1 + jn, r0 + jn);
    }
  }
  const lastRow = 1 + (latSteps - 2) * lonSteps;
  for (let j = 0; j < lonSteps; j++) {
    const jn = (j + 1) % lonSteps;
    tri.push(lastRow + j, south, lastRow + jn);
  }
  const pos = verts.flat();
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri), data: encodeKzm1(pos, tri) };
}

// ---- Faithful Mock Host (real 3D mesh slicing + 2D polygon operations) ----

function worldTransform(mesh, up, size) {
  const n = mesh.pos.length / 3;
  let lo0 = Infinity, lo1 = Infinity, lo2 = Infinity;
  let hi0 = -Infinity, hi1 = -Infinity, hi2 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = mesh.pos[i * 3], y = mesh.pos[i * 3 + 1], z = mesh.pos[i * 3 + 2];
    const wx = x, wy = up === 'y' ? -z : y, wz = up === 'y' ? y : z;
    if (wx < lo0) lo0 = wx; if (wy < lo1) lo1 = wy; if (wz < lo2) lo2 = wz;
    if (wx > hi0) hi0 = wx; if (wy > hi1) hi1 = wy; if (wz > hi2) hi2 = wz;
  }
  const span = Math.max(hi0 - lo0, hi1 - lo1, hi2 - lo2, 1e-6);
  const k = size / span;
  const cx = (lo0 + hi0) / 2, cy = (lo1 + hi1) / 2;
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const x = mesh.pos[i * 3], y = mesh.pos[i * 3 + 1], z = mesh.pos[i * 3 + 2];
    out[i * 3] = (x - cx) * k;
    out[i * 3 + 1] = ((up === 'y' ? -z : y) - cy) * k;
    out[i * 3 + 2] = ((up === 'y' ? y : z) - lo2) * k;
  }
  return out;
}

/** Real triangle-plane slicer returning closed 2D polygon loops in (u, v) */
function sliceMeshAtHeight(worldPos, tri, frame, h) {
  const dot = (ax, ay, az, v) => ax * v[0] + ay * v[1] + az * v[2];
  const segs = [];
  for (let t = 0; t < tri.length; t += 3) {
    const idx = [tri[t] * 3, tri[t + 1] * 3, tri[t + 2] * 3];
    const pts = idx.map((k) => [worldPos[k], worldPos[k + 1], worldPos[k + 2]]);
    const ds = pts.map(([x, y, z]) => dot(x, y, z, frame.w) - h);
    const hits = [];
    for (let e = 0; e < 3; e++) {
      const a = e, b = (e + 1) % 3;
      const da = ds[a], db = ds[b];
      if ((da < 0 && db >= 0) || (db < 0 && da >= 0)) {
        const f = da / (da - db);
        const px = pts[a][0] + (pts[b][0] - pts[a][0]) * f;
        const py = pts[a][1] + (pts[b][1] - pts[a][1]) * f;
        const pz = pts[a][2] + (pts[b][2] - pts[a][2]) * f;
        hits.push([dot(px, py, pz, frame.u), dot(px, py, pz, frame.v)]);
      }
    }
    if (hits.length === 2 && Math.hypot(hits[0][0] - hits[1][0], hits[0][1] - hits[1][1]) > 1e-5) {
      segs.push(hits);
    }
  }
  if (!segs.length) return { region: [], open: 0 };

  // Stitch segments into closed loops
  const used = new Uint8Array(segs.length);
  const loops = [];
  let open = 0;
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const chain = [segs[i][0], segs[i][1]];
    let grew = true;
    while (grew) {
      grew = false;
      const tail = chain[chain.length - 1];
      let bestJ = -1, bestFlip = false, bestD = 0.25;
      for (let j = 0; j < segs.length; j++) {
        if (used[j]) continue;
        const d0 = Math.hypot(segs[j][0][0] - tail[0], segs[j][0][1] - tail[1]);
        const d1 = Math.hypot(segs[j][1][0] - tail[0], segs[j][1][1] - tail[1]);
        if (d0 < bestD) { bestD = d0; bestJ = j; bestFlip = false; }
        if (d1 < bestD) { bestD = d1; bestJ = j; bestFlip = true; }
      }
      if (bestJ >= 0) {
        used[bestJ] = 1;
        chain.push(bestFlip ? segs[bestJ][0] : segs[bestJ][1]);
        grew = true;
      }
    }
    const dClose = Math.hypot(chain[0][0] - chain[chain.length - 1][0], chain[0][1] - chain[chain.length - 1][1]);
    if (dClose < 0.5 && chain.length >= 4) {
      chain.pop();
      loops.push(chain.flat());
    } else if (chain.length >= 3) {
      open++;
      loops.push(chain.flat());
    }
  }
  return { region: loops, open };
}

function polyArea(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i += 2) {
    const j = (i + 2) % poly.length;
    a += poly[i] * poly[j + 1] - poly[j] * poly[i + 1];
  }
  return Math.abs(a) * 0.5;
}

function polyBounds(polys) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of polys) {
    for (let i = 0; i < p.length; i += 2) {
      if (p[i] < x0) x0 = p[i]; if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1]; if (p[i + 1] > y1) y1 = p[i + 1];
    }
  }
  return Number.isFinite(x0) ? { x0, y0, x1, y1 } : { x0: 0, y0: 0, x1: 0, y1: 0 };
}

function createMockHost({ material = { name: 'Birch 3mm', thickness: 3, kerf: 0.15, pairPlay: 0, pairPlayTotal: 0, slotPlay: -0.05 }, workArea = { width: 400, height: 300 } } = {}) {
  const storedMeshes = new Map();
  const host = {
    registerMesh(id, mesh) { storedMeshes.set(id, mesh); },
    progress() {},
    context(what) {
      if (what === 'material') return material;
      if (what === 'workArea') return workArea;
      return null;
    },
    fit({ pts, closed }) {
      return { closed: !!closed, nodes: pts.map(([x, y]) => ({ x, y })) };
    },
    slice({ model, up = 'z', size = 100, frame, heights }) {
      const m = storedMeshes.get(model);
      if (!m) throw new Error('missing mesh');
      const f = frame ?? { u: [1, 0, 0], v: [0, 1, 0], w: [0, 0, 1] };
      const wp = worldTransform(m, up, size);
      let lo0 = Infinity, lo1 = Infinity, lo2 = Infinity;
      let hi0 = -Infinity, hi1 = -Infinity, hi2 = -Infinity;
      for (let i = 0; i < wp.length; i += 3) {
        const u = wp[i] * f.u[0] + wp[i + 1] * f.u[1] + wp[i + 2] * f.u[2];
        const v = wp[i] * f.v[0] + wp[i + 1] * f.v[1] + wp[i + 2] * f.v[2];
        const w = wp[i] * f.w[0] + wp[i + 1] * f.w[1] + wp[i + 2] * f.w[2];
        if (u < lo0) lo0 = u; if (u > hi0) hi0 = u;
        if (v < lo1) lo1 = v; if (v > hi1) hi1 = v;
        if (w < lo2) lo2 = w; if (w > hi2) hi2 = w;
      }
      return {
        min: [lo0, lo1, lo2],
        max: [hi0, hi1, hi2],
        layers: heights.map((h) => sliceMeshAtHeight(wp, m.tri, f, h)),
      };
    },
    region(input) {
      switch (input.op) {
        case 'loops':
          return (input.loops ?? []).filter((l) => l.length >= 6);
        case 'band': {
          const line = input.line ?? [];
          const r = input.radius ?? 5;
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (let i = 0; i < line.length; i += 2) {
            x0 = Math.min(x0, line[i]); x1 = Math.max(x1, line[i]);
            y0 = Math.min(y0, line[i + 1]); y1 = Math.max(y1, line[i + 1]);
          }
          return [[x0 - r, y0 - r, x1 + r, y0 - r, x1 + r, y1 + r, x0 - r, y1 + r]];
        }
        case 'union':
          return [...(input.a ?? []), ...(input.b ?? [])];
        case 'intersection': {
          const a = input.a ?? [], b = input.b ?? [];
          if (!a.length || !b.length) return [];
          const ba = polyBounds(a), bb = polyBounds(b);
          if (ba.x1 < bb.x0 || bb.x1 < ba.x0 || ba.y1 < bb.y0 || bb.y1 < ba.y0) return [];
          // Clip each polygon of a to bounding box of b (Sutherland-Hodgman)
          return a.map((poly) => clipPolyRect(poly, bb.x0, bb.y0, bb.x1, bb.y1)).filter((p) => p.length >= 6 && polyArea(p) > 0.05);
        }
        case 'difference': {
          const a = input.a ?? [];
          return a.filter((p) => p.length >= 6);
        }
        case 'offset': {
          const a = input.a ?? [];
          const d = input.delta ?? 0;
          return a
            .map((poly) => {
              const b = polyBounds([poly]);
              const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
              const rx = Math.max(0.1, (b.x1 - b.x0) / 2);
              const ry = Math.max(0.1, (b.y1 - b.y0) / 2);
              const sx = (rx + d) / rx;
              const sy = (ry + d) / ry;
              if (sx <= 0.05 || sy <= 0.05) return null;
              const out = [];
              for (let i = 0; i < poly.length; i += 2) out.push(cx + (poly[i] - cx) * sx, cy + (poly[i + 1] - cy) * sy);
              return out;
            })
            .filter(Boolean);
        }
        case 'clean': {
          const minA = input.minArea ?? 0;
          const polys = (input.a ?? []).filter((p) => p.length >= 6 && polyArea(p) >= minA);
          return { polys, islands: polys.length };
        }
        case 'islands': {
          const minA = input.minArea ?? 0;
          return (input.a ?? []).filter((p) => p.length >= 6 && polyArea(p) >= minA).map((p) => [p]);
        }
        case 'deepest': {
          const polys = input.polys ?? [];
          if (!polys.length) return null;
          const b = polyBounds(polys);
          return { p: [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2], r: Math.min(b.x1 - b.x0, b.y1 - b.y0) * 0.35 };
        }
        default:
          throw new Error(`unknown region op ${input.op}`);
      }
    },
    nest({ parts, gap }) {
      const out = [];
      let x = 0, y = 0, rowH = 0;
      for (const p of parts) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const s of p.subs) for (const n of s.nodes) {
          x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x);
          y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y);
        }
        const w = Number.isFinite(x0) ? x1 - x0 : 10;
        const h = Number.isFinite(y0) ? y1 - y0 : 10;
        if (x > 0 && x + w > 380) { x = 0; y += rowH + gap; rowH = 0; }
        out.push([x + w / 2, y + h / 2]);
        x += w + gap;
        rowH = Math.max(rowH, h);
      }
      return out;
    },
    check() {
      return [];
    },
  };
  return host;
}

function clipPolyRect(poly, x0, y0, x1, y1) {
  let pts = [];
  for (let i = 0; i < poly.length; i += 2) pts.push([poly[i], poly[i + 1]]);
  const clipEdge = (insideFn, intersectFn) => {
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const ia = insideFn(a), ib = insideFn(b);
      if (ia && ib) out.push(b);
      else if (ia && !ib) out.push(intersectFn(a, b));
      else if (!ia && ib) { out.push(intersectFn(a, b)); out.push(b); }
    }
    pts = out;
  };
  clipEdge((p) => p[0] >= x0, (a, b) => [x0, a[1] + ((x0 - a[0]) * (b[1] - a[1])) / (b[0] - a[0] || 1e-9)]);
  clipEdge((p) => p[0] <= x1, (a, b) => [x1, a[1] + ((x1 - a[0]) * (b[1] - a[1])) / (b[0] - a[0] || 1e-9)]);
  clipEdge((p) => p[1] >= y0, (a, b) => [a[0] + ((y0 - a[1]) * (b[0] - a[0])) / (b[1] - a[1] || 1e-9), y0]);
  clipEdge((p) => p[1] <= y1, (a, b) => [a[0] + ((y1 - a[1]) * (b[0] - a[0])) / (b[1] - a[1] || 1e-9), y1]);
  return pts.flat();
}

function loadPlugin(mockHost) {
  const ctx = vm.createContext({ host: mockHost, console, Math, JSON, Object, Array, Number, String, Boolean, Map, Set, Float32Array, Float64Array, Int32Array, Uint8Array, Uint32Array, DataView, ArrayBuffer, Error });
  vm.runInContext(bundleCode, ctx);
  assert.ok(ctx.plugin, 'plugin should register on globalThis.plugin');
  return ctx.plugin;
}

function defaults(overrides = {}) {
  const out = {};
  for (const p of spec.params) out[p.key] = p.def;
  return { ...out, ...overrides };
}

// =========================================================================
// 1. Manifest & KizamuBeam v6 Contract Validation
// =========================================================================

test('manifest conforms strictly to KizamuBeam v7 plugin contract', () => {
  assert.equal(manifest.format, 'kizamubeam-pack');
  assert.equal(manifest.formatVersion, 2);
  assert.equal(spec.type, 'generator');
  assert.equal(spec.kind, 'assembly');
  assert.equal(spec.api, 1);
  assert.equal(spec.dialog.version, 7);
  assert.ok(spec.params.length <= 100, `too many params: ${spec.params.length}`);
  assert.ok(spec.dialog.steps.length >= 2 && spec.dialog.steps.length <= 8);
  assert.ok(spec.dialog.surface.views.length <= 6);
  assert.ok(spec.dialog.actions.length <= 8);

  // Inputs reference valid model3d resource param, optional: true so toolbox opens dialog directly
  assert.equal(spec.inputs[0].kind, 'model3d');
  assert.equal(spec.inputs[0].optional, true);
  assert.equal(spec.inputs[0].action, 'pickModel');
  const modelParam = spec.params.find((p) => p.key === spec.inputs[0].param);
  assert.equal(modelParam?.type, 'data');
  assert.equal(modelParam?.resource, 'model3d');
  const pickAct = spec.dialog.actions.find((a) => a.id === 'pickModel');
  assert.deepEqual(pickAct?.inputs, ['model3d']);
  assert.equal(pickAct?.store, 'model');
  assert.equal(pickAct?.storeName, 'name');
  assert.deepEqual(pickAct?.showIf, { eq: ['modelSource', 'imported'] });

  // Every step item is a valid non-data param, action, or 'surface', and appears at most once
  const known = new Set([
    ...spec.params.filter((p) => p.type !== 'data').map((p) => p.key),
    ...spec.dialog.actions.map((a) => a.id),
    'surface',
  ]);
  const used = new Set();
  for (const st of spec.dialog.steps) {
    for (const item of st.items) {
      assert.ok(known.has(item), `unknown step item "${item}" in step "${st.id}"`);
      assert.ok(!used.has(item), `duplicate step item "${item}"`);
      used.add(item);
    }
  }
  // Ensure every non-data param is placed in a step
  for (const k of known) {
    assert.ok(used.has(k), `item "${k}" is not placed in any dialog step`);
  }

  // Exact KizamuBeam src/plugins/manifest.ts regex validation (prevents installer rejections!)
  const ID_RE = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;
  const KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/;
  const TEXT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/;
  const LANG_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?$/;

  assert.match(manifest.id, ID_RE, `pack id invalid: ${manifest.id}`);
  assert.match(spec.id, ID_RE, `plugin id invalid: ${spec.id}`);
  for (const p of spec.params) {
    assert.match(p.key, KEY_RE, `param key invalid: ${p.key}`);
    if (p.type === 'enum') {
      for (const opt of p.options) {
        assert.match(opt, TEXT_KEY_RE, `enum option "${opt}" on param "${p.key}" violates TEXT_KEY_RE`);
        assert.match(`${p.key}.${opt}`, TEXT_KEY_RE, `enum text key "${p.key}.${opt}" violates TEXT_KEY_RE`);
      }
      assert.ok(p.options.includes(p.def), `enum def "${p.def}" not in options of "${p.key}"`);
    }
  }
  for (const a of spec.dialog.actions) {
    assert.match(a.id, KEY_RE, `action id invalid: ${a.id}`);
    assert.match(a.label, TEXT_KEY_RE, `action label key invalid: ${a.label}`);
  }
  for (const v of spec.dialog.surface.views) {
    assert.match(v.id, KEY_RE, `view id invalid: ${v.id}`);
    assert.match(v.label, TEXT_KEY_RE, `view label key invalid: ${v.label}`);
  }
  for (const st of spec.dialog.steps) {
    assert.match(st.id, KEY_RE, `step id invalid: ${st.id}`);
    assert.match(st.label, TEXT_KEY_RE, `step label key invalid: ${st.label}`);
  }
  for (const [lang, entries] of Object.entries(spec.texts)) {
    assert.match(lang, LANG_RE, `invalid lang: ${lang}`);
    for (const [k, v] of Object.entries(entries)) {
      assert.match(k, TEXT_KEY_RE, `[${lang}] invalid text key: ${k}`);
      assert.ok(typeof v === 'string' && v.length <= 400, `[${lang}] text "${k}" exceeds 400 chars`);
    }
  }

  // Ensure all 6 languages (en, de, es, fr, it, pt-BR) have 100% key parity across pack metadata and plugin texts
  const langs = ['en', 'de', 'es', 'fr', 'it', 'pt-BR'];
  const enKeys = Object.keys(spec.texts.en).sort();
  for (const lang of langs) {
    assert.ok(manifest.name[lang], `missing top-level name for ${lang}`);
    assert.ok(manifest.description[lang], `missing top-level description for ${lang}`);
    const tx = spec.texts[lang];
    assert.ok(tx, `missing texts for ${lang}`);
    assert.deepEqual(Object.keys(tx).sort(), enKeys, `[${lang}] text keys do not match en`);
    assert.ok(tx.name && tx.desc && tx.label);
    for (const p of spec.params) {
      if (p.type === 'data') continue;
      assert.ok(tx[p.key], `[${lang}] missing text for param "${p.key}"`);
      if (p.type === 'enum') {
        for (const opt of p.options) {
          assert.ok(tx[`${p.key}.${opt}`], `[${lang}] missing text for option "${p.key}.${opt}"`);
        }
      }
    }
    for (const st of spec.dialog.steps) assert.ok(tx[st.label], `[${lang}] missing step text ${st.label}`);
    for (const v of spec.dialog.surface.views) assert.ok(tx[v.label], `[${lang}] missing view text ${v.label}`);
    for (const h of spec.dialog.surface.help) assert.ok(tx[h], `[${lang}] missing help text ${h}`);
    for (const a of spec.dialog.actions) assert.ok(tx[a.label], `[${lang}] missing action text ${a.label}`);
  }

  // Validate iconImage and previewImage exist and meet KizamuBeam PNG size/dimension rules
  assert.equal(spec.iconImage, '@icon.png');
  assert.equal(spec.previewImage, '@preview.png');
  const iconBytes = readFileSync(resolve(pluginDir, 'icon.png'));
  const prevBytes = readFileSync(resolve(pluginDir, 'preview.png'));
  assert.ok(iconBytes.length <= 128 * 1024, `icon.png exceeds 128 KB (${iconBytes.length})`);
  assert.ok(prevBytes.length <= 512 * 1024, `preview.png exceeds 512 KB (${prevBytes.length})`);
  // PNG header width/height check (IHDR at byte 16..24)
  const iw = iconBytes.readUInt32BE(16), ih = iconBytes.readUInt32BE(20);
  const pw = prevBytes.readUInt32BE(16), ph = prevBytes.readUInt32BE(20);
  assert.equal(iw, ih, `icon.png must be square (${iw}x${ih})`);
  assert.ok(iw >= 32 && iw <= 512, `icon.png size out of range (${iw})`);
  assert.ok(pw >= 120 && pw <= 2048 && ph >= 120 && ph <= 2048, `preview.png size out of range (${pw}x${ph})`);
});

// =========================================================================
// 2. All 7 Construction Techniques + 3D Poses + Geometry Validity
// =========================================================================

test('all 7 techniques generate valid parts, 3D poses, labels, info, and plan on sphere & octahedron', () => {
  const mockHost = createMockHost();
  const sphere = makeSphereMesh(50, 8, 12);
  const octa = makeOctahedronMesh(40);
  mockHost.registerMesh('m-sphere', sphere);
  mockHost.registerMesh('m-octa', octa);

  const plugin = loadPlugin(mockHost);
  plugin.resource({ kind: 'model3d', id: 'm-sphere', data: sphere.data });
  plugin.resource({ kind: 'model3d', id: 'm-octa', data: octa.data });

  const techniques = [
    { modelSource: 'imported', technique: 'stacked', model: 'm-sphere', name: 'sphere.stl', size: 100, thickness: 5, dowelType: 'dowel', dowelShape: 'hex', hideDowels: true },
    { modelSource: 'imported', technique: 'stacked', model: 'm-sphere', name: 'sphere.stl', size: 100, thickness: 5, ringMode: true, ringWall: 10, dowelType: 'spacer', stackGap: 3 },
    { modelSource: 'imported', technique: 'interlocked', model: 'm-sphere', name: 'sphere.stl', size: 120, countA: 5, countB: 4, gridAngle: 15 },
    { modelSource: 'imported', technique: 'radial', model: 'm-sphere', name: 'sphere.stl', size: 120, radialCount: 8, radialRings: 3, centerHole: 8 },
    { modelSource: 'imported', technique: 'curve', model: 'm-sphere', name: 'sphere.stl', size: 120, curveRibs: 8 },
    { modelSource: 'imported', technique: 'folded', model: 'm-octa', name: 'octa.stl', size: 100, foldJoint: 'tab', foldLineStyle: 'perf' },
    { modelSource: 'imported', technique: 'folded', model: 'm-sphere', name: 'sphere.stl', size: 100, foldJoint: 'laced', facetSize: 24 },
    { modelSource: 'imported', technique: 'folded', model: 'm-octa', name: 'octa.stl', size: 100, foldJoint: 'rib', thickness: 3, windowInset: 4 },
    { modelSource: 'imported', technique: 'plaque', model: 'm-sphere', name: 'sphere.stl', size: 120, plaqueLayout: 'parallel', plaqueShape: 'shield', plaqueCount: 6 },
    { modelSource: 'imported', technique: 'plaque', model: 'm-sphere', name: 'sphere.stl', size: 120, plaqueLayout: 'crossed', plaqueShape: 'silhouette', plaqueCount: 5, plaqueCountB: 3, plaqueThickness: 6 },
    { modelSource: 'imported', technique: 'plaque', model: 'm-sphere', name: 'sphere.stl', size: 120, plaqueLayout: 'radial', plaqueShape: 'circle', plaqueCount: 6 },
    { modelSource: 'imported', technique: 'lattice', model: 'm-sphere', name: 'sphere.stl', size: 120, latticeAxes: 'xyz', latticeCount: 3, latticeWall: 10 },
  ];

  for (const cfg of techniques) {
    const p = defaults(cfg);
    const issues = plugin.validate(p);
    assert.equal(issues.filter((i) => i.level === 'error').length, 0, `${cfg.technique} had errors: ${JSON.stringify(issues)}`);

    const res = plugin.generate(p);
    const minParts = cfg.technique === 'folded' && cfg.foldJoint !== 'rib' ? 1 : 2;
    assert.ok(res.parts.length >= minParts, `${cfg.technique} should produce >= ${minParts} part(s) (got ${res.parts.length})`);
    if (cfg.technique === 'folded' && cfg.foldJoint === 'rib') {
      assert.ok(res.parts.some((x) => x.key.startsWith('P-')), 'rib mode should emit face panels');
      assert.ok(res.parts.some((x) => x.key.startsWith('RB-')), 'rib mode should emit angle rib connectors');
    }
    assert.ok(res.poses?.poses, `${cfg.technique} should return 3D poses`);
    assert.ok(res.info.length >= 5, `${cfg.technique} should return info rows`);
    assert.ok(res.plan && res.plan.steps.length >= 2, `${cfg.technique} should produce assembly PlanSheet`);

    // Verify every part has cut paths, finite coordinates, unique keys, and a valid orthonormal 3D pose!
    const seen = new Set();
    for (const part of res.parts) {
      assert.ok(!seen.has(part.key), `duplicate key ${part.key}`);
      seen.add(part.key);
      assert.ok(part.subs.length > 0, `part ${part.key} has no subs`);
      for (const s of part.subs) {
        assert.ok(s.nodes.length >= 2);
        for (const n of s.nodes) {
          assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), `non-finite coord in ${part.key}`);
        }
      }
      const pose = res.poses.poses[part.key];
      assert.ok(pose, `missing 3D pose for ${part.key}`);
      const lu = Math.hypot(...pose.u), lv = Math.hypot(...pose.v), ln = Math.hypot(...pose.n);
      assert.ok(Math.abs(lu - 1) < 1e-3 && Math.abs(lv - 1) < 1e-3 && Math.abs(ln - 1) < 1e-3, `non-unit pose basis for ${part.key}`);
    }
  }
});

// =========================================================================
// 3. Interactive 4-View Surface, Variable Spacing Curve, Multi-Axis & Branches
// =========================================================================

test('4-view surface renders xz, yz, xy, spacing views and handles spacing/dowel/axis/branch/plaque edits', () => {
  const mockHost = createMockHost();
  const sphere = makeSphereMesh(45, 6, 10);
  mockHost.registerMesh('m-sphere', sphere);
  const plugin = loadPlugin(mockHost);
  plugin.resource({ kind: 'model3d', id: 'm-sphere', data: sphere.data });

  let p = defaults({ modelSource: 'imported', model: 'm-sphere', name: 'sphere.stl', technique: 'interlocked', size: 120 });

  // Render all 4 views
  for (const view of ['xz', 'yz', 'xy', 'spacing']) {
    const drawing = plugin.draw({ view, state: null, selected: {}, have: [], params: p });
    assert.ok(drawing.frame.x1 > drawing.frame.x0 && drawing.frame.y1 > drawing.frame.y0, `bad frame in view ${view}`);
    assert.ok(drawing.items.length > 0, `empty items in view ${view}`);
  }

  // Click in Spacing curve view -> adds control point & turns varySpacing = true!
  const addEv = plugin.onSurface({
    event: { type: 'down', x: 35, y: 40 },
    surface: { view: 'spacing', state: null, selected: {} },
    params: p,
  });
  assert.equal(addEv?.patch?.varySpacing, true);
  assert.ok(typeof addEv?.patch?.spacingData === 'string' && addEv.patch.spacingData.length > 10);
  p = { ...p, ...addEv.patch };

  // Dragging that handle updates the curve
  const dragEv = plugin.onSurface({
    event: { type: 'move', x: 40, y: 12, drag: true },
    surface: { view: 'spacing', state: addEv.state, selected: {} },
    params: p,
  });
  assert.ok(dragEv?.patch?.spacingData && dragEv.patch.spacingData !== p.spacingData);
  p = { ...p, ...dragEv.patch };

  // Generate with variable spacing produces distinct slice positions compared to uniform!
  const resVar = plugin.generate(p);
  const resUni = plugin.generate({ ...p, varySpacing: false });
  assert.notEqual(JSON.stringify(resVar.poses), JSON.stringify(resUni.poses));

  // Auto-suggest on spacing view fits curve to model
  const autoEv = plugin.onEvent({ action: 'autoSuggest', params: p, inputs: {}, surface: { view: 'spacing', state: null, selected: {} } });
  assert.equal(autoEv?.patch?.spacingPreset, 'model');
  assert.equal(autoEv?.patch?.varySpacing, true);

  // Stacked custom dowel click in XY cross-section view
  const pStack = defaults({ modelSource: 'imported', model: 'm-sphere', name: 'sphere.stl', technique: 'stacked', axis: 'z', dowelType: 'dowel' });
  const dwAdd = plugin.onSurface({
    event: { type: 'down', x: 10, y: -5 },
    surface: { view: 'xy', state: null, selected: {} },
    params: pStack,
  });
  assert.equal(dwAdd?.patch?.dowelMode, 'custom');
  assert.ok(JSON.parse(dwAdd.patch.dowelsData).length === 1);

  // Radial multi-axis via addItem -> emits SPINE!
  const pRad = defaults({ modelSource: 'imported', model: 'm-sphere', name: 'sphere.stl', technique: 'radial', radialCount: 6, radialRings: 3 });
  const axAdd = plugin.onEvent({ action: 'addItem', params: pRad, inputs: {} });
  const resMultiRad = plugin.generate({ ...pRad, ...axAdd.patch });
  assert.ok(resMultiRad.parts.some((x) => x.key === 'SPINE'), 'multi-axis radial should emit connecting SPINE');

  // Curve branch via addItem -> produces body + branch parts!
  const pCurve = defaults({ modelSource: 'imported', model: 'm-sphere', name: 'sphere.stl', technique: 'curve', curveRibs: 6 });
  const brAdd = plugin.onEvent({ action: 'addItem', params: pCurve, inputs: {} });
  const resBranch = plugin.generate({ ...pCurve, ...brAdd.patch });
  assert.ok(resBranch.parts.some((x) => x.key.startsWith('B1-')), 'curve should emit body parts');

  // Plaque sink drag in YZ view (plaqueBack = front)
  const pPlaque = defaults({ modelSource: 'imported', model: 'm-sphere', name: 'sphere.stl', technique: 'plaque', plaqueBack: 'front', plaqueSink: 10 });
  const plDown = plugin.onSurface({ event: { type: 'down', x: 0, y: 0, hit: 'plaque:sink' }, surface: { view: 'yz', state: null, selected: {} }, params: pPlaque });
  const plMove = plugin.onSurface({ event: { type: 'move', x: 25, y: 0, drag: true }, surface: { view: 'yz', state: plDown.state, selected: {} }, params: pPlaque });
  assert.ok(typeof plMove?.patch?.plaqueSink === 'number' && plMove.patch.plaqueSink !== 10);
});

// =========================================================================
// 4. Laser Workflow: Material Sync, 5-Step Fit-Test, Square-Up, Puzzle Mode & Determinism
// =========================================================================

test('material calibration sync, 5-step fit test on page 2, square-up, thick-fold warning, and determinism', () => {
  const mockHost = createMockHost({
    material: { name: 'Plywood 4mm', thickness: 4.1, kerf: 0.18, pairPlay: 0, pairPlayTotal: 0, slotPlay: -0.06 },
  });
  const tiltedBox = makeBoxMesh(80, 60, 50, 9);
  mockHost.registerMesh('m-tilt', tiltedBox);
  const plugin = loadPlugin(mockHost);
  plugin.resource({ kind: 'model3d', id: 'm-tilt', data: tiltedBox.data });

  // Material sync via onChange
  const matChange = plugin.onChange({ key: 'fromMaterial', old: false, params: defaults({ modelSource: 'imported', model: 'm-tilt', fromMaterial: true }) });
  assert.equal(matChange?.patch?.thickness, 4.1);
  assert.equal(matChange?.patch?.kerf, 0.18);
  assert.equal(matChange?.patch?.play, -0.06);

  // Tilt detection + squareUp action
  const pTilted = defaults({ modelSource: 'imported', model: 'm-tilt', name: 'box.stl', technique: 'stacked', thickness: 5, size: 100 });
  const issues = plugin.validate(pTilted);
  assert.ok(issues.some((i) => i.code === 'mesh-tilted'), 'should warn about 9° tilted boxy mesh');

  const sq = plugin.onEvent({ action: 'squareUp', params: pTilted, inputs: {} });
  assert.ok(sq?.patch && (Math.abs(sq.patch.rotX) > 1 || Math.abs(sq.patch.rotY) > 1), 'squareUp should return rotation correction');

  // Thick-sheet warning for folded tab mode
  const foldIssues = plugin.validate(defaults({ modelSource: 'imported', model: 'm-tilt', name: 'box.stl', technique: 'folded', foldJoint: 'tab', thickness: 3 }));
  assert.ok(foldIssues.some((i) => i.code === 'fold-sheet-thick'), 'should warn when folding 3mm thick sheet');

  // 5-step Fit-Test + Puzzle Mode
  const pFit = defaults({ modelSource: 'imported', model: 'm-tilt', name: 'box.stl', technique: 'interlocked', size: 100, fitTest: true, fitStep: 0.05, puzzleMode: true, planSheet: true });
  const res1 = plugin.generate(pFit);
  const res2 = plugin.generate(pFit);

  assert.ok(res1.parts.some((x) => x.key === 'FIT-COMB' && x.page === 2), 'Fit-Test comb should be on page 2');
  assert.ok(res1.parts.some((x) => x.key === 'FIT-BAR' && x.page === 2), 'Fit-Test mating bar should be on page 2');
  assert.ok(res1.plan.steps.some((s) => s.includes('Puzzle-Schlüssel')), 'PlanSheet should include puzzle mapping key');

  // Strict determinism check (SHA-256 identical across runs)
  const h1 = createHash('sha256').update(JSON.stringify(res1)).digest('hex');
  const h2 = createHash('sha256').update(JSON.stringify(res2)).digest('hex');
  assert.equal(h1, h2, 'generate() must be strictly deterministic');
});

// =========================================================================
// 5. Full plugin:check Enum & Bool Sweep (no crashes across every option!)
// =========================================================================

test('every enum option and bool toggle executes cleanly without errors', () => {
  const mockHost = createMockHost();
  const octa = makeOctahedronMesh(35);
  mockHost.registerMesh('m-octa', octa);
  const plugin = loadPlugin(mockHost);
  plugin.resource({ kind: 'model3d', id: 'm-octa', data: octa.data });

  const base = defaults({ modelSource: 'imported', model: 'm-octa', name: 'octa.stl', size: 90 });

  for (const param of spec.params) {
    if (param.type === 'enum') {
      for (const opt of param.options) {
        // Activate matching technique if param is technique-specific
        const extra = {};
        if (param.showIf?.eq?.[0] === 'technique') extra.technique = param.showIf.eq[1];
        const p = { ...base, ...extra, [param.key]: opt };
        const issues = plugin.validate(p);
        assert.equal(issues.filter((i) => i.level === 'error').length, 0, `${param.key}=${opt} validation error: ${JSON.stringify(issues)}`);
        const res = plugin.generate(p);
        assert.ok(res.parts.length >= 1, `${param.key}=${opt} produced 0 parts`);
      }
    } else if (param.type === 'bool') {
      for (const val of [false, true]) {
        const extra = {};
        if (param.showIf?.eq?.[0] === 'technique') extra.technique = param.showIf.eq[1];
        const p = { ...base, ...extra, [param.key]: val };
        const issues = plugin.validate(p);
        assert.equal(issues.filter((i) => i.level === 'error').length, 0, `${param.key}=${val} validation error: ${JSON.stringify(issues)}`);
      }
    }
  }
});

// =========================================================================
// 6. Bundled Standard 3D Models (Torus, Sphere, Cube, Cylinder, Pyramid, Cone) & In-Dialog Picker
// =========================================================================

test('all 6 built-in 3D models work standalone without imported STL across all 7 techniques', () => {
  assert.equal(manifest.version, '1.2.1');
  const mockHost = createMockHost();
  // Ensure built-in models never call host.slice (which only knows imported model3d resources)
  const origSlice = mockHost.slice;
  let hostSliceCalls = 0;
  mockHost.slice = (...args) => {
    hostSliceCalls++;
    return origSlice(...args);
  };
  const plugin = loadPlugin(mockHost);

  // Opening directly from toolbox (model = '', modelSource = 'torus') defaults cleanly to built-in torus!
  const pDefault = defaults();
  assert.equal(pDefault.modelSource, 'torus');
  assert.equal(plugin.validate(pDefault).filter((i) => i.level === 'error').length, 0);
  const resDef = plugin.generate(pDefault);
  assert.ok(resDef.parts.length >= 4, 'default torus should generate interlocked parts');
  assert.equal(hostSliceCalls, 0, 'built-in model must not invoke host.slice');

  // Test all 6 built-in models across all 7 techniques!
  const models = ['cube', 'cylinder', 'torus', 'sphere', 'pyramid', 'cone'];
  const techs = ['stacked', 'interlocked', 'radial', 'curve', 'folded', 'plaque', 'lattice'];
  for (const ms of models) {
    for (const tech of techs) {
      const p = defaults({
        modelSource: ms,
        technique: tech,
        size: 100,
        thickness: tech === 'stacked' ? 6 : 3,
        countA: 5,
        countB: 4,
        radialCount: 6,
        radialRings: 3,
        curveRibs: 6,
        plaqueCount: 5,
        latticeCount: 3,
      });
      const issues = plugin.validate(p);
      assert.equal(issues.filter((i) => i.level === 'error').length, 0, `${ms}/${tech} error: ${JSON.stringify(issues)}`);
      const res = plugin.generate(p);
      assert.ok(res.parts.length >= 1, `${ms}/${tech} produced no parts`);
      assert.ok(res.poses?.poses && Object.keys(res.poses.poses).length >= 1, `${ms}/${tech} missing 3D poses`);
      assert.equal(res.label?.values?.name?.code, `modelSource.${ms}`);
    }
    // Verify 4-view surface renders cleanly for every built-in model
    for (const view of ['xz', 'yz', 'xy', 'spacing']) {
      const d = plugin.draw({ view, state: null, selected: {}, have: [], params: defaults({ modelSource: ms }) });
      assert.ok(d.frame.x1 > d.frame.x0 && d.frame.y1 > d.frame.y0, `bad frame for ${ms} in ${view}`);
    }
  }
  assert.equal(hostSliceCalls, 0, 'built-in models must never call host.slice');
});

test('imported model mode prompts cleanly when empty and pickModel action switches to imported', () => {
  const mockHost = createMockHost();
  const plugin = loadPlugin(mockHost);
  const pEmpty = defaults({ modelSource: 'imported', model: '' });
  const issues = plugin.validate(pEmpty);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, 'no-model');
  assert.equal(issues[0].key, 'modelSource');
  assert.equal(issues[0].level, 'error');

  // Clicking pickModel (or dropping an STL via inputs.action) patches modelSource = 'imported' and reports loaded filename
  const ev = plugin.onEvent({ action: 'pickModel', params: defaults({ model: 'm-1', name: 'vase' }), inputs: { model: { name: 'vase' } } });
  assert.equal(ev?.patch?.modelSource, 'imported');
  assert.equal(ev?.message?.code, 'msg.modelLoaded');
  assert.equal(ev?.message?.values?.name, 'vase');
});
