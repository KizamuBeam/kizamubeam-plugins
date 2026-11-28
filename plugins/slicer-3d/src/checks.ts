import { host, type Issue, type Text } from '../../../sdk/ts';
import type { BuiltPart, SlicerParams, TechniqueResult, WorldModel } from './types';
import { detectTilt, subsBounds } from './geom';

export interface CheckSummary {
  issues: Issue[];
  weightGrams: number;
  totalAreaCm2: number;
  tiltAngleDeg: number | null;
}

/**
 * Run laser-focused physical & geometric checks across all generated parts:
 *  - Material library sync (when fromMaterial is on)
 *  - Boxy mesh tilt detection ("square it up")
 *  - Work area fit check (with optional rotation)
 *  - KizamuBeam's native host.check() for double cuts, thin webs, lost holes
 *  - Weight calculation (area × thickness × density)
 */
export function runPhysicalChecks(
  wm: WorldModel,
  p: SlicerParams,
  res: TechniqueResult,
  runHostCheck = true,
): CheckSummary {
  const issues: Issue[] = [...res.issues];

  // 1. Material calibration sync
  if (p.fromMaterial) {
    const mat = host.context('material');
    if (!mat || mat.thickness === null) {
      issues.push({ key: 'fromMaterial', level: 'warn', code: 'material-none' });
    } else if (Math.abs(mat.thickness - p.thickness) > 0.05) {
      issues.push({ key: 'thickness', level: 'warn', code: 'material-changed', values: { thickness: mat.thickness } });
    }
  }

  // 2. Open mesh chains warning
  if (res.openChains > 0) {
    issues.push({ level: 'warn', code: 'mesh-open', values: { n: res.openChains } });
  }

  // 3. Detect slightly tilted boxy meshes (e.g. CAD export off by 2–15°)
  const tilt = detectTilt(wm);
  if (tilt && p.rotX === 0 && p.rotY === 0 && p.rotZ === 0) {
    issues.push({ key: 'rotX', level: 'warn', code: 'mesh-tilted', values: { deg: tilt.angleDeg } });
  }

  // 4. Low coverage warning
  if (res.parts.length > 0 && res.coverage < 0.75) {
    issues.push({ level: 'warn', code: 'low-coverage', values: { pct: Math.round(res.coverage * 100) } });
  }

  // 5. Work area size check & weight accumulation
  const wa = host.context('workArea');
  let totalAreaMm2 = 0;
  let totalVolMm3 = 0;
  let oversized = 0;

  for (const bp of res.parts) {
    totalAreaMm2 += bp.areaMm2;
    totalVolMm3 += bp.areaMm2 * bp.thickness;
    if (wa) {
      const b = subsBounds(bp.subs);
      const w = b.x1 - b.x0;
      const h = b.y1 - b.y0;
      const fitsDirect = w <= wa.width && h <= wa.height;
      const fitsRotated = h <= wa.width && w <= wa.height;
      if (!fitsDirect && !fitsRotated) oversized++;
    }
  }
  if (oversized > 0 && wa) {
    issues.push({
      key: 'size',
      level: 'warn',
      code: 'part-too-big',
      values: { n: oversized, aw: Math.round(wa.width), ah: Math.round(wa.height) },
    });
  }

  // 6. Native KizamuBeam geometric laser check on sample of cut parts (kept bounded for speed)
  if (runHostCheck && res.parts.length > 0 && res.parts.length <= 120) {
    try {
      const checkParts = res.parts.slice(0, 60).map((bp) => ({ key: bp.key, subs: bp.subs }));
      const findings = host.check({
        parts: checkParts,
        placed: false,
        minWeb: Math.max(0.4, Math.min(p.minFinger, 1.2)),
        kerf: p.kerf,
        ...(wa ? { workArea: wa } : {}),
      });
      // Deduplicate by code so dialog stays clean and readable
      const seen = new Set<string>();
      for (const f of findings) {
        if (f.code === 'check-open' && p.technique === 'folded' && p.foldLineStyle === 'perf') continue;
        if (f.code === 'check-too-big') continue; // already reported above with clear count
        if (seen.has(f.code)) continue;
        seen.add(f.code);
        issues.push({
          level: f.level === 'error' ? 'warn' : 'warn',
          code: f.code,
          values: f.values,
        });
      }
    } catch {
      // Ignore if host.check rejects a huge part set
    }
  }

  // Weight in grams: volume (cm³ = mm³ / 1000) * density (g/cm³)
  const weightGrams = (totalVolMm3 / 1000) * Math.max(0.05, p.density);

  return {
    issues,
    weightGrams,
    totalAreaCm2: totalAreaMm2 / 100,
    tiltAngleDeg: tilt ? tilt.angleDeg : null,
  };
}

export function formatWeight(grams: number): string {
  if (grams >= 1000) return `${(grams / 1000).toFixed(2)} kg`;
  return `${Math.round(grams)} g`;
}

export function buildInfoRows(
  wm: WorldModel,
  p: SlicerParams,
  res: TechniqueResult,
  summary: CheckSummary,
): [Text, Text][] {
  const rows: [Text, Text][] = [
    [
      'info.size',
      `${Math.round(wm.dims[0])} × ${Math.round(wm.dims[1])} × ${Math.round(wm.dims[2])} mm`,
    ],
    ['info.parts', `${res.parts.length}`],
    ['info.coverage', `${Math.round(res.coverage * 100)} %`],
    ['info.weight', formatWeight(summary.weightGrams)],
    ['info.area', `${summary.totalAreaCm2.toFixed(1)} cm²`],
  ];
  if (res.extraInfo) rows.push(...res.extraInfo);
  return rows;
}
