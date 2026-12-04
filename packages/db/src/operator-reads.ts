/** Read models for the operator CLI: list and inspect result versions. */
import { and, eq } from 'drizzle-orm';
import type pg from 'pg';
import { dbFor } from './client';
import { assessApproval, loadApprovalState } from './publication';
import type { ApprovalState } from './publication';
import { prizeCategory, prizeNumber, rawPayload, resultPrize, resultSet } from './schema';

export interface ResultSetSummary {
  readonly id: number;
  readonly drawDate: string;
  readonly version: number;
  readonly status: string;
  readonly statusReason: string | null;
  readonly isCurrent: boolean;
  readonly hasCheckerPass: boolean;
  readonly createdAt: Date;
}

export async function listResultSets(
  pool: pg.Pool,
  filter: { status?: string; drawDate?: string; limit?: number } = {},
): Promise<ResultSetSummary[]> {
  const { rows } = await pool.query<{
    id: string;
    draw_date: string;
    version: number;
    status: string;
    status_reason: string | null;
    is_current: boolean;
    has_checker_pass: boolean;
    created_at: Date;
  }>(
    `SELECT rs.id, d.draw_date::text AS draw_date, rs.version, rs.verification_status::text AS status,
            rs.status_reason, (d.current_result_set_id = rs.id) AS is_current,
            EXISTS (SELECT 1 FROM verification_check c
                     WHERE c.result_set_id = rs.id AND c.check_kind = 'OFFICIAL_EVIDENCE'
                       AND c.check_code = 'glo_checker_crosscheck' AND c.outcome = 'PASS') AS has_checker_pass,
            rs.created_at
       FROM result_set rs JOIN draw d ON d.id = rs.draw_id
      WHERE ($1::text IS NULL OR rs.verification_status::text = $1)
        AND ($2::text IS NULL OR d.draw_date = $2::date)
      ORDER BY d.draw_date DESC, rs.version DESC
      LIMIT $3`,
    [filter.status ?? null, filter.drawDate ?? null, filter.limit ?? 50],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    drawDate: r.draw_date,
    version: r.version,
    status: r.status,
    statusReason: r.status_reason,
    isCurrent: r.is_current,
    hasCheckerPass: r.has_checker_pass,
    createdAt: r.created_at,
  }));
}

export interface PublishedDraw {
  readonly drawDate: string;
  readonly currentResultSetId: number;
}

/** The most recently dated published draws, newest first (input for `reconcile`). */
export async function listPublishedDraws(pool: pg.Pool, limit: number): Promise<PublishedDraw[]> {
  const { rows } = await pool.query<{ draw_date: string; current_result_set_id: string }>(
    `SELECT draw_date::text AS draw_date, current_result_set_id
       FROM draw
      WHERE current_result_set_id IS NOT NULL
      ORDER BY draw_date DESC
      LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    drawDate: r.draw_date,
    currentResultSetId: Number(r.current_result_set_id),
  }));
}

export type PrizeMap = Record<string, { amountBaht: string | null; numbers: string[] }>;

export interface ResultSetInspection {
  readonly state: ApprovalState;
  readonly statusReason: string | null;
  readonly raw: {
    readonly id: number;
    readonly endpoint: string;
    readonly httpStatus: number;
    readonly fetchedAt: Date;
    readonly byteSize: number;
    readonly sha256Hex: string;
    readonly provenance: string;
  };
  readonly prizes: PrizeMap;
  /** Prizes of the draw's current result set (for a correction diff); null if none. */
  readonly currentPrizes: PrizeMap | null;
  readonly blockers: readonly string[];
  /** Values to pass back to approve/reject so they apply to exactly what was reviewed. */
  readonly token: {
    readonly contentHash: string;
    readonly expectedCurrentResultSetId: number | null;
  };
}

async function prizesOf(pool: pg.Pool, resultSetId: number): Promise<PrizeMap> {
  const db = dbFor(pool);
  const prizes = await db
    .select({ code: prizeCategory.code, amount: resultPrize.amountBaht })
    .from(resultPrize)
    .innerJoin(prizeCategory, eq(prizeCategory.id, resultPrize.prizeCategoryId))
    .where(eq(resultPrize.resultSetId, resultSetId));
  const numbers = await db
    .select({
      code: prizeCategory.code,
      number: prizeNumber.number,
      order: prizeNumber.drawOrder,
    })
    .from(prizeNumber)
    .innerJoin(prizeCategory, eq(prizeCategory.id, prizeNumber.prizeCategoryId))
    .where(eq(prizeNumber.resultSetId, resultSetId))
    .orderBy(prizeNumber.drawOrder);
  const out: PrizeMap = {};
  for (const p of prizes) out[p.code] = { amountBaht: p.amount, numbers: [] };
  for (const n of numbers) out[n.code]?.numbers.push(n.number);
  return out;
}

export async function inspectResultSet(
  pool: pg.Pool,
  resultSetId: number,
): Promise<ResultSetInspection> {
  const db = dbFor(pool);
  const state = await loadApprovalState(db, resultSetId);
  const [rs] = await db
    .select({ reason: resultSet.statusReason, rawId: resultSet.rawPayloadId })
    .from(resultSet)
    .where(eq(resultSet.id, resultSetId));
  const [raw] = await db
    .select({
      id: rawPayload.id,
      endpoint: rawPayload.endpoint,
      httpStatus: rawPayload.httpStatus,
      fetchedAt: rawPayload.fetchedAt,
      byteSize: rawPayload.byteSize,
      sha256: rawPayload.sha256,
      provenance: rawPayload.provenance,
    })
    .from(rawPayload)
    .where(and(eq(rawPayload.id, rs!.rawId)));
  return {
    state,
    statusReason: rs!.reason,
    raw: {
      id: raw!.id,
      endpoint: raw!.endpoint,
      httpStatus: raw!.httpStatus,
      fetchedAt: raw!.fetchedAt,
      byteSize: raw!.byteSize,
      sha256Hex: raw!.sha256.toString('hex'),
      provenance: raw!.provenance,
    },
    prizes: await prizesOf(pool, resultSetId),
    currentPrizes:
      state.currentResultSetId !== null && state.currentResultSetId !== resultSetId
        ? await prizesOf(pool, state.currentResultSetId)
        : null,
    blockers: assessApproval(state),
    token: {
      contentHash: state.contentHashHex,
      expectedCurrentResultSetId: state.currentResultSetId,
    },
  };
}
