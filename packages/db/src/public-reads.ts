/**
 * Read models for the public API (M7). Everything here works with the reader
 * role and returns ONLY published data: a draw's current result set, which the
 * pointer rules guarantee is VERIFIED. Candidates (VALIDATED, QUARANTINED…)
 * never appear, not even in the version history.
 */
import type pg from 'pg';
import { dbFor } from './client';
import { getResultSet } from './reads';
import type { StoredResultSet } from './reads';

export interface Provenance {
  readonly sourceCode: string;
  readonly sourceName: string;
  readonly sourceUrl: string | null;
  readonly licence: string | null;
  readonly termsUrl: string | null;
  readonly fetchedAt: Date;
}

export interface PublicDraw {
  readonly stored: StoredResultSet;
  readonly verifiedAt: Date;
  readonly provenance: Provenance;
  /** How many times the published result of this draw was corrected. */
  readonly corrections: number;
}

async function loadPublished(pool: pg.Pool, resultSetId: number): Promise<PublicDraw | null> {
  const stored = await getResultSet(dbFor(pool), resultSetId);
  if (!stored || stored.verificationStatus !== 'VERIFIED' || !stored.isCurrent) return null;
  const { rows } = await pool.query<{
    source_code: string;
    source_name: string;
    source_url: string | null;
    licence: string | null;
    terms_url: string | null;
    fetched_at: Date;
    verified_at: Date;
    corrections: number;
  }>(
    `SELECT p.source_code, p.source_name, p.source_url, p.licence, p.terms_url, p.fetched_at,
            rs.verified_at,
            (SELECT count(*)::int FROM correction c WHERE c.draw_id = rs.draw_id) AS corrections
       FROM published_result_provenance p
       JOIN result_set rs ON rs.id = p.result_set_id
      WHERE p.result_set_id = $1`,
    [resultSetId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    stored,
    verifiedAt: r.verified_at,
    provenance: {
      sourceCode: r.source_code,
      sourceName: r.source_name,
      sourceUrl: r.source_url,
      licence: r.licence,
      termsUrl: r.terms_url,
      fetchedAt: r.fetched_at,
    },
    corrections: r.corrections,
  };
}

export async function getPublicDraw(pool: pg.Pool, drawDate: string): Promise<PublicDraw | null> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT current_result_set_id AS id FROM draw
      WHERE draw_date = $1 AND current_result_set_id IS NOT NULL`,
    [drawDate],
  );
  return rows[0] ? loadPublished(pool, Number(rows[0].id)) : null;
}

export async function getLatestPublicDraw(pool: pg.Pool): Promise<PublicDraw | null> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT current_result_set_id AS id FROM draw
      WHERE current_result_set_id IS NOT NULL
      ORDER BY draw_date DESC LIMIT 1`,
  );
  return rows[0] ? loadPublished(pool, Number(rows[0].id)) : null;
}

export interface PublicDrawSummary {
  readonly drawDate: string;
  readonly resultSetId: number;
  readonly version: number;
  readonly prizeStructure: string;
  readonly firstPrize: string | null;
  readonly corrections: number;
}

/** Published draws, newest first, strictly before `before` (keyset pagination). */
export async function listPublicDraws(
  pool: pg.Pool,
  opts: { year?: number; before?: string; limit: number },
): Promise<PublicDrawSummary[]> {
  const { rows } = await pool.query<{
    draw_date: string;
    id: string;
    version: number;
    structure: string;
    first_prize: string | null;
    corrections: number;
  }>(
    `SELECT d.draw_date::text AS draw_date, rs.id, rs.version, ps.code AS structure,
            (SELECT pn.number FROM prize_number pn JOIN prize_category pc ON pc.id = pn.prize_category_id
              WHERE pn.result_set_id = rs.id AND pc.code = 'first' ORDER BY pn.draw_order LIMIT 1) AS first_prize,
            (SELECT count(*)::int FROM correction c WHERE c.draw_id = d.id) AS corrections
       FROM draw d
       JOIN result_set rs ON rs.id = d.current_result_set_id
       JOIN prize_structure ps ON ps.id = rs.prize_structure_id
      WHERE rs.verification_status = 'VERIFIED'
        AND ($1::int IS NULL OR d.draw_date >= make_date($1, 1, 1) AND d.draw_date < make_date($1 + 1, 1, 1))
        AND ($2::date IS NULL OR d.draw_date < $2::date)
      ORDER BY d.draw_date DESC
      LIMIT $3`,
    [opts.year ?? null, opts.before ?? null, opts.limit],
  );
  return rows.map((r) => ({
    drawDate: r.draw_date,
    resultSetId: Number(r.id),
    version: r.version,
    prizeStructure: r.structure,
    firstPrize: r.first_prize,
    corrections: r.corrections,
  }));
}

export interface PublicVersion {
  readonly resultSetId: number;
  readonly version: number;
  readonly verifiedAt: Date;
  readonly isCurrent: boolean;
}

export interface PublicCorrection {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly detectedBy: string;
  readonly correctedAt: Date;
}

export interface PublicHistory {
  readonly drawDate: string;
  readonly versions: readonly PublicVersion[];
  readonly corrections: readonly PublicCorrection[];
}

/**
 * The versions of a published draw that were ever published (VERIFIED), and
 * its corrections. Null when the draw is not published. Operator identities and
 * free-text reasons are internal and not returned.
 */
export async function getPublicHistory(
  pool: pg.Pool,
  drawDate: string,
): Promise<PublicHistory | null> {
  const { rows: versions } = await pool.query<{
    id: string;
    version: number;
    verified_at: Date;
    is_current: boolean;
  }>(
    `SELECT rs.id, rs.version, rs.verified_at, (d.current_result_set_id = rs.id) AS is_current
       FROM draw d JOIN result_set rs ON rs.draw_id = d.id
      WHERE d.draw_date = $1 AND d.current_result_set_id IS NOT NULL
        AND rs.verification_status = 'VERIFIED'
      ORDER BY rs.version`,
    [drawDate],
  );
  if (versions.length === 0) return null;
  const { rows: corrections } = await pool.query<{
    from_version: number;
    to_version: number;
    detected_by: string;
    created_at: Date;
  }>(
    `SELECT f.version AS from_version, t.version AS to_version, c.detected_by, c.created_at
       FROM correction c
       JOIN draw d ON d.id = c.draw_id
       JOIN result_set f ON f.id = c.from_result_set_id
       JOIN result_set t ON t.id = c.to_result_set_id
      WHERE d.draw_date = $1
      ORDER BY c.id`,
    [drawDate],
  );
  return {
    drawDate,
    versions: versions.map((v) => ({
      resultSetId: Number(v.id),
      version: v.version,
      verifiedAt: v.verified_at,
      isCurrent: v.is_current,
    })),
    corrections: corrections.map((c) => ({
      fromVersion: c.from_version,
      toVersion: c.to_version,
      detectedBy: c.detected_by,
      correctedAt: c.created_at,
    })),
  };
}

/** Readiness: can the reader role reach the database? */
export async function pingDatabase(pool: pg.Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
