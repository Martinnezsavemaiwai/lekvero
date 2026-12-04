/** M6 backfill: calendar probing, resume, budget, failures, dry run and reports. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BackfillReport } from '../../src/backfill';
import type { CalendarReport, EraReport } from '../../src/reports';
import { World, byDateFixture, fixtureBytes } from './world';

let w: World;
const NULL_BODY = fixtureBytes('live/result-by-date/2024-03-05.null.json');
/** A fixed "today" (ICT) so the default --to and the future cut-off are deterministic. */
const NOW = () => new Date('2026-12-04T05:00:00Z');

beforeAll(async () => {
  w = await new World().start('backfill');
  w.byDateFallback = { type: 'body', body: NULL_BODY }; // GLO answers "no data" for non-draw dates
});
afterAll(() => w.stop());

async function run(args: string[], opts: { now?: () => Date } = {}) {
  const cli = w.cli(w.client({ retry: { maxAttempts: 1 } }), undefined, opts.now ?? NOW);
  const asked = w.byDateRequests.length;
  const code = await cli.run('backfill', ...args);
  return {
    code,
    cli,
    asked: w.byDateRequests.slice(asked),
    report: JSON.parse(cli.out.at(-1)!) as BackfillReport,
  };
}

const probes = (where = 'TRUE') =>
  w.q<{ d: string; slot: string; outcome: string }>(
    `SELECT probe_date::text AS d, slot, outcome FROM calendar_probe WHERE ${where} ORDER BY id`,
  );

describe('backfill', () => {
  it('walks back slot by slot, stops each slot at its draw, and publishes nothing', async () => {
    w.serve('2025-01-17', byDateFixture('2025-01-17'));
    w.serve('2024-12-16', byDateFixture('2024-12-16'));

    const { code, report, asked, cli } = await run([
      '--from',
      '2024-12',
      '--to',
      '2025-01',
      '--stop-after-empty',
      '0',
    ]);
    expect(code).toBe(0);
    expect(report.stoppedBecause).toBe('completed');
    expect(asked).toEqual([
      // 2025-01-B: the 16th has no draw, the 17th has (early exit: 15th and 18th never asked)
      '2025-01-16',
      '2025-01-17',
      // 2025-01-A: no draw on any candidate
      '2025-01-01',
      '2025-01-02',
      '2024-12-31',
      '2024-12-30',
      '2025-01-03',
      // 2024-12-B: found on the 16th
      '2024-12-16',
      // 2024-12-A
      '2024-12-01',
      '2024-12-02',
      '2024-11-30',
      '2024-11-29',
      '2024-12-03',
    ]);
    expect(report.requests).toBe(13);
    expect(report.slots.map((s) => [s.slot, s.status])).toEqual([
      ['2025-01-B', 'found'],
      ['2025-01-A', 'empty'],
      ['2024-12-B', 'found'],
      ['2024-12-A', 'empty'],
    ]);
    expect(report.slots[0]).toMatchObject({
      drawDate: '2025-01-17',
      resultStatus: 'VALIDATED',
      awaitingOperator: true,
    });
    expect(cli.out.join('\n')).toMatch(
      /^2025-01-B\tfound\tdraw 2025-01-17: result_set \d+ VALIDATED/m,
    );

    const p = await probes();
    expect(p).toHaveLength(13);
    expect(p.filter((r) => r.outcome === 'FOUND').map((r) => r.d)).toEqual([
      '2025-01-17',
      '2024-12-16',
    ]);
    const runs = await w.one<{ n: string }>(
      "SELECT count(*) AS n FROM import_run WHERE trigger = 'backfill'",
    );
    expect(Number(runs.n)).toBe(13);
    const published = await w.one<{ n: string }>(
      'SELECT count(*) AS n FROM draw WHERE current_result_set_id IS NOT NULL',
    );
    expect(Number(published.n)).toBe(0); // an operator still has to approve every draw
    // only real draws create draw rows; "no data" dates leave nothing behind but the probe
    const draws = await w.q<{ d: string }>('SELECT draw_date::text AS d FROM draw ORDER BY 1');
    expect(draws.map((r) => r.d)).toEqual(['2024-12-16', '2025-01-17']);
  });

  it('resumes: a second run asks nothing that was already answered', async () => {
    const { code, report, asked } = await run([
      '--from',
      '2024-12',
      '--to',
      '2025-01',
      '--stop-after-empty',
      '0',
    ]);
    expect(code).toBe(0);
    expect(asked).toEqual([]);
    expect(report.slots.map((s) => [s.slot, s.status])).toEqual([
      ['2025-01-B', 'known'],
      ['2025-01-A', 'empty'],
      ['2024-12-B', 'known'],
      ['2024-12-A', 'empty'],
    ]);
  });

  it('stops at the request budget; the same command continues where it stopped', async () => {
    w.serve('2024-03-01', byDateFixture('2024-03-01'));
    const args = ['--from', '2024-02', '--to', '2024-03', '--stop-after-empty', '0'];
    const first = await run([...args, '--max-requests', '3']);
    expect(first.code).toBe(0);
    expect(first.report.stoppedBecause).toBe('budget');
    expect(first.asked).toEqual(['2024-03-16', '2024-03-17', '2024-03-15']);
    expect(first.cli.out.join('\n')).toMatch(/stopped: budget \(run the same command again/);

    const second = await run(args);
    expect(second.report.stoppedBecause).toBe('completed');
    expect(second.asked[0]).toBe('2024-03-18'); // picks up exactly where the budget ran out
    expect(second.asked).toContain('2024-03-01');
    expect(second.asked).not.toContain('2024-03-02'); // early exit after the 1st
    expect(second.report.slots.map((s) => [s.slot, s.status])).toEqual([
      ['2024-03-B', 'empty'],
      ['2024-03-A', 'found'],
      ['2024-02-B', 'empty'],
      ['2024-02-A', 'empty'],
    ]);
  });

  it('a failure stops the run with exit 1, is recorded, and the date is asked again on resume', async () => {
    w.byDate.set('2020-01-16', { type: 'status', status: 502 });
    const args = ['--from', '2020-01', '--to', '2020-01', '--stop-after-empty', '0'];
    const failed = await run(args);
    expect(failed.code).toBe(1);
    expect(failed.report.stoppedBecause).toBe('failed');
    expect(failed.asked).toEqual(['2020-01-16']);
    expect(failed.report.slots).toEqual([
      expect.objectContaining({ slot: '2020-01-B', status: 'failed', date: '2020-01-16' }),
    ]);
    expect(await probes("probe_date = '2020-01-16'")).toEqual([
      { d: '2020-01-16', slot: '2020-01-B', outcome: 'FAILED' },
    ]);

    // GLO recovers
    w.byDate.delete('2020-01-16');
    w.serve('2020-01-17', byDateFixture('2020-01-17'));
    const resumed = await run(args);
    expect(resumed.code).toBe(0);
    expect(resumed.asked.slice(0, 2)).toEqual(['2020-01-16', '2020-01-17']);
    expect(resumed.report.slots[0]).toMatchObject({ status: 'found', drawDate: '2020-01-17' });
    // append-only: the failure stays on record next to the later answer
    expect((await probes("probe_date = '2020-01-16'")).map((r) => r.outcome)).toEqual([
      'FAILED',
      'NO_DATA',
    ]);
  });

  it('stops after N consecutive empty slots (coverage ended)', async () => {
    const { code, report, asked } = await run([
      '--from',
      '2006-01',
      '--to',
      '2008-12',
      '--stop-after-empty',
      '2',
    ]);
    expect(code).toBe(0);
    expect(report.stoppedBecause).toBe('coverage_ended');
    expect(report.slots.map((s) => s.slot)).toEqual(['2008-12-B', '2008-12-A']);
    expect(asked).toHaveLength(9);
  });

  it('never asks about a date after today (ICT)', async () => {
    // 2023-06-16 17:30 ICT
    const now = () => new Date('2023-06-16T10:30:00Z');
    const { report, asked } = await run(['--from', '2023-06', '--stop-after-empty', '0'], { now });
    expect(report.to).toBe('2023-06');
    expect(asked).toEqual([
      '2023-06-16',
      '2023-06-15',
      '2023-06-01',
      '2023-06-02',
      '2023-05-31',
      '2023-05-30',
      '2023-06-03',
    ]);
    expect(report.slots.map((s) => [s.slot, s.status])).toEqual([
      ['2023-06-B', 'not_yet'],
      ['2023-06-A', 'empty'],
    ]);
  });

  it('dry run plans the pending dates and touches nothing', async () => {
    const before = await w.one<{ runs: string; probes: string }>(
      'SELECT (SELECT count(*) FROM import_run) AS runs, (SELECT count(*) FROM calendar_probe) AS probes',
    );
    const { code, report, asked, cli } = await run([
      '--from',
      '2024-12',
      '--to',
      '2025-02',
      '--dry-run',
    ]);
    expect(code).toBe(0);
    expect(asked).toEqual([]);
    expect(report).toMatchObject({ dryRun: true, requests: 0 });
    expect(report.slots).toEqual([
      {
        slot: '2025-02-B',
        status: 'planned',
        pendingDates: ['2025-02-16', '2025-02-17', '2025-02-15', '2025-02-18'],
      },
      {
        slot: '2025-02-A',
        status: 'planned',
        pendingDates: ['2025-02-01', '2025-02-02', '2025-01-31', '2025-01-30', '2025-02-03'],
      },
      { slot: '2025-01-B', status: 'known', drawDate: '2025-01-17' },
      { slot: '2025-01-A', status: 'empty' },
      { slot: '2024-12-B', status: 'known', drawDate: '2024-12-16' },
      { slot: '2024-12-A', status: 'empty' },
    ]);
    expect(cli.out.join('\n')).toMatch(/^dry run: 0 request\(s\)/m);
    expect(
      await w.one(
        'SELECT (SELECT count(*) FROM import_run) AS runs, (SELECT count(*) FROM calendar_probe) AS probes',
      ),
    ).toEqual(before);
  });

  it('the public API role cannot read the probe log, and the log is append-only', async () => {
    await expect(w.db.reader.query('SELECT 1 FROM calendar_probe')).rejects.toThrow(
      /permission denied/,
    );
    await expect(w.db.writer.query('UPDATE calendar_probe SET detail = NULL')).rejects.toThrow();
    await expect(w.db.writer.query('DELETE FROM calendar_probe')).rejects.toThrow();
    await expect(w.db.owner.query('DELETE FROM calendar_probe')).rejects.toThrow(/lekvero/);
    await expect(w.db.owner.query('TRUNCATE calendar_probe')).rejects.toThrow(/lekvero/);
  });
});

describe('reports', () => {
  it('report calendar shows each slot of a year: draw, empty, or not probed', async () => {
    const cli = w.cli(w.client());
    expect(await cli.run('report', 'calendar', '--year', '2025')).toBe(0);
    const r = JSON.parse(cli.out.at(-1)!) as CalendarReport;
    expect(r.slots.slice(0, 3)).toEqual([
      { slot: '2025-01-A', state: 'empty' },
      { slot: '2025-01-B', state: 'draw', drawDate: '2025-01-17', status: 'VALIDATED' },
      { slot: '2025-02-A', state: 'unprobed' },
    ]);
    expect(r.slots).toHaveLength(24);
    expect(cli.out[1]).toBe('2025-01-B\tdraw\t2025-01-17 VALIDATED');
  });

  it('report eras finds the earliest draw, the first last3f draw and the structure boundary', async () => {
    // add three legacy-era draws (archived GLO fixtures)
    for (const d of ['2011-02-01', '2013-02-01', '2015-01-16']) {
      w.serve(d, byDateFixture(d));
      expect(await w.cli(w.client()).run('ingest', 'date', d)).toBe(0);
    }
    const cli = w.cli(w.client());
    expect(await cli.run('report', 'eras')).toBe(0);
    const r = JSON.parse(cli.out.at(-1)!) as EraReport;
    expect(r).toMatchObject({
      draws: 7,
      earliestDraw: '2011-02-01',
      latestDraw: '2025-01-17',
      firstLast3fDraw: '2020-01-17',
      published: 0,
      anomalies: [],
      offCalendarDraws: [],
    });
    expect(r.eras).toEqual([
      {
        prizeStructure: 'LEGACY_LAST3X4',
        firstDraw: '2011-02-01',
        lastDraw: '2015-01-16',
        draws: 3,
      },
      {
        prizeStructure: 'MODERN_FRONT3_BACK3',
        firstDraw: '2020-01-17',
        lastDraw: '2025-01-17',
        draws: 4,
      },
    ]);
    expect(r.boundaries).toEqual([
      {
        from: 'LEGACY_LAST3X4',
        to: 'MODERN_FRONT3_BACK3',
        lastBefore: '2015-01-16',
        firstAfter: '2020-01-17',
      },
    ]);
    expect(r.awaitingOperator).toHaveLength(7);
    const text = cli.out.join('\n');
    expect(text).toMatch(
      /boundary LEGACY_LAST3X4 -> MODERN_FRONT3_BACK3: between 2015-01-16 and 2020-01-17/,
    );
    expect(text).toMatch(/first draw with last3f: 2020-01-17/);
  });
});
