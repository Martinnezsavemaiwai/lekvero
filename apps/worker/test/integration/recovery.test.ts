/**
 * Failure recovery between raw storage, validation/import, evidence recording,
 * publication and purge. A failure is injected at one SQL statement; the
 * pipeline must leave a consistent state and be repairable by simply re-running.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingest } from '../../src/ingest';
import type { IngestDeps } from '../../src/ingest';
import { dispatchPurges } from '../../src/purge';
import { RecordingPurger, World, byDateFixture, failOnce, rejectsInjected } from './world';

let w: World;
beforeAll(async () => {
  w = await new World().start('recovery');
});
afterAll(() => w.stop());

const deps = (): IngestDeps => ({
  pool: w.db.writer,
  client: w.client(),
  actor: 'it-worker',
  log: w.logger(),
});
const lower = (s: string) => s.toLowerCase();

describe('ingestion boundaries', () => {
  it('crash after raw storage, before the import: raw is kept, nothing half-written, re-run completes', async () => {
    const date = '2024-03-01';
    w.serve(date, byDateFixture(date));
    const restore = failOnce(w, (sql) => lower(sql).includes('insert into "result_set"'));
    await rejectsInjected(ingest(deps(), { kind: 'date', date }));
    restore();

    const raws = await w.q("SELECT id FROM raw_payload WHERE endpoint LIKE '%getLotteryResult'");
    expect(raws).toHaveLength(1);
    expect(await w.q('SELECT 1 FROM result_set')).toHaveLength(0);
    expect(await w.q('SELECT 1 FROM prize_number')).toHaveLength(0); // import tx rolled back whole
    const run = await w.one<{ status: string; stats: { phase: string } }>(
      'SELECT status, stats FROM import_run ORDER BY id DESC LIMIT 1',
    );
    expect(run).toMatchObject({ status: 'FAILED', stats: { phase: 'unexpected' } });

    const r = await ingest(deps(), { kind: 'date', date });
    expect(r).toMatchObject({ status: 'ok', outcome: 'created', version: 1 });
    expect(
      await w.q("SELECT id FROM raw_payload WHERE endpoint LIKE '%getLotteryResult'"),
    ).toHaveLength(1);
  });

  it('crash while recording evidence: the import survives and a re-run adds only the evidence', async () => {
    const date = '2025-01-17';
    w.serve(date, byDateFixture(date));
    const restore = failOnce(
      w,
      (sql, params) =>
        lower(sql).includes('insert into "verification_check"') &&
        params.includes('OFFICIAL_EVIDENCE'),
    );
    await rejectsInjected(ingest(deps(), { kind: 'date', date }));
    restore();

    const rs = await w.one<{ id: string; s: string }>(
      `SELECT rs.id, rs.verification_status AS s FROM result_set rs JOIN draw d ON d.id = rs.draw_id WHERE d.draw_date = $1`,
      [date],
    );
    expect(rs.s).toBe('VALIDATED');
    expect(
      await w.q(
        "SELECT 1 FROM verification_check WHERE result_set_id = $1 AND check_kind = 'OFFICIAL_EVIDENCE'",
        [rs.id],
      ),
    ).toHaveLength(0);

    const r = await ingest(deps(), { kind: 'date', date });
    expect(r).toMatchObject({
      status: 'ok',
      outcome: 'unchanged',
      resultSetId: Number(rs.id),
      evidence: { status: 'recorded', outcome: 'PASS' },
    });
    expect(
      await w.q(
        'SELECT 1 FROM result_set rs JOIN draw d ON d.id = rs.draw_id WHERE d.draw_date = $1',
        [date],
      ),
    ).toHaveLength(1);
  });

  it('crash between recording a FAIL and quarantining: both roll back together, the re-run redoes both', async () => {
    const date = '2024-12-16';
    w.serve(date, byDateFixture(date));
    w.checker = { type: 'tamper', fn: (v) => ({ ...v, statusType: v.statusType === 1 ? 2 : 1 }) };
    const restore = failOnce(
      w,
      (sql, params) => lower(sql).includes('update "result_set"') && params.includes('QUARANTINED'),
    );
    await rejectsInjected(ingest(deps(), { kind: 'date', date }));
    restore();
    const mid = await w.one<{ s: string; n: string }>(
      `SELECT rs.verification_status AS s,
              (SELECT count(*) FROM verification_check c WHERE c.result_set_id = rs.id AND c.check_kind = 'OFFICIAL_EVIDENCE') AS n
         FROM result_set rs JOIN draw d ON d.id = rs.draw_id WHERE d.draw_date = $1`,
      [date],
    );
    expect(mid).toEqual({ s: 'VALIDATED', n: '0' }); // no FAIL evidence without its quarantine

    const r = await ingest(deps(), { kind: 'date', date });
    expect(r).toMatchObject({
      status: 'ok',
      resultStatus: 'QUARANTINED',
      evidence: { outcome: 'FAIL', quarantined: true },
    });
    w.checker = { type: 'agree' };
  });
});

describe('publication and purge boundaries', () => {
  it('crash while writing the outbox event rolls the whole approval back; retrying publishes once', async () => {
    const date = '2024-03-01';
    const rs = await w.one<{ id: string }>(
      `SELECT rs.id FROM result_set rs JOIN draw d ON d.id = rs.draw_id WHERE d.draw_date = $1`,
      [date],
    );
    const cli0 = w.cli(w.client());
    await cli0.run('review', 'inspect', rs.id);
    const text = cli0.out.join('\n');
    const hash = /--content-hash ([0-9a-f]{64})/.exec(text)![1]!;
    const approve = () =>
      w
        .cli(w.client())
        .run(
          'approve',
          rs.id,
          '--operator',
          'alice',
          '--reason',
          'checked against the PDF announcement',
          '--evidence-ref',
          'glo-pdf:sha256:abc',
          '--content-hash',
          hash,
          '--expect-current',
          'none',
        );

    const restore = failOnce(w, (sql) => lower(sql).includes('insert into "publication_event"'));
    await rejectsInjected(approve());
    restore();
    const after = await w.one<{ s: string; c: string | null }>(
      `SELECT rs.verification_status AS s, d.current_result_set_id AS c
         FROM result_set rs JOIN draw d ON d.id = rs.draw_id WHERE rs.id = $1`,
      [rs.id],
    );
    expect(after).toEqual({ s: 'VALIDATED', c: null });
    expect(await w.q('SELECT 1 FROM publication_event')).toHaveLength(0);
    expect(
      await w.q(
        "SELECT 1 FROM verification_check WHERE result_set_id = $1 AND check_kind = 'OPERATOR_REVIEW'",
        [rs.id],
      ),
    ).toHaveLength(0);

    expect(await approve()).toBe(0);
    expect(await w.q('SELECT 1 FROM publication_event')).toHaveLength(1);
  });

  it('crash after a successful purge but before marking it done: delivered again (at-least-once), then DONE', async () => {
    const purger = new RecordingPurger();
    const log = w.logger();
    const restore = failOnce(
      w,
      (sql) => lower(sql).includes('update publication_event') && lower(sql).includes("'done'"),
    );
    // markPurged fails → treated as a failed delivery and queued for retry
    const first = await dispatchPurges({ pool: w.db.writer, actor: 'it', log, purger });
    restore();
    expect(first).toMatchObject({ claimed: 1, purged: 0, failed: 1 });
    expect(purger.events).toHaveLength(1); // the CDN WAS purged

    await w.q(
      'UPDATE publication_event SET purge_next_attempt_at = now(), purge_lease_until = NULL',
    );
    const second = await dispatchPurges({ pool: w.db.writer, actor: 'it', log, purger });
    expect(second).toMatchObject({ claimed: 1, purged: 1, failed: 0 });
    expect(purger.events).toHaveLength(2); // idempotent purger required
    const ev = await w.one<{ purge_status: string }>('SELECT purge_status FROM publication_event');
    expect(ev.purge_status).toBe('DONE');
  });
});
