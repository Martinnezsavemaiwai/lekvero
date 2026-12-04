/**
 * Dispatcher side of the publication outbox. Every step is its own short
 * transaction; the purge itself (network) happens between them, never inside a
 * transaction or under a row lock. Delivery is at-least-once: a crashed
 * dispatcher's lease simply expires and the event is claimed again, so
 * purges MUST be idempotent (purging a cache key twice is harmless).
 */
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { withTransaction } from './tx';

export interface ClaimedPurge {
  readonly id: number;
  readonly drawId: number;
  readonly drawDate: string;
  readonly kind: 'PUBLISH' | 'CORRECTION';
  readonly fromResultSetId: number | null;
  readonly toResultSetId: number;
  readonly attempts: number;
}

/** Claim up to `limit` due events for `leaseMs`. Concurrent dispatchers never get the same event. */
export async function claimPurgeEvents(
  pool: pg.Pool,
  actor: string,
  opts: { limit?: number; leaseMs?: number } = {},
): Promise<ClaimedPurge[]> {
  const limit = opts.limit ?? 10;
  const leaseMs = opts.leaseMs ?? 60_000;
  return withTransaction(pool, { actor }, async ({ client }) => {
    const { rows } = await client.query<{
      id: string;
      draw_id: number;
      draw_date: string;
      kind: 'PUBLISH' | 'CORRECTION';
      from_result_set_id: string | null;
      to_result_set_id: string;
      purge_attempts: number;
    }>(
      `WITH due AS (
         SELECT id FROM publication_event
          WHERE purge_status = 'PENDING' AND purge_next_attempt_at <= now()
            AND (purge_lease_until IS NULL OR purge_lease_until < now())
          ORDER BY id LIMIT $1
          FOR UPDATE SKIP LOCKED)
       UPDATE publication_event e
          SET purge_attempts = e.purge_attempts + 1,
              purge_lease_until = now() + ($2 || ' milliseconds')::interval
         FROM due
        WHERE e.id = due.id
       RETURNING e.id, e.draw_id, (SELECT draw_date::text FROM draw WHERE id = e.draw_id) AS draw_date,
                 e.kind, e.from_result_set_id, e.to_result_set_id, e.purge_attempts`,
      [limit, String(leaseMs)],
    );
    return rows
      .map((r) => ({
        id: Number(r.id),
        drawId: r.draw_id,
        drawDate: r.draw_date,
        kind: r.kind,
        fromResultSetId: r.from_result_set_id === null ? null : Number(r.from_result_set_id),
        toResultSetId: Number(r.to_result_set_id),
        attempts: r.purge_attempts,
      }))
      .sort((a, b) => a.id - b.id);
  });
}

export async function markPurged(pool: pg.Pool, actor: string, id: number): Promise<void> {
  await withTransaction(pool, { actor }, ({ client }) =>
    client.query(
      `UPDATE publication_event
          SET purge_status = 'DONE', purged_at = now(), purge_lease_until = NULL, purge_last_error = NULL
        WHERE id = $1 AND purge_status = 'PENDING'`,
      [id],
    ),
  );
}

/** Keep the event PENDING, release the lease and retry after `retryAfterMs`. */
export async function markPurgeFailed(
  pool: pg.Pool,
  actor: string,
  id: number,
  error: string,
  retryAfterMs: number,
): Promise<void> {
  await withTransaction(pool, { actor }, ({ db }) =>
    db.execute(sql`UPDATE publication_event
          SET purge_last_error = ${error.slice(0, 500)},
              purge_lease_until = NULL,
              purge_next_attempt_at = now() + (${String(retryAfterMs)} || ' milliseconds')::interval
        WHERE id = ${id} AND purge_status = 'PENDING'`),
  );
}

export async function countPendingPurges(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    "SELECT count(*) AS n FROM publication_event WHERE purge_status = 'PENDING'",
  );
  return Number(rows[0]!.n);
}
