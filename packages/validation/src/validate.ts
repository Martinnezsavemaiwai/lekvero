import { validateDrawResult } from '@lekvero/shared';
import type { DrawResult, ValidationIssue } from '@lekvero/shared';
import type { ValidationLayer } from './layers';

export type LayeredIssueCode = ValidationIssue['code'] | 'envelope_unknown_keys';

export interface LayeredIssue {
  readonly layer: ValidationLayer;
  readonly severity: ValidationIssue['severity'];
  readonly code: LayeredIssueCode;
  readonly category?: ValidationIssue['category'];
  readonly message: string;
}

export interface LayerSummary {
  readonly errors: number;
  readonly warnings: number;
}

export interface LayeredReport {
  /** True when no layer reported an error. Warnings never block. */
  readonly ok: boolean;
  /** Ordered by layer, then as found. */
  readonly issues: readonly LayeredIssue[];
  /** Layers 1–3, always present, so "passed" and "not run" are never confused. */
  readonly layers: Readonly<Record<1 | 2 | 3, LayerSummary>>;
}

export interface ImportInput {
  readonly draw: DrawResult;
  /** Draw-level keys the source sent that the strict schema does not know. */
  readonly unknownKeys?: readonly string[];
}

/** Layer of every rule `validateDrawResult` can report. Exhaustive: a new code fails typecheck. */
const LAYER_OF: Record<ValidationIssue['code'], 2 | 3> = {
  missing_category: 2,
  unexpected_category: 2,
  duplicate_category: 2,
  wrong_count: 2,
  wrong_digit_length: 2,
  duplicate_number: 3,
  near1_not_adjacent: 3,
  near1_boundary_unverified: 3,
};

/**
 * Run validation layers 1–3 over one parsed import. Pure and deterministic.
 *
 * - Layer 1 (envelope): the client already refused bad status, schema and
 *   date; here unknown draw keys are surfaced as a warning so they are
 *   recorded, not just logged.
 * - Layer 2 (structural): category set, counts per prize-structure era, digit lengths.
 * - Layer 3 (semantic): duplicates within a category, near1 adjacency.
 *
 * Not yet covered (need the M6 draw calendar and era amount table): "date is on
 * the draw calendar" and "prize amounts match the era".
 */
export function validateImport(input: ImportInput): LayeredReport {
  const issues: LayeredIssue[] = [];
  const unknown = [...new Set(input.unknownKeys ?? [])].sort();
  if (unknown.length > 0) {
    issues.push({
      layer: 1,
      severity: 'warning',
      code: 'envelope_unknown_keys',
      message: `Source sent unknown draw keys: ${unknown.join(', ')}.`,
    });
  }
  for (const i of validateDrawResult(input.draw).issues) {
    issues.push({ layer: LAYER_OF[i.code], ...i });
  }
  issues.sort((a, b) => a.layer - b.layer);

  const summary = (layer: 1 | 2 | 3): LayerSummary => ({
    errors: issues.filter((i) => i.layer === layer && i.severity === 'error').length,
    warnings: issues.filter((i) => i.layer === layer && i.severity === 'warning').length,
  });
  return {
    ok: !issues.some((i) => i.severity === 'error'),
    issues,
    layers: { 1: summary(1), 2: summary(2), 3: summary(3) },
  };
}
