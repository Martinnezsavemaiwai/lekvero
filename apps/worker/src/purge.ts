import { claimPurgeEvents, markPurgeFailed, markPurged } from '@lekvero/db';
import type { ClaimedPurge } from '@lekvero/db';
import type pg from 'pg';
import { describeError } from './logger';
import type { Logger } from './logger';

/**
 * Cache invalidation hook. Implementations MUST be idempotent: delivery is
 * at-least-once (a dispatcher can crash after purging but before recording it).
 * M5 ships only a no-op; a real CDN purger belongs to the deployment milestone.
 */
export interface CachePurger {
  purge(event: ClaimedPurge): Promise<void>;
}

export const noopPurger: CachePurger = {
  async purge() {
    /* no cache exists locally */
  },
};

export interface PurgeDeps {
  readonly pool: pg.Pool;
  readonly actor: string;
  readonly log: Logger;
  readonly purger: CachePurger;
}

const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 3_600_000;
export const retryDelayMs = (attempts: number): number =>
  Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1));

/**
 * Drain due events from the committed outbox. Runs strictly AFTER the
 * publication transaction committed (the rows only exist once it has), and a
 * failed purge never loses the event: it stays PENDING and is retried with
 * exponential backoff.
 */
export async function dispatchPurges(
  deps: PurgeDeps,
  opts: { limit?: number } = {},
): Promise<{ claimed: number; purged: number; failed: number }> {
  const events = await claimPurgeEvents(deps.pool, deps.actor, { limit: opts.limit ?? 10 });
  let purged = 0;
  let failed = 0;
  for (const ev of events) {
    try {
      await deps.purger.purge(ev);
      await markPurged(deps.pool, deps.actor, ev.id);
      purged++;
      deps.log.info({ eventId: ev.id, drawDate: ev.drawDate, kind: ev.kind }, 'purged');
    } catch (err) {
      failed++;
      const info = describeError(err);
      await markPurgeFailed(deps.pool, deps.actor, ev.id, info.message, retryDelayMs(ev.attempts));
      deps.log.warn(
        { eventId: ev.id, attempts: ev.attempts, err: info },
        'purge failed; will retry',
      );
    }
  }
  return { claimed: events.length, purged, failed };
}
