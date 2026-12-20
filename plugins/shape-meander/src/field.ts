// Distance field and contour lines for the shape meander. The shapes are drawn into a grid, an exact Euclidean
// distance transform gives each grid point its distance to the nearest shape outline (negative inside a shape),
// and marching squares draws the lines where that distance is a multiple of the interval: rings inside each
// shape, ripples around the shapes. All lines are therefore the interval apart.

/** Grid: origin (x0, y0) is the centre of node (0, 0), h = node spacing in mm */
export interface Grid {
  x0: number;
  y0: number;
  h: number;
  nx: number;
  ny: number;
}

const INF = 1e30;

/**
 * Signed distance in mm to the shape outlines: negative inside a shape (mask > 0), positive outside. The outline is
 * given as points along it (closer than the grid); each node starts from the points next to it and takes over the
 * nearest outline point of its neighbours in two sweeps, so the distances are exact to the outline, not to the
 * grid, and the grid can be coarse.
 */
export function signedField(mask: Int32Array, g: Grid, samples: number[]): Float32Array {
  const { nx, ny, h, x0, y0 } = g;
  const N = nx * ny;
  const px = new Float64Array(N), py = new Float64Array(N), d2 = new Float64Array(N).fill(INF);
  for (let k = 0; k < samples.length; k += 2) {
    const sx = samples[k], sy = samples[k + 1];
    const ci = Math.floor((sx - x0) / h), cj = Math.floor((sy - y0) / h);
    for (let j = cj - 1; j <= cj + 2; j++) {
      if (j < 0 || j >= ny) continue;
      for (let i = ci - 1; i <= ci + 2; i++) {
        if (i < 0 || i >= nx) continue;
        const n = j * nx + i, dx = x0 + i * h - sx, dy = y0 + j * h - sy, d = dx * dx + dy * dy;
        if (d < d2[n]) { d2[n] = d; px[n] = sx; py[n] = sy; }
      }
    }
  }
  // Two sweeps; each node takes the nearest outline point of the neighbours already visited (inlined: hot loop)
  for (let pass = 0; pass < 2; pass++) {
    const down = pass === 0;
    for (let jj = 0; jj < ny; jj++) {
      const j = down ? jj : ny - 1 - jj, Y = y0 + j * h;
      const dj = down ? -1 : 1;
      const rowOk = down ? j > 0 : j + 1 < ny;
      for (let ii = 0; ii < nx; ii++) {
        const i = down ? ii : nx - 1 - ii, n = j * nx + i, X = x0 + i * h;
        const di = down ? -1 : 1;
        let best = d2[n], bx = px[n], by = py[n];
        const cand0 = i + di >= 0 && i + di < nx ? n + di : -1;
        const cand1 = rowOk ? n + dj * nx : -1;
        const cand2 = rowOk && cand0 >= 0 ? n + dj * nx + di : -1;
        const cand3 = rowOk && i - di >= 0 && i - di < nx ? n + dj * nx - di : -1;
        if (cand0 >= 0 && d2[cand0] < INF) {
          const dx = X - px[cand0], dy = Y - py[cand0], d = dx * dx + dy * dy;
          if (d < best) { best = d; bx = px[cand0]; by = py[cand0]; }
        }
        if (cand1 >= 0 && d2[cand1] < INF) {
          const dx = X - px[cand1], dy = Y - py[cand1], d = dx * dx + dy * dy;
          if (d < best) { best = d; bx = px[cand1]; by = py[cand1]; }
        }
        if (cand2 >= 0 && d2[cand2] < INF) {
          const dx = X - px[cand2], dy = Y - py[cand2], d = dx * dx + dy * dy;
          if (d < best) { best = d; bx = px[cand2]; by = py[cand2]; }
        }
        if (cand3 >= 0 && d2[cand3] < INF) {
          const dx = X - px[cand3], dy = Y - py[cand3], d = dx * dx + dy * dy;
          if (d < best) { best = d; bx = px[cand3]; by = py[cand3]; }
        }
        d2[n] = best; px[n] = bx; py[n] = by;
      }
      // Back along the row
      for (let ii = nx - 2; ii >= 0; ii--) {
        const i = down ? ii : nx - 1 - ii, n = j * nx + i, m = down ? n + 1 : n - 1;
        if (d2[m] >= INF) continue;
        const dx = x0 + i * h - px[m], dy = Y - py[m], d = dx * dx + dy * dy;
        if (d < d2[n]) { d2[n] = d; px[n] = px[m]; py[n] = py[m]; }
      }
    }
  }
  const out = new Float32Array(N);
  for (let n = 0; n < N; n++) {
    const d = d2[n] >= INF ? 1e6 : Math.sqrt(d2[n]);
    out[n] = mask[n] ? -d : d;
  }
  return out;
}

/** A contour line: points [x0, y0, …], closed loops without repeating the first point */
export interface Line {
  level: number;
  pts: number[];
  closed: boolean;
}

/**
 * Lines where the field equals level · S for whole-number levels from lo to hi. Each grid cell handles only the
 * levels that cross it, so the work grows with the length of the lines, not with grid × levels.
 */
export function contours(F: Float32Array, g: Grid, S: number): Line[] {
  const { nx, ny, x0, y0, h } = g;
  // The field changes by about h < S between neighbouring nodes, so each grid edge is crossed by at most one
  // level: links are kept per edge, two per edge
  const E = 2 * nx * ny;
  const la = new Int32Array(E).fill(-1), lb = new Int32Array(E).fill(-1);
  const join = (a: number, b: number) => {
    if (la[a] < 0) la[a] = b; else lb[a] = b;
    if (la[b] < 0) la[b] = a; else lb[b] = a;
  };
  const levelOf = (va: number, vb: number) => Math.floor(Math.max(va, vb) / S - 1e-9);
  for (let j = 0; j + 1 < ny; j++) {
    for (let i = 0; i + 1 < nx; i++) {
      const a = F[j * nx + i], b = F[j * nx + i + 1], c = F[(j + 1) * nx + i + 1], d = F[(j + 1) * nx + i];
      const mn = Math.min(a, b, c, d), mx = Math.max(a, b, c, d);
      const k0 = Math.ceil(mn / S - 1e-9), k1 = Math.floor(mx / S + 1e-9);
      if (k0 > k1) continue;
      const e0 = 2 * (j * nx + i), e1 = 2 * (j * nx + i + 1) + 1, e2 = 2 * ((j + 1) * nx + i), e3 = 2 * (j * nx + i) + 1;
      for (let lv = k0; lv <= k1; lv++) {
        const L = lv * S + 1e-7;
        const idx = (a > L ? 1 : 0) | (b > L ? 2 : 0) | (c > L ? 4 : 0) | (d > L ? 8 : 0);
        switch (idx) {
          case 0: case 15: break;
          case 1: case 14: join(e3, e0); break;
          case 2: case 13: join(e0, e1); break;
          case 3: case 12: join(e3, e1); break;
          case 4: case 11: join(e1, e2); break;
          case 6: case 9: join(e0, e2); break;
          case 7: case 8: join(e3, e2); break;
          case 5:
            if ((a + b + c + d) / 4 > L) { join(e0, e1); join(e2, e3); } else { join(e3, e0); join(e1, e2); }
            break;
          case 10:
            if ((a + b + c + d) / 4 > L) { join(e3, e0); join(e1, e2); } else { join(e0, e1); join(e2, e3); }
            break;
        }
      }
    }
  }
  const ends = (e: number) => e & 1 ? [e >> 1, (e >> 1) + nx] : [e >> 1, (e >> 1) + 1];
  const point = (e: number, out: number[]) => {
    const [p, q] = ends(e);
    const va = F[p], vb = F[q];
    const L = levelOf(va, vb) * S + 1e-7;
    const t = Math.min(1, Math.max(0, (L - va) / (vb - va)));
    const i = p % nx, j = (p - i) / nx;
    if (e & 1) out.push(x0 + i * h, y0 + (j + t) * h);
    else out.push(x0 + (i + t) * h, y0 + j * h);
  };
  const seen = new Uint8Array(E);
  const lines: Line[] = [];
  const walk = (start: number, closedTry: boolean) => {
    const pts: number[] = [];
    let prev = -1, cur = start;
    for (;;) {
      seen[cur] = 1;
      point(cur, pts);
      const a = la[cur], b = lb[cur];
      const next = a >= 0 && a !== prev && !seen[a] ? a : b >= 0 && b !== prev && !seen[b] ? b : -1;
      if (next < 0) break;
      prev = cur;
      cur = next;
    }
    const [p, q] = ends(start);
    const lv = levelOf(F[p], F[q]);
    if (pts.length >= (closedTry ? 6 : 4)) lines.push({ level: lv, pts, closed: closedTry });
  };
  for (let e = 0; e < E; e++) if (!seen[e] && la[e] >= 0 && lb[e] < 0) walk(e, false);
  for (let e = 0; e < E; e++) if (!seen[e] && la[e] >= 0) walk(e, true);
  return lines;
}

/** Light smoothing that keeps the number of points: removes the stair steps of the grid */
export function smooth(p: number[], closed: boolean, passes = 3): number[] {
  const n = p.length / 2;
  if (n < 3) return p;
  let a = p;
  for (let k = 0; k < passes; k++) {
    const b = a.slice();
    for (let i = 0; i < n; i++) {
      if (!closed && (i === 0 || i === n - 1)) continue;
      const pi = (i - 1 + n) % n, ni = (i + 1) % n;
      b[2 * i] = 0.25 * a[2 * pi] + 0.5 * a[2 * i] + 0.25 * a[2 * ni];
      b[2 * i + 1] = 0.25 * a[2 * pi + 1] + 0.5 * a[2 * i + 1] + 0.25 * a[2 * ni + 1];
    }
    a = b;
  }
  return a;
}

/** Drop points that stay within tol of the line through their neighbours (Douglas–Peucker, iterative) */
export function simplify(p: number[], tol: number): number[] {
  const n = p.length / 2;
  if (n <= 2) return p;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [0, n - 1];
  while (stack.length) {
    const b = stack.pop()!, a = stack.pop()!;
    const ax = p[2 * a], ay = p[2 * a + 1], bx = p[2 * b], by = p[2 * b + 1];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1e-12;
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((p[2 * i] - ax) * dy - (p[2 * i + 1] - ay) * dx) / len;
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push(a, best, best, b);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(p[2 * i], p[2 * i + 1]);
  return out;
}

/** Signed area (shoelace) of a closed polygon */
export function area(p: number[]): number {
  let s = 0;
  const n = p.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) s += (p[2 * j] - p[2 * i]) * (p[2 * j + 1] + p[2 * i + 1]);
  return s / 2;
}

/** Point in polygon (even-odd) */
export function inside(p: number[], x: number, y: number): boolean {
  let c = false;
  const n = p.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ay = p[2 * i + 1], by = p[2 * j + 1];
    if (ay > y !== by > y && x < p[2 * i] + ((y - ay) * (p[2 * j] - p[2 * i])) / (by - ay)) c = !c;
  }
  return c;
}
