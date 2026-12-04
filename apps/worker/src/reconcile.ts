import { listPublishedDraws } from '@lekvero/db';
import { ingest } from './ingest';
import type { IngestDeps } from './ingest';

/** System design §2: the daily reconciliation re-fetches the last 6 draws. */
export const DEFAULT_RECONCILE_LIMIT = 6;
export const MAX_RECONCILE_LIMIT = 60;

export type ReconcileEntry =
  | {
      readonly drawDate: string;
      readonly status: 'unchanged';
      readonly importRunId: number;
      readonly currentResultSetId: number;
    }
  | {
      readonly drawDate: string;
      /** Upstream differs from the published result; an operator must decide. */
      readonly status: 'candidate';
      readonly importRunId: number;
      readonly currentResultSetId: number;
      readonly resultSetId: number;
      readonly version: number;
      readonly resultStatus: string;
      /** False when this run found a candidate that an earlier run already recorded. */
      readonly newVersion: boolean;
    }
  | {
      readonly drawDate: string;
      /** GLO returned no data for a draw we have published (not proof the draw is gone). */
      readonly status: 'missing_upstream';
      readonly importRunId: number;
      readonly currentResultSetId: number;
    }
  | {
      readonly drawDate: string;
      readonly status: 'failed';
      readonly importRunId: number;
      readonly currentResultSetId: number;
      readonly kind: string;
      readonly error: string;
    };

export interface ReconcileReport {
  readonly checked: number;
  readonly draws: readonly ReconcileEntry[];
}

/**
 * Re-fetch the most recently published draws through the normal ingestion
 * pipeline (trigger `reconcile`) and report what changed upstream. It never
 * publishes: a change becomes a new QUARANTINED version that waits for
 * `correct`. Draws are processed one at a time and a failure of one draw does
 * not stop the others.
 */
export async function reconcile(
  deps: IngestDeps,
  opts: { limit?: number } = {},
): Promise<ReconcileReport> {
  const draws = await listPublishedDraws(deps.pool, opts.limit ?? DEFAULT_RECONCILE_LIMIT);
  const entries: ReconcileEntry[] = [];
  for (const { drawDate, currentResultSetId } of draws) {
    const r = await ingest(deps, { kind: 'date', date: drawDate }, 'reconcile');
    const base = { drawDate, importRunId: r.importRunId, currentResultSetId };
    if (r.status === 'failed') {
      entries.push({ ...base, status: 'failed', kind: r.kind, error: r.error });
    } else if (r.status === 'not_published') {
      entries.push({ ...base, status: 'missing_upstream' });
    } else if (r.outcome === 'unchanged' && r.resultSetId === currentResultSetId) {
      entries.push({ ...base, status: 'unchanged' });
    } else {
      entries.push({
        ...base,
        status: 'candidate',
        resultSetId: r.resultSetId,
        version: r.version,
        resultStatus: r.resultStatus,
        newVersion: r.outcome === 'created',
      });
    }
  }
  deps.log.info(
    {
      checked: entries.length,
      candidates: entries.filter((e) => e.status === 'candidate').length,
      failed: entries.filter((e) => e.status === 'failed').length,
    },
    'reconcile finished',
  );
  return { checked: entries.length, draws: entries };
}
