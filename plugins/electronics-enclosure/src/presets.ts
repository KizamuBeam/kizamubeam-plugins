// Board presets (Raspberry Pi, ESP, Arduino, add-on modules, Custom), standard metric hardware dimensions,
// and quick-add cutout factories for the layered electronics enclosure generator.
//
// Coordinates are in PCB space: (0, 0) = top-left of PCB, x right, y down; z = 0 is the PCB bottom face.
// Port widths include practical plug-boot clearance so standard cables fit through stacked walls.
import type { BoardPreset, BoltSize, BoltSpec, LidCutout, P, SidePort } from './types';

export const BOLTS: Record<BoltSize, BoltSpec> = {
  m25: { id: 'm25', nominal: 2.5, holeDia: 2.7, nutAF: 5.0, nutH: 2.0, headDia: 4.8 },
  m3: { id: 'm3', nominal: 3.0, holeDia: 3.2, nutAF: 5.5, nutH: 2.4, headDia: 5.8 },
  m4: { id: 'm4', nominal: 4.0, holeDia: 4.3, nutAF: 7.0, nutH: 3.2, headDia: 7.5 },
};

/** Standard metric screw lengths (mm) for bill-of-materials recommendation */
export const BOLT_LENGTHS = [8, 10, 12, 16, 20, 25, 30, 35, 40, 45, 50, 60];

/** Fixed mechanical specs of common I2C OLED breakout modules (active display window + 4× M2 hole pitch) */
export const OLED_SPECS = {
  oled096: { winW: 24.5, winH: 13.5, holePitchX: 23.0, holePitchY: 23.0, holeDia: 2.2, boardW: 27.3, boardH: 27.8 },
  oled13: { winW: 31.5, winH: 17.5, holePitchX: 30.0, holePitchY: 29.0, holeDia: 2.2, boardW: 35.4, boardH: 33.5 },
} as const;

/** Standard 30 mm and 40 mm axial cooling fan cutouts */
export const FAN_SPECS = {
  fan30: { holeDia: 28.0, pitch: 24.0, screwDia: 3.2, outer: 30.0 },
  fan40: { holeDia: 38.0, pitch: 32.0, screwDia: 3.2, outer: 40.0 },
} as const;

const RPI_B_HOLES = [
  { x: 3.5, y: 3.5, dia: 2.75 },
  { x: 61.5, y: 3.5, dia: 2.75 },
  { x: 3.5, y: 52.5, dia: 2.75 },
  { x: 61.5, y: 52.5, dia: 2.75 },
];

const RPI_GPIO = { x: 32.5, y: 3.5, w: 53.0, h: 6.5, label: 'GPIO' };

export const PRESETS: Record<string, BoardPreset> = {
  rpi5: {
    id: 'rpi5',
    title: 'RASPBERRY PI 5',
    pcbWidth: 85.0,
    pcbDepth: 56.0,
    pcbThickness: 1.6,
    underClearance: 3.0,
    overClearance: 16.5,
    pcbRadius: 3.0,
    wallWidth: 9.0,
    holes: RPI_B_HOLES,
    ports: [
      { name: 'USB-C', side: 'bottom', pos: 11.2, w: 12.0, z0: 1.0, z1: 8.5 },
      { name: 'HDMI0', side: 'bottom', pos: 25.8, w: 10.5, z0: 1.0, z1: 7.5 },
      { name: 'HDMI1', side: 'bottom', pos: 39.2, w: 10.5, z0: 1.0, z1: 7.5 },
      { name: 'SD', side: 'left', pos: 28.0, w: 16.0, z0: -2.8, z1: 0.5 },
      { name: 'PWR', side: 'left', pos: 45.2, w: 6.5, z0: 1.0, z1: 6.0 },
      { name: 'USB2', side: 'right', pos: 9.0, w: 15.5, z0: 1.0, z1: 17.5 },
      { name: 'USB3', side: 'right', pos: 27.0, w: 15.5, z0: 1.0, z1: 17.5 },
      { name: 'ETH', side: 'right', pos: 45.75, w: 17.5, z0: 1.0, z1: 15.5 },
    ],
    lidCuts: [],
    gpio: RPI_GPIO,
    camera: { x: 47.0, y: 44.0, w: 22.0, h: 4.5, label: 'CAM/DISP' },
    cpuAt: { x: 30.0, y: 29.0 },
  },

  rpi4: {
    id: 'rpi4',
    title: 'RASPBERRY PI 4B',
    pcbWidth: 85.0,
    pcbDepth: 56.0,
    pcbThickness: 1.6,
    underClearance: 3.0,
    overClearance: 16.5,
    pcbRadius: 3.0,
    wallWidth: 9.0,
    holes: RPI_B_HOLES,
    ports: [
      { name: 'USB-C', side: 'bottom', pos: 11.2, w: 12.0, z0: 1.0, z1: 8.5 },
      { name: 'HDMI0', side: 'bottom', pos: 26.0, w: 10.5, z0: 1.0, z1: 7.5 },
      { name: 'HDMI1', side: 'bottom', pos: 39.5, w: 10.5, z0: 1.0, z1: 7.5 },
      { name: 'AUDIO', side: 'bottom', pos: 53.5, w: 9.0, z0: 1.0, z1: 9.0 },
      { name: 'SD', side: 'left', pos: 28.0, w: 16.0, z0: -2.8, z1: 0.5 },
      { name: 'ETH', side: 'right', pos: 10.25, w: 17.5, z0: 1.0, z1: 15.5 },
      { name: 'USB3', side: 'right', pos: 29.0, w: 15.5, z0: 1.0, z1: 17.5 },
      { name: 'USB2', side: 'right', pos: 47.0, w: 15.5, z0: 1.0, z1: 17.5 },
    ],
    lidCuts: [],
    gpio: RPI_GPIO,
    camera: { x: 45.0, y: 44.5, w: 4.5, h: 22.0, label: 'CAM' },
    cpuAt: { x: 29.0, y: 31.0 },
  },

  rpi3: {
    id: 'rpi3',
    title: 'RASPBERRY PI 3B+',
    pcbWidth: 85.0,
    pcbDepth: 56.0,
    pcbThickness: 1.6,
    underClearance: 3.0,
    overClearance: 16.5,
    pcbRadius: 3.0,
    wallWidth: 9.0,
    holes: RPI_B_HOLES,
    ports: [
      { name: 'PWR', side: 'bottom', pos: 10.6, w: 11.0, z0: 1.0, z1: 7.0 },
      { name: 'HDMI', side: 'bottom', pos: 32.0, w: 17.0, z0: 1.0, z1: 9.0 },
      { name: 'AUDIO', side: 'bottom', pos: 53.5, w: 9.0, z0: 1.0, z1: 9.0 },
      { name: 'SD', side: 'left', pos: 28.0, w: 16.0, z0: -2.8, z1: 0.5 },
      { name: 'USB1', side: 'right', pos: 9.0, w: 15.5, z0: 1.0, z1: 17.5 },
      { name: 'USB2', side: 'right', pos: 27.0, w: 15.5, z0: 1.0, z1: 17.5 },
      { name: 'ETH', side: 'right', pos: 45.75, w: 17.5, z0: 1.0, z1: 15.5 },
    ],
    lidCuts: [],
    gpio: RPI_GPIO,
    camera: { x: 45.0, y: 44.5, w: 4.5, h: 22.0, label: 'CAM' },
    cpuAt: { x: 29.0, y: 31.0 },
  },

  rpizero: {
    id: 'rpizero',
    title: 'PI ZERO 2 W',
    pcbWidth: 65.0,
    pcbDepth: 30.0,
    pcbThickness: 1.4,
    underClearance: 2.0,
    overClearance: 6.5,
    pcbRadius: 3.0,
    wallWidth: 9.0,
    holes: [
      { x: 3.5, y: 3.5, dia: 2.75 },
      { x: 61.5, y: 3.5, dia: 2.75 },
      { x: 3.5, y: 26.5, dia: 2.75 },
      { x: 61.5, y: 26.5, dia: 2.75 },
    ],
    ports: [
      { name: 'HDMI', side: 'bottom', pos: 12.4, w: 13.0, z0: 1.0, z1: 6.0 },
      { name: 'USB', side: 'bottom', pos: 41.4, w: 10.5, z0: 1.0, z1: 5.5 },
      { name: 'PWR', side: 'bottom', pos: 54.0, w: 10.5, z0: 1.0, z1: 5.5 },
      { name: 'SD', side: 'left', pos: 16.9, w: 15.0, z0: 1.0, z1: 4.8 },
      { name: 'CAM', side: 'right', pos: 15.0, w: 17.0, z0: 1.0, z1: 4.8 },
    ],
    lidCuts: [],
    gpio: { x: 32.5, y: 3.5, w: 53.0, h: 6.0, label: 'GPIO' },
    cpuAt: { x: 27.0, y: 16.0 },
  },

  rpipico: {
    id: 'rpipico',
    title: 'PI PICO',
    pcbWidth: 51.0,
    pcbDepth: 21.0,
    pcbThickness: 1.0,
    underClearance: 3.0,
    overClearance: 6.0,
    pcbRadius: 0.0,
    wallWidth: 9.0,
    holes: [
      { x: 2.0, y: 4.8, dia: 2.1 },
      { x: 49.0, y: 4.8, dia: 2.1 },
      { x: 2.0, y: 16.2, dia: 2.1 },
      { x: 49.0, y: 16.2, dia: 2.1 },
    ],
    ports: [{ name: 'USB', side: 'left', pos: 10.5, w: 11.5, z0: 0.8, z1: 6.0 }],
    lidCuts: [{ name: 'BOOT', shape: 'round', x: 11.5, y: 10.5, w: 4.5, h: 4.5 }],
  },

  esp32_30: {
    id: 'esp32_30',
    title: 'ESP32 30P',
    pcbWidth: 51.5,
    pcbDepth: 25.5,
    pcbThickness: 1.6,
    underClearance: 3.5,
    overClearance: 10.0,
    pcbRadius: 0.0,
    wallWidth: 9.0,
    holes: [
      { x: 2.5, y: 2.5, dia: 2.5 },
      { x: 49.0, y: 2.5, dia: 2.5 },
      { x: 2.5, y: 23.0, dia: 2.5 },
      { x: 49.0, y: 23.0, dia: 2.5 },
    ],
    ports: [{ name: 'USB', side: 'left', pos: 12.75, w: 12.0, z0: 1.0, z1: 7.5 }],
    lidCuts: [],
  },

  esp32_38: {
    id: 'esp32_38',
    title: 'ESP32 38P',
    pcbWidth: 55.0,
    pcbDepth: 28.0,
    pcbThickness: 1.6,
    underClearance: 3.5,
    overClearance: 10.0,
    pcbRadius: 0.0,
    wallWidth: 9.0,
    holes: [
      { x: 2.5, y: 2.5, dia: 2.5 },
      { x: 52.5, y: 2.5, dia: 2.5 },
      { x: 2.5, y: 25.5, dia: 2.5 },
      { x: 52.5, y: 25.5, dia: 2.5 },
    ],
    ports: [{ name: 'USB', side: 'left', pos: 14.0, w: 12.0, z0: 1.0, z1: 7.5 }],
    lidCuts: [],
  },

  d1mini: {
    id: 'd1mini',
    title: 'D1 MINI',
    pcbWidth: 34.2,
    pcbDepth: 25.6,
    pcbThickness: 1.6,
    underClearance: 3.5,
    overClearance: 9.0,
    pcbRadius: 1.0,
    wallWidth: 9.0,
    holes: [],
    ports: [
      { name: 'USB', side: 'left', pos: 12.8, w: 11.5, z0: 1.0, z1: 7.0 },
      { name: 'RST', side: 'bottom', pos: 4.0, w: 6.0, z0: 1.0, z1: 6.0 },
    ],
    lidCuts: [],
  },

  esp32_mini: {
    id: 'esp32_mini',
    title: 'ESP32-C3',
    pcbWidth: 22.5,
    pcbDepth: 18.0,
    pcbThickness: 1.2,
    underClearance: 2.5,
    overClearance: 6.0,
    pcbRadius: 0.5,
    wallWidth: 9.0,
    holes: [],
    ports: [{ name: 'USB-C', side: 'left', pos: 9.0, w: 11.5, z0: 0.8, z1: 6.0 }],
    lidCuts: [],
  },

  arduino_uno: {
    id: 'arduino_uno',
    title: 'ARDUINO UNO',
    pcbWidth: 68.6,
    pcbDepth: 53.3,
    pcbThickness: 1.6,
    underClearance: 3.0,
    overClearance: 14.0,
    pcbRadius: 0.0,
    wallWidth: 9.0,
    holes: [
      { x: 14.0, y: 2.5, dia: 3.2 },
      { x: 15.2, y: 50.8, dia: 3.2 },
      { x: 66.0, y: 15.2, dia: 3.2 },
      { x: 66.0, y: 43.2, dia: 3.2 },
    ],
    ports: [
      { name: 'USB', side: 'left', pos: 15.2, w: 14.0, z0: 1.0, z1: 13.5 },
      { name: 'DC', side: 'left', pos: 45.7, w: 11.5, z0: 1.0, z1: 13.5 },
    ],
    lidCuts: [],
  },

  arduino_nano: {
    id: 'arduino_nano',
    title: 'ARDUINO NANO',
    pcbWidth: 45.0,
    pcbDepth: 18.0,
    pcbThickness: 1.6,
    underClearance: 3.5,
    overClearance: 7.0,
    pcbRadius: 0.0,
    wallWidth: 9.0,
    holes: [
      { x: 1.8, y: 1.8, dia: 1.8 },
      { x: 43.2, y: 1.8, dia: 1.8 },
      { x: 1.8, y: 16.2, dia: 1.8 },
      { x: 43.2, y: 16.2, dia: 1.8 },
    ],
    ports: [{ name: 'USB', side: 'left', pos: 9.0, w: 10.5, z0: 1.0, z1: 6.5 }],
    lidCuts: [],
  },

  tp4056: {
    id: 'tp4056',
    title: 'TP4056',
    pcbWidth: 26.0,
    pcbDepth: 17.0,
    pcbThickness: 1.2,
    underClearance: 2.0,
    overClearance: 6.0,
    pcbRadius: 0.0,
    wallWidth: 9.0,
    holes: [],
    ports: [
      { name: 'USB-C', side: 'left', pos: 8.5, w: 11.5, z0: 0.8, z1: 6.0 },
      { name: 'BAT', side: 'right', pos: 8.5, w: 8.0, z0: 0.8, z1: 6.0 },
    ],
    lidCuts: [{ name: 'LED', shape: 'round', x: 10.0, y: 8.5, w: 4.0, h: 4.0 }],
  },

  relay1: {
    id: 'relay1',
    title: 'RELAY 1CH',
    pcbWidth: 50.5,
    pcbDepth: 26.0,
    pcbThickness: 1.6,
    underClearance: 3.0,
    overClearance: 18.0,
    pcbRadius: 0.0,
    wallWidth: 9.0,
    holes: [
      { x: 2.5, y: 2.5, dia: 3.0 },
      { x: 48.0, y: 2.5, dia: 3.0 },
      { x: 2.5, y: 23.5, dia: 3.0 },
      { x: 48.0, y: 23.5, dia: 3.0 },
    ],
    ports: [
      { name: 'CTRL', side: 'left', pos: 13.0, w: 10.0, z0: 1.0, z1: 9.0 },
      { name: 'OUT', side: 'right', pos: 13.0, w: 17.0, z0: 1.0, z1: 12.5 },
    ],
    lidCuts: [],
  },

  custom: {
    id: 'custom',
    title: 'ELECTRONICS',
    pcbWidth: 60.0,
    pcbDepth: 40.0,
    pcbThickness: 1.6,
    underClearance: 3.0,
    overClearance: 12.0,
    pcbRadius: 2.0,
    wallWidth: 9.0,
    holes: [
      { x: 3.5, y: 3.5, dia: 2.8 },
      { x: 56.5, y: 3.5, dia: 2.8 },
      { x: 3.5, y: 36.5, dia: 2.8 },
      { x: 56.5, y: 36.5, dia: 2.8 },
    ],
    ports: [{ name: 'USB', side: 'left', pos: 20.0, w: 12.0, z0: 1.0, z1: 8.0 }],
    lidCuts: [],
  },
};

export function getPreset(id: string): BoardPreset {
  return PRESETS[id] ?? PRESETS.custom;
}

/** Build the parameter patch that applies a board preset's dimensions (and optionally its default cutouts) */
export function presetPatch(id: string, includeCutouts = true): Partial<P> {
  const b = getPreset(id);
  const patch: Partial<P> = {
    pcbWidth: b.pcbWidth,
    pcbDepth: b.pcbDepth,
    pcbThickness: b.pcbThickness,
    underClearance: b.underClearance,
    overClearance: b.overClearance,
    pcbRadius: b.pcbRadius,
    ...(b.wallWidth !== undefined ? { wallWidth: b.wallWidth } : {}),
    gpioSlot: false,
    cameraSlot: false,
  };
  if (includeCutouts) {
    patch.ports = JSON.stringify(b.ports);
    patch.lidCuts = JSON.stringify(b.lidCuts);
  }
  return patch;
}

/** Quick-add factories for the interactive editor */
export function makeDefaultPort(pcbW: number, pcbD: number, existingCount: number): SidePort {
  return {
    name: `P${existingCount + 1}`,
    side: 'bottom',
    pos: Math.round((pcbW / 2) * 2) / 2,
    w: Math.min(12, Math.max(6, Math.round(pcbW * 0.25))),
    z0: 1.0,
    z1: 8.0,
  };
}

export function makeTp4056Port(pcbD: number): SidePort {
  return {
    name: 'CHG',
    side: 'right',
    pos: Math.round((pcbD / 2) * 2) / 2,
    w: 11.5,
    z0: 1.0,
    z1: 7.0,
  };
}

export function makeLidRect(pcbW: number, pcbD: number, existingCount: number): LidCutout {
  return {
    name: `CUT${existingCount + 1}`,
    shape: 'rect',
    x: Math.round((pcbW / 2) * 2) / 2,
    y: Math.round((pcbD / 2) * 2) / 2,
    w: Math.min(20, Math.max(8, Math.round(pcbW * 0.35))),
    h: Math.min(12, Math.max(6, Math.round(pcbD * 0.3))),
  };
}

export function makeLidRound(pcbW: number, pcbD: number, existingCount: number): LidCutout {
  return {
    name: `BTN${existingCount + 1}`,
    shape: 'round',
    x: Math.round((pcbW / 2) * 2) / 2,
    y: Math.round((pcbD / 2) * 2) / 2,
    w: 6.0,
    h: 6.0,
  };
}

export function makeOled096(pcbW: number, pcbD: number): LidCutout {
  return {
    name: 'OLED',
    shape: 'oled096',
    x: Math.round((pcbW / 2) * 2) / 2,
    y: Math.round((pcbD / 2) * 2) / 2,
    w: OLED_SPECS.oled096.winW,
    h: OLED_SPECS.oled096.winH,
  };
}
