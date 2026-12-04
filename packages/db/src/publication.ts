/**
 * Operator-gated publication (M5). Checker agreement is recorded as
 * OFFICIAL_EVIDENCE but is only SUPPORTING evidence (a sample compared against
 * GLO's own checker); nothing becomes VERIFIED or current until an operator
 * approves it here. Approval and the publication outbox row are ONE
 * transaction, so the pointer, the audit trail and the purge request can
 * neither diverge nor be lost.
 */
import { desc, eq } from 'drizzle-orm';
import type pg from 'pg';
import type { Db } from './client';
import {
  InsufficientEvidenceError,
  InvalidOperatorInputError,
  InvalidStateError,
  NotFoundError,
  StaleCandidateError,
} from './errors';
import type { OfficialEvidence } from './lifecycle';
import { correction, draw, publicationEvent, resultSet, verificationCheck } from './schema';
import { withTransaction } from './tx';

/** check_code of the sampled comparison with GLO's own checker. */
export const CROSSCHECK_CODE = 'glo_checker_crosscheck';

/** What a checker sample covered; recorded in the evidence details and re-checked at approval. */
export interface EvidenceCoverage {
  /** Numbers expected (by our matcher over the COMPLETE result) to win. */
  readonly positive: number;
  /** Numbers verified (against the complete result) to win nothing. */
  readonly negative: number;
  /** Numbers expected to win in more than one category. */
  readonly multiPrize: number;
  readonly sampled: number;
}

/** Minimum a checker sample must cover before an operator may rely on it. */
export function coverageSufficient(c: Partial<EvidenceCoverage> | null | undefined): boolean {
  return (c?.positive ?? 0) >= 1 && (c?.negative ?? 0) >= 1;
}

const OPERATOR = /^[A-Za-z0-9][A-Za-z0-9._@-]{1,63}$/;
const MIN_REASON = 10;
const MAX_REASON = 2000;

export function assertOperatorInput(operator: string, reason: string): void {
  if (!OPERATOR.test(operator)) {
    throw new InvalidOperatorInputError(
      'operator must be 2-64 characters of letters, digits, ".", "_", "@" or "-" (no "system:" identities).',
    );
  }
  const r = reason.trim();
  if (r.length < MIN_REASON || r.length > MAX_REASON) {
    throw new InvalidOperatorInputError(
      `reason must be ${MIN_REASON}-${MAX_REASON} characters (explain what you compared and why).`,
    );
  }
}

type CheckRow = typeof verificationCheck.$inferSelect;

export interface ApprovalState {
  readonly resultSetId: number;
  readonly drawId: number;
  readonly drawDate: string;
  readonly version: number;
  readonly status: 'PENDING' | 'VALIDATED' | 'VERIFIED' | 'QUARANTINED' | 'REJECTED';
  readonly contentHashHex: string;
  readonly currentResultSetId: number | null;
  /** Highest version among non-REJECTED result sets of the draw. */
  readonly latestOpenVersion: number;
  readonly checks: readonly CheckRow[];
}

export async function loadApprovalState(db: Db, resultSetId: number): Promise<ApprovalState> {
  const [rs] = await db.select().from(resultSet).where(eq(resultSet.id, resultSetId));
  if (!rs) throw new NotFoundError(`result_set ${resultSetId} not found`);
  const [d] = await db.select().from(draw).where(eq(draw.id, rs.drawId));
  const versions = await db
    .select({ version: resultSet.version, status: resultSet.verificationStatus })
    .from(resultSet)
    .where(eq(resultSet.drawId, rs.drawId))
    .orderBy(desc(resultSet.version));
  const checks = await db
    .select()
    .from(verificationCheck)
    .where(eq(verificationCheck.resultSetId, resultSetId))
    .orderBy(verificationCheck.id);
  return {
    resultSetId,
    drawId: rs.drawId,
    drawDate: d!.drawDate,
    version: rs.version,
    status: rs.verificationStatus,
    contentHashHex: rs.contentHash.toString('hex'),
    currentResultSetId: d!.currentResultSetId,
    latestOpenVersion: versions.find((v) => v.status !== 'REJECTED')?.version ?? 0,
    checks,
  };
}

/**
 * Pure: why this result set cannot be approved right now (empty = approvable).
 * Used by `inspect` (so the operator sees blockers) and by the approval
 * transaction itself (so the two can never disagree).
 */
export function assessApproval(
  s: ApprovalState,
  expect?: { contentHashHex: string; currentResultSetId: number | null },
  intent?: ApprovalIntent,
): string[] {
  const blockers: string[] = [];
  if (intent === 'publish' && s.currentResultSetId !== null) {
    blockers.push(
      `draw ${s.drawDate} is already published (current result set ${s.currentResultSetId}); use \`correct\` to replace it`,
    );
  }
  if (intent === 'correction' && s.currentResultSetId === null) {
    blockers.push(
      `draw ${s.drawDate} has never been published; use \`approve\` for its first publication`,
    );
  }
  if (s.status !== 'VALIDATED' && s.status !== 'QUARANTINED') {
    blockers.push(`status is ${s.status}; only VALIDATED or QUARANTINED can be approved`);
  }
  if (s.version !== s.latestOpenVersion) {
    blockers.push(
      `stale: version ${s.latestOpenVersion} is newer; decide on that one first (reject it to approve this one)`,
    );
  }
  if (s.checks.some((c) => c.checkKind === 'VALIDATION' && c.outcome === 'FAIL')) {
    blockers.push('structural validation failed; a failed result cannot be approved');
  }
  const evidence = s.checks.filter((c) => c.checkKind === 'OFFICIAL_EVIDENCE');
  if (evidence.some((c) => c.outcome !== 'PASS')) {
    blockers.push('checker evidence disagrees with this result (non-PASS evidence recorded)');
  }
  const good = evidence.find(
    (c) =>
      c.checkCode === CROSSCHECK_CODE &&
      c.outcome === 'PASS' &&
      coverageSufficient((c.details as { coverage?: EvidenceCoverage }).coverage),
  );
  if (!good) {
    blockers.push(
      'no checker evidence with sufficient coverage (needs a PASS covering at least one winning and one non-winning number)',
    );
  }
  if (expect) {
    if (expect.contentHashHex.toLowerCase() !== s.contentHashHex) {
      blockers.push('stale: content hash differs from what was inspected');
    }
    if (expect.currentResultSetId !== s.currentResultSetId) {
      blockers.push(
        `stale: the draw's current result set is ${s.currentResultSetId ?? 'none'}, not ${expect.currentResultSetId ?? 'none'} as inspected`,
      );
    }
  }
  return blockers;
}

/**
 * What the operator means to do. `publish` = first publication of a draw,
 * `correction` = replace the draw's current result. Judged under the draw lock,
 * so a CLI command can never do the other one by accident. Omitted = either.
 */
export type ApprovalIntent = 'publish' | 'correction';

export interface ApproveInput {
  readonly intent?: ApprovalIntent;
  readonly resultSetId: number;
  readonly operator: string;
  readonly reason: string;
  /** The independent artefact the operator compared against (GLO PDF hash, announcement URL…). */
  readonly evidenceRef: string;
  /** From `inspect`: pins exactly what was reviewed. */
  readonly expectedContentHash: string;
  /** From `inspect`: the draw's current result set at review time (null = never published). */
  readonly expectedCurrentResultSetId: number | null;
  readonly detectedBy?: 'reconcile' | 'validator' | 'operator' | 'public_report';
}

export interface ApproveOutcome {
  readonly kind: 'PUBLISH' | 'CORRECTION';
  readonly drawId: number;
  readonly resultSetId: number;
  readonly previousCurrentResultSetId: number | null;
  readonly newCurrentResultSetId: number;
  readonly correctionId: number | null;
  readonly publicationEventId: number;
}

async function lockDrawOf(db: Db, resultSetId: number): Promise<void> {
  const [rs] = await db
    .select({ drawId: resultSet.drawId })
    .from(resultSet)
    .where(eq(resultSet.id, resultSetId));
  if (!rs) throw new NotFoundError(`result_set ${resultSetId} not found`);
  // Serialises with ingestion and other approvals of this draw; callers then judge on fresh data.
  await db.select({ id: draw.id }).from(draw).where(eq(draw.id, rs.drawId)).for('update');
}

/**
 * Approve a result set: OPERATOR_REVIEW PASS → VERIFIED → pointer move (first
 * publication, or correction record) → outbox event, all in one transaction
 * under a row lock on the draw. No HTTP happens here; purge is dispatched
 * later from the committed outbox row.
 */
export async function approveResultSet(
  pool: pg.Pool,
  actor: string,
  input: ApproveInput,
): Promise<ApproveOutcome> {
  assertOperatorInput(input.operator, input.reason);
  if (input.evidenceRef.trim().length === 0) {
    throw new InvalidOperatorInputError('evidenceRef is required (what did you compare against?).');
  }
  return withTransaction(pool, { actor }, async ({ db }) => {
    await lockDrawOf(db, input.resultSetId);
    const state = await loadApprovalState(db, input.resultSetId);
    const blockers = assessApproval(
      state,
      {
        contentHashHex: input.expectedContentHash,
        currentResultSetId: input.expectedCurrentResultSetId,
      },
      input.intent,
    );
    if (blockers.length > 0) {
      const msg = `Cannot approve result_set ${state.resultSetId}: ${blockers.join('; ')}`;
      if (blockers.some((b) => b.startsWith('stale'))) throw new StaleCandidateError(msg);
      if (blockers.some((b) => /evidence/.test(b))) throw new InsufficientEvidenceError(msg);
      throw new InvalidStateError(msg);
    }

    await db.insert(verificationCheck).values({
      resultSetId: state.resultSetId,
      checkKind: 'OPERATOR_REVIEW',
      checkCode: 'operator_review',
      outcome: 'PASS',
      performedBy: input.operator,
      evidenceRef: input.evidenceRef.trim(),
      details: {
        notes: input.reason.trim(),
        decision: 'approve',
        reviewedContentHash: state.contentHashHex,
        expectedCurrentResultSetId: input.expectedCurrentResultSetId,
      },
    });
    await db
      .update(resultSet)
      .set({ verificationStatus: 'VERIFIED', verifiedAt: new Date(), verifiedBy: input.operator })
      .where(eq(resultSet.id, state.resultSetId));

    let correctionId: number | null = null;
    if (state.currentResultSetId === null) {
      await db
        .update(draw)
        .set({ currentResultSetId: state.resultSetId, status: 'PUBLISHED' })
        .where(eq(draw.id, state.drawId));
    } else {
      const [c] = await db
        .insert(correction)
        .values({
          drawId: state.drawId,
          fromResultSetId: state.currentResultSetId,
          toResultSetId: state.resultSetId,
          reason: input.reason.trim(),
          detectedBy: input.detectedBy ?? 'reconcile',
          approvedBy: input.operator,
        })
        .returning({ id: correction.id });
      correctionId = c!.id;
      await db
        .update(draw)
        .set({ currentResultSetId: state.resultSetId })
        .where(eq(draw.id, state.drawId));
    }

    const kind = state.currentResultSetId === null ? ('PUBLISH' as const) : ('CORRECTION' as const);
    const [ev] = await db
      .insert(publicationEvent)
      .values({
        drawId: state.drawId,
        kind,
        fromResultSetId: state.currentResultSetId,
        toResultSetId: state.resultSetId,
        approvedBy: input.operator,
      })
      .returning({ id: publicationEvent.id });

    return {
      kind,
      drawId: state.drawId,
      resultSetId: state.resultSetId,
      previousCurrentResultSetId: state.currentResultSetId,
      newCurrentResultSetId: state.resultSetId,
      correctionId,
      publicationEventId: ev!.id,
    };
  });
}

export interface RejectInput {
  readonly resultSetId: number;
  readonly operator: string;
  readonly reason: string;
  readonly expectedContentHash: string;
}

/** Operator rejection: OPERATOR_REVIEW FAIL + REJECTED (terminal) atomically. */
export async function rejectResultSetByOperator(
  pool: pg.Pool,
  actor: string,
  input: RejectInput,
): Promise<{ resultSetId: number }> {
  assertOperatorInput(input.operator, input.reason);
  return withTransaction(pool, { actor }, async ({ db }) => {
    await lockDrawOf(db, input.resultSetId);
    const state = await loadApprovalState(db, input.resultSetId);
    if (state.status === 'VERIFIED' || state.status === 'REJECTED') {
      throw new InvalidStateError(`result_set ${state.resultSetId} is ${state.status} (terminal)`);
    }
    if (input.expectedContentHash.toLowerCase() !== state.contentHashHex) {
      throw new StaleCandidateError('content hash differs from what was inspected');
    }
    await db.insert(verificationCheck).values({
      resultSetId: state.resultSetId,
      checkKind: 'OPERATOR_REVIEW',
      checkCode: 'operator_review',
      outcome: 'FAIL',
      performedBy: input.operator,
      details: { notes: input.reason.trim(), decision: 'reject' },
    });
    await db
      .update(resultSet)
      .set({
        verificationStatus: 'REJECTED',
        statusReason: `operator_rejected: ${input.reason.trim()}`,
      })
      .where(eq(resultSet.id, state.resultSetId));
    return { resultSetId: state.resultSetId };
  });
}

export interface RecordedEvidence {
  readonly recorded: boolean;
  readonly quarantined: boolean;
  readonly reason?: 'already_recorded' | 'terminal';
}

/**
 * Record a checker comparison AT MOST ONCE per (result set, code): the result
 * set row is locked, so concurrent workers that both made the HTTP call record
 * one result. A FAIL (verdicts disagree) also quarantines a VALIDATED result
 * set in the same transaction. The HTTP call happens BEFORE this, never inside.
 */
export async function recordCheckerEvidenceOnce(
  pool: pg.Pool,
  actor: string,
  resultSetId: number,
  evidence: OfficialEvidence,
): Promise<RecordedEvidence> {
  return withTransaction(pool, { actor }, async ({ db }) => {
    const [rs] = await db
      .select({ status: resultSet.verificationStatus })
      .from(resultSet)
      .where(eq(resultSet.id, resultSetId))
      .for('update');
    if (!rs) throw new NotFoundError(`result_set ${resultSetId} not found`);
    if (rs.status === 'VERIFIED' || rs.status === 'REJECTED') {
      return { recorded: false, quarantined: false, reason: 'terminal' as const };
    }
    const rows = await db
      .select({ code: verificationCheck.checkCode, kind: verificationCheck.checkKind })
      .from(verificationCheck)
      .where(eq(verificationCheck.resultSetId, resultSetId));
    if (rows.some((r) => r.kind === 'OFFICIAL_EVIDENCE' && r.code === evidence.code)) {
      return { recorded: false, quarantined: false, reason: 'already_recorded' as const };
    }
    await db.insert(verificationCheck).values({
      resultSetId,
      checkKind: 'OFFICIAL_EVIDENCE',
      checkCode: evidence.code,
      outcome: evidence.outcome,
      evidenceRef: evidence.evidenceRef,
      performedBy: evidence.performedBy,
      details: evidence.details ?? {},
    });
    let quarantined = false;
    if (evidence.outcome === 'FAIL' && rs.status === 'VALIDATED') {
      await db
        .update(resultSet)
        .set({
          verificationStatus: 'QUARANTINED',
          statusReason: `checker_mismatch: ${evidence.code} disagrees with this result`,
        })
        .where(eq(resultSet.id, resultSetId));
      quarantined = true;
    }
    return { recorded: true, quarantined };
  });
}
