import { loadDateStates, recordCalendarProbe } from '@lekvero/db';
import { candidatesFor, slotsBetween } from './calendar';
import type { Direction, Slot } from './calendar';
import { ingest } from './ingest';
import type { IngestDeps } from './ingest';

export interface BackfillOptions {
  /** First month (YYYY-MM), inclusive. */
  readonly from: string;
  /** Last month (YYYY-MM), inclusive. */
  readonly to: string;
  /** `desc` (default) walks back in time, so `stopAfterEmpty` finds the earliest coverage. */
  readonly direction?: Direction;
  /** Most source requests this run may make for probes (checker calls are not counted). */
  readonly maxRequests?: number;
  /** Stop after this many consecutive slots without a draw (0 = never). */
  readonly stopAfterEmpty?: number;
  /** Plan only: no request and no write. */
  readonly dryRun?: boolean;
}

export interface BackfillDeps extends IngestDeps {
  /** Today in ICT (YYYY-MM-DD). Later dates are never probed. */
  readonly today: string;
}

export const DEFAULT_MAX_REQUESTS = 50;
export const DEFAULT_STOP_AFTER_EMPTY = 6;

export type SlotResult =
  | { readonly slot: Slot; readonly status: 'known'; readonly drawDate: string }
  | {
      readonly slot: Slot;
      readonly status: 'found';
      readonly drawDate: string;
      readonly resultSetId: number;
      readonly resultStatus: string;
      readonly awaitingOperator: boolean;
    }
  /** Every candidate date answered "no data". Not proof that no draw happened. */
  | { readonly slot: Slot; readonly status: 'empty' }
  /** Some candidates are still in the future. */
  | { readonly slot: Slot; readonly status: 'not_yet' }
  | {
      readonly slot: Slot;
      readonly status: 'failed';
      readonly date: string;
      readonly kind: string;
      readonly error: string;
    }
  /** Dry run: the dates a real run would still ask about, in order. */
  | { readonly slot: Slot; readonly status: 'planned'; readonly pendingDates: readonly string[] };

export type StopReason = 'completed' | 'budget' | 'coverage_ended' | 'failed';

export interface BackfillReport {
  readonly dryRun: boolean;
  readonly from: string;
  readonly to: string;
  readonly direction: Direction;
  readonly requests: number;
  readonly stoppedBecause: StopReason;
  readonly slots: readonly SlotResult[];
}

/**
 * Discover and import historical draws, slot by slot.
 *
 * - Every probe goes through the normal `ingest` pipeline (trigger `backfill`):
 *   raw bytes first, validation, versioned import, checker evidence. Nothing is
 *   published: found draws wait for an operator like any other import.
 * - Each answered date is written to `calendar_probe`, so a killed run resumes
 *   without asking again: dates with a stored result or a NO_DATA answer are skipped.
 * - Within a slot the first date with a draw ends the slot (early exit).
 * - The run stops at the request budget, at the first failure (re-run to
 *   resume), or after `stopAfterEmpty` consecutive empty slots.
 * - Rate limiting is the client's: one request at a time, at its minimum interval.
 */
export async function backfill(deps: BackfillDeps, opts: BackfillOptions): Promise<BackfillReport> {
  const direction = opts.direction ?? 'desc';
  const maxRequests = opts.maxRequests ?? DEFAULT_MAX_REQUESTS;
  const stopAfterEmpty = opts.stopAfterEmpty ?? DEFAULT_STOP_AFTER_EMPTY;
  const dryRun = opts.dryRun ?? false;
  const slots = slotsBetween(opts.from, opts.to, direction);

  const results: SlotResult[] = [];
  let requests = 0;
  let emptyRun = 0;
  let stoppedBecause: StopReason = 'completed';

  const finish = (): BackfillReport => {
    const report: BackfillReport = {
      dryRun,
      from: opts.from,
      to: opts.to,
      direction,
      requests,
      stoppedBecause,
      slots: results,
    };
    deps.log.info(
      {
        dryRun,
        requests,
        stoppedBecause,
        found: results.filter((r) => r.status === 'found').length,
        empty: results.filter((r) => r.status === 'empty').length,
      },
      'backfill finished',
    );
    return report;
  };

  slotLoop: for (const slot of slots) {
    const candidates = candidatesFor(slot);
    const states = await loadDateStates(deps.pool, candidates);
    const known = candidates.find((d) => states.get(d)?.hasResult);
    if (known) {
      results.push({ slot, status: 'known', drawDate: known });
      emptyRun = 0;
      continue;
    }
    const pending = candidates.filter((d) => states.get(d)?.probe !== 'NO_DATA');
    const askable = pending.filter((d) => d <= deps.today);
    const hasFuture = pending.length > askable.length;

    if (dryRun) {
      if (pending.length > 0) results.push({ slot, status: 'planned', pendingDates: askable });
      else results.push({ slot, status: 'empty' });
      continue;
    }

    for (const date of askable) {
      if (requests >= maxRequests) {
        stoppedBecause = 'budget';
        break slotLoop;
      }
      requests++;
      const r = await ingest(deps, { kind: 'date', date }, 'backfill');
      if (r.status === 'not_published') {
        await recordCalendarProbe(deps.pool, deps.actor, {
          probeDate: date,
          slot,
          outcome: 'NO_DATA',
          importRunId: r.importRunId,
          rawPayloadId: r.rawPayloadId,
        });
        continue;
      }
      if (r.status === 'failed') {
        await recordCalendarProbe(deps.pool, deps.actor, {
          probeDate: date,
          slot,
          outcome: 'FAILED',
          importRunId: r.importRunId,
          rawPayloadId: r.rawPayloadId,
          detail: `${r.phase}/${r.kind}: ${r.error}`,
        });
        results.push({ slot, status: 'failed', date, kind: r.kind, error: r.error });
        stoppedBecause = 'failed';
        break slotLoop;
      }
      // A draw answers for this date: the result is stored, so the probe is FOUND.
      await recordCalendarProbe(deps.pool, deps.actor, {
        probeDate: date,
        slot,
        outcome: 'FOUND',
        importRunId: r.importRunId,
        rawPayloadId: r.rawPayloadId,
      });
      results.push({
        slot,
        status: 'found',
        drawDate: r.drawDate,
        resultSetId: r.resultSetId,
        resultStatus: r.resultStatus,
        awaitingOperator: r.awaitingOperator,
      });
      emptyRun = 0;
      continue slotLoop;
    }

    if (hasFuture) {
      results.push({ slot, status: 'not_yet' });
      continue;
    }
    results.push({ slot, status: 'empty' });
    emptyRun++;
    if (stopAfterEmpty > 0 && emptyRun >= stopAfterEmpty) {
      stoppedBecause = 'coverage_ended';
      break;
    }
  }
  return finish();
}
