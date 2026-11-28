// Comprehensive Node test suite for plugins/jigsaw (org.kizamubeam.jigsaw).
// Verifies manifest & 5-language i18n completeness, all 8 puzzle shapes (rect, hexagon, circle,
// oval, triangle, octagon, star, heart), exact 61-piece hexagonal puzzle geometry, rotation-invariant
// uniqueness guarantee, single continuous cut paths (zero double cuts, zero self-intersections / tab collisions),
// matching frame + solid backing tray + multi-page split, 3D poses, piece numbers, v1 migration, and determinism.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const pluginDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(resolve(pluginDir, 'plugin.json'), 'utf8'));
const spec = manifest.plugins[0];
const bundleCode = readFileSync(resolve(pluginDir, 'dist/jigsaw.js'), 'utf8');

function loadPlugin() {
  const sandbox = { globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(bundleCode, sandbox);
  return sandbox.plugin;
}

function defaultParams(overrides = {}) {
  const p = {};
  for (const param of spec.params) p[param.key] = param.def;
  return { ...p, ...overrides };
}

function flattenSub(s, steps = 10) {
  const out = [];
  const n = s.nodes.length;
  for (let i = 0; i < n; i++) {
    const a = s.nodes[i];
    const b = s.nodes[(i + 1) % n];
    out.push({ x: a.x, y: a.y });
    if (i === n - 1 && !s.closed) break;
    if (!a.cout && !b.cin) continue;
    const c1 = a.cout ?? a;
    const c2 = b.cin ?? b;
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const u = 1 - t;
      out.push({
        x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
        y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
      });
    }
  }
  return out;
}

function bboxOfSubs(subs) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of subs) {
    for (const p of flattenSub(s, 8)) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
  }
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

function segsStrictlyCross(a, b, c, d) {
  // Ignore shared endpoints (vertices where cut chains meet)
  const near = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) < 0.05;
  if (near(a, c) || near(a, d) || near(b, c) || near(b, d)) return false;
  const cross = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  const eps = 1e-4;
  return ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps));
}

function hasSelfIntersection(sub, steps = 8) {
  const pts = flattenSub(sub, steps);
  const clean = [];
  for (const p of pts) {
    if (!clean.length || Math.hypot(p.x - clean[clean.length - 1].x, p.y - clean[clean.length - 1].y) > 1e-3) {
      clean.push(p);
    }
  }
  const n = clean.length;
  const segCount = sub.closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const a = clean[i];
    const b = clean[(i + 1) % n];
    for (let j = i + 2; j < segCount; j++) {
      if (sub.closed && i === 0 && j === segCount - 1) continue;
      const c = clean[j];
      const d = clean[(j + 1) % n];
      if (segsStrictlyCross(a, b, c, d)) return true;
    }
  }
  return false;
}

/** Check if any internal cut segments overlap/duplicate each other or strictly cross each other */
function countInternalCrossingsAndDuplicates(subs) {
  const internalSubs = subs.slice(1);
  const allSegs = [];
  for (let si = 0; si < internalSubs.length; si++) {
    const pts = flattenSub(internalSubs[si], 10);
    const n = pts.length;
    const segCount = internalSubs[si].closed ? n : n - 1;
    for (let i = 0; i < segCount; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-3) continue;
      allSegs.push({ si, i, a, b });
    }
  }
  let duplicates = 0;
  let crossings = 0;
  for (let p = 0; p < allSegs.length; p++) {
    const s1 = allSegs[p];
    const minX1 = Math.min(s1.a.x, s1.b.x) - 0.1;
    const maxX1 = Math.max(s1.a.x, s1.b.x) + 0.1;
    const minY1 = Math.min(s1.a.y, s1.b.y) - 0.1;
    const maxY1 = Math.max(s1.a.y, s1.b.y) + 0.1;
    for (let q = p + 1; q < allSegs.length; q++) {
      const s2 = allSegs[q];
      if (Math.max(s2.a.x, s2.b.x) < minX1 || Math.min(s2.a.x, s2.b.x) > maxX1) continue;
      if (Math.max(s2.a.y, s2.b.y) < minY1 || Math.min(s2.a.y, s2.b.y) > maxY1) continue;
      // Check duplicate (same midpoint and parallel)
      const m1x = (s1.a.x + s1.b.x) * 0.5, m1y = (s1.a.y + s1.b.y) * 0.5;
      const m2x = (s2.a.x + s2.b.x) * 0.5, m2y = (s2.a.y + s2.b.y) * 0.5;
      if (Math.hypot(m1x - m2x, m1y - m2y) < 0.05) {
        const sameDir = Math.hypot(s1.a.x - s2.a.x, s1.a.y - s2.a.y) < 0.05 && Math.hypot(s1.b.x - s2.b.x, s1.b.y - s2.b.y) < 0.05;
        const revDir = Math.hypot(s1.a.x - s2.b.x, s1.a.y - s2.b.y) < 0.05 && Math.hypot(s1.b.x - s2.a.x, s1.b.y - s2.a.y) < 0.05;
        if (sameDir || revDir) duplicates++;
      }
      // Ignore adjacent segments in the same subpath
      if (s1.si === s2.si && Math.abs(s1.i - s2.i) <= 1) continue;
      if (segsStrictlyCross(s1.a, s1.b, s2.a, s2.b)) crossings++;
    }
  }
  return { duplicates, crossings };
}

function getInfoValue(res, key) {
  const row = res.info.find(([k]) => k === key);
  return row ? row[1] : undefined;
}

const ALL_SHAPES = ['rect', 'hexagon', 'circle', 'oval', 'triangle', 'octagon', 'star', 'heart'];

test('manifest has complete 5-language i18n and valid param schema', () => {
  const langs = ['en', 'de', 'it', 'es', 'pt-BR'];
  for (const lang of langs) {
    assert.ok(manifest.name[lang], `missing top-level name.${lang}`);
    assert.ok(manifest.description[lang], `missing top-level description.${lang}`);
    assert.ok(spec.texts[lang], `missing texts.${lang}`);
  }
  const enKeys = Object.keys(spec.texts.en).sort();
  for (const lang of langs) {
    assert.deepEqual(Object.keys(spec.texts[lang]).sort(), enKeys, `language ${lang} text keys mismatch en`);
  }
  // Every param key and enum option label must exist in texts.en
  for (const param of spec.params) {
    assert.ok(spec.texts.en[param.key], `missing text for param ${param.key}`);
    if (param.section) assert.ok(spec.texts.en[param.section], `missing text for section ${param.section}`);
    if (param.options) {
      for (const [, optKey] of param.options) {
        assert.ok(spec.texts.en[optKey], `missing text for option ${optKey}`);
      }
    }
  }
});

test('61-piece hexagonal wooden puzzle matches Reddit specs (270 × 233.8 mm, 61 unique pieces, continuous paths, frame + backing)', () => {
  const plugin = loadPlugin();
  const p = defaultParams({
    boardShape: 'hexagon',
    width: 270,
    rings: 4,
    shape: 'mixed',
    jitter: 50,
    uniquePieces: true,
    frame: true,
    frameWidth: 15,
    backing: true,
    numbers: true,
  });
  assert.equal(plugin.validate(p).length, 0);
  const res = plugin.generate(p);

  assert.equal(getInfoValue(res, 'pieces'), '61');
  assert.equal(getInfoValue(res, 'unique-pieces'), '61 / 61');
  assert.equal(res.parts.length, 3);
  assert.deepEqual(Array.from(res.parts, (x) => x.key), ['puzzle', 'frame', 'backing']);

  const puzzle = res.parts[0];
  assert.equal(puzzle.subs[0].closed, true);
  // Check exact 270 × 233.83 mm outer hexagon dimensions
  const box = bboxOfSubs([puzzle.subs[0]]);
  assert.ok(Math.abs(box.w - 270) < 0.05, `expected width ~270, got ${box.w}`);
  assert.ok(Math.abs(box.h - 270 * Math.sqrt(3) / 2) < 0.05, `expected height ~233.83, got ${box.h}`);

  // Check zero self-intersections, zero crossings, zero duplicate cuts!
  const { duplicates, crossings } = countInternalCrossingsAndDuplicates(puzzle.subs);
  assert.equal(duplicates, 0, 'hexagon puzzle must have zero duplicate cut lines');
  assert.equal(crossings, 0, 'hexagon puzzle must have zero crossing/colliding tabs');

  // Check frame outer & inner are clean and non-self-intersecting
  const frame = res.parts[1];
  assert.equal(frame.subs.length, 2);
  assert.equal(hasSelfIntersection(frame.subs[0]), false);
  assert.equal(hasSelfIntersection(frame.subs[1]), false);
  const fOuterBox = bboxOfSubs([frame.subs[0]]);
  const fInnerBox = bboxOfSubs([frame.subs[1]]);
  // Flat-to-flat height increases by exactly 2 * frameWidth = 30 mm
  assert.ok(Math.abs(fOuterBox.h - (box.h + 30)) < 0.05);
  assert.ok(Math.abs(fInnerBox.h - (box.h + 0.2)) < 0.05);

  // Check 3D poses: backing at z=0, puzzle and frame stacked at z=3
  assert.equal(res.poses.poses.backing.o[2], 0);
  assert.equal(res.poses.poses.puzzle.o[2], 3);
  assert.equal(res.poses.poses.frame.o[2], 3);
});

/** Verify no open internal cut path ends in mid-air (every endpoint must touch the outer contour or another internal cut) */
function countDanglingEndpoints(subs) {
  const outerPts = flattenSub(subs[0], 32);
  const distToOuter = (p) => {
    let best = Infinity;
    for (let i = 0; i < outerPts.length; i++) {
      const a = outerPts[i];
      const b = outerPts[(i + 1) % outerPts.length];
      const dx = b.x - a.x, dy = b.y - a.y;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
      const d = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
      if (d < best) best = d;
    }
    return best;
  };
  const internalSubs = subs.slice(1);
  // Collect all vertices of all internal paths
  const allInternalNodes = [];
  for (let si = 0; si < internalSubs.length; si++) {
    const nodes = internalSubs[si].nodes;
    for (let ni = 0; ni < nodes.length; ni++) allInternalNodes.push({ si, ni, x: nodes[ni].x, y: nodes[ni].y });
  }
  let dangling = 0;
  for (let si = 0; si < internalSubs.length; si++) {
    const s = internalSubs[si];
    if (s.closed || s.nodes.length < 2) continue;
    for (const endIdx of [0, s.nodes.length - 1]) {
      const end = s.nodes[endIdx];
      if (distToOuter(end) < 0.35) continue;
      // Check if it meets another node (either on another path or an interior T-junction of the same path)
      const touchesJunction = allInternalNodes.some(
        (nd) => !(nd.si === si && nd.ni === endIdx) && Math.hypot(nd.x - end.x, nd.y - end.y) < 0.15,
      );
      if (!touchesJunction) dangling++;
    }
  }
  return dangling;
}

test('all 8 puzzle shapes generate cleanly with zero errors, zero duplicates, zero crossings, zero dangling cuts, and 100% unique pieces', () => {
  const plugin = loadPlugin();
  const configs = [
    { boardShape: 'rect', width: 200, height: 150, cols: 6, rows: 4, expectedPieces: 24 },
    { boardShape: 'hexagon', width: 220, rings: 3, expectedPieces: 37 },
    { boardShape: 'circle', width: 220, rings: 3, expectedPieces: 31 },
    { boardShape: 'oval', width: 240, height: 180, rings: 3, expectedPieces: 31 },
    { boardShape: 'triangle', width: 220, triRows: 5, expectedPieces: 25 },
    { boardShape: 'octagon', width: 220, rings: 3, expectedPieces: 41 },
    { boardShape: 'star', width: 240, starRings: 2, expectedPieces: 48 },
    { boardShape: 'heart', width: 220, cols: 6, expectedPieces: null },
  ];

  for (const cfg of configs) {
    const p = defaultParams({
      ...cfg,
      seed: 42,
      shape: 'mixed',
      jitter: 60,
      uniquePieces: true,
      frame: true,
      frameWidth: 14,
      backing: true,
      numbers: true,
    });
    const issues = plugin.validate(p);
    const errors = issues.filter((i) => i.level === 'error');
    assert.equal(errors.length, 0, `${cfg.boardShape}: unexpected validation errors: ${JSON.stringify(errors)}`);

    const res = plugin.generate(p);
    const piecesCount = Number(getInfoValue(res, 'pieces'));
    if (cfg.expectedPieces !== null) {
      assert.equal(piecesCount, cfg.expectedPieces, `${cfg.boardShape}: piece count mismatch`);
    } else {
      assert.ok(piecesCount >= 16, `${cfg.boardShape}: expected >= 16 pieces, got ${piecesCount}`);
    }
    assert.equal(getInfoValue(res, 'unique-pieces'), `${piecesCount} / ${piecesCount}`, `${cfg.boardShape}: not all pieces unique`);

    const puzzle = res.parts[0];
    assert.equal(hasSelfIntersection(puzzle.subs[0]), false, `${cfg.boardShape}: outer contour self-intersects`);

    // Check internal cuts: zero duplicates, zero crossings, zero dangling open endpoints!
    const { duplicates, crossings } = countInternalCrossingsAndDuplicates(puzzle.subs);
    assert.equal(duplicates, 0, `${cfg.boardShape}: found ${duplicates} duplicate cut segments`);
    assert.equal(crossings, 0, `${cfg.boardShape}: found ${crossings} crossing/colliding segments`);
    assert.equal(countDanglingEndpoints(puzzle.subs), 0, `${cfg.boardShape}: found dangling internal cut endpoint`);

    // Check frame & backing contours don't self-intersect and don't overlap on the canvas
    const frame = res.parts[1];
    const backing = res.parts[2];
    assert.equal(hasSelfIntersection(frame.subs[0]), false, `${cfg.boardShape}: frame outer self-intersects`);
    assert.equal(hasSelfIntersection(frame.subs[1]), false, `${cfg.boardShape}: frame inner self-intersects`);
    assert.equal(hasSelfIntersection(backing.subs[0]), false, `${cfg.boardShape}: backing self-intersects`);

    const pBox = bboxOfSubs([puzzle.subs[0]]);
    const fBox = bboxOfSubs([frame.subs[0]]);
    const bBox = bboxOfSubs([backing.subs[0]]);
    assert.ok(pBox.x1 + puzzle.at.x < fBox.x0 + frame.at.x - 5, `${cfg.boardShape}: puzzle overlaps frame`);
    assert.ok(fBox.x1 + frame.at.x < bBox.x0 + backing.at.x - 5, `${cfg.boardShape}: frame overlaps backing`);
  }
});

test('extreme tab size (35%) and jitter (100%) still have zero tab collisions across shapes', () => {
  const plugin = loadPlugin();
  for (const boardShape of ['rect', 'hexagon', 'circle', 'triangle', 'octagon', 'star', 'heart']) {
    for (const shape of ['classic', 'round', 'square', 'mixed']) {
      const p = defaultParams({
        boardShape,
        width: 240,
        height: 200,
        cols: 5,
        rows: 4,
        rings: 3,
        triRows: 5,
        starRings: 2,
        tab: 35,
        jitter: 100,
        shape,
        seed: 7,
        uniquePieces: true,
      });
      const res = plugin.generate(p);
      const { duplicates, crossings } = countInternalCrossingsAndDuplicates(res.parts[0].subs);
      assert.equal(duplicates, 0, `${boardShape}/${shape}: duplicate cuts at extreme params`);
      assert.equal(crossings, 0, `${boardShape}/${shape}: crossings=${crossings} at extreme params`);
    }
  }
});

test('rounded corners work on all polygonal shapes (rect, hexagon, triangle, octagon)', () => {
  const plugin = loadPlugin();
  for (const boardShape of ['rect', 'hexagon', 'triangle', 'octagon']) {
    const p = defaultParams({
      boardShape,
      width: 240,
      height: 180,
      rings: 3,
      triRows: 5,
      corner: 10,
      frame: true,
      frameWidth: 15,
    });
    const errors = plugin.validate(p).filter((i) => i.level === 'error');
    assert.equal(errors.length, 0, `${boardShape}: corner=10 should be valid`);
    const res = plugin.generate(p);
    assert.equal(hasSelfIntersection(res.parts[0].subs[0]), false, `${boardShape}: rounded outer self-intersects`);
    assert.equal(hasSelfIntersection(res.parts[1].subs[0]), false, `${boardShape}: rounded frame outer self-intersects`);
  }
});

test('separateFramePage puts frame and backing on page 1 for multi-wood laser cutting', () => {
  const plugin = loadPlugin();
  const p = defaultParams({
    boardShape: 'hexagon',
    width: 270,
    rings: 4,
    frame: true,
    backing: true,
    separateFramePage: true,
  });
  const res = plugin.generate(p);
  assert.equal(res.parts[0].page, 0);
  assert.equal(res.parts[1].page, 1);
  assert.equal(res.parts[2].page, 1);
});

test('v1 migration preserves rectangular puzzle defaults and determinism holds', () => {
  const plugin = loadPlugin();
  const v1Saved = {
    width: 200,
    height: 150,
    cols: 6,
    rows: 4,
    seed: 12,
    shape: 'classic',
    tab: 22,
    jitter: 50,
    corner: 5,
    frame: true,
    frameWidth: 15,
    numbers: false,
    numberSize: 4,
  };
  const migrated = plugin.migrate({ params: v1Saved, from: 1 });
  assert.equal(migrated.boardShape, 'rect');
  assert.equal(migrated.uniquePieces, false);
  assert.equal(migrated.backing, false);

  const a = JSON.stringify(plugin.generate(migrated));
  const b = JSON.stringify(plugin.generate(migrated));
  assert.equal(createHash('sha256').update(a).digest('hex'), createHash('sha256').update(b).digest('hex'));
});
