/**
 * M5: operator-gated publication, the publication outbox and the purge queue,
 * against real PostgreSQL 17 with the real runtime roles.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CROSSCHECK_CODE,
  InsufficientEvidenceError,
  InvalidOperatorInputError,
  InvalidStateError,
  StaleCandidateError,
  approveResultSet,
  claimPurgeEvents,
  countPendingPurges,
  inspectResultSet,
  listResultSets,
  markPurgeFailed,
  markPurged,
  recordCheckerEvidenceOnce,
  rejectResultSetByOperator,
} from '../../src';
import type { ApproveInput } from '../../src';
import {
  CHECK_VIOLATION,
  PERMISSION_DENIED,
  RESTRICT_VIOLATION,
  expectPgError,
  fixtureDraw,
  freshDatabase,
  importDraw,
  variant,
} from './helpers';
import type { TestDb } from './helpers';

let t: TestDb;
beforeAll(async () => {
  t = await freshDatabase('publication');
});
afterAll(() => t.close());

const GOOD = { positive: 2, negative: 2, multiPrize: 0, sampled: 4 };
const passEvidence = (coverage: object = GOOD) => ({
  code: CROSSCHECK_CODE,
  outcome: 'PASS' as const,
  evidenceRef: 'raw_payload:test',
  performedBy: 'system:worker',
  details: { coverage },
});

async function approvalInput(
  rsId: number,
  over: Partial<ApproveInput> = {},
): Promise<ApproveInput> {
  const i = await inspectResultSet(t.writer, rsId);
  return {
    resultSetId: rsId,
    operator: 'alice',
    reason: 'Compared against the GLO PDF announcement',
    evidenceRef: 'glo-pdf:sha256:abc',
    expectedContentHash: i.token.contentHash,
    expectedCurrentResultSetId: i.token.expectedCurrentResultSetId,
    ...over,
  };
}

async function auditRows(entity: string, id: number) {
  const { rows } = await t.owner.query(
    'SELECT actor, action, before, after FROM audit_log WHERE entity_type = $1 AND entity_id = $2 ORDER BY id',
    [entity, String(id)],
  );
  return rows;
}

describe('approval workflow', () => {
  it('never publishes on checker evidence alone; first approval publishes atomically with an outbox event', async () => {
    const { draw, bytes } = fixtureDraw('2024-03-01');
    const imp = await importDraw(t, draw, { body: bytes });
    expect(imp.outcome).toBe('created');
    const rsId = imp.resultSetId;
    await recordCheckerEvidenceOnce(t.writer, 'it', rsId, passEvidence());

    // Evidence is in, but nothing is VERIFIED or current.
    const before = await inspectResultSet(t.writer, rsId);
    expect(before.state.status).toBe('VALIDATED');
    expect(before.state.currentResultSetId).toBeNull();
    expect(before.blockers).toEqual([]);

    const out = await approveResultSet(t.writer, 'it', await approvalInput(rsId));
    expect(out).toMatchObject({
      kind: 'PUBLISH',
      previousCurrentResultSetId: null,
      newCurrentResultSetId: rsId,
      correctionId: null,
    });
    const after = await inspectResultSet(t.writer, rsId);
    expect(after.state.status).toBe('VERIFIED');
    expect(after.state.currentResultSetId).toBe(rsId);
    const { rows: ev } = await t.writer.query(
      'SELECT kind, from_result_set_id, to_result_set_id, approved_by, purge_status FROM publication_event',
    );
    expect(ev).toEqual([
      {
        kind: 'PUBLISH',
        from_result_set_id: null,
        to_result_set_id: String(rsId),
        approved_by: 'alice',
        purge_status: 'PENDING',
      },
    ]);
    // Immutable operator review with identity + reason + evidence reference.
    const { rows: review } = await t.writer.query(
      "SELECT performed_by, evidence_ref, details FROM verification_check WHERE result_set_id = $1 AND check_kind = 'OPERATOR_REVIEW'",
      [rsId],
    );
    expect(review[0]).toMatchObject({ performed_by: 'alice', evidence_ref: 'glo-pdf:sha256:abc' });
    expect(review[0].details.notes).toMatch(/GLO PDF/);
    const audit = await auditRows('draw', out.drawId);
    expect(audit.at(-1)).toMatchObject({
      actor: 'it',
      action: 'draw.set_current',
      before: { current_result_set_id: null },
      after: { current_result_set_id: rsId },
    });
  });

  it('requires an operator identity and a real reason', async () => {
    const { draw, bytes } = fixtureDraw('2015-01-16');
    const { resultSetId } = await importDraw(t, draw, { body: bytes });
    await recordCheckerEvidenceOnce(t.writer, 'it', resultSetId, passEvidence());
    for (const bad of [
      { operator: '' },
      { operator: 'system:worker' },
      { operator: 'a b' },
      { reason: 'ok' },
      { reason: '   ' },
    ]) {
      await expect(
        approveResultSet(t.writer, 'it', await approvalInput(resultSetId, bad)),
      ).rejects.toBeInstanceOf(InvalidOperatorInputError);
    }
    await expect(
      approveResultSet(t.writer, 'it', await approvalInput(resultSetId, { evidenceRef: ' ' })),
    ).rejects.toBeInstanceOf(InvalidOperatorInputError);
    expect((await inspectResultSet(t.writer, resultSetId)).state.status).toBe('VALIDATED');
  });

  it('refuses approval without sufficient checker evidence (none, weak coverage, disagreement)', async () => {
    const { draw, bytes } = fixtureDraw('2013-02-01');
    const { resultSetId } = await importDraw(t, draw, { body: bytes });
    await expect(
      approveResultSet(t.writer, 'it', await approvalInput(resultSetId)),
    ).rejects.toBeInstanceOf(InsufficientEvidenceError);

    // A PASS that covered no winning number is not enough to rely on.
    await recordCheckerEvidenceOnce(
      t.writer,
      'it',
      resultSetId,
      passEvidence({ positive: 0, negative: 3, multiPrize: 0, sampled: 3 }),
    );
    await expect(
      approveResultSet(t.writer, 'it', await approvalInput(resultSetId)),
    ).rejects.toBeInstanceOf(InsufficientEvidenceError);
    expect((await inspectResultSet(t.writer, resultSetId)).state.currentResultSetId).toBeNull();
  });

  it('a checker FAIL quarantines atomically, is recorded once, and blocks approval for good', async () => {
    const { draw, bytes } = fixtureDraw('2011-02-01');
    const { resultSetId } = await importDraw(t, draw, { body: bytes });
    const fail = { ...passEvidence(), outcome: 'FAIL' as const, details: { mismatches: 1 } };
    const results = await Promise.all([
      recordCheckerEvidenceOnce(t.writer, 'it', resultSetId, fail),
      recordCheckerEvidenceOnce(t.writer, 'it', resultSetId, fail),
    ]);
    expect(results.filter((r) => r.recorded)).toHaveLength(1);
    expect(results.find((r) => r.recorded)?.quarantined).toBe(true);
    const i = await inspectResultSet(t.writer, resultSetId);
    expect(i.state.status).toBe('QUARANTINED');
    expect(i.statusReason).toMatch(/checker_mismatch/);
    await expect(
      approveResultSet(t.writer, 'it', await approvalInput(resultSetId)),
    ).rejects.toBeInstanceOf(InsufficientEvidenceError);
  });

  it('evidence cannot be added to a terminal result set', async () => {
    const [verified] = await listResultSets(t.writer, { status: 'VERIFIED' });
    const r = await recordCheckerEvidenceOnce(t.writer, 'it', verified!.id, {
      ...passEvidence(),
      code: 'other_check',
    });
    expect(r).toMatchObject({ recorded: false, reason: 'terminal' });
  });

  it('operator rejection records a FAIL review and REJECTED atomically; wrong hash is stale', async () => {
    const { draw, bytes } = fixtureDraw('2020-01-17');
    const { resultSetId } = await importDraw(t, draw, { body: bytes });
    const i = await inspectResultSet(t.writer, resultSetId);
    await expect(
      rejectResultSetByOperator(t.writer, 'it', {
        resultSetId,
        operator: 'bob',
        reason: 'does not match the official announcement',
        expectedContentHash: 'ab'.repeat(32),
      }),
    ).rejects.toBeInstanceOf(StaleCandidateError);
    await rejectResultSetByOperator(t.writer, 'it', {
      resultSetId,
      operator: 'bob',
      reason: 'does not match the official announcement',
      expectedContentHash: i.token.contentHash,
    });
    const after = await inspectResultSet(t.writer, resultSetId);
    expect(after.state.status).toBe('REJECTED');
    expect(after.statusReason).toMatch(/operator_rejected/);
    await expect(
      rejectResultSetByOperator(t.writer, 'it', {
        resultSetId,
        operator: 'bob',
        reason: 'rejecting a second time',
        expectedContentHash: i.token.contentHash,
      }),
    ).rejects.toBeInstanceOf(InvalidStateError);
  });
});

describe('corrections and stale candidates', () => {
  it('approving a correction candidate records the previous and new current versions', async () => {
    const { draw, bytes } = fixtureDraw('2024-12-16');
    const v1 = await importDraw(t, draw, { body: bytes });
    await recordCheckerEvidenceOnce(t.writer, 'it', v1.resultSetId, passEvidence());
    await approveResultSet(t.writer, 'it', await approvalInput(v1.resultSetId));

    const v2 = await importDraw(t, variant(draw, '123456'));
    expect(v2).toMatchObject({ outcome: 'created', status: 'QUARANTINED' });
    const v2Id = v2.resultSetId;
    await recordCheckerEvidenceOnce(t.writer, 'it', v2Id, passEvidence());

    const insp = await inspectResultSet(t.writer, v2Id);
    expect(insp.token.expectedCurrentResultSetId).toBe(v1.resultSetId);
    expect(insp.currentPrizes).not.toBeNull();
    expect(insp.prizes.fifth!.numbers).toContain('123456');

    const out = await approveResultSet(t.writer, 'it', await approvalInput(v2Id));
    expect(out).toMatchObject({
      kind: 'CORRECTION',
      previousCurrentResultSetId: v1.resultSetId,
      newCurrentResultSetId: v2Id,
    });
    expect(out.correctionId).not.toBeNull();
    const audit = await auditRows('draw', out.drawId);
    expect(audit.at(-1)).toMatchObject({
      action: 'draw.set_current',
      before: { current_result_set_id: v1.resultSetId },
      after: { current_result_set_id: v2Id },
    });
    const { rows } = await t.writer.query(
      'SELECT kind, from_result_set_id FROM publication_event WHERE to_result_set_id = $1',
      [v2Id],
    );
    expect(rows[0]).toMatchObject({
      kind: 'CORRECTION',
      from_result_set_id: String(v1.resultSetId),
    });
  });

  it('a stale correction candidate cannot be approved (newer version, moved pointer, old token)', async () => {
    const { draw, bytes } = fixtureDraw('2025-01-17');
    const v1 = await importDraw(t, draw, { body: bytes });
    await recordCheckerEvidenceOnce(t.writer, 'it', v1.resultSetId, passEvidence());
    await approveResultSet(t.writer, 'it', await approvalInput(v1.resultSetId));

    const v2 = await importDraw(t, variant(draw, '111111'));
    await recordCheckerEvidenceOnce(t.writer, 'it', v2.resultSetId, passEvidence());
    const staleToken = await approvalInput(v2.resultSetId); // reviewed while v1 is current

    // upstream changes again before the operator acts: v3 supersedes v2
    const v3 = await importDraw(t, variant(draw, '222222'));
    await recordCheckerEvidenceOnce(t.writer, 'it', v3.resultSetId, passEvidence());
    await expect(approveResultSet(t.writer, 'it', staleToken)).rejects.toBeInstanceOf(
      StaleCandidateError,
    );

    // approve v3 instead: moves the pointer, so the token inspected for v2 is doubly stale
    await rejectResultSetByOperator(t.writer, 'it', {
      resultSetId: v2.resultSetId,
      operator: 'alice',
      reason: 'superseded by a newer upstream version',
      expectedContentHash: staleToken.expectedContentHash,
    });
    await approveResultSet(t.writer, 'it', await approvalInput(v3.resultSetId));
    const state = await inspectResultSet(t.writer, v3.resultSetId);
    expect(state.state.currentResultSetId).toBe(v3.resultSetId);

    // a token captured before the pointer moved is refused even for a live candidate
    const v4 = await importDraw(t, variant(draw, '333333'));
    await recordCheckerEvidenceOnce(t.writer, 'it', v4.resultSetId, passEvidence());
    const fresh = await approvalInput(v4.resultSetId);
    await expect(
      approveResultSet(t.writer, 'it', { ...fresh, expectedCurrentResultSetId: v1.resultSetId }),
    ).rejects.toBeInstanceOf(StaleCandidateError);
    await expect(
      approveResultSet(t.writer, 'it', { ...fresh, expectedContentHash: 'cd'.repeat(32) }),
    ).rejects.toBeInstanceOf(StaleCandidateError);
    expect((await inspectResultSet(t.writer, v4.resultSetId)).state.status).toBe('QUARANTINED');
  });

  it('is atomic: a failure after the review row rolls everything back', async () => {
    const { draw, bytes } = fixtureDraw('2024-03-01');
    const base = await listResultSets(t.writer, { drawDate: '2024-03-01' });
    const v1 = base[0]!;
    const v2 = await importDraw(t, variant(draw, '444444'));
    await recordCheckerEvidenceOnce(t.writer, 'it', v2.resultSetId, passEvidence());
    // Force the publication_event INSERT to fail (the guard needs the pointer to move first).
    await t.owner.query(
      "ALTER TABLE publication_event ADD CONSTRAINT it_block CHECK (approved_by <> 'blocked')",
    );
    try {
      await expectPgError(
        approveResultSet(
          t.writer,
          'it',
          await approvalInput(v2.resultSetId, { operator: 'blocked' }),
        ),
        CHECK_VIOLATION,
      );
    } finally {
      await t.owner.query('ALTER TABLE publication_event DROP CONSTRAINT it_block');
    }
    const i = await inspectResultSet(t.writer, v2.resultSetId);
    expect(i.state.status).toBe('QUARANTINED'); // not VERIFIED
    expect(i.state.currentResultSetId).toBe(v1.id); // pointer unmoved
    expect(i.state.checks.some((c) => c.checkKind === 'OPERATOR_REVIEW')).toBe(false);
    void bytes;
  });
});

describe('integrity and privileges of the outbox', () => {
  it('rows are immutable, undeletable, and must describe the real current pointer', async () => {
    await expectPgError(
      t.writer.query("UPDATE publication_event SET kind = 'CORRECTION'"),
      PERMISSION_DENIED,
    );
    await expectPgError(
      t.owner.query("UPDATE publication_event SET approved_by = 'mallory'"),
      RESTRICT_VIOLATION,
    );
    await expectPgError(t.writer.query('DELETE FROM publication_event'), PERMISSION_DENIED);
    await expectPgError(t.owner.query('DELETE FROM publication_event'), RESTRICT_VIOLATION);
    await expectPgError(t.owner.query('TRUNCATE publication_event'), RESTRICT_VIOLATION);
    // forged event for a result set that is not the draw's current one
    const { rows } = await t.owner.query(
      "SELECT rs.id, rs.draw_id FROM result_set rs JOIN draw d ON d.id = rs.draw_id WHERE d.current_result_set_id <> rs.id AND rs.verification_status = 'VERIFIED' LIMIT 1",
    );
    const stale = rows[0];
    expect(stale).toBeDefined();
    await expectPgError(
      t.writer.query(
        "INSERT INTO publication_event (draw_id, kind, to_result_set_id, approved_by) VALUES ($1, 'PUBLISH', $2, 'mallory')",
        [stale.draw_id, stale.id],
      ),
      CHECK_VIOLATION,
    );
  });

  it('the public API role has no access', async () => {
    await expectPgError(t.reader.query('SELECT 1 FROM publication_event'), PERMISSION_DENIED);
  });
});

describe('purge queue (outbox dispatcher)', () => {
  it('claims each event once, survives failures, and only completes on success', async () => {
    const pending = await countPendingPurges(t.writer);
    expect(pending).toBeGreaterThanOrEqual(3);

    // Two dispatchers racing never receive the same event.
    const [a, b] = await Promise.all([
      claimPurgeEvents(t.writer, 'it', { limit: 100, leaseMs: 60_000 }),
      claimPurgeEvents(t.writer, 'it', { limit: 100, leaseMs: 60_000 }),
    ]);
    const ids = [...a, ...b].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(pending);
    const ev = [...a, ...b][0]!;
    expect(ev.attempts).toBe(1);

    // While leased, nobody else can claim it.
    expect(await claimPurgeEvents(t.writer, 'it')).toEqual([]);

    // Failed purge: stays PENDING, error kept, retried after the delay (event NOT lost).
    await markPurgeFailed(t.writer, 'it', ev.id, 'cdn timeout', 0);
    const retry = await claimPurgeEvents(t.writer, 'it', { limit: 100 });
    expect(retry.map((e) => e.id)).toEqual([ev.id]);
    expect(retry[0]!.attempts).toBe(2);
    expect(await countPendingPurges(t.writer)).toBe(pending);

    // Delayed retry is not claimable yet.
    await markPurgeFailed(t.writer, 'it', ev.id, 'still down', 3_600_000);
    expect(await claimPurgeEvents(t.writer, 'it', { limit: 100 })).toEqual([]);

    await markPurged(t.writer, 'it', ev.id);
    expect(await countPendingPurges(t.writer)).toBe(pending - 1);
    const { rows } = await t.writer.query(
      'SELECT purge_status, purged_at, purge_last_error FROM publication_event WHERE id = $1',
      [ev.id],
    );
    expect(rows[0].purge_status).toBe('DONE');
    expect(rows[0].purged_at).not.toBeNull();
    // DONE is terminal.
    await expectPgError(
      t.owner.query(
        "UPDATE publication_event SET purge_status = 'PENDING', purged_at = NULL WHERE id = $1",
        [ev.id],
      ),
      RESTRICT_VIOLATION,
    );
  });

  it('an expired lease (crashed dispatcher) makes the event claimable again', async () => {
    const [ev] = await t.writer
      .query("SELECT id FROM publication_event WHERE purge_status = 'PENDING' LIMIT 1")
      .then((r) => r.rows as { id: string }[]);
    const id = Number(ev!.id);
    await t.writer.query(
      "UPDATE publication_event SET purge_next_attempt_at = now(), purge_lease_until = now() + interval '1 hour' WHERE id = $1",
      [id],
    );
    expect((await claimPurgeEvents(t.writer, 'it', { limit: 100 })).map((e) => e.id)).not.toContain(
      id,
    );
    await t.writer.query(
      "UPDATE publication_event SET purge_lease_until = now() - interval '1 second' WHERE id = $1",
      [id],
    );
    expect((await claimPurgeEvents(t.writer, 'it', { limit: 100 })).map((e) => e.id)).toContain(id);
  });
});
