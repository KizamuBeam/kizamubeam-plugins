// Layered Electronics Enclosure generator plugin (org.kizamubeam.electronics-enclosure).
// Builds stacked laser-cut enclosures (Pibow style) for Raspberry Pi, ESP32/ESP8266, Arduino,
// add-on modules (OLED, TP4056, relay) and custom PCBs, with automatic Z-sliced port cutouts,
// interactive 3-view surface editor, engravings, and 3D assembly preview.
import { definePlugin, host, mm, type EventResult, type Issue, type Text } from '../../../sdk/ts';
import { buildEnclosure } from './geom';
import {
  getPreset,
  makeDefaultPort,
  makeLidRect,
  makeLidRound,
  makeOled096,
  makeTp4056Port,
  OLED_SPECS,
  presetPatch,
} from './presets';
import { planStack, portLayerNums, readLidCuts, readPorts, writeLidCuts, writePorts } from './stack';
import { surfaceDraw, surfaceEvent } from './surface';
import type { EnclosureBuild, P } from './types';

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
  if (!m) {
    return { issues: [{ key: 'fromMaterial', level: 'error', code: 'material-none' }], materialName: null };
  }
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
let cachedBuild: EnclosureBuild | null = null;

function getBuild(p: P, runCheck = false): EnclosureBuild {
  const area = workArea();
  const key = JSON.stringify([p, area, runCheck]);
  if (cachedBuild && cachedKey === key) return cachedBuild;
  const built = buildEnclosure(p, area, runCheck);
  cachedKey = key;
  cachedBuild = built;
  return built;
}

/** Check whether ports & lidCuts still equal the given preset's defaults */
function matchesPresetCutouts(presetId: string, portsRaw: string, lidCutsRaw: string): boolean {
  const b = getPreset(presetId);
  return JSON.stringify(readPorts(portsRaw)) === JSON.stringify(b.ports) && JSON.stringify(readLidCuts(lidCutsRaw)) === JSON.stringify(b.lidCuts);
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
    const presetName = { code: `preset.${b.plan.preset.id}` };
    return {
      parts: b.pieces.map((pc) => pc.part),
      info,
      label: { code: 'label', values: { board: presetName, layers: b.plan.layers.length } },
      labels: b.labels,
      poses: { poses: b.poses },
      ...(b.distribute ? { distribute: { rotate: true } } : {}),
    };
  },

  view(p) {
    const { plan } = planStack(p);
    const portRows: Text[] = plan.ports.map((pt) => {
      const nums = portLayerNums(pt, plan);
      if (!nums.length) return { code: 'row.port.none' };
      const span = nums.length === 1 ? `L${nums[0]}` : `L${nums[0]}–L${nums[nums.length - 1]}`;
      return { code: 'row.port', values: { layers: span } };
    });
    const lidRows: Text[] = plan.lidCuts.map((c): Text => {
      if (c.shape === 'oled096') return { code: 'row.lid.oled', values: { w: mm(OLED_SPECS.oled096.winW), h: mm(OLED_SPECS.oled096.winH) } };
      if (c.shape === 'oled13') return { code: 'row.lid.oled', values: { w: mm(OLED_SPECS.oled13.winW), h: mm(OLED_SPECS.oled13.winH) } };
      if (c.shape === 'round') return { code: 'row.lid.round', values: { d: mm(c.w) } };
      return { code: 'row.lid.rect', values: { w: mm(c.w), h: mm(c.h) } };
    });
    return {
      autoText: { customTitle: plan.preset.title },
      rows: { ports: portRows, lidCuts: lidRows },
    };
  },

  onChange({ key, old, params }) {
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

    if (key === 'preset' && typeof old === 'string' && old !== params.preset) {
      // If user hasn't customised cutouts away from the old preset, switch seamlessly;
      // otherwise ask whether to replace or keep their custom cutouts.
      if (matchesPresetCutouts(old, params.ports, params.lidCuts)) {
        return { patch: presetPatch(params.preset, true) as Record<string, string | number | boolean> };
      }
      return {
        ask: {
          question: { code: 'ask.preset' },
          options: [
            { label: { code: 'ask.preset.all' }, patch: presetPatch(params.preset, true) as Record<string, string | number | boolean> },
            { label: { code: 'ask.preset.dims' }, patch: presetPatch(params.preset, false) as Record<string, string | number | boolean> },
          ],
        },
      };
    }

    return null;
  },

  onEvent({ action, params, row }): EventResult | null {
    const ports = readPorts(params.ports);
    const cuts = readLidCuts(params.lidCuts);

    if (action === 'addSidePort') {
      const next = [...ports, makeDefaultPort(params.pcbWidth, params.pcbDepth, ports.length)];
      return {
        patch: { ports: writePorts(next) },
        view: 'top',
        select: { ports: next.length - 1, lidCuts: -1 },
        message: { code: 'msg.addedPort' },
      };
    }
    if (action === 'addTp4056') {
      const next = [...ports, makeTp4056Port(params.pcbDepth)];
      return {
        patch: { ports: writePorts(next) },
        view: 'top',
        select: { ports: next.length - 1, lidCuts: -1 },
        message: { code: 'msg.addedTp4056' },
      };
    }
    if (action === 'addLidRect') {
      const next = [...cuts, makeLidRect(params.pcbWidth, params.pcbDepth, cuts.length)];
      return {
        patch: { lidCuts: writeLidCuts(next) },
        view: 'top',
        select: { lidCuts: next.length - 1, ports: -1 },
        message: { code: 'msg.addedLid' },
      };
    }
    if (action === 'addLidRound') {
      const next = [...cuts, makeLidRound(params.pcbWidth, params.pcbDepth, cuts.length)];
      return {
        patch: { lidCuts: writeLidCuts(next) },
        view: 'top',
        select: { lidCuts: next.length - 1, ports: -1 },
        message: { code: 'msg.addedButton' },
      };
    }
    if (action === 'addOled096') {
      const next = [...cuts, makeOled096(params.pcbWidth, params.pcbDepth)];
      return {
        patch: { lidCuts: writeLidCuts(next) },
        view: 'top',
        select: { lidCuts: next.length - 1, ports: -1 },
        message: { code: 'msg.addedOled' },
      };
    }
    if (action === 'resetPorts') {
      const b = getPreset(params.preset);
      return {
        patch: { ports: writePorts(b.ports), lidCuts: writeLidCuts(b.lidCuts) },
        select: { ports: -1, lidCuts: -1 },
        message: { code: 'msg.resetPorts' },
      };
    }
    if (action === 'dupPort' && typeof row === 'number' && row >= 0 && row < ports.length) {
      const src = ports[row];
      const copy = { ...src, pos: Math.round((src.pos + src.w + 2) * 2) / 2 };
      const next = [...ports.slice(0, row + 1), copy, ...ports.slice(row + 1)];
      return { patch: { ports: writePorts(next) }, select: { ports: row + 1, lidCuts: -1 } };
    }
    if (action === 'dupLid' && typeof row === 'number' && row >= 0 && row < cuts.length) {
      const src = cuts[row];
      const copy = { ...src, x: Math.round((src.x + 8) * 2) / 2 };
      const next = [...cuts.slice(0, row + 1), copy, ...cuts.slice(row + 1)];
      return { patch: { lidCuts: writeLidCuts(next) }, select: { lidCuts: row + 1, ports: -1 } };
    }
    return null;
  },

  draw(input) {
    const { plan, issues } = planStack(input.params);
    const hasErr = issues.some((i) => i.level === 'error');
    const built = hasErr ? null : getBuild(input.params, false);
    return surfaceDraw(input.params, plan, built, input);
  },

  onSurface({ event, surface, params }) {
    const { plan } = planStack(params);
    return surfaceEvent(params, plan, event, surface);
  },
});
