// The shapes of the shape meander: outlines about 1 wide, centred on (0, 0), y pointing up (flipped when placed).
// A shape is a list of parts: the inside is every point inside an added part and in no subtracted part.

export interface Part {
  /** Closed polygon [x0, y0, x1, y1, …] */
  pts: number[];
  /** Subtracted from the added parts */
  sub?: boolean;
}

const TAU = Math.PI * 2;

function curve(fn: (t: number) => [number, number], n = 160): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const [x, y] = fn((TAU * i) / n);
    out.push(x, y);
  }
  return out;
}

function polar(r: (t: number) => number, n = 240): number[] {
  return curve((t) => [r(t) * Math.cos(t), r(t) * Math.sin(t)], n);
}

function circle(cx: number, cy: number, r: number, sx = 1, sy = 1, n = 72): number[] {
  return curve((t) => [cx + r * sx * Math.cos(t), cy + r * sy * Math.sin(t)], n);
}

function poly(...xy: number[]): number[] {
  return xy;
}

function rect(x0: number, y0: number, x1: number, y1: number): number[] {
  return [x0, y0, x1, y0, x1, y1, x0, y1];
}

function rotate(pts: number[], deg: number, cx = 0, cy = 0): number[] {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const out: number[] = [];
  for (let i = 0; i < pts.length; i += 2) {
    const x = pts[i] - cx, y = pts[i + 1] - cy;
    out.push(cx + x * c - y * s, cy + x * s + y * c);
  }
  return out;
}

function ngon(k: number, rot: number): number[] {
  return curve((t) => [0.5 * Math.cos(rot + t), 0.5 * Math.sin(rot + t)], k);
}

function star(k: number, inner: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < 2 * k; i++) {
    const r = i % 2 ? 0.5 * inner : 0.5, a = Math.PI / 2 + (Math.PI * i) / k;
    out.push(r * Math.cos(a), r * Math.sin(a));
  }
  return out;
}

/** Rounded rectangle */
function roundRect(x0: number, y0: number, x1: number, y1: number, r: number): number[] {
  const out: number[] = [];
  const corners: [number, number, number][] = [[x1 - r, y0 + r, -90], [x1 - r, y1 - r, 0], [x0 + r, y1 - r, 90], [x0 + r, y0 + r, 180]];
  for (const [cx, cy, a0] of corners) {
    for (let i = 0; i <= 8; i++) {
      const a = ((a0 + (90 * i) / 8) * Math.PI) / 180;
      out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
    }
  }
  return out;
}

const heart = curve((t) => [
  (16 * Math.sin(t) ** 3) / 32,
  (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t) + 2.5) / 32,
], 200);

export const SHAPES: Record<string, Part[]> = {
  heart: [{ pts: heart }],
  circle: [{ pts: circle(0, 0, 0.5) }],
  egg: [{ pts: curve((t) => [0.36 * Math.sin(t) * (1 - 0.12 * Math.cos(t)), 0.5 * Math.cos(t)]) }],
  drop: [{ pts: curve((t) => [0.29 * Math.sin(t) * (1 - Math.cos(t)), -0.475 * Math.cos(t)]) }],
  diamond: [{ pts: poly(0, 0.5, -0.5, 0, 0, -0.5, 0.5, 0) }],
  square: [{ pts: roundRect(-0.48, -0.48, 0.48, 0.48, 0.1) }],
  triangle: [{ pts: ngon(3, Math.PI / 2) }],
  hexagon: [{ pts: ngon(6, 0) }],
  star5: [{ pts: star(5, 0.45) }],
  star6: [{ pts: star(6, 0.6) }],
  flower: [{ pts: polar((t) => 0.5 * (0.55 + 0.45 * Math.abs(Math.cos((5 * t) / 2)))) }],
  clover: [
    ...[0, 90, 180, 270].map((a) => ({ pts: circle(0.22 * Math.cos((a * Math.PI) / 180), 0.22 * Math.sin((a * Math.PI) / 180), 0.2) })),
    { pts: rect(-0.03, -0.5, 0.03, -0.1) },
  ],
  leaf: [{ pts: curve((t) => [0.3 * Math.sin(t) ** 3 + 0.04 * Math.sin(t), 0.5 * Math.cos(t)]) }],
  moon: [{ pts: circle(0, 0, 0.5) }, { pts: circle(0.22, 0.12, 0.42), sub: true }],
  cloud: [[-0.28, -0.05, 0.2], [0, 0.08, 0.26], [0.28, -0.03, 0.21], [0.1, -0.15, 0.2], [-0.12, -0.15, 0.19]].map(([x, y, r]) => ({ pts: circle(x, y, r) })),
  paw: [
    { pts: circle(0, -0.15, 0.22, 1.15, 0.9) },
    ...[[-0.3, 0.12], [-0.11, 0.3], [0.11, 0.3], [0.3, 0.12]].map(([x, y]) => ({ pts: circle(x, y, 0.09, 0.9, 1.15) })),
  ],
  fish: [
    { pts: circle(-0.08, 0, 0.34, 1, 0.2 / 0.34) },
    { pts: poly(0.22, 0, 0.5, 0.2, 0.5, -0.2) },
  ],
  shell: [{
    pts: [0, -0.45, ...Array.from({ length: 41 }, (_, i) => {
      const a = Math.PI * (0.2 + (0.6 * i) / 40);
      const r = 0.9 * (1 + 0.04 * Math.cos(14 * (a - Math.PI / 2)));
      return [r * 0.55 * Math.cos(a), -0.45 + r * Math.sin(a)];
    }).flat()],
  }],
  scale: [{ pts: [...curve((t) => [0.5 * Math.cos(t / 2), -0.1 + 0.6 * Math.sin(t / 2)], 80).slice(0, 162), -0.5, -0.1, 0, -0.5, 0.5, -0.1] }],
  snowflake: [0, 60, 120, 180, 240, 300].flatMap((a) => [
    { pts: rotate(rect(-0.055, 0, 0.055, 0.5), a) },
    { pts: rotate(poly(0, 0.22, 0.17, 0.36, 0.12, 0.42, 0, 0.32, -0.12, 0.42, -0.17, 0.36), a) },
  ]),
  tree: [{ pts: poly(-0.4, -0.25, 0.4, -0.25, 0, 0.5) }, { pts: rect(-0.07, -0.5, 0.07, -0.2) }],
  note: [
    { pts: rotate(circle(-0.1, -0.3, 0.16, 1.3, 0.9), 20, -0.1, -0.3) },
    { pts: rect(0.07, -0.3, 0.14, 0.47) },
    { pts: poly(0.14, 0.47, 0.38, 0.2, 0.32, 0.14, 0.14, 0.3) },
  ],
  bolt: [{ pts: poly(0.05, 0.5, -0.3, -0.05, -0.02, -0.05, -0.12, -0.5, 0.3, 0.08, 0.02, 0.08) }],
  gear: [{ pts: polar((t) => 0.5 * (0.82 + 0.18 * Math.max(-1, Math.min(1, 3 * Math.cos(10 * t))))) }, { pts: circle(0, 0, 0.14), sub: true }],
};

export const SHAPE_KEYS = Object.keys(SHAPES);
