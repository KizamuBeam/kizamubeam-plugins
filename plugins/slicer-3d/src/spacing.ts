import type { SpacingPoint, SpacingPreset, WorldModel } from './types';
import type { Axis3, Frame3 } from './types';
import { AXIS_FRAMES, worldRange } from './geom';

export const DEFAULT_SPACING_CURVE: SpacingPoint[] = [
  { t: 0, w: 1 },
  { t: 0.25, w: 1 },
  { t: 0.5, w: 1 },
  { t: 0.75, w: 1 },
  { t: 1, w: 1 },
];

export function parseSpacingCurve(raw: string): SpacingPoint[] {
  if (!raw) return DEFAULT_SPACING_CURVE.map((p) => ({ ...p }));
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || arr.length < 2) return DEFAULT_SPACING_CURVE.map((p) => ({ ...p }));
    const pts: SpacingPoint[] = arr
      .filter((x) => x && typeof x.t === 'number' && typeof x.w === 'number' && Number.isFinite(x.t) && Number.isFinite(x.w))
      .map((x) => ({
        t: Math.max(0, Math.min(1, x.t)),
        w: Math.max(0.2, Math.min(3.0, x.w)),
      }))
      .sort((a, b) => a.t - b.t);
    if (pts.length < 2) return DEFAULT_SPACING_CURVE.map((p) => ({ ...p }));
    pts[0].t = 0;
    pts[pts.length - 1].t = 1;
    return pts;
  } catch {
    return DEFAULT_SPACING_CURVE.map((p) => ({ ...p }));
  }
}

export function serializeSpacingCurve(pts: SpacingPoint[]): string {
  const sorted = pts
    .map((p) => ({ t: Math.round(Math.max(0, Math.min(1, p.t)) * 1000) / 1000, w: Math.round(Math.max(0.2, Math.min(3, p.w)) * 100) / 100 }))
    .sort((a, b) => a.t - b.t);
  if (sorted.length >= 2) {
    sorted[0].t = 0;
    sorted[sorted.length - 1].t = 1;
  }
  return JSON.stringify(sorted);
}

/**
 * Evaluate spacing curve with monotone Fritsch–Carlson cubic Hermite interpolation (never overshoots points,
 * matching Lamina's "the curve never overshoots its points" guarantee!).
 * Returns local relative gap weight in [0.2, 3.0]: smaller w = denser slices, larger w = wider gaps.
 */
export function evalSpacingCurve(pts: SpacingPoint[], t: number): number {
  const tc = Math.max(0, Math.min(1, t));
  const n = pts.length;
  if (n === 0) return 1;
  if (n === 1) return pts[0].w;
  if (tc <= pts[0].t) return pts[0].w;
  if (tc >= pts[n - 1].t) return pts[n - 1].w;

  // Compute secant slopes
  const d: number[] = [];
  const h: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const hi = Math.max(1e-6, pts[i + 1].t - pts[i].t);
    h.push(hi);
    d.push((pts[i + 1].w - pts[i].w) / hi);
  }
  // Tangents
  const m = new Array<number>(n).fill(0);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) m[i] = 0;
    else m[i] = (d[i - 1] + d[i]) * 0.5;
  }
  // Fritsch-Carlson monotonicity clamp
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / d[i];
      const b = m[i + 1] / d[i];
      const s = a * a + b * b;
      if (s > 9) {
        const tau = 3 / Math.sqrt(s);
        m[i] = tau * a * d[i];
        m[i + 1] = tau * b * d[i];
      }
    }
  }

  // Find segment
  let seg = 0;
  for (let i = 0; i < n - 1; i++) {
    if (tc >= pts[i].t && tc <= pts[i + 1].t) {
      seg = i;
      break;
    }
  }
  const u = (tc - pts[seg].t) / h[seg];
  const u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  const val = h00 * pts[seg].w + h10 * h[seg] * m[seg] + h01 * pts[seg + 1].w + h11 * h[seg] * m[seg + 1];
  return Math.max(0.2, Math.min(3.0, val));
}

/**
 * Sample `count` slice positions along [lo, hi] (with optional inset margin) according to the spacing curve.
 * Smaller curve value w(t) means higher density (1/w(t)), so slices bunch up where w(t) is low.
 */
export function samplePositions(
  lo: number,
  hi: number,
  count: number,
  vary: boolean,
  curve: SpacingPoint[],
  marginFrac = 0.04,
): number[] {
  const n = Math.max(1, Math.round(count));
  const span = hi - lo;
  if (span <= 1e-6) return [lo];
  const a = lo + span * marginFrac;
  const b = hi - span * marginFrac;
  if (n === 1) return [(a + b) / 2];

  if (!vary || curve.length < 2) {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(a + ((b - a) * i) / (n - 1));
    return out;
  }

  // Integrate density = 1 / w(t) over [0, 1] on a fine grid and invert CDF
  const SAMPLES = 256;
  const cdf = new Float64Array(SAMPLES + 1);
  for (let i = 1; i <= SAMPLES; i++) {
    const tMid = (i - 0.5) / SAMPLES;
    const w = evalSpacingCurve(curve, tMid);
    cdf[i] = cdf[i - 1] + 1 / Math.max(0.15, w);
  }
  const total = cdf[SAMPLES] || 1;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const target = (i / (n - 1)) * total;
    let loIdx = 0, hiIdx = SAMPLES;
    while (loIdx + 1 < hiIdx) {
      const mid = (loIdx + hiIdx) >> 1;
      if (cdf[mid] < target) loIdx = mid;
      else hiIdx = mid;
    }
    const seg = Math.max(1e-9, cdf[hiIdx] - cdf[loIdx]);
    const frac = (loIdx + (target - cdf[loIdx]) / seg) / SAMPLES;
    out.push(a + (b - a) * frac);
  }
  return out;
}

/**
 * Sample periodic angles in [0, spanRad) for radial slices according to the spacing curve.
 */
export function sampleAngles(count: number, spanRad: number, vary: boolean, curve: SpacingPoint[]): number[] {
  const n = Math.max(2, Math.round(count));
  const full = Math.abs(spanRad - Math.PI * 2) < 1e-3;
  if (!vary || curve.length < 2) {
    const denom = full ? n : Math.max(1, n - 1);
    return Array.from({ length: n }, (_, i) => (spanRad * i) / denom);
  }
  const SAMPLES = 256;
  const cdf = new Float64Array(SAMPLES + 1);
  for (let i = 1; i <= SAMPLES; i++) {
    const tMid = (i - 0.5) / SAMPLES;
    cdf[i] = cdf[i - 1] + 1 / Math.max(0.15, evalSpacingCurve(curve, tMid));
  }
  const total = cdf[SAMPLES] || 1;
  const denom = full ? n : Math.max(1, n - 1);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const target = (i / denom) * total;
    let loIdx = 0, hiIdx = SAMPLES;
    while (loIdx + 1 < hiIdx) {
      const mid = (loIdx + hiIdx) >> 1;
      if (cdf[mid] < target) loIdx = mid;
      else hiIdx = mid;
    }
    const seg = Math.max(1e-9, cdf[hiIdx] - cdf[loIdx]);
    const frac = (loIdx + (target - cdf[loIdx]) / seg) / SAMPLES;
    out.push(spanRad * frac);
  }
  return out;
}

/**
 * Compute a model-driven spacing curve ("follow the model"): measures how rapidly the model's silhouette
 * radius changes along the active axis and places tighter gaps (lower w) where detail/curvature is high!
 */
export function modelDrivenSpacingCurve(wm: WorldModel, axis: Axis3, frame?: Frame3): SpacingPoint[] {
  const f = frame ?? AXIS_FRAMES[axis];
  const [lo, hi] = worldRange(wm, f.w);
  const span = Math.max(1e-3, hi - lo);
  const BINS = 24;
  const uMin = new Float64Array(BINS).fill(Infinity);
  const uMax = new Float64Array(BINS).fill(-Infinity);
  const vMin = new Float64Array(BINS).fill(Infinity);
  const vMax = new Float64Array(BINS).fill(-Infinity);

  const P = wm.pos;
  for (let i = 0; i < P.length; i += 3) {
    const px = P[i], py = P[i + 1], pz = P[i + 2];
    const w = px * f.w[0] + py * f.w[1] + pz * f.w[2];
    const u = px * f.u[0] + py * f.u[1] + pz * f.u[2];
    const v = px * f.v[0] + py * f.v[1] + pz * f.v[2];
    const bin = Math.max(0, Math.min(BINS - 1, Math.floor(((w - lo) / span) * BINS)));
    if (u < uMin[bin]) uMin[bin] = u;
    if (u > uMax[bin]) uMax[bin] = u;
    if (v < vMin[bin]) vMin[bin] = v;
    if (v > vMax[bin]) vMax[bin] = v;
  }

  // Profile width per bin
  const prof = new Float64Array(BINS);
  for (let i = 0; i < BINS; i++) {
    if (Number.isFinite(uMin[i])) {
      prof[i] = Math.hypot(uMax[i] - uMin[i], vMax[i] - vMin[i]);
    } else if (i > 0) {
      prof[i] = prof[i - 1];
    }
  }
  // Rate of change -> detail intensity
  const detail = new Float64Array(BINS);
  let maxD = 1e-6;
  for (let i = 0; i < BINS; i++) {
    const prev = prof[Math.max(0, i - 1)];
    const next = prof[Math.min(BINS - 1, i + 1)];
    const d = Math.abs(next - prev) + Math.abs(2 * prof[i] - prev - next);
    detail[i] = d;
    if (d > maxD) maxD = d;
  }

  // Build 7 control points: higher detail -> smaller spacing w (0.45 .. 1.65)
  const KNOBS = 7;
  const pts: SpacingPoint[] = [];
  for (let k = 0; k < KNOBS; k++) {
    const t = k / (KNOBS - 1);
    const bin = Math.min(BINS - 1, Math.round(t * (BINS - 1)));
    const norm = detail[bin] / maxD;
    const w = Math.round((1.6 - norm * 1.1) * 100) / 100;
    pts.push({ t: Math.round(t * 1000) / 1000, w: Math.max(0.35, Math.min(1.8, w)) });
  }
  return pts;
}

export function presetSpacingCurve(preset: SpacingPreset, wm?: WorldModel | null, axis: Axis3 = 'z'): SpacingPoint[] {
  switch (preset) {
    case 'center':
      return [
        { t: 0, w: 1.7 },
        { t: 0.25, w: 1.1 },
        { t: 0.5, w: 0.45 },
        { t: 0.75, w: 1.1 },
        { t: 1, w: 1.7 },
      ];
    case 'edges':
      return [
        { t: 0, w: 0.45 },
        { t: 0.25, w: 1.15 },
        { t: 0.5, w: 1.8 },
        { t: 0.75, w: 1.15 },
        { t: 1, w: 0.45 },
      ];
    case 'ends':
      return [
        { t: 0, w: 0.5 },
        { t: 0.35, w: 1.0 },
        { t: 0.7, w: 1.5 },
        { t: 1, w: 2.0 },
      ];
    case 'model':
      return wm ? modelDrivenSpacingCurve(wm, axis) : DEFAULT_SPACING_CURVE.map((p) => ({ ...p }));
    default:
      return DEFAULT_SPACING_CURVE.map((p) => ({ ...p }));
  }
}

/** Model profile width (normalized 0..1) along the active axis for drawing the profile strip under the spacing graph */
export function modelProfileStrip(wm: WorldModel, axis: Axis3, bins = 40): number[] {
  const f = AXIS_FRAMES[axis];
  const [lo, hi] = worldRange(wm, f.w);
  const span = Math.max(1e-3, hi - lo);
  const uLo = new Float64Array(bins).fill(Infinity);
  const uHi = new Float64Array(bins).fill(-Infinity);
  const P = wm.pos;
  for (let i = 0; i < P.length; i += 3) {
    const w = P[i] * f.w[0] + P[i + 1] * f.w[1] + P[i + 2] * f.w[2];
    const u = P[i] * f.u[0] + P[i + 1] * f.u[1] + P[i + 2] * f.u[2];
    const b = Math.max(0, Math.min(bins - 1, Math.floor(((w - lo) / span) * bins)));
    if (u < uLo[b]) uLo[b] = u;
    if (u > uHi[b]) uHi[b] = u;
  }
  const widths = new Array<number>(bins).fill(0);
  let maxW = 1e-6;
  for (let i = 0; i < bins; i++) {
    if (Number.isFinite(uLo[i])) {
      widths[i] = uHi[i] - uLo[i];
      if (widths[i] > maxW) maxW = widths[i];
    } else if (i > 0) {
      widths[i] = widths[i - 1];
    }
  }
  return widths.map((w) => w / maxW);
}
