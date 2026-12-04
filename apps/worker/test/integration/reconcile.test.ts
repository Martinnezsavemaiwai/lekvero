/** `reconcile`: re-fetch recently published draws and surface upstream changes for an operator. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ReconcileReport } from '../../src/reconcile';
import { World, byDateFixture, fixtureBytes, variantBody } from './world';

let w: World;
beforeAll(async () => {
  w = await new World().start('reconcile');
});
afterAll(() => w.stop());

const PUBLISHED = ['2025-01-17', '2024-12-16', '2024-03-01']; // newest first
const UNPUBLISHED = '2020-01-17';

async function ingestDate(date: string, body: Buffer): Promise<number> {
  w.serve(date, body);
  const cli = w.cli(w.client());
  expect(await cli.run('ingest', 'date', date)).toBe(0);
  return (JSON.parse(cli.out.at(-1)!) as { resultSetId: number }).resultSetId;
}

async function publish(date: string): Promise<number> {
  const id = await ingestDate(date, byDateFixture(date));
  const cli = w.cli(w.client());
  await cli.run('review', 'inspect', String(id));
  const hash = /--content-hash ([0-9a-f]{64})/.exec(cli.out.join('\n'))![1]!;
  const approve = w.cli(w.client());
  expect(
    await approve.run(
      'approve',
      String(id),
      '--operator',
      'alice',
      '--reason',
      'compared against the official PDF',
      '--evidence-ref',
      'glo-pdf:sha256:abc',
      '--content-hash',
      hash,
      '--expect-current',
      'none',
    ),
  ).toBe(0);
  return id;
}

async function reconcile(...args: string[]) {
  const cli = w.cli(w.client({ retry: { maxAttempts: 1 } }));
  const code = await cli.run('reconcile', ...args);
  return { code, cli, report: JSON.parse(cli.out.at(-1)!) as ReconcileReport };
}

const counts = () =>
  w.one<{ versions: string; corrections: string; events: string }>(
    `SELECT (SELECT count(*) FROM result_set) AS versions,
            (SELECT count(*) FROM correction) AS corrections,
            (SELECT count(*) FROM publication_event) AS events`,
  );

const current: Record<string, number> = {};

beforeAll(async () => {
  for (const d of PUBLISHED) current[d] = await publish(d);
  await ingestDate(UNPUBLISHED, byDateFixture(UNPUBLISHED)); // awaiting operator, never published
});

describe('reconcile', () => {
  it('unchanged upstream: re-fetches only published draws, newest first, and writes no result', async () => {
    const before = await counts();
    const runsBefore = await w.one<{ n: string }>(
      "SELECT count(*) AS n FROM import_run WHERE trigger = 'reconcile'",
    );
    const checkerBefore = w.checkerCalls;

    const { code, report, cli } = await reconcile();
    expect(code).toBe(0);
    expect(report.checked).toBe(3);
    expect(report.draws.map((d) => [d.drawDate, d.status])).toEqual(
      PUBLISHED.map((d) => [d, 'unchanged']),
    );
    expect(cli.out.join('\n')).toMatch(/^2025-01-17\tunchanged\b/m);

    expect(await counts()).toEqual(before);
    expect(w.checkerCalls).toBe(checkerBefore); // terminal results are never re-checked
    const runs = await w.q<{ status: string }>(
      "SELECT status FROM import_run WHERE trigger = 'reconcile' ORDER BY id",
    );
    expect(runs.length - Number(runsBefore.n)).toBe(3);
    expect(runs.every((r) => r.status === 'SUCCEEDED')).toBe(true);
  });

  it('--limit picks the most recently published draws', async () => {
    const { code, report } = await reconcile('--limit', '2');
    expect(code).toBe(0);
    expect(report.draws.map((d) => d.drawDate)).toEqual(PUBLISHED.slice(0, 2));
  });

  it('a changed upstream result becomes a quarantined candidate; nothing is published by itself', async () => {
    const date = '2024-12-16';
    w.serve(date, variantBody(date, '654321'));
    const before = await counts();

    const { code, report, cli } = await reconcile();
    expect(code).toBe(0);
    const entry = report.draws.find((d) => d.drawDate === date)!;
    if (entry.status !== 'candidate') throw new Error(`expected a candidate, got ${entry.status}`);
    expect(entry).toMatchObject({
      status: 'candidate',
      newVersion: true,
      version: 2,
      resultStatus: 'QUARANTINED',
      currentResultSetId: current[date],
    });
    expect(cli.out.join('\n')).toContain(`review inspect ${entry.resultSetId}`);

    const after = await counts();
    expect(Number(after.versions)).toBe(Number(before.versions) + 1);
    expect(after.corrections).toBe(before.corrections);
    expect(after.events).toBe(before.events);
    const ptr = await w.one<{ c: string }>(
      'SELECT current_result_set_id AS c FROM draw WHERE draw_date = $1',
      [date],
    );
    expect(Number(ptr.c)).toBe(current[date]);

    // the next reconcile reports the same pending candidate without creating another version
    const again = await reconcile();
    expect(again.report.draws.find((d) => d.drawDate === date)).toMatchObject({
      status: 'candidate',
      newVersion: false,
      resultSetId: entry.resultSetId,
    });
    expect((await counts()).versions).toBe(after.versions);
  });

  it('upstream failures are reported per draw and do not stop the others', async () => {
    w.byDate.set('2025-01-17', { type: 'status', status: 502 });
    w.serve('2024-03-01', fixtureBytes('live/result-by-date/2024-03-05.null.json'));
    const before = await counts();

    const { code, report } = await reconcile();
    expect(code).toBe(1);
    expect(report.draws.map((d) => [d.drawDate, d.status])).toEqual([
      ['2025-01-17', 'failed'],
      ['2024-12-16', 'candidate'],
      ['2024-03-01', 'missing_upstream'],
    ]);
    expect(await counts()).toEqual(before);
    for (const d of PUBLISHED) {
      const ptr = await w.one<{ c: string }>(
        'SELECT current_result_set_id AS c FROM draw WHERE draw_date = $1',
        [d],
      );
      expect(Number(ptr.c)).toBe(current[d]);
    }
  });

  it('with nothing published it says so', async () => {
    const empty = await new World().start('reconcile_empty');
    try {
      const cli = empty.cli(empty.client());
      expect(await cli.run('reconcile')).toBe(0);
      expect(JSON.parse(cli.out.at(-1)!)).toMatchObject({ checked: 0, draws: [] });
      expect(cli.out[0]).toBe('(no published draws)');
    } finally {
      await empty.stop();
    }
  });
});
