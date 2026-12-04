/** Operator workflow through the real CLI: list, inspect, approve, reject, corrections, purge. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getCurrentResult } from '@lekvero/db';
import { dbFor } from '@lekvero/db';
import { World, RecordingPurger, byDateFixture, fixtureBytes, variantBody } from './world';

let w: World;
beforeAll(async () => {
  w = await new World().start('operator');
});
afterAll(() => w.stop());

const OP = [
  '--operator',
  'alice',
  '--reason',
  'Compared against the official GLO announcement PDF',
  '--evidence-ref',
  'glo-pdf:sha256:feedface',
];

async function ingestDate(date: string, body: Buffer) {
  w.serve(date, body);
  const cli = w.cli(w.client());
  expect(await cli.run('ingest', 'date', date)).toBe(0);
  return JSON.parse(cli.out.at(-1)!) as {
    resultSetId: number;
    resultStatus: string;
    version: number;
  };
}

/** Reads the exact flags `review inspect` tells the operator to pass back. */
async function inspect(id: number) {
  const cli = w.cli(w.client());
  expect(await cli.run('review', 'inspect', String(id))).toBe(0);
  const text = cli.out.join('\n');
  return {
    text,
    hash: /--content-hash ([0-9a-f]{64})/.exec(text)?.[1],
    current: /--expect-current (\S+)/.exec(text)?.[1],
  };
}

describe('first publication', () => {
  const date = '2024-03-01';
  let rsId: number;

  it('review list / inspect show evidence, blockers and the exact approve command', async () => {
    rsId = (await ingestDate(date, byDateFixture(date))).resultSetId;
    const list = w.cli(w.client());
    expect(await list.run('review', 'list', '--status', 'VALIDATED')).toBe(0);
    expect(list.out.join('\n')).toMatch(
      new RegExp(`^${rsId}\\t${date}\\tv1\\tVALIDATED\\tchecker:PASS`, 'm'),
    );

    const i = await inspect(rsId);
    expect(i.text).toMatch(/OFFICIAL_EVIDENCE\/glo_checker_crosscheck: PASS by system:worker/);
    expect(i.text).toMatch(/raw payload \d+: HTTP 200, \d+ bytes, sha256 [0-9a-f]{64}/);
    expect(i.current).toBe('none');
    expect(i.text).not.toMatch(/NOT approvable/);
  });

  it('refuses to act without operator identity, reason, evidence ref or the reviewed token', async () => {
    const i = await inspect(rsId);
    const base = ['--content-hash', i.hash!, '--expect-current', 'none'];
    const cli = w.cli(w.client());
    expect(await cli.run('approve', String(rsId), ...OP)).toBe(2); // token missing
    expect(
      await cli.run('approve', String(rsId), '--reason', 'long enough reason here', ...base),
    ).toBe(2);
    expect(
      await cli.run(
        'approve',
        String(rsId),
        '--operator',
        'system:worker',
        '--reason',
        'a long enough reason',
        '--evidence-ref',
        'x',
        ...base,
      ),
    ).toBe(1); // system identities are not operators
    expect(
      await cli.run(
        'approve',
        String(rsId),
        '--operator',
        'alice',
        '--reason',
        'short',
        '--evidence-ref',
        'x',
        ...base,
      ),
    ).toBe(1);
    expect(await cli.run('approve', 'abc', ...OP, ...base)).toBe(2);
    expect(await cli.run('frobnicate')).toBe(2);
    const state = await w.one<{ s: string }>(
      'SELECT verification_status AS s FROM result_set WHERE id = $1',
      [rsId],
    );
    expect(state.s).toBe('VALIDATED');
  });

  it('approve commits first; the purge runs only after the commit, and a failed purge loses nothing', async () => {
    const i = await inspect(rsId);
    const purger = new RecordingPurger();
    let pointerWhenPurged: number | null = null;
    purger.onPurge = async () => {
      // observed from a SEPARATE connection: the publication must already be committed
      const { rows } = await w.db.owner.query<{ c: string | null }>(
        "SELECT current_result_set_id AS c FROM draw WHERE draw_date = '2024-03-01'",
      );
      pointerWhenPurged = rows[0]!.c === null ? null : Number(rows[0]!.c);
    };
    purger.failNext = 1;
    const cli = w.cli(w.client(), purger);
    expect(
      await cli.run(
        'approve',
        String(rsId),
        ...OP,
        '--content-hash',
        i.hash!,
        '--expect-current',
        'none',
      ),
    ).toBe(0);
    expect(cli.out.join('\n')).toMatch(/purge: 0 done, 1 queued for retry/);
    expect(pointerWhenPurged).toBe(rsId);

    // approval stands even though the purge failed; the event is still queued
    const draw = await w.one<{ c: string; s: string }>(
      "SELECT current_result_set_id AS c, status AS s FROM draw WHERE draw_date = '2024-03-01'",
    );
    expect(draw).toEqual({ c: String(rsId), s: 'PUBLISHED' });
    const ev = await w.one<{
      purge_status: string;
      purge_last_error: string;
      purge_attempts: number;
    }>('SELECT purge_status, purge_last_error, purge_attempts FROM publication_event');
    expect(ev).toMatchObject({ purge_status: 'PENDING', purge_attempts: 1 });
    expect(ev.purge_last_error).toMatch(/simulated cdn outage/);

    // retry later (backoff elapsed) → delivered exactly once more, then DONE
    await w.q('UPDATE publication_event SET purge_next_attempt_at = now()');
    const retry = w.cli(w.client(), purger);
    expect(await retry.run('purge', 'run')).toBe(0);
    expect(JSON.parse(retry.out.at(-1)!)).toEqual({ claimed: 1, purged: 1, failed: 0 });
    expect(purger.events).toHaveLength(1);
    expect(purger.events[0]).toMatchObject({
      kind: 'PUBLISH',
      drawDate: '2024-03-01',
      fromResultSetId: null,
    });
    const again = w.cli(w.client(), purger);
    await again.run('purge', 'run');
    expect(JSON.parse(again.out.at(-1)!)).toMatchObject({ claimed: 0 });

    // the public reader sees it only now
    const current = await getCurrentResult(dbFor(w.db.reader), '2024-03-01');
    expect(current?.verificationStatus).toBe('VERIFIED');
  });

  it('re-ingesting a published result is a no-op: evidence is not asked again for a terminal result', async () => {
    const cli = w.cli(w.client());
    expect(await cli.run('ingest', 'date', date)).toBe(0);
    expect(JSON.parse(cli.out[0]!)).toMatchObject({
      status: 'ok',
      outcome: 'unchanged',
      resultStatus: 'VERIFIED',
      evidence: { status: 'terminal' },
      awaitingOperator: false,
    });
  });

  it('review list can be filtered and says so when empty; purge needs a purger', async () => {
    const cli = w.cli(w.client());
    expect(await cli.run('review', 'list', '--date', '1999-01-01')).toBe(0);
    expect(cli.out).toEqual(['(none)']);
    expect(await cli.run('purge', 'run')).toBe(2);
  });

  it('ingest latest through the CLI', async () => {
    w.latest = fixtureBytes('live/latest/2026-11-16.json');
    const cli = w.cli(w.client());
    expect(await cli.run('ingest', 'latest')).toBe(0);
    expect(JSON.parse(cli.out[0]!)).toMatchObject({ status: 'ok', drawDate: '2026-11-16' });
    w.checker = { type: 'agree' };
  });

  it('a second approval of the same result set is refused', async () => {
    const i = await inspect(rsId);
    const cli = w.cli(w.client());
    expect(
      await cli.run(
        'approve',
        String(rsId),
        ...OP,
        '--content-hash',
        i.hash ?? 'x',
        '--expect-current',
        String(rsId),
      ),
    ).toBe(1);
    expect(cli.err.join('\n')).toMatch(/status is VERIFIED/);
  });
});

describe('corrections', () => {
  const date = '2024-12-16';
  let v1: number;

  it('a changed upstream result is a quarantined candidate; approving it records previous and new versions', async () => {
    v1 = (await ingestDate(date, byDateFixture(date))).resultSetId;
    const i1 = await inspect(v1);
    const c1 = w.cli(w.client());
    expect(
      await c1.run(
        'approve',
        String(v1),
        ...OP,
        '--content-hash',
        i1.hash!,
        '--expect-current',
        'none',
      ),
    ).toBe(0);

    const v2 = await ingestDate(date, variantBody(date, '123456'));
    expect(v2).toMatchObject({ version: 2, resultStatus: 'QUARANTINED' });
    const i2 = await inspect(v2.resultSetId);
    expect(i2.current).toBe(String(v1));
    expect(i2.text).toMatch(/differences from the current version:\n\s+fifth:/);
    expect(i2.text).toMatch(/123456/);
    expect(i2.text).toMatch(new RegExp(`correct with:\\n\\s+correct ${v2.resultSetId} `));
    expect(i2.text).not.toMatch(/approve with:/);

    // `approve` is for first publication only: it refuses to replace a published result
    const wrong = w.cli(w.client());
    expect(
      await wrong.run(
        'approve',
        String(v2.resultSetId),
        ...OP,
        '--content-hash',
        i2.hash!,
        '--expect-current',
        i2.current!,
      ),
    ).toBe(1);
    expect(wrong.err.join('\n')).toMatch(/InvalidStateError.*already published.*use `correct`/);

    const c2 = w.cli(w.client());
    expect(
      await c2.run(
        'correct',
        String(v2.resultSetId),
        ...OP,
        '--content-hash',
        i2.hash!,
        '--expect-current',
        i2.current!,
        '--detected-by',
        'operator',
      ),
    ).toBe(0);
    const out = JSON.parse(c2.out[0]!) as {
      kind: string;
      previousCurrentResultSetId: number;
      newCurrentResultSetId: number;
    };
    expect(out).toMatchObject({
      kind: 'CORRECTION',
      previousCurrentResultSetId: v1,
      newCurrentResultSetId: v2.resultSetId,
    });
    const audit = await w.one<{
      before: { current_result_set_id: number };
      after: { current_result_set_id: number };
    }>(
      `SELECT before, after FROM audit_log WHERE entity_type = 'draw' AND action = 'draw.set_current'
        ORDER BY id DESC LIMIT 1`,
    );
    expect(audit.before.current_result_set_id).toBe(v1);
    expect(audit.after.current_result_set_id).toBe(v2.resultSetId);
    const ev = await w.one<{ kind: string }>(
      'SELECT kind FROM publication_event WHERE to_result_set_id = $1',
      [v2.resultSetId],
    );
    expect(ev.kind).toBe('CORRECTION');
    const corr = await w.one<{ detected_by: string; approved_by: string; reason: string }>(
      'SELECT detected_by, approved_by, reason FROM correction WHERE to_result_set_id = $1',
      [v2.resultSetId],
    );
    expect(corr).toEqual({
      detected_by: 'operator',
      approved_by: 'alice',
      reason: 'Compared against the official GLO announcement PDF',
    });
  });

  it('`correct` refuses a draw that was never published and points to `approve`', async () => {
    const d = '2015-01-16';
    const r = await ingestDate(d, byDateFixture(d));
    const i = await inspect(r.resultSetId);
    expect(i.text).toMatch(/approve with:/);
    const cli = w.cli(w.client());
    // the CLI does not even accept "none" as the current version for a correction
    expect(
      await cli.run(
        'correct',
        String(r.resultSetId),
        ...OP,
        '--content-hash',
        i.hash!,
        '--expect-current',
        'none',
      ),
    ).toBe(2);
    // and the database refuses a correction of a never-published draw whatever the token says
    expect(
      await cli.run(
        'correct',
        String(r.resultSetId),
        ...OP,
        '--content-hash',
        i.hash!,
        '--expect-current',
        String(r.resultSetId),
      ),
    ).toBe(1);
    expect(cli.err.join('\n')).toMatch(/never been published.*use `approve`/);
    const state = await w.one<{ s: string; c: string | null }>(
      `SELECT rs.verification_status AS s, d.current_result_set_id AS c
         FROM result_set rs JOIN draw d ON d.id = rs.draw_id WHERE rs.id = $1`,
      [r.resultSetId],
    );
    expect(state).toEqual({ s: 'VALIDATED', c: null });
  });

  it('a stale candidate cannot be approved by accident', async () => {
    const d = '2025-01-17';
    const base = await ingestDate(d, byDateFixture(d));
    const ib = await inspect(base.resultSetId);
    expect(
      await w
        .cli(w.client())
        .run(
          'approve',
          String(base.resultSetId),
          ...OP,
          '--content-hash',
          ib.hash!,
          '--expect-current',
          'none',
        ),
    ).toBe(0);

    const v2 = await ingestDate(d, variantBody(d, '111111'));
    const reviewed = await inspect(v2.resultSetId); // operator looks at v2 …
    const v3 = await ingestDate(d, variantBody(d, '222222')); // … upstream changes again

    const stale = w.cli(w.client());
    expect(
      await stale.run(
        'correct',
        String(v2.resultSetId),
        ...OP,
        '--content-hash',
        reviewed.hash!,
        '--expect-current',
        reviewed.current!,
      ),
    ).toBe(1);
    expect(stale.err.join('\n')).toMatch(/StaleCandidateError.*version 3 is newer/);
    const inspectStale = await inspect(v2.resultSetId);
    expect(inspectStale.text).toMatch(/NOT approvable:\n\s+- stale: version 3 is newer/);

    // the operator rejects the superseded candidate, then approves the live one
    const rej = w.cli(w.client());
    expect(
      await rej.run(
        'reject',
        String(v2.resultSetId),
        '--operator',
        'alice',
        '--reason',
        'superseded by a newer upstream version',
        '--content-hash',
        reviewed.hash!,
      ),
    ).toBe(0);
    const i3 = await inspect(v3.resultSetId);
    expect(
      await w
        .cli(w.client())
        .run(
          'correct',
          String(v3.resultSetId),
          ...OP,
          '--content-hash',
          i3.hash!,
          '--expect-current',
          i3.current!,
        ),
    ).toBe(0);
    const cur = await w.one<{ c: string }>(
      'SELECT current_result_set_id AS c FROM draw WHERE draw_date = $1',
      [d],
    );
    expect(cur.c).toBe(String(v3.resultSetId));
    // rejecting again is refused: terminal
    expect(
      await w
        .cli(w.client())
        .run(
          'reject',
          String(v2.resultSetId),
          '--operator',
          'alice',
          '--reason',
          'second rejection attempt',
          '--content-hash',
          reviewed.hash!,
        ),
    ).toBe(1);
  });

  it('rejection is audited with identity and reason', async () => {
    const d = '2020-01-17';
    const r = await ingestDate(d, byDateFixture(d));
    const i = await inspect(r.resultSetId);
    const cli = w.cli(w.client());
    expect(
      await cli.run(
        'reject',
        String(r.resultSetId),
        '--operator',
        'bob',
        '--reason',
        'numbers differ from the announcement',
        '--content-hash',
        i.hash!,
      ),
    ).toBe(0);
    const review = await w.one<{
      outcome: string;
      performed_by: string;
      details: { notes: string; decision: string };
    }>(
      "SELECT outcome, performed_by, details FROM verification_check WHERE result_set_id = $1 AND check_kind = 'OPERATOR_REVIEW'",
      [r.resultSetId],
    );
    expect(review).toMatchObject({ outcome: 'FAIL', performed_by: 'bob' });
    expect(review.details).toMatchObject({
      decision: 'reject',
      notes: 'numbers differ from the announcement',
    });
    const audit = await w.q<{ action: string; after: { status: string } }>(
      "SELECT action, after FROM audit_log WHERE entity_type = 'result_set' AND entity_id = $1 ORDER BY id",
      [String(r.resultSetId)],
    );
    expect(audit.at(-1)).toMatchObject({
      action: 'result_set.status',
      after: { status: 'REJECTED' },
    });
  });
});

describe('logging', () => {
  it('never logs payload bodies, sensitive headers or credentials', async () => {
    w.byDate.set('2019-09-09', {
      type: 'status',
      status: 502,
      body: 'BODY-MARKER-<html>secret page</html>',
      headers: { 'set-cookie': 'sid=COOKIE-MARKER', 'x-api-key': 'KEY-MARKER' },
    });
    const cli = w.cli(w.client({ retry: { maxAttempts: 1 } }));
    expect(await cli.run('ingest', 'date', '2019-09-09')).toBe(1);
    const logs = w.logs.join('');
    expect(logs).toContain('ingest failed'); // it did log...
    for (const secret of [
      'BODY-MARKER',
      'COOKIE-MARKER',
      'KEY-MARKER',
      new URL(w.db.writerUrl).password,
    ]) {
      expect(logs).not.toContain(secret);
    }
    for (const line of w.logs) expect(() => JSON.parse(line)).not.toThrow(); // structured
  });
});
