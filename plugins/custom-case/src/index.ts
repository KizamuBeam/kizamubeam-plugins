// Freeform Layered Custom Case generator plugin (org.kizamubeam.custom-case).
// Builds custom stacked laser-cut electronics enclosures from any closed canvas contour,
// with a built-in catalog of 36 maker modules, multi-layer component cutouts & automatic structural webs,
// cable channels, separate page-2 acrylic display windows, freeform fasteners (including hidden rear screws),
// 5 custom component import formats (JSON, SVG, KiCad, 3D STL/OBJ via host.slice, Canvas selection),
// and an app-wide synced user component library (Dialog v8).
import { definePlugin, host, mm, type EventResult, type Issue, type Text } from '../../../sdk/ts';
import { FASTENERS, getBuiltin } from './catalog';
import { autoPlaceFasteners, contourFromSelection, polyBounds, readContour, writeContour } from './contour';
import { buildCase } from './geom';
import {
  defToLibEntry,
  exportLibraryJson,
  import3dModelComponent,
  importJsonComponents,
  importKiCadComponent,
  importSelectionComponent,
  importSvgComponent,
  uniqueId,
} from './importers';
import {
  alignChannelToEdge,
  alignComponentToEdge,
  channelLayerNums,
  planCase,
  readChannels,
  readComponents,
  readFasteners,
  readUserLibrary,
  resolveDef,
  round2,
  writeChannels,
  writeComponents,
  writeFasteners,
  writeUserLibrary,
} from './stack';
import { surfaceDraw, surfaceEvent } from './surface';
import type { CaseBuild, ComponentDef, FastenerKind, FastenerSize, NutMode, P, PlacedComponent } from './types';

function workArea(): { width: number; height: number } | null {
  try {
    return host.context('workArea');
  } catch {
    return null;
  }
}

function materialContext(): { name: string | null; thickness: number; kerf: number | null } | null {
  try {
    const m = host.context('material');
    if (!m || m.thickness == null) return null;
    return { name: m.name, thickness: m.thickness, kerf: m.kerf };
  } catch {
    return null;
  }
}

function materialIssues(p: P): { issues: Issue[]; materialName: string | null } {
  const issues: Issue[] = [];
  if (!p.fromMaterial) return { issues, materialName: null };
  const m = materialContext();
  if (!m) return { issues: [{ key: 'fromMaterial', level: 'error', code: 'material-none' }], materialName: null };
  const off = (a: number | null, b: number) => a != null && Math.abs(a - b) > 1e-6;
  if (off(m.thickness, p.thickness) || off(m.kerf, p.kerf)) {
    issues.push({ key: 'fromMaterial', level: 'warn', code: 'material-changed', values: { thickness: m.thickness } });
  }
  if (m.kerf == null) {
    issues.push({ key: 'fromMaterial', level: 'warn', code: 'material-no-kerf', values: { kerf: p.kerf } });
  }
  return { issues, materialName: m.name };
}

/** Lightweight session cache so surface pointer moves don't rebuild unchanged geometry */
let cachedKey = '';
let cachedBuild: CaseBuild | null = null;

function getBuild(p: P, runCheck = false): CaseBuild {
  const area = workArea();
  const key = JSON.stringify([p, area, runCheck]);
  if (cachedBuild && cachedKey === key) return cachedBuild;
  const built = buildCase(p, area, runCheck);
  cachedKey = key;
  cachedBuild = built;
  return built;
}

/** Active built-in component id based on selected category */
function selectedBuiltinId(p: P): string {
  switch (p.addCategory) {
    case 'mcu':
      return p.pickMcu;
    case 'display':
      return p.pickDisplay;
    case 'input':
      return p.pickInput;
    case 'power':
      return p.pickPower;
    case 'audio_sensor':
      return p.pickAudio;
    case 'free':
      return p.pickFree;
    default:
      return p.pickDisplay;
  }
}

/** Compute a non-overlapping placement position for a newly added component */
function nextPlaceOffset(existing: PlacedComponent[], contour: [number, number][]): { x: number; y: number } {
  if (!existing.length) return { x: 0, y: 0 };
  const b = polyBounds(contour);
  const step = 10;
  const idx = existing.length;
  const candidates: [number, number][] = [
    [0, 0],
    [0, -Math.min(20, b.h * 0.22)],
    [0, Math.min(20, b.h * 0.22)],
    [-Math.min(18, b.w * 0.22), 0],
    [Math.min(18, b.w * 0.22), 0],
    [((idx % 3) - 1) * step, (Math.floor(idx / 3) % 3 - 1) * step],
  ];
  for (const [cx, cy] of candidates) {
    if (existing.every((c) => Math.hypot(c.x - cx, c.y - cy) > 8)) return { x: round2(cx), y: round2(cy) };
  }
  return { x: round2(((idx % 5) - 2) * 4), y: round2((Math.floor(idx / 5) % 5 - 2) * 4) };
}

function makePlacedFromDef(def: ComponentDef, existing: PlacedComponent[], contour: [number, number][], embedCustom: boolean): PlacedComponent {
  const pos = nextPlaceOffset(existing, contour);
  const baseLabel = def.shortLabel || def.name.slice(0, 10).toUpperCase();
  const count = existing.filter((c) => c.id === def.id).length;
  const label = count ? `${baseLabel.slice(0, 12)} ${count + 1}` : baseLabel;
  return {
    id: def.id,
    label,
    x: pos.x,
    y: pos.y,
    rot: 0,
    mount: def.defaultMount,
    zOffset: 0,
    w: def.zones.some((z) => z.scalable) ? def.width : 0,
    h: def.zones.some((z) => z.scalable) ? def.depth : 0,
    hold: 'auto',
    ...(embedCustom ? { customDef: def } : {}),
  };
}

definePlugin<P>({
  open() {
    cachedKey = '';
    cachedBuild = null;
    return null;
  },

  close() {
    cachedKey = '';
    cachedBuild = null;
    return null;
  },

  resource() {
    // 3D models imported via importModel3d are sliced on demand by host.slice(modelId)
    return null;
  },

  validate(p) {
    const mat = materialIssues(p);
    if (mat.issues.some((i) => i.level === 'error')) return mat.issues;
    const b = getBuild(p, true);
    return [...mat.issues, ...b.issues];
  },

  generate(p) {
    const mat = materialIssues(p);
    const b = getBuild(p, false);
    const info: [Text, Text][] = [...b.info];
    if (mat.materialName) info.push(['info.material', mat.materialName]);
    const name = p.contourName ? p.contourName : { code: 'label.defaultName' };
    return {
      parts: b.pieces.map((pc) => pc.part),
      info,
      label: { code: 'label', values: { name, layers: b.plan.layers.length } },
      labels: b.labels,
      poses: { poses: b.poses },
      ...(b.distribute ? { distribute: { rotate: true } } : {}),
    };
  },

  view(p) {
    const { plan } = planCase(p);
    const compRows: Text[] = plan.components.map((rc) => {
      const nums = rc.layerNums;
      const span = !nums.length ? '–' : nums.length === 1 ? `L${nums[0]}` : `L${nums[0]}–L${nums[nums.length - 1]}`;
      return { code: 'row.comp', values: { w: mm(rc.effW), d: mm(rc.effD), layers: span } };
    });
    const chRows: Text[] = plan.channels.map((ch) => {
      const nums = channelLayerNums(ch, plan);
      const span = !nums.length ? '–' : nums.length === 1 ? `L${nums[0]}` : `L${nums[0]}–L${nums[nums.length - 1]}`;
      return { code: 'row.channel', values: { layers: span } };
    });
    const fastRows: Text[] = plan.fasteners.map((f) => {
      const spec = FASTENERS[f.size] ?? FASTENERS.m25;
      return { code: 'row.fastener', values: { size: spec.label } };
    });
    const lib = readUserLibrary(p.userLibrary);
    const libRows: Text[] = lib.map((e) => ({
      code: 'row.lib',
      values: { src: e.source.toUpperCase(), w: mm(e.width), d: mm(e.depth), h: mm(e.height) },
    }));
    return {
      rows: {
        components: compRows,
        channels: chRows,
        fasteners: fastRows,
        userLibrary: libRows,
      },
    };
  },

  onChange({ key, params }) {
    if (key === 'fromMaterial' && params.fromMaterial) {
      const m = materialContext();
      if (!m) return null;
      return {
        patch: {
          thickness: m.thickness,
          ...(m.kerf != null ? { kerf: m.kerf } : {}),
        },
      };
    }
    return null;
  },

  onEvent({ action, params, inputs, row }): EventResult | null {
    const contour = readContour(params.contour, params.contourScale);
    const comps = readComponents(params.components);
    const chans = readChannels(params.channels);
    const fasts = readFasteners(params.fasteners);
    const lib = readUserLibrary(params.userLibrary);

    // 1. Capture outer case contour from canvas selection
    if (action === 'fromSelection') {
      const picked = contourFromSelection(inputs.selection);
      if (!picked) return { message: { code: 'msg.selNone' } };
      const b = polyBounds(picked.pts);
      const patch: Record<string, string | number | boolean> = {
        contour: writeContour(picked.pts),
        contourName: picked.name.slice(0, 32),
        contourScale: 100,
      };
      // Auto-place initial fasteners only when the enclosure has none yet and fits comfortably
      if (!fasts.length && Math.min(b.w, b.h) >= 24 && params.autoFastenerCount > 0) {
        const size = (params.defaultFastenerSize as FastenerSize) || 'm25';
        const kind = (params.defaultFastenerKind as FastenerKind) || 'hidden_back';
        const nut = (params.defaultFastenerNut as NutMode) || 'inner';
        const spec = FASTENERS[size] ?? FASTENERS.m25;
        const inset = Math.max(params.minWall, 2.5) + Math.max(spec.holeDia, spec.nutAF) / 2;
        const placedF = autoPlaceFasteners(picked.pts, inset, Math.round(params.autoFastenerCount), kind, size, nut);
        if (placedF.length) patch.fasteners = writeFasteners(placedF);
      }
      return {
        patch,
        view: 'front',
        message: { code: 'msg.contourOk', values: { w: mm(b.w), h: mm(b.h) } },
      };
    }

    // 2. Add selected built-in catalog component
    if (action === 'addBuiltin') {
      const def = getBuiltin(selectedBuiltinId(params));
      if (!def) return null;
      const item = makePlacedFromDef(def, comps, contour, false);
      const next = [...comps, item];
      return {
        patch: { components: writeComponents(next) },
        view: 'front',
        select: { components: next.length - 1, channels: -1, fasteners: -1 },
        message: { code: 'msg.addedComp', values: { name: def.name } },
      };
    }

    // 3. Add a cable routing channel
    if (action === 'addChannel') {
      const next = [
        ...chans,
        {
          name: `CH${chans.length + 1}`,
          kind: 'channel' as const,
          x: 0,
          y: 0,
          len: 14,
          w: 4.5,
          rot: 90,
          z0: 0,
          z1: Math.max(3, params.thickness),
        },
      ];
      return {
        patch: { channels: writeChannels(next) },
        view: 'front',
        select: { channels: next.length - 1, components: -1, fasteners: -1 },
        message: { code: 'msg.addedChannel' },
      };
    }

    // 4. Auto-place fasteners along the current outer contour
    if (action === 'autoFasteners') {
      if (contour.length < 3) return { message: { code: 'msg.contourFirst' } };
      const count = Math.max(1, Math.min(12, Math.round(params.autoFastenerCount || 4)));
      const kind = (params.defaultFastenerKind as FastenerKind) || 'hidden_back';
      const size = (params.defaultFastenerSize as FastenerSize) || 'm25';
      const nut = (params.defaultFastenerNut as NutMode) || 'inner';
      const spec = FASTENERS[size] ?? FASTENERS.m25;
      const inset = Math.max(params.minWall, 2.5) + Math.max(spec.holeDia, spec.nutAF) / 2;
      const next = autoPlaceFasteners(contour, inset, count, kind, size, nut);
      return {
        patch: { fasteners: writeFasteners(next) },
        view: 'front',
        select: { fasteners: next.length ? 0 : -1, components: -1, channels: -1 },
        message: { code: 'msg.autoFasteners', values: { n: next.length } },
      };
    }

    // 5. Import custom component(s) from JSON, SVG, or KiCad file (Dialog v8 file input)
    if (action === 'importFile') {
      const f = inputs.file;
      if (!f || !f.text.trim()) return { message: { code: 'msg.importEmpty' } };
      const ext = f.ext.toLowerCase();
      let imported: ComponentDef[] = [];
      if (ext === 'json') {
        imported = importJsonComponents(f.text, f.name || 'Custom');
      } else if (ext === 'svg') {
        const one = importSvgComponent(f.text, f.name || 'SVG Part', Math.max(3, params.thickness * 2));
        if (one) imported = [one];
      } else if (ext === 'kicad_mod' || ext === 'kicad_pcb') {
        const one = importKiCadComponent(f.text, f.name || 'KiCad Part', Math.max(3, params.thickness * 2));
        if (one) imported = [one];
      } else {
        // Sniff content if extension was unusual
        const trimmed = f.text.trimStart();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) imported = importJsonComponents(f.text, f.name || 'Custom');
        else if (trimmed.startsWith('<')) {
          const one = importSvgComponent(f.text, f.name || 'SVG Part', Math.max(3, params.thickness * 2));
          if (one) imported = [one];
        } else if (trimmed.startsWith('(')) {
          const one = importKiCadComponent(f.text, f.name || 'KiCad Part', Math.max(3, params.thickness * 2));
          if (one) imported = [one];
        }
      }
      if (!imported.length) return { message: { code: 'msg.importFailed', values: { name: f.name || 'file' } } };

      const existingIds = new Set(lib.map((e) => e.id));
      const nextLib = [...lib];
      for (const def of imported) {
        def.id = uniqueId(def.id, existingIds);
        existingIds.add(def.id);
        nextLib.push(defToLibEntry(def));
      }
      return {
        patch: { userLibrary: writeUserLibrary(nextLib) },
        message: { code: 'msg.imported', values: { n: imported.length, name: imported[0].name } },
      };
    }

    // 6. Import 3D component (STL / OBJ) via host.slice into persisted user library
    if (action === 'importModel3d') {
      const modelId = params.importModel;
      const modelName = inputs.model?.name || params.importModelName || '3D Part';
      const def = import3dModelComponent(modelId, modelName, Math.max(1.5, params.thickness));
      if (!def) return { message: { code: 'msg.import3dFailed' } };
      const existingIds = new Set(lib.map((e) => e.id));
      def.id = uniqueId(def.id, existingIds);
      const nextLib = [...lib, defToLibEntry(def)];
      return {
        patch: { userLibrary: writeUserLibrary(nextLib) },
        message: { code: 'msg.imported3d', values: { name: def.name, w: mm(def.width), d: mm(def.depth), h: mm(def.height) } },
      };
    }

    // 7. Import currently selected canvas shape(s) as a reusable custom component
    if (action === 'importSelection') {
      const def = importSelectionComponent(inputs.selection, Math.max(3, params.thickness * 2));
      if (!def) return { message: { code: 'msg.selNone' } };
      const existingIds = new Set(lib.map((e) => e.id));
      def.id = uniqueId(def.id, existingIds);
      const nextLib = [...lib, defToLibEntry(def)];
      return {
        patch: { userLibrary: writeUserLibrary(nextLib) },
        message: { code: 'msg.imported', values: { n: 1, name: def.name } },
      };
    }

    // 8. Export the entire user library as a shareable JSON file (Dialog v8 save)
    if (action === 'exportLibrary') {
      if (!lib.length) return { message: { code: 'msg.libEmpty' } };
      return {
        save: { name: 'kizamubeam-components', ext: 'json', text: exportLibraryJson(lib.map((e) => e.def)) },
        message: { code: 'msg.exported', values: { n: lib.length } },
      };
    }

    // Row actions on lists
    if (action === 'dupComp' && typeof row === 'number' && comps[row]) {
      const src = comps[row];
      const copy = { ...src, x: round2(src.x + 8), y: round2(src.y + 8) };
      const next = [...comps.slice(0, row + 1), copy, ...comps.slice(row + 1)];
      return { patch: { components: writeComponents(next) }, select: { components: row + 1, channels: -1, fasteners: -1 } };
    }
    if (action === 'rotComp' && typeof row === 'number' && comps[row]) {
      const next = [...comps];
      next[row] = { ...next[row], rot: (next[row].rot + 90) % 360 };
      return { patch: { components: writeComponents(next) }, select: { components: row, channels: -1, fasteners: -1 } };
    }
    if (action === 'alignCompEdge' && typeof row === 'number' && comps[row]) {
      if (contour.length < 3) return { message: { code: 'msg.contourFirst' } };
      const def = resolveDef(comps[row], lib);
      const aligned = alignComponentToEdge(comps[row], def, contour, params.minWall);
      if (!aligned) return null;
      const next = [...comps];
      next[row] = aligned;
      return { patch: { components: writeComponents(next) }, select: { components: row, channels: -1, fasteners: -1 }, message: { code: 'msg.alignedEdge' } };
    }
    if (action === 'alignChEdge' && typeof row === 'number' && chans[row]) {
      if (contour.length < 3) return { message: { code: 'msg.contourFirst' } };
      const aligned = alignChannelToEdge(chans[row], contour, params.minWall);
      if (!aligned) return null;
      const next = [...chans];
      next[row] = aligned;
      return { patch: { channels: writeChannels(next) }, select: { channels: row, components: -1, fasteners: -1 }, message: { code: 'msg.alignedEdge' } };
    }
    if (action === 'dupFast' && typeof row === 'number' && fasts[row]) {
      const src = fasts[row];
      const copy = { ...src, name: `S${fasts.length + 1}`, x: round2(src.x + 8), y: round2(src.y + 8) };
      const next = [...fasts.slice(0, row + 1), copy, ...fasts.slice(row + 1)];
      return { patch: { fasteners: writeFasteners(next) }, select: { fasteners: row + 1, components: -1, channels: -1 } };
    }
    if (action === 'placeCustom' && typeof row === 'number' && lib[row]) {
      const def = lib[row].def;
      const item = makePlacedFromDef(def, comps, contour, true);
      const next = [...comps, item];
      return {
        patch: { components: writeComponents(next) },
        view: 'front',
        select: { components: next.length - 1, channels: -1, fasteners: -1 },
        message: { code: 'msg.addedComp', values: { name: def.name } },
      };
    }
    if (action === 'exportOne' && typeof row === 'number' && lib[row]) {
      const def = lib[row].def;
      return {
        save: { name: def.id, ext: 'json', text: exportLibraryJson([def]) },
        message: { code: 'msg.exported', values: { n: 1 } },
      };
    }

    return null;
  },

  draw(input) {
    const { plan, issues } = planCase(input.params);
    const hasErr = issues.some((i) => i.level === 'error');
    const built = hasErr ? null : getBuild(input.params, false);
    return surfaceDraw(input.params, plan, built, input);
  },

  onSurface({ event, surface, params }) {
    const { plan } = planCase(params);
    return surfaceEvent(params, plan, event, surface);
  },
});
