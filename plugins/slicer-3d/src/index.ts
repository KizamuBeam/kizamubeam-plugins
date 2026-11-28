import {
  definePlugin,
  host,
  mesh as decodeMesh,
  type Change,
  type EventResult,
  type GenResult,
  type Issue,
  type Mesh,
  type Part,
  type Pose,
  type Text,
} from '../../../sdk/ts';
import type { BuiltinModel, SlicerParams, TechniqueResult, WorldModel } from './types';
import { buildWorldModel, detectTilt } from './geom';
import { getBuiltinMesh } from './models';
import { modelDrivenSpacingCurve, presetSpacingCurve, serializeSpacingCurve } from './spacing';
import { buildAssemblyPlan, buildFitTestParts, puzzleCodeFor } from './labels';
import { buildStacked, parseDowels } from './tech-stacked';
import { buildInterlocked } from './tech-interlocked';
import { buildRadial, defaultRadialAxis, parseRadialAxes } from './tech-radial';
import { buildCurveRibs, parseCurveSections, suggestCurveSections } from './tech-curve';
import { buildFolded } from './tech-folded';
import { buildPlaque } from './tech-plaque';
import { buildBandLattice } from './tech-lattice';
import { buildInfoRows, runPhysicalChecks } from './checks';
import { drawSurface, handleSurfaceEvent } from './surface';

// ---- Session caches (cleared on close(), rebuilt deterministically if worker restarts) ----

const meshes = new Map<string, Mesh>();
let cachedWorldKey = '';
let cachedWorld: WorldModel | null = null;
let cachedLayoutKey = '';
let cachedLayout: TechniqueResult | null = null;

const BUILTIN_SET = new Set<string>(['torus', 'sphere', 'cube', 'cylinder', 'pyramid', 'cone']);

/** Determine which built-in model is active (null when using an imported STL/OBJ) */
function activeBuiltin(p: SlicerParams): BuiltinModel | null {
  const src = p.modelSource as string | undefined;
  if (src === 'imported') return null;
  if (src && BUILTIN_SET.has(src)) return src as BuiltinModel;
  // Backwards-compatible fallback for older saved projects without modelSource
  return p.model ? null : 'torus';
}

function getWorld(p: SlicerParams): WorldModel | null {
  const builtin = activeBuiltin(p);
  const id = builtin ? `builtin:${builtin}` : p.model;
  if (!id) return null;
  const m = builtin ? getBuiltinMesh(builtin) : meshes.get(p.model);
  if (!m) return null;
  const key = [id, p.up, p.size, p.rotX, p.rotY, p.rotZ].join('|');
  if (key === cachedWorldKey && cachedWorld) return cachedWorld;
  cachedWorld = buildWorldModel(id, m, p.up, p.size, p.rotX, p.rotY, p.rotZ, builtin !== null);
  cachedWorldKey = key;
  return cachedWorld;
}

function layoutCacheKey(p: SlicerParams): string {
  return JSON.stringify([
    p.modelSource, p.model, p.name, p.technique, p.up, p.rotX, p.rotY, p.rotZ, p.size, p.hollowWall, p.axis,
    p.stackSample, p.stackGap, p.stackShift, p.ringMode, p.ringWall, p.ringSolidEnds,
    p.dowelType, p.dowelShape, p.dowelDia, p.dowelMode, p.dowelCount, p.hideDowels,
    p.countA, p.countB, p.gridAngle, p.notchRatio, p.slotFlare,
    p.radialCount, p.radialRings, p.coreDia, p.centerHole, p.fanAngle,
    p.curveRibs, p.spineInset,
    p.facetSize, p.foldJoint, p.foldLineStyle, p.tabWidth, p.ribWidth, p.windowInset,
    p.plaqueBack, p.plaqueSink, p.plaqueLayout, p.plaqueCount, p.plaqueCountB, p.plaqueShape, p.plaqueMargin, p.plaqueThickness, p.toothWidth,
    p.latticeAxes, p.latticeCount, p.latticeWall,
    p.varySpacing, p.spacingData, p.dowelsData, p.axesData, p.curvesData,
    p.thickness, p.kerf, p.play, p.maxPiece, p.minArea, p.minFinger,
    p.labels, p.labelSize, p.arrows, p.hideLabels, p.codePrefix, p.puzzleMode, p.autoFix,
  ]);
}

function computeLayout(p: SlicerParams, wm: WorldModel): TechniqueResult {
  const key = layoutCacheKey(p);
  if (key === cachedLayoutKey && cachedLayout) return cachedLayout;

  host.progress(0.15, p.technique);
  let res: TechniqueResult;
  switch (p.technique) {
    case 'stacked':
      res = buildStacked(wm, p);
      break;
    case 'interlocked':
      res = buildInterlocked(wm, p);
      break;
    case 'radial':
      res = buildRadial(wm, p);
      break;
    case 'curve':
      res = buildCurveRibs(wm, p);
      break;
    case 'folded':
      res = buildFolded(wm, p);
      break;
    case 'plaque':
      res = buildPlaque(wm, p);
      break;
    case 'lattice':
      res = buildBandLattice(wm, p);
      break;
    default:
      res = buildStacked(wm, p);
      break;
  }
  host.progress(0.75);
  cachedLayoutKey = key;
  cachedLayout = res;
  return res;
}

function validateBasic(p: SlicerParams): Issue[] {
  const issues: Issue[] = [];
  const builtin = activeBuiltin(p);
  if (!builtin && (!p.model || !meshes.has(p.model))) {
    issues.push({ key: 'modelSource', level: 'error', code: 'no-model' });
    return issues;
  }
  if (p.size < 20) issues.push({ key: 'size', level: 'error', code: 'size-small' });
  if (p.thickness < 0.2) issues.push({ key: 'thickness', level: 'error', code: 'thickness-small' });
  if (p.thickness + p.play < 0.15) issues.push({ key: 'play', level: 'error', code: 'slot-too-narrow' });
  if (p.technique === 'stacked' && p.ringMode && p.ringWall < 2) {
    issues.push({ key: 'ringWall', level: 'error', code: 'wall-small' });
  }
  return issues;
}

definePlugin<SlicerParams>({
  resource({ kind, id, data }) {
    if (kind !== 'model3d') return null;
    const m = decodeMesh(data);
    if (m) {
      if (meshes.size >= 8) meshes.delete(meshes.keys().next().value!);
      meshes.set(id, m);
      cachedWorldKey = '';
      cachedLayoutKey = '';
    }
    return null;
  },

  open() {
    cachedLayoutKey = '';
    return null;
  },

  close() {
    cachedWorldKey = '';
    cachedWorld = null;
    cachedLayoutKey = '';
    cachedLayout = null;
    return null;
  },

  onChange({ key, params: p }): Change | null {
    // Sync thickness, kerf & slot play from the active KizamuBeam material library entry
    if (key === 'fromMaterial' && p.fromMaterial) {
      const mat = host.context('material');
      if (!mat || mat.thickness === null) return null;
      const patch: Record<string, number | string | boolean> = { thickness: mat.thickness };
      if (mat.kerf !== null) patch.kerf = mat.kerf;
      if (mat.slotPlay !== null) patch.play = mat.slotPlay;
      return { patch };
    }
    // Apply spacing curve preset immediately when changed
    if (key === 'spacingPreset') {
      const wm = getWorld(p);
      const pts = presetSpacingCurve(p.spacingPreset, wm, p.axis);
      return {
        patch: {
          varySpacing: p.spacingPreset !== 'uniform',
          spacingData: serializeSpacingCurve(pts),
        },
      };
    }
    // Switching dowelMode to custom seeds 2 starter points if empty
    if (key === 'dowelMode' && p.dowelMode === 'custom' && parseDowels(p.dowelsData).length === 0) {
      const wm = getWorld(p);
      const r = wm ? Math.min(wm.dims[0], wm.dims[1]) * 0.18 : 15;
      return {
        patch: {
          dowelsData: JSON.stringify([
            { u: Math.round(-r * 10) / 10, v: 0 },
            { u: Math.round(r * 10) / 10, v: 0 },
          ]),
        },
      };
    }
    return null;
  },

  onEvent({ action, params: p, inputs, surface }): EventResult | null {
    if (action === 'pickModel') {
      const loadedName = inputs.model?.name || p.name || '3D';
      return {
        patch: { modelSource: 'imported' },
        message: { code: 'msg.modelLoaded', values: { name: loadedName } },
      };
    }

    const wm = getWorld(p);
    if (!wm) return { message: { code: 'no-model' } };

    if (action === 'squareUp') {
      const tilt = detectTilt(wm);
      if (!tilt) return { message: { code: 'msg.alreadySquare' } };
      return {
        patch: {
          rotX: Math.round((p.rotX + tilt.rotX) * 10) / 10,
          rotY: Math.round((p.rotY + tilt.rotY) * 10) / 10,
          rotZ: Math.round((p.rotZ + tilt.rotZ) * 10) / 10,
        },
        message: { code: 'msg.squared', values: { deg: tilt.angleDeg } },
      };
    }

    if (action === 'autoSuggest') {
      // Context-aware suggestion: if on spacing view, fit curve to model; otherwise suggest technique geometry!
      if (surface?.view === 'spacing') {
        const pts = modelDrivenSpacingCurve(wm, p.axis);
        return {
          patch: { varySpacing: true, spacingPreset: 'model', spacingData: serializeSpacingCurve(pts) },
          message: { code: 'msg.spacingModel' },
        };
      }
      if (p.technique === 'curve') {
        const secs = suggestCurveSections(wm);
        return {
          patch: { curvesData: JSON.stringify(secs) },
          message: { code: 'msg.suggestedCurve' },
        };
      }
      if (p.technique === 'radial') {
        const main = defaultRadialAxis(wm, p.axis);
        return {
          patch: { axesData: JSON.stringify([main]) },
          message: { code: 'msg.suggestedAxis' },
        };
      }
      if (p.technique === 'stacked') {
        const r = Math.min(wm.dims[0], wm.dims[1]) * 0.2;
        return {
          patch: {
            dowelType: p.dowelType === 'none' ? 'dowel' : p.dowelType,
            dowelMode: 'custom',
            dowelsData: JSON.stringify([
              { u: Math.round(-r * 10) / 10, v: 0 },
              { u: Math.round(r * 10) / 10, v: 0 },
            ]),
          },
          message: { code: 'msg.suggestedDowels' },
        };
      }
      const pts = modelDrivenSpacingCurve(wm, p.axis);
      return {
        patch: { varySpacing: true, spacingPreset: 'model', spacingData: serializeSpacingCurve(pts) },
        message: { code: 'msg.spacingModel' },
      };
    }

    if (action === 'addItem') {
      if (surface?.view === 'spacing') {
        const pts = presetSpacingCurve('uniform');
        return {
          patch: { varySpacing: true, spacingData: serializeSpacingCurve(pts) },
          message: { code: 'msg.addedSpacing' },
        };
      }
      if (p.technique === 'radial') {
        const axes = parseRadialAxes(p.axesData);
        const list = axes.length ? axes : [defaultRadialAxis(wm, p.axis)];
        const shift = wm.dims[0] * 0.22;
        const base = list[0];
        list.push({
          p0: [base.p0[0] + shift, base.p0[1], base.p0[2]],
          p1: [base.p1[0] + shift, base.p1[1], base.p1[2]],
        });
        return {
          patch: { axesData: JSON.stringify(list) },
          message: { code: 'msg.addedAxis', values: { n: list.length } },
        };
      }
      if (p.technique === 'curve') {
        const raw = parseCurveSections(p.curvesData);
        const list = raw.length ? raw : suggestCurveSections(wm);
        const n = list.length + 1;
        const cx = (wm.min[0] + wm.max[0]) / 2;
        const cz = (wm.min[2] + wm.max[2]) / 2;
        list.push({
          id: `Z${n - 1}`,
          role: 'branch',
          view: 'xz',
          pts: [
            [Math.round((cx + wm.dims[0] * 0.15) * 10) / 10, Math.round(cz * 10) / 10],
            [Math.round((cx + wm.dims[0] * 0.18) * 10) / 10, Math.round((wm.min[2] + 4) * 10) / 10],
          ],
          offset: 0,
          ribs: 4,
          radius: Math.round(wm.dims[0] * 0.18),
          extend: 10,
        });
        return {
          patch: { curvesData: JSON.stringify(list) },
          message: { code: 'msg.addedBranch', values: { n: list.length - 1 } },
        };
      }
      if (p.technique === 'stacked') {
        const dowels = parseDowels(p.dowelsData);
        const offset = (dowels.length % 4) * 10 - 15;
        dowels.push({ u: offset, v: 0 });
        return {
          patch: { dowelType: p.dowelType === 'none' ? 'dowel' : p.dowelType, dowelMode: 'custom', dowelsData: JSON.stringify(dowels) },
          message: { code: 'msg.addedDowel', values: { n: dowels.length } },
        };
      }
      return null;
    }

    if (action === 'resetInteractive') {
      return {
        patch: {
          varySpacing: false,
          spacingPreset: 'uniform',
          spacingData: '',
          dowelsData: '',
          axesData: '',
          curvesData: '',
          rotX: 0,
          rotY: 0,
          rotZ: 0,
        },
        state: null,
        message: { code: 'msg.resetDone' },
      };
    }

    return null;
  },

  draw(req) {
    return drawSurface(req, getWorld(req.params));
  },

  onSurface({ event, surface, params }) {
    return handleSurfaceEvent(event, surface, params, getWorld(params));
  },

  validate(p) {
    const basic = validateBasic(p);
    if (basic.some((i) => i.level === 'error')) return basic;
    const wm = getWorld(p);
    if (!wm) return [{ key: 'model', level: 'error', code: 'no-model' }];

    const layout = computeLayout(p, wm);
    const checks = runPhysicalChecks(wm, p, layout, false);
    return [...basic, ...checks.issues];
  },

  generate(p): GenResult & { plan?: ReturnType<typeof buildAssemblyPlan> } {
    const wm = getWorld(p);
    if (!wm) throw new Error('no-model');

    const layout = computeLayout(p, wm);
    if (!layout.parts.length) throw new Error('empty-result');

    const checks = runPhysicalChecks(wm, p, layout, true);
    const gap = Math.max(0.5, p.partGap);

    // Nest parts per page group via native host.nest!
    const groups = new Map<number, typeof layout.parts>();
    for (const bp of layout.parts) {
      const pg = bp.page ?? 0;
      let list = groups.get(pg);
      if (!list) {
        list = [];
        groups.set(pg, list);
      }
      list.push(bp);
    }

    const outParts: Part[] = [];
    const poses: Record<string, Pose> = {};
    const labels: Record<string, Text> = {};
    const puzzleMap = new Map<string, string>();
    let serial = 0;

    for (const [pg, list] of groups.entries()) {
      const positions = host.nest({
        parts: list.map((bp) => ({ key: bp.key, subs: bp.subs })),
        gap,
      });
      list.forEach((bp, idx) => {
        const at = positions[idx] ? { x: positions[idx][0], y: positions[idx][1] } : { x: 0, y: 0 };
        outParts.push({
          key: bp.key,
          subs: bp.subs,
          ...(bp.marks.length ? { marks: bp.marks } : {}),
          at,
          ...(pg > 0 ? { page: pg } : {}),
        });
        poses[bp.key] = bp.pose;
        labels[bp.key] = bp.label;
        if (p.puzzleMode) puzzleMap.set(bp.key, puzzleCodeFor(serial));
        serial++;
      });
    }

    // Optional 5-step Fit-Test gauge on page group 2!
    if (p.fitTest) {
      const fit = buildFitTestParts(p);
      outParts.push(...fit.parts);
      Object.assign(labels, fit.labels);
    }

    host.progress(1);

    const builtin = activeBuiltin(p);
    const modelName: Text = builtin
      ? { code: `modelSource.${builtin}` }
      : p.name
      ? p.name.replace(/\.[^.]+$/, '')
      : '3D';
    const result: GenResult & { plan?: ReturnType<typeof buildAssemblyPlan> } = {
      parts: outParts,
      info: buildInfoRows(wm, p, layout, checks),
      label: { code: 'label', values: { name: modelName, tech: { code: `technique.${p.technique}` } } },
      labels,
      poses: { poses },
      ...(p.distributePages ? { distribute: { rotate: p.allowRotate } } : {}),
      ...(p.planSheet ? { plan: buildAssemblyPlan(wm, p, layout.parts, layout.assemblySteps, puzzleMap) } : {}),
    };

    return result;
  },
});
