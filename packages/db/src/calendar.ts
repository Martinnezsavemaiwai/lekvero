/** Draw-calendar probe log and coverage read models (M6 backfill and reports). */
import type pg from 'pg';
import { calendarProbe } from './schema';
import { withTransaction } from './tx';

export type ProbeOutcome = 'FOUND' | 'NO_DATA' | 'FAILED';

export interface CalendarProbeInput {
  readonly probeDate: string;
  readonly slot: string;
  readonly outcome: ProbeOutcome;
  readonly importRunId: number;
  /** Required unless FAILED: the stored answer the outcome is based on. */
  readonly rawPayloadId: number | null;
  readonly detail?: string | null;
}

export async function recordCalendarProbe(
  pool: pg.Pool,
  actor: string,
  input: CalendarProbeInput,
): Promise<number> {
  return withTransaction(pool, { actor }, async ({ db }) => {
    const [row] = await db
      .insert(calendarProbe)
      .values({
        probeDate: input.probeDate,
        slot: input.slot,
        outcome: input.outcome,
        importRunId: input.importRunId,
        rawPayloadId: input.rawPayloadId,
        detail: input.detail?.slice(0, 500) ?? null,
      })
      .returning({ id: calendarProbe.id });
    return row!.id;
  });
}

export interface DateState {
  /** Latest probe outcome for the date, if it was ever probed. */
  readonly probe: ProbeOutcome | null;
  /** True when the draw exists with at least one non-rejected result version. */
  readonly hasResult: boolean;
}

/** Resume state for candidate dates: latest probe per date and whether a result is stored. */
export async function loadDateStates(
  pool: pg.Pool,
  dates: readonly string[],
): Promise<Map<string, DateState>> {
  const { rows } = await pool.query<{
    d: string;
    probe: ProbeOutcome | null;
    has_result: boolean;
  }>(
    `SELECT d::text AS d,
            (SELECT p.outcome FROM calendar_probe p WHERE p.probe_date = d ORDER BY p.id DESC LIMIT 1) AS probe,
            EXISTS (SELECT 1 FROM draw dr JOIN result_set rs ON rs.draw_id = dr.id
                     WHERE dr.draw_date = d AND rs.verification_status <> 'REJECTED') AS has_result
       FROM unnest($1::date[]) AS d`,
    [dates],
  );
  return new Map(rows.map((r) => [r.d, { probe: r.probe, hasResult: r.has_result }]));
}

export interface CoverageRow {
  readonly drawDate: string;
  /** The version a reader would care about: current, else newest non-rejected, else newest. */
  readonly resultSetId: number;
  readonly version: number;
  readonly status: string;
  readonly statusReason: string | null;
  readonly isCurrent: boolean;
  readonly prizeStructure: string;
  readonly hasLast3f: boolean;
}

/** One row per stored draw, oldest first. */
export async function listCoverage(pool: pg.Pool): Promise<CoverageRow[]> {
  const { rows } = await pool.query<{
    draw_date: string;
    id: string;
    version: number;
    status: string;
    status_reason: string | null;
    is_current: boolean;
    structure: string;
    has_last3f: boolean;
  }>(
    `SELECT DISTINCT ON (d.id)
            d.draw_date::text AS draw_date, rs.id, rs.version,
            rs.verification_status::text AS status, rs.status_reason,
            (d.current_result_set_id = rs.id) AS is_current,
            ps.code AS structure,
            EXISTS (SELECT 1 FROM prize_number pn JOIN prize_category pc ON pc.id = pn.prize_category_id
                     WHERE pn.result_set_id = rs.id AND pc.code = 'last3f') AS has_last3f
       FROM draw d
       JOIN result_set rs ON rs.draw_id = d.id
       JOIN prize_structure ps ON ps.id = rs.prize_structure_id
      ORDER BY d.id,
               (d.current_result_set_id = rs.id) DESC NULLS LAST,
               (rs.verification_status = 'REJECTED') ASC,
               rs.version DESC`,
  );
  return rows
    .map((r) => ({
      drawDate: r.draw_date,
      resultSetId: Number(r.id),
      version: r.version,
      status: r.status,
      statusReason: r.status_reason,
      isCurrent: r.is_current,
      prizeStructure: r.structure,
      hasLast3f: r.has_last3f,
    }))
    .sort((a, b) => a.drawDate.localeCompare(b.drawDate));
}

export interface ProbeRow {
  readonly probeDate: string;
  readonly slot: string;
  readonly outcome: ProbeOutcome;
  readonly probedAt: Date;
}

/** Latest probe per date whose slot is in [fromSlot, toSlot] (slots sort lexically). */
export async function listLatestProbes(
  pool: pg.Pool,
  range: { fromSlot: string; toSlot: string },
): Promise<ProbeRow[]> {
  const { rows } = await pool.query<{
    probe_date: string;
    slot: string;
    outcome: ProbeOutcome;
    probed_at: Date;
  }>(
    `SELECT DISTINCT ON (probe_date) probe_date::text AS probe_date, slot, outcome, probed_at
       FROM calendar_probe
      WHERE slot BETWEEN $1 AND $2
      ORDER BY probe_date, id DESC`,
    [range.fromSlot, range.toSlot],
  );
  return rows.map((r) => ({
    probeDate: r.probe_date,
    slot: r.slot,
    outcome: r.outcome,
    probedAt: r.probed_at,
  }));
}
