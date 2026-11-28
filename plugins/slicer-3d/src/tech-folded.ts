import { circle, host, polygon, type Issue, type Pose, type Pt, type SubPath, type V3 } from '../../../sdk/ts';
import type { BuiltPart, SlicerParams, TechniqueResult, WorldModel } from './types';
import {
  DEG,
  polyBoundsFlat,
  regionAreaMm2,
  shiftSubs,
  v3add,
  v3cross,
  v3dot,
  v3len,
  v3neg,
  v3norm,
  v3scale,
  v3sub,
} from './geom';
import { modelCode, puzzleCodeFor, singleStrokeLabel } from './labels';

interface TriMesh {
  verts: V3[];
  tris: [number, number, number][];
}

interface PlacedTri {
  triIdx: number;
  /** 2D coords of its 3 vertices in panel space */
  p2: [[number, number], [number, number], [number, number]];
  /** 3D world vertices */
  p3: [V3, V3, V3];
  normal: V3;
}

interface Panel {
  id: number;
  tris: PlacedTri[];
  /** Internal fold edges: [ax, ay, bx, by, foldAngleDeg] */
  folds: [number, number, number, number, number][];
  /** Boundary seam edges: { ax, ay, bx, by, seamId, isPrimary, dihedralDeg, triIdx } */
  seams: {
    ax: number;
    ay: number;
    bx: number;
    by: number;
    seamId: number;
    isPrimary: boolean;
    dihedralDeg: number;
  }[];
}

/**
 * Technique 5: Folded Panels / Papercraft (Pepakura-style unfolding + stiff-sheet angle ribs)!
 * Simplifies high-poly meshes to target `facetSize`, unfolds into non-overlapping 2D panels via
 * minimum-angle spanning tree, and joins seams with 6 laser-ready joint types:
 *   seam, tab, laced, rivet, strip, rib (slotted angle ribs for plywood/acrylic/metal!).
 */
export function buildFolded(wm: WorldModel, p: SlicerParams): TechniqueResult {
  const issues: Issue[] = [];
  const th = Math.max(0.2, p.thickness);
  const facet = Math.max(5, p.facetSize);
  const prefix = modelCode(p);

  // Warn if stiff/thick sheet (>1.5mm) is used with folded papercraft joints instead of slotted angle ribs!
  if (th > 1.5 && p.foldJoint !== 'rib' && p.foldJoint !== 'laced') {
    issues.push({ key: 'foldJoint', level: 'warn', code: 'fold-sheet-thick', values: { th } });
  }

  // Step 1: Simplify mesh via spatial vertex clustering to roughly `facetSize` if mesh is denser than 400 tris
  const mesh = simplifyToFacetSize(wm, facet);
  if (!mesh.tris.length) {
    issues.push({ level: 'error', code: 'fold-empty' });
    return { parts: [], issues, coverage: 0, openChains: 0, floatingCount: 0, assemblySteps: [] };
  }

  // Step 2: Build half-edge adjacency + dihedral angles between adjacent triangles
  const edgeMap = new Map<string, { t: number; e: number }[]>();
  const edgeKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const triNormals: V3[] = [];
  const triAreas: number[] = [];

  for (let t = 0; t < mesh.tris.length; t++) {
    const [a, b, c] = mesh.tris[t];
    const va = mesh.verts[a], vb = mesh.verts[b], vc = mesh.verts[c];
    const cr = v3cross(v3sub(vb, va), v3sub(vc, va));
    const len = v3len(cr);
    triNormals.push(len > 1e-8 ? v3scale(cr, 1 / len) : [0, 0, 1]);
    triAreas.push(len * 0.5);
    const edges: [number, number][] = [[a, b], [b, c], [c, a]];
    edges.forEach(([u, v], eIdx) => {
      const k = edgeKey(u, v);
      let list = edgeMap.get(k);
      if (!list) {
        list = [];
        edgeMap.set(k, list);
      }
      list.push({ t, e: eIdx });
    });
  }

  interface AdjEdge {
    from: number;
    to: number;
    v0: number;
    v1: number;
    dihedralDeg: number;
    edgeLen: number;
  }
  const adj: AdjEdge[][] = Array.from({ length: mesh.tris.length }, () => []);
  for (const list of edgeMap.values()) {
    if (list.length !== 2) continue;
    const [eA, eB] = list;
    const tA = mesh.tris[eA.t];
    const v0 = tA[eA.e], v1 = tA[(eA.e + 1) % 3];
    const d = Math.max(-1, Math.min(1, v3dot(triNormals[eA.t], triNormals[eB.t])));
    const dihedralDeg = Math.acos(d) / DEG; // 0° = coplanar, 90° = right angle
    const edgeLen = v3len(v3sub(mesh.verts[v1], mesh.verts[v0]));
    adj[eA.t].push({ from: eA.t, to: eB.t, v0, v1, dihedralDeg, edgeLen });
    adj[eB.t].push({ from: eB.t, to: eA.t, v0: v1, v1: v0, dihedralDeg, edgeLen });
  }

  // Step 3: Unfold into panels!
  // For `rib` mode (stiff material), each face is cut separately and joined by slotted angle ribs.
  // For folded modes, grow panels greedily along smallest dihedral angles while checking 2D overlap & sheet bounds!
  const separateFaces = p.foldJoint === 'rib';
  const maxPanelSpan = p.maxPiece > 0 ? p.maxPiece * 0.9 : 260;
  const visited = new Uint8Array(mesh.tris.length);
  const panels: Panel[] = [];
  const triToPanel = new Int32Array(mesh.tris.length).fill(-1);
  const seamNumberByEdge = new Map<string, number>();
  let nextSeamId = 1;

  const getSeamId = (v0: number, v1: number) => {
    const k = edgeKey(v0, v1);
    let id = seamNumberByEdge.get(k);
    if (!id) {
      id = nextSeamId++;
      seamNumberByEdge.set(k, id);
    }
    return id;
  };

  for (let seed = 0; seed < mesh.tris.length; seed++) {
    if (visited[seed] || triAreas[seed] < 0.2) continue;
    visited[seed] = 1;
    const panelId = panels.length;
    const placed = new Map<number, PlacedTri>();

    // Place seed triangle flat in 2D
    const [a, b, c] = mesh.tris[seed];
    const va = mesh.verts[a], vb = mesh.verts[b], vc = mesh.verts[c];
    const u3 = v3norm(v3sub(vb, va));
    const n3 = triNormals[seed];
    const v3ax = v3norm(v3cross(n3, u3));
    const abLen = v3len(v3sub(vb, va));
    const ac = v3sub(vc, va);
    const p2Seed: [[number, number], [number, number], [number, number]] = [
      [0, 0],
      [abLen, 0],
      [v3dot(ac, u3), v3dot(ac, v3ax)],
    ];
    placed.set(seed, { triIdx: seed, p2: p2Seed, p3: [va, vb, vc], normal: n3 });
    triToPanel[seed] = panelId;

    const folds: [number, number, number, number, number][] = [];
    const internalEdges = new Set<string>();

    if (!separateFaces) {
      // Priority queue (small array sorted by dihedral angle: prefer flattest folds!)
      const frontier: AdjEdge[] = [...adj[seed]];
      while (frontier.length > 0 && placed.size < 45) {
        frontier.sort((x, y) => x.dihedralDeg - y.dihedralDeg);
        const edge = frontier.shift()!;
        if (visited[edge.to] || triAreas[edge.to] < 0.2) continue;

        const parent = placed.get(edge.from);
        if (!parent) continue;
        const pTri = mesh.tris[edge.from];
        const cTri = mesh.tris[edge.to];
        const idx0 = pTri.indexOf(edge.v0);
        const idx1 = pTri.indexOf(edge.v1);
        if (idx0 < 0 || idx1 < 0) continue;
        const p2A = parent.p2[idx0];
        const p2B = parent.p2[idx1];

        // Third vertex of child triangle
        const cThirdIdx = [0, 1, 2].find((k) => cTri[k] !== edge.v0 && cTri[k] !== edge.v1);
        if (cThirdIdx === undefined) continue;
        const vThird = cTri[cThirdIdx];
        const p2C = unfoldThirdVertex(mesh.verts[edge.v0], mesh.verts[edge.v1], mesh.verts[vThird], p2A, p2B, parent.p2[3 - idx0 - idx1]);
        if (!p2C) continue;

        // Map child vertices in exact cTri order
        const childP2: [[number, number], [number, number], [number, number]] = [[0, 0], [0, 0], [0, 0]];
        const childP3: [V3, V3, V3] = [mesh.verts[cTri[0]], mesh.verts[cTri[1]], mesh.verts[cTri[2]]];
        for (let k = 0; k < 3; k++) {
          if (cTri[k] === edge.v0) childP2[k] = p2A;
          else if (cTri[k] === edge.v1) childP2[k] = p2B;
          else childP2[k] = p2C;
        }

        // Check 2D overlap against all already-placed triangles in this panel!
        if (overlapsAny(childP2, placed.values())) continue;

        // Check panel bounding box fits within maxPanelSpan
        const allPts: [number, number][] = [...childP2];
        for (const pt of placed.values()) allPts.push(...pt.p2);
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const [qx, qy] of allPts) {
          if (qx < x0) x0 = qx;
          if (qx > x1) x1 = qx;
          if (qy < y0) y0 = qy;
          if (qy > y1) y1 = qy;
        }
        if (x1 - x0 > maxPanelSpan || y1 - y0 > maxPanelSpan) continue;

        visited[edge.to] = 1;
        triToPanel[edge.to] = panelId;
        placed.set(edge.to, { triIdx: edge.to, p2: childP2, p3: childP3, normal: triNormals[edge.to] });
        folds.push([p2A[0], p2A[1], p2B[0], p2B[1], edge.dihedralDeg]);
        internalEdges.add(edgeKey(edge.v0, edge.v1));

        for (const ne of adj[edge.to]) {
          if (!visited[ne.to]) frontier.push(ne);
        }
      }
    }

    // Collect boundary seam edges of this panel
    const seams: Panel['seams'] = [];
    for (const pt of placed.values()) {
      const tVerts = mesh.tris[pt.triIdx];
      for (let e = 0; e < 3; e++) {
        const va = tVerts[e], vb = tVerts[(e + 1) % 3];
        const ek = edgeKey(va, vb);
        if (internalEdges.has(ek)) continue;
        const pair = edgeMap.get(ek);
        const other = pair?.find((x) => x.t !== pt.triIdx);
        const seamId = other ? getSeamId(va, vb) : 0;
        const isPrimary = other ? pt.triIdx < other.t : false;
        let dihedralDeg = 0;
        if (other) {
          const d = Math.max(-1, Math.min(1, v3dot(triNormals[pt.triIdx], triNormals[other.t])));
          dihedralDeg = Math.acos(d) / DEG;
        }
        const pa = pt.p2[e], pb = pt.p2[(e + 1) % 3];
        // Ensure outward normal points away from third vertex pc
        const pc = pt.p2[(e + 2) % 3];
        const ex = pb[0] - pa[0], ey = pb[1] - pa[1];
        // Left normal (-ey, ex); flip order if pointing toward pc
        const toC = (pc[0] - pa[0]) * -ey + (pc[1] - pa[1]) * ex;
        const [ax, ay, bx, by] = toC > 0 ? [pb[0], pb[1], pa[0], pa[1]] : [pa[0], pa[1], pb[0], pb[1]];
        seams.push({ ax, ay, bx, by, seamId, isPrimary, dihedralDeg });
      }
    }

    panels.push({ id: panelId, tris: [...placed.values()], folds, seams });
  }

  // Step 4: Build cut geometry, joints, fold lines, seam labels, and connector parts (strips / angle ribs)!
  const parts: BuiltPart[] = [];
  const emittedConnectors = new Set<number>();
  let serial = 0;
  const tabW = Math.max(2, p.tabWidth);
  const ribW = Math.max(4, p.ribWidth);
  const slotW = Math.max(0.2, th + p.play);

  for (const panel of panels) {
    // Union all triangles of this panel via host.region
    const triLoops = panel.tris.map((t) => [t.p2[0][0], t.p2[0][1], t.p2[1][0], t.p2[1][1], t.p2[2][0], t.p2[2][1]]);
    let reg = host.region({ op: 'loops', loops: triLoops });
    if (!reg.length) continue;

    // Optional window cutouts for lamp shades (inset each triangle by windowInset)
    if (p.windowInset > 0.5) {
      const winLoops: number[][] = [];
      for (const t of panel.tris) {
        const tReg = host.region({ op: 'loops', loops: [[t.p2[0][0], t.p2[0][1], t.p2[1][0], t.p2[1][1], t.p2[2][0], t.p2[2][1]]] });
        const inner = host.region({ op: 'offset', a: tReg, delta: -p.windowInset });
        for (const poly of inner) winLoops.push(poly);
      }
      if (winLoops.length) {
        reg = host.region({ op: 'difference', a: reg, b: host.region({ op: 'loops', loops: winLoops }) });
      }
    }

    const extraCuts: SubPath[] = [];
    const marks: SubPath[] = [];

    // Process seam joints
    for (const s of panel.seams) {
      const dx = s.bx - s.ax, dy = s.by - s.ay;
      const len = Math.hypot(dx, dy);
      if (len < 1.5) continue;
      const tx = dx / len, ty = dy / len;
      // Outward normal (pointing outside the panel)
      const nx = -ty, ny = tx;
      const mx = (s.ax + s.bx) / 2, my = (s.ay + s.by) / 2;

      if (s.seamId > 0) {
        // Add glue tabs on primary side of each seam (for tab / rivet)
        if ((p.foldJoint === 'tab' || p.foldJoint === 'rivet') && s.isPrimary && len > 4) {
          const tw = Math.min(tabW, len * 0.35);
          const inset = Math.min(tw * 0.65, len * 0.2);
          const p0x = s.ax + tx * 0.3, p0y = s.ay + ty * 0.3;
          const p1x = s.ax + tx * inset + nx * tw, p1y = s.ay + ty * inset + ny * tw;
          const p2x = s.bx - tx * inset + nx * tw, p2y = s.by - ty * inset + ny * tw;
          const p3x = s.bx - tx * 0.3, p3y = s.by - ty * 0.3;
          const tabReg = host.region({ op: 'loops', loops: [[p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y]] });
          reg = host.region({ op: 'union', a: reg, b: tabReg });
          // Score fold line at base of tab
          marks.push({ closed: false, nodes: [{ x: s.ax, y: s.ay }, { x: s.bx, y: s.by }] });
          if (p.foldJoint === 'rivet') {
            extraCuts.push(circle(mx + nx * (tw * 0.5), my + ny * (tw * 0.5), Math.min(1.5, tw * 0.22)));
          }
        }

        // Lacing / rivet holes inside panel edge
        if (p.foldJoint === 'laced' || (p.foldJoint === 'rivet' && !s.isPrimary)) {
          const inset = Math.min(3.5, len * 0.22);
          const holeR = p.foldJoint === 'rivet' ? 1.5 : 1.0;
          const holeCount = p.foldJoint === 'rivet' ? 1 : Math.max(1, Math.min(5, Math.floor(len / 9)));
          for (let h = 0; h < holeCount; h++) {
            const frac = (h + 1) / (holeCount + 1);
            const hx = s.ax + dx * frac - nx * inset;
            const hy = s.ay + dy * frac - ny * inset;
            extraCuts.push(circle(hx, hy, holeR));
          }
        }

        // Slotted angle rib notches cut into each face edge
        if (p.foldJoint === 'rib' && len > slotW * 2.5) {
          const depth = Math.min(ribW * 0.5, len * 0.22);
          const slotPoly = [
            mx - tx * (slotW / 2) + nx * 2, my - ty * (slotW / 2) + ny * 2,
            mx + tx * (slotW / 2) + nx * 2, my + ty * (slotW / 2) + ny * 2,
            mx + tx * (slotW / 2) - nx * depth, my + ty * (slotW / 2) - ny * depth,
            mx - tx * (slotW / 2) - nx * depth, my - ty * (slotW / 2) - ny * depth,
          ];
          reg = host.region({ op: 'difference', a: reg, b: host.region({ op: 'loops', loops: [slotPoly] }) });

          // Emit one angled connector rib part per seam (cut at the EXACT dihedral fold angle!)
          if (!emittedConnectors.has(s.seamId)) {
            emittedConnectors.add(s.seamId);
            const ribPart = buildAngleRib(s.seamId, s.dihedralDeg, ribW, th, slotW, p.kerf, p.labels, p.labelSize);
            parts.push(ribPart);
          }
        }

        // Separate connecting strips (cardboard / thin sheet)
        if (p.foldJoint === 'strip' && !emittedConnectors.has(s.seamId) && len > 6) {
          emittedConnectors.add(s.seamId);
          const sw = Math.max(8, tabW * 2);
          const sl = Math.max(6, len - 3);
          const stripSub = polygon([
            [-sl / 2 - p.kerf / 2, -sw / 2 - p.kerf / 2],
            [sl / 2 + p.kerf / 2, -sw / 2 - p.kerf / 2],
            [sl / 2 + p.kerf / 2, sw / 2 + p.kerf / 2],
            [-sl / 2 - p.kerf / 2, sw / 2 + p.kerf / 2],
          ]);
          const stripMarks: SubPath[] = [{ closed: false, nodes: [{ x: -sl / 2, y: 0 }, { x: sl / 2, y: 0 }] }];
          if (p.labels) stripMarks.push(...singleStrokeLabel(`S${s.seamId}`, 0, -sw * 0.24, Math.min(3.2, p.labelSize * 0.7)));
          parts.push({
            key: `ST-${s.seamId}`,
            label: `Streifen S${s.seamId}`,
            subs: [stripSub],
            marks: stripMarks,
            pose: { o: [wm.max[0] + 20, wm.min[1] + s.seamId * (sw + 3), 0], u: [1, 0, 0], v: [0, -1, 0], n: [0, 0, 1] },
            areaMm2: sl * sw,
            thickness: th,
            order: 500 + s.seamId,
          });
        }

        // Engrave matching seam number inside edge on BOTH panels!
        if (p.labels && len > 7) {
          const lx = mx - nx * Math.min(4.2, len * 0.22);
          const ly = my - ny * Math.min(4.2, len * 0.22);
          marks.push(...singleStrokeLabel(`${s.seamId}`, lx, ly, Math.min(3.2, p.labelSize * 0.65)));
        }
      }
    }

    // Internal fold lines: score (marks) OR perforated laser cuts (subs)
    for (const [ax, ay, bx, by] of panel.folds) {
      if (p.foldLineStyle === 'perf') {
        const dx = bx - ax, dy = by - ay;
        const len = Math.hypot(dx, dy);
        const dash = 3.5, gap = 2.0;
        const step = dash + gap;
        for (let d = 1.0; d + 1.0 < len; d += step) {
          const dEnd = Math.min(len - 1.0, d + dash);
          extraCuts.push({
            closed: false,
            nodes: [
              { x: ax + (dx * d) / len, y: ay + (dy * d) / len },
              { x: ax + (dx * dEnd) / len, y: ay + (dy * dEnd) / len },
            ],
          });
        }
      } else {
        marks.push({ closed: false, nodes: [{ x: ax, y: ay }, { x: bx, y: by }] });
      }
    }

    const kerfed = p.kerf > 0 ? host.region({ op: 'offset', a: reg, delta: p.kerf / 2 }) : reg;
    const cleaned = host.region({ op: 'clean', a: kerfed, minArea: Math.max(0.2, p.minArea) });
    if (!cleaned.polys.length) continue;

    const b = polyBoundsFlat(cleaned.polys);
    const cx = (b.x0 + b.x1) / 2;
    const cy = (b.y0 + b.y1) / 2;

    const subs: SubPath[] = [];
    for (const poly of cleaned.polys) {
      const pts: [number, number][] = [];
      for (let i = 0; i < poly.length; i += 2) pts.push([poly[i] - cx, poly[i + 1] - cy]);
      subs.push(polygon(pts));
    }
    subs.push(...shiftSubs(extraCuts, -cx, -cy));

    const key = `P-${panel.id + 1}`;
    const code = p.puzzleMode ? puzzleCodeFor(serial) : prefix ? `${prefix} ${key}` : key;
    serial++;

    const shiftedMarks = shiftSubs(marks, -cx, -cy);
    if (p.labels) {
      const deep = host.region({ op: 'deepest', polys: cleaned.polys });
      if (deep) shiftedMarks.push(...singleStrokeLabel(code, deep.p[0] - cx, deep.p[1] - cy, Math.min(p.labelSize, Math.max(2.2, deep.r * 0.7))));
    }

    // 3D pose from panel's seed triangle!
    const root = panel.tris[0];
    const u3 = v3norm(v3sub(root.p3[1], root.p3[0]));
    const n3 = root.normal;
    const v3ax = v3norm(v3cross(n3, u3));
    const o3 = v3add(v3add(root.p3[0], u3, cx), v3ax, cy);

    parts.push({
      key,
      label: `Faltpanel ${key}`,
      subs,
      marks: shiftedMarks,
      pose: { o: o3, u: u3, v: v3ax, n: n3 },
      areaMm2: regionAreaMm2(cleaned.polys),
      thickness: th,
      order: panel.id,
      group: 'shell',
    });
  }

  return {
    parts,
    issues,
    coverage: 1,
    openChains: 0,
    floatingCount: 0,
    assemblySteps: [
      `1. Alle ${panels.length} Faltpanels (P-1 bis P-${panels.length}) schneiden; Falzlinien sind als ${p.foldLineStyle === 'perf' ? 'Perforation' : 'Ritz-Gravur'} angelegt.`,
      p.foldJoint === 'rib'
        ? '2. Einzelne Flächen über die nummerierten Winkelrippen (RB-1, RB-2 …) im jeweiligen Falzwinkel zusammenstecken.'
        : '2. Panels entlang der Falzlinien knicken und anhand gleicher Nahtnummern (1–1, 2–2 …) verbinden.',
    ],
    extraInfo: [
      ['info.panels', `${panels.length}`],
      ['info.facets', `${mesh.tris.length}`],
    ],
  };
}

/** Build a slotted angle rib connector for stiff sheet materials (wood / acrylic / metal) at the exact fold angle */
function buildAngleRib(
  seamId: number,
  dihedralDeg: number,
  ribW: number,
  th: number,
  slotW: number,
  kerf: number,
  labels: boolean,
  labelSize: number,
): BuiltPart {
  // Angle between the two arms = 180° - dihedralDeg (clamped to safe range 35°..178°)
  const interiorDeg = Math.max(35, Math.min(178, 180 - dihedralDeg));
  const halfAng = (interiorDeg * DEG) / 2;
  const armL = Math.max(10, ribW * 1.4);
  const armH = Math.max(6, ribW * 0.8);
  const slotD = armH * 0.55;

  // Build V-shaped rib centered around origin with two arms extending at ±halfAng from +Y
  const armPoly = (sign: number): number[] => {
    const a = sign * (Math.PI / 2 - halfAng);
    const ca = Math.cos(a), sa = Math.sin(a);
    const pt = (x: number, y: number): [number, number] => [x * ca - y * sa, x * sa + y * ca];
    const x0 = 0, x1 = sign * armL;
    return [
      ...pt(x0, -armH / 2),
      ...pt(x1, -armH / 2),
      ...pt(x1, armH / 2),
      ...pt(x0, armH / 2),
    ];
  };
  const leftArm = host.region({ op: 'loops', loops: [armPoly(-1)] });
  const rightArm = host.region({ op: 'loops', loops: [armPoly(1)] });
  let reg = host.region({ op: 'union', a: leftArm, b: rightArm });

  // Cut mating slots on both arms
  for (const sign of [-1, 1]) {
    const a = sign * (Math.PI / 2 - halfAng);
    const ca = Math.cos(a), sa = Math.sin(a);
    const pt = (x: number, y: number): [number, number] => [x * ca - y * sa, x * sa + y * ca];
    const sx = sign * armL * 0.55;
    const hw = slotW / 2;
    const slot = [
      ...pt(sx - hw, -armH / 2 - 2),
      ...pt(sx + hw, -armH / 2 - 2),
      ...pt(sx + hw, -armH / 2 + slotD),
      ...pt(sx - hw, -armH / 2 + slotD),
    ];
    reg = host.region({ op: 'difference', a: reg, b: host.region({ op: 'loops', loops: [slot] }) });
  }

  if (kerf > 0) reg = host.region({ op: 'offset', a: reg, delta: kerf / 2 });
  const cleaned = host.region({ op: 'clean', a: reg, minArea: 0.5 });
  const b = polyBoundsFlat(cleaned.polys);
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
  const subs = cleaned.polys.map((poly) => {
    const pts: [number, number][] = [];
    for (let i = 0; i < poly.length; i += 2) pts.push([poly[i] - cx, poly[i + 1] - cy]);
    return polygon(pts);
  });
  const marks = labels ? singleStrokeLabel(`${seamId} ${Math.round(interiorDeg)}°`, -cx, -cy, Math.min(3.2, labelSize * 0.65)) : [];
  return {
    key: `RB-${seamId}`,
    label: `Winkelrippe ${seamId} (${Math.round(interiorDeg)}°)`,
    subs,
    marks,
    pose: { o: [0, 0, 0], u: [1, 0, 0], v: [0, -1, 0], n: [0, 0, 1] },
    areaMm2: regionAreaMm2(cleaned.polys),
    thickness: th,
    order: 400 + seamId,
  };
}

/** Simplify mesh to target facet edge length via spatial grid vertex clustering (fast & deterministic in QuickJS) */
function simplifyToFacetSize(wm: WorldModel, facetSize: number): TriMesh {
  const nVerts = wm.pos.length / 3;
  const nTris = wm.tri.length / 3;

  // Estimate current mean edge length
  let edgeSum = 0;
  const sampleCount = Math.min(nTris, 300);
  const step = Math.max(1, Math.floor(nTris / sampleCount));
  let sampled = 0;
  for (let t = 0; t < nTris; t += step) {
    const a = wm.tri[t * 3] * 3, b = wm.tri[t * 3 + 1] * 3;
    edgeSum += Math.hypot(wm.pos[b] - wm.pos[a], wm.pos[b + 1] - wm.pos[a + 1], wm.pos[b + 2] - wm.pos[a + 2]);
    sampled++;
  }
  const avgEdge = edgeSum / Math.max(1, sampled);

  // If mesh is already coarse enough (<= 350 tris and avgEdge >= 0.7 * facetSize), use directly!
  if (nTris <= 350 && avgEdge >= facetSize * 0.7) {
    const verts: V3[] = [];
    for (let i = 0; i < nVerts; i++) verts.push([wm.pos[i * 3], wm.pos[i * 3 + 1], wm.pos[i * 3 + 2]]);
    const tris: [number, number, number][] = [];
    for (let t = 0; t < nTris; t++) tris.push([wm.tri[t * 3], wm.tri[t * 3 + 1], wm.tri[t * 3 + 2]]);
    return { verts, tris };
  }

  // Spatial clustering cell size chosen to produce ~facetSize edges and keep triangle count reasonable (<= 600)
  const cell = Math.max(facetSize * 0.85, Math.max(wm.dims[0], wm.dims[1], wm.dims[2]) / 18);
  const cellToId = new Map<string, number>();
  const accum: { x: number; y: number; z: number; c: number }[] = [];
  const vMap = new Int32Array(nVerts);

  for (let i = 0; i < nVerts; i++) {
    const x = wm.pos[i * 3], y = wm.pos[i * 3 + 1], z = wm.pos[i * 3 + 2];
    const key = `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
    let id = cellToId.get(key);
    if (id === undefined) {
      id = accum.length;
      cellToId.set(key, id);
      accum.push({ x, y, z, c: 1 });
    } else {
      accum[id].x += x;
      accum[id].y += y;
      accum[id].z += z;
      accum[id].c++;
    }
    vMap[i] = id;
  }

  const verts: V3[] = accum.map((a) => [a.x / a.c, a.y / a.c, a.z / a.c]);
  const tris: [number, number, number][] = [];
  const seenTri = new Set<string>();

  for (let t = 0; t < nTris; t++) {
    const a = vMap[wm.tri[t * 3]];
    const b = vMap[wm.tri[t * 3 + 1]];
    const c = vMap[wm.tri[t * 3 + 2]];
    if (a === b || b === c || c === a) continue;
    const sorted = [a, b, c].sort((x, y) => x - y).join(':');
    if (seenTri.has(sorted)) continue;
    seenTri.add(sorted);
    tris.push([a, b, c]);
    if (tris.length >= 600) break;
  }
  return { verts, tris };
}

/** Unfold vertex C3 across shared edge (A3, B3) onto the 2D side opposite to parentThird2 */
function unfoldThirdVertex(
  A3: V3,
  B3: V3,
  C3: V3,
  A2: [number, number],
  B2: [number, number],
  parentThird2: [number, number],
): [number, number] | null {
  const ab3 = v3sub(B3, A3);
  const L = v3len(ab3);
  if (L < 1e-6) return null;
  const ac3 = v3sub(C3, A3);
  const along = v3dot(ac3, ab3) / L;
  const perpSq = Math.max(0, v3dot(ac3, ac3) - along * along);
  const perp = Math.sqrt(perpSq);
  if (perp < 1e-5) return null;

  const dx = (B2[0] - A2[0]) / L;
  const dy = (B2[1] - A2[1]) / L;
  // Normal (-dy, dx): choose side opposite to parentThird2
  const sideParent = (parentThird2[0] - A2[0]) * -dy + (parentThird2[1] - A2[1]) * dx;
  const sign = sideParent >= 0 ? -1 : 1;
  return [A2[0] + dx * along + -dy * sign * perp, A2[1] + dy * along + dx * sign * perp];
}

/** Check if triangle `tri` strictly overlaps any already-placed triangle in 2D (ignoring shared edges/vertices) */
function overlapsAny(tri: [[number, number], [number, number], [number, number]], placed: Iterable<PlacedTri>): boolean {
  // Inset test triangle slightly toward its centroid so touching edges don't count as overlaps
  const cx = (tri[0][0] + tri[1][0] + tri[2][0]) / 3;
  const cy = (tri[0][1] + tri[1][1] + tri[2][1]) / 3;
  const shrunk = tri.map(([x, y]): [number, number] => [cx + (x - cx) * 0.96, cy + (y - cy) * 0.96]) as [
    [number, number],
    [number, number],
    [number, number],
  ];
  for (const o of placed) {
    if (trisOverlap2D(shrunk, o.p2)) return true;
  }
  return false;
}

function trisOverlap2D(
  a: [[number, number], [number, number], [number, number]],
  b: [[number, number], [number, number], [number, number]],
): boolean {
  // Separating Axis Theorem on 6 edge normals
  const testAxes = (p: [number, number][], q: [number, number][]): boolean => {
    for (let i = 0; i < 3; i++) {
      const p0 = p[i], p1 = p[(i + 1) % 3];
      const nx = -(p1[1] - p0[1]), ny = p1[0] - p0[0];
      let minA = Infinity, maxA = -Infinity;
      let minB = Infinity, maxB = -Infinity;
      for (const v of p) {
        const d = v[0] * nx + v[1] * ny;
        if (d < minA) minA = d;
        if (d > maxA) maxA = d;
      }
      for (const v of q) {
        const d = v[0] * nx + v[1] * ny;
        if (d < minB) minB = d;
        if (d > maxB) maxB = d;
      }
      if (maxA <= minB || maxB <= minA) return true; // Separated
    }
    return false;
  };
  return !testAxes(a, b) && !testAxes(b, a);
}
