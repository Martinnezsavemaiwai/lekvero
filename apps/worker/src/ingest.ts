import {
  UnstorableResultError,
  dbFor,
  finishImportRun,
  loadApprovalState,
  recordImport,
  startImportRun,
} from '@lekvero/db';
import type { ImportRunTrigger } from '@lekvero/db';
import {
  GloClientError,
  GloHttpError,
  GloRateLimitedError,
  GloSchemaError,
} from '@lekvero/glo-client';
import type { DrawOutcome, GloClient, RawExchange } from '@lekvero/glo-client';
import { validateImport } from '@lekvero/validation';
import type pg from 'pg';
import { collectCheckerEvidence } from './evidence';
import type { EvidenceOutcome } from './evidence';
import { describeError } from './logger';
import type { Logger } from './logger';
import { SOURCE_CODE, storeExchange } from './raw-store';

export interface IngestDeps {
  readonly pool: pg.Pool;
  readonly client: GloClient;
  readonly actor: string;
  readonly log: Logger;
}

export type IngestTarget = { kind: 'latest' } | { kind: 'date'; date: string };

type OkResult = Extract<IngestResult, { status: 'ok' }>;

export type IngestResult =
  | {
      readonly status: 'ok';
      readonly importRunId: number;
      readonly drawDate: string;
      readonly rawPayloadId: number;
      readonly resultSetId: number;
      readonly version: number;
      readonly outcome: 'created' | 'unchanged';
      readonly resultStatus: string;
      readonly evidence: EvidenceOutcome | { readonly status: 'not_attempted' };
      /** True while an operator still has to approve; M5 never publishes by itself. */
      readonly awaitingOperator: boolean;
    }
  | {
      readonly status: 'not_published';
      readonly importRunId: number;
      readonly rawPayloadId: number;
    }
  | {
      readonly status: 'failed';
      readonly importRunId: number;
      readonly phase: 'fetch' | 'import' | 'evidence';
      /** GloClient error kind, or `unstorable`. */
      readonly kind: string;
      /** True when a response body was received (stored when `rawPayloadId` is set). */
      readonly bodyReceived: boolean;
      readonly rawPayloadId: number | null;
      readonly error: string;
    };

function rawOf(err: unknown): RawExchange | null {
  if (err instanceof GloSchemaError) return err.raw;
  if (err instanceof GloHttpError || err instanceof GloRateLimitedError) return err.raw;
  return null;
}

/**
 * One ingestion pass for a draw:
 *
 *   fetch (no DB tx) → raw store (own tx) → validation (layers 1-3) + versioned
 *   import (short tx, draw row lock) → checker evidence (HTTP outside any tx,
 *   short recording tx) → STOP: the result waits for an operator.
 *
 * Idempotent and resumable: every step tolerates being re-run, so a crash
 * between any two steps is repaired by simply ingesting again.
 */
export async function ingest(
  deps: IngestDeps,
  target: IngestTarget,
  trigger: ImportRunTrigger = 'manual',
): Promise<IngestResult> {
  const { pool, client, actor, log } = deps;
  const importRunId = await startImportRun(pool, actor, SOURCE_CODE, trigger);
  const rlog = log.child({ importRunId, target: target.kind === 'date' ? target.date : 'latest' });
  const fail = async (
    phase: 'fetch' | 'import' | 'evidence',
    kind: string,
    error: string,
    rawPayloadId: number | null,
    bodyReceived: boolean,
    extra: Record<string, unknown> = {},
  ): Promise<IngestResult> => {
    await finishImportRun(
      pool,
      actor,
      importRunId,
      'FAILED',
      { phase, kind, bodyReceived, rawPayloadId, ...extra },
      `${kind}: ${error}`.slice(0, 500),
    );
    rlog.warn({ phase, kind, bodyReceived, rawPayloadId }, 'ingest failed');
    return { status: 'failed', importRunId, phase, kind, bodyReceived, rawPayloadId, error };
  };

  try {
    // 1. fetch: no transaction, no lock is held across the HTTP call
    let fetched:
      | Awaited<ReturnType<GloClient['getLatest']>>
      | Awaited<ReturnType<GloClient['getResultByDate']>>;
    try {
      fetched =
        target.kind === 'latest'
          ? await client.getLatest()
          : await client.getResultByDate(target.date);
    } catch (err) {
      if (!(err instanceof GloClientError)) throw err;
      const raw = rawOf(err);
      const stored = raw
        ? await storeExchange(pool, actor, raw, {
            importRunId,
            provenance: `glo-client failed response (${err.kind})`,
          })
        : null;
      return await fail(
        'fetch',
        err.kind,
        describeError(err).message,
        stored?.id ?? null,
        raw !== null,
        {
          httpStatus: raw?.httpStatus ?? null,
        },
      );
    }

    // 2. raw first
    const stored = await storeExchange(pool, actor, fetched.raw, {
      importRunId,
      provenance: `glo-client ${fetched.raw.endpoint} (attempts=${fetched.raw.attempts})`,
    });
    if (fetched.kind === 'not_published') {
      await finishImportRun(pool, actor, importRunId, 'SKIPPED', {
        reason: 'glo_has_no_data_for_date',
        rawPayloadId: stored.id,
      });
      rlog.info(
        { rawPayloadId: stored.id },
        'GLO has no data for this date (not proof of no draw)',
      );
      return { status: 'not_published', importRunId, rawPayloadId: stored.id };
    }
    const out: DrawOutcome = fetched;

    // 3. validation layers 1-3 + versioned import (layer 5, temporal, runs inside recordImport)
    const validation = validateImport({ draw: out.draw, unknownKeys: out.unknownKeys });
    let imported;
    try {
      imported = await recordImport(pool, actor, {
        rawPayloadId: stored.id,
        importRunId,
        result: out.draw,
        validation,
      });
    } catch (err) {
      if (err instanceof UnstorableResultError) {
        return await fail('import', 'unstorable', describeError(err).message, stored.id, true, {
          issues: validation.issues.map((i) => i.code),
        });
      }
      throw err;
    }

    // 4. supporting evidence (outside any transaction)
    let evidence: OkResult['evidence'];
    try {
      evidence = await collectCheckerEvidence(
        { pool, client, actor, log: rlog },
        { resultSetId: imported.resultSetId, draw: out.draw, importRunId },
      );
    } catch (err) {
      if (!(err instanceof GloClientError)) throw err;
      return await fail('evidence', err.kind, describeError(err).message, stored.id, true, {
        resultSetId: imported.resultSetId,
        note: 'result imported; re-run ingest to retry evidence',
      });
    }

    const finalState = await loadApprovalState(dbFor(pool), imported.resultSetId);
    const awaitingOperator =
      finalState.status === 'VALIDATED' || finalState.status === 'QUARANTINED';

    await finishImportRun(pool, actor, importRunId, 'SUCCEEDED', {
      drawDate: out.draw.drawDate,
      outcome: imported.outcome,
      resultSetId: imported.resultSetId,
      version: imported.version,
      rawPayloadId: stored.id,
      evidence: evidence.status,
      resultStatus: finalState.status,
      unknownKeys: out.unknownKeys.length,
    });
    rlog.info(
      {
        resultSetId: imported.resultSetId,
        version: imported.version,
        outcome: imported.outcome,
        evidence: evidence.status,
      },
      'ingest ok; awaiting operator',
    );
    return {
      status: 'ok',
      importRunId,
      drawDate: out.draw.drawDate,
      rawPayloadId: stored.id,
      resultSetId: imported.resultSetId,
      version: imported.version,
      outcome: imported.outcome,
      resultStatus: finalState.status,
      evidence,
      awaitingOperator,
    };
  } catch (err) {
    // Unexpected (database down, programming error): close the run best-effort, then surface it.
    await finishImportRun(
      pool,
      actor,
      importRunId,
      'FAILED',
      { phase: 'unexpected' },
      describeError(err).message,
    ).catch(() => undefined);
    throw err;
  }
}
