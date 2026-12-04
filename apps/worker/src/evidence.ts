import { CROSSCHECK_CODE, dbFor, loadApprovalState, recordCheckerEvidenceOnce } from '@lekvero/db';
import type { RecordedEvidence } from '@lekvero/db';
import { GloSchemaError } from '@lekvero/glo-client';
import type { GloClient } from '@lekvero/glo-client';
import { CHECKER_OBSERVABLE_CATEGORIES, crosscheckWithGloChecker } from '@lekvero/shared';
import type { DrawResult } from '@lekvero/shared';
import type pg from 'pg';
import type { Logger } from './logger';
import { storeExchange } from './raw-store';
import { buildEvidenceSample } from './sampling';

export interface EvidenceDeps {
  readonly pool: pg.Pool;
  readonly client: GloClient;
  readonly actor: string;
  readonly log: Logger;
}

export type EvidenceOutcome =
  | {
      readonly status: 'recorded';
      readonly outcome: 'PASS' | 'FAIL';
      readonly quarantined: boolean;
    }
  | { readonly status: 'already_recorded' | 'terminal' | 'validation_failed' };

export const EVIDENCE_NOTE =
  'Supporting evidence only: a deterministic sample of numbers compared with GLO’s own checker. It is not independent proof of the complete draw; an operator must still approve.';

/**
 * Ask GLO's checker about a deterministic sample and record the comparison.
 *
 * No database transaction or lock is open during the HTTP call: state is read
 * first (to skip needless calls), the call is made, then the outcome is
 * recorded in one short transaction that itself de-duplicates, so two workers
 * racing here record one result. Re-running after a crash at any point is safe.
 */
export async function collectCheckerEvidence(
  deps: EvidenceDeps,
  input: { resultSetId: number; draw: DrawResult; importRunId: number },
): Promise<EvidenceOutcome> {
  const { pool, client, actor, log } = deps;
  const state = await loadApprovalState(dbFor(pool), input.resultSetId);
  if (state.status === 'VERIFIED' || state.status === 'REJECTED') return { status: 'terminal' };
  if (state.checks.some((c) => c.checkKind === 'VALIDATION' && c.outcome === 'FAIL')) {
    return { status: 'validation_failed' };
  }
  if (
    state.checks.some((c) => c.checkKind === 'OFFICIAL_EVIDENCE' && c.checkCode === CROSSCHECK_CODE)
  ) {
    return { status: 'already_recorded' };
  }

  const sample = buildEvidenceSample(input.draw);
  if (sample.numbers.length === 0) throw new Error('no usable evidence sample for this draw');

  let exchange;
  try {
    exchange = await client.checkNumbers(input.draw.drawDate, sample.numbers);
  } catch (err) {
    // A checker answer that arrived but is unusable still deserves its bytes.
    if (err instanceof GloSchemaError) {
      await storeExchange(pool, actor, err.raw, {
        importRunId: input.importRunId,
        provenance: 'glo-client checker response (unusable: schema)',
      });
    }
    throw err;
  }
  const stored = await storeExchange(pool, actor, exchange.raw, {
    importRunId: input.importRunId,
    provenance: 'glo-client checker response',
  });

  const cross = crosscheckWithGloChecker(input.draw, [exchange.envelope]);
  const result: RecordedEvidence = await recordCheckerEvidenceOnce(pool, actor, input.resultSetId, {
    code: CROSSCHECK_CODE,
    outcome: cross.agrees ? 'PASS' : 'FAIL',
    evidenceRef: `raw_payload:${stored.id} sha256:${stored.sha256Hex}`,
    performedBy: 'system:worker',
    details: {
      scope: 'sampled_checker_crosscheck',
      note: EVIDENCE_NOTE,
      drawDate: input.draw.drawDate,
      coverage: sample.coverage,
      sampled: sample.numbers,
      expected: sample.expected,
      skippedUnobservable: sample.skippedUnobservable,
      unobservableCategories: input.draw.prizes
        .map((p) => p.category)
        .filter((c) => !CHECKER_OBSERVABLE_CATEGORIES.has(c)),
      mismatches: cross.mismatches,
      checkerRawPayloadId: stored.id,
    },
  });
  log.info(
    {
      resultSetId: input.resultSetId,
      outcome: cross.agrees ? 'PASS' : 'FAIL',
      recorded: result.recorded,
      quarantined: result.quarantined,
      coverage: sample.coverage,
    },
    'checker evidence',
  );
  if (!result.recorded)
    return { status: result.reason === 'terminal' ? 'terminal' : 'already_recorded' };
  return {
    status: 'recorded',
    outcome: cross.agrees ? 'PASS' : 'FAIL',
    quarantined: result.quarantined,
  };
}
