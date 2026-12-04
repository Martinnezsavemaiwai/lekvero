/** CLI commands for M6: historical backfill and coverage reports. */
import { parseArgs } from 'node:util';
import { DEFAULT_MAX_REQUESTS, DEFAULT_STOP_AFTER_EMPTY, backfill } from './backfill';
import type { BackfillReport, SlotResult } from './backfill';
import { parseMonth } from './calendar';
import type { CliDeps } from './cli';
import { calendarReport, eraReport } from './reports';
import { UsageError, id } from './usage';

/** Before the earliest coverage GLO is expected to have (2008–2011, data-sources §6 q4). */
export const DEFAULT_BACKFILL_FROM = '2006-01';
export const MAX_REQUESTS_LIMIT = 1000;

export const HISTORY_USAGE = `  backfill [--from YYYY-MM] [--to YYYY-MM] [--direction desc|asc] [--max-requests N]
           [--stop-after-empty N] [--dry-run]
           (defaults: --from ${DEFAULT_BACKFILL_FROM}, --to this month, desc, ${DEFAULT_MAX_REQUESTS} requests,
            stop after ${DEFAULT_STOP_AFTER_EMPTY} empty slots; resumable, never publishes)
  report eras
  report calendar --year YYYY`;

/** Today in Asia/Bangkok as YYYY-MM-DD. */
export function ictDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function month(v: string | undefined, fallback: string, name: string): string {
  const m = v ?? fallback;
  try {
    parseMonth(m);
  } catch {
    throw new UsageError(`--${name} must be a month as YYYY-MM.`);
  }
  return m;
}

function bounded(v: string | undefined, fallback: number, name: string, min: number, max: number) {
  const n = v === undefined ? fallback : id(v, `--${name}`);
  if (n < min || n > max) throw new UsageError(`--${name} must be between ${min} and ${max}.`);
  return n;
}

function describeSlot(r: SlotResult): string {
  switch (r.status) {
    case 'known':
      return `draw ${r.drawDate} (already stored)`;
    case 'found':
      return `draw ${r.drawDate}: result_set ${r.resultSetId} ${r.resultStatus}${r.awaitingOperator ? ' (awaiting operator)' : ''}`;
    case 'empty':
      return 'no data on any candidate date';
    case 'not_yet':
      return 'candidate dates still in the future';
    case 'failed':
      return `${r.date} ${r.kind}: ${r.error}`;
    case 'planned':
      return r.pendingDates.length > 0
        ? `would probe ${r.pendingDates.join(', ')}`
        : 'nothing to probe yet (future dates)';
  }
}

export async function runBackfillCommand(
  args: (string | undefined)[],
  deps: CliDeps,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: args.filter((a): a is string => a !== undefined),
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      direction: { type: 'string' },
      'max-requests': { type: 'string' },
      'stop-after-empty': { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  });
  if (positionals.length > 0) throw new UsageError('backfill takes only options.');
  const today = ictDate((deps.now ?? (() => new Date()))());
  const from = month(values.from, DEFAULT_BACKFILL_FROM, 'from');
  const to = month(values.to, today.slice(0, 7), 'to');
  if (from > to) throw new UsageError(`--from ${from} is after --to ${to}.`);
  const direction = values.direction ?? 'desc';
  if (direction !== 'desc' && direction !== 'asc') {
    throw new UsageError('--direction must be desc or asc.');
  }
  const report: BackfillReport = await backfill(
    { pool: deps.pool, client: deps.client, actor: deps.actor, log: deps.log, today },
    {
      from,
      to,
      direction,
      maxRequests: bounded(
        values['max-requests'],
        DEFAULT_MAX_REQUESTS,
        'max-requests',
        1,
        MAX_REQUESTS_LIMIT,
      ),
      stopAfterEmpty: bounded(
        values['stop-after-empty'],
        DEFAULT_STOP_AFTER_EMPTY,
        'stop-after-empty',
        0,
        48,
      ),
      dryRun: values['dry-run'] ?? false,
    },
  );
  for (const r of report.slots) deps.out(`${r.slot}\t${r.status}\t${describeSlot(r)}`);
  deps.out(
    `${report.dryRun ? 'dry run: ' : ''}${report.requests} request(s); stopped: ${report.stoppedBecause}${report.stoppedBecause === 'failed' || report.stoppedBecause === 'budget' ? ' (run the same command again to resume)' : ''}`,
  );
  deps.out(JSON.stringify(report));
  return report.stoppedBecause === 'failed' ? 1 : 0;
}

export async function runReportCommand(
  args: (string | undefined)[],
  deps: CliDeps,
): Promise<number> {
  const [which, ...rest] = args;
  if (which === 'eras') {
    if (rest.some((a) => a !== undefined)) throw new UsageError('report eras takes no options.');
    const r = await eraReport(deps.pool);
    deps.out(`draws stored: ${r.draws} (${r.earliestDraw ?? '-'} .. ${r.latestDraw ?? '-'})`);
    deps.out(`first draw with last3f: ${r.firstLast3fDraw ?? 'none stored'}`);
    deps.out(
      `status: ${
        Object.entries(r.byStatus)
          .map(([s, n]) => `${s}=${n}`)
          .join(' ') || '-'
      }; published: ${r.published}`,
    );
    for (const e of r.eras) {
      deps.out(`era ${e.prizeStructure}: ${e.firstDraw} .. ${e.lastDraw} (${e.draws} draws)`);
    }
    for (const b of r.boundaries) {
      deps.out(`boundary ${b.from} -> ${b.to}: between ${b.lastBefore} and ${b.firstAfter}`);
    }
    for (const a of r.anomalies) deps.out(`ANOMALY ${a}`);
    if (r.offCalendarDraws.length > 0) {
      deps.out(`off-calendar draw dates: ${r.offCalendarDraws.join(', ')}`);
    }
    deps.out(`awaiting operator: ${r.awaitingOperator.length}`);
    deps.out(JSON.stringify(r));
    return 0;
  }
  if (which === 'calendar') {
    const { values, positionals } = parseArgs({
      args: rest.filter((a): a is string => a !== undefined),
      allowPositionals: true,
      options: { year: { type: 'string' } },
    });
    if (positionals.length > 0) throw new UsageError('report calendar takes only --year.');
    const year = bounded(values.year, Number.NaN, 'year', 1990, 2100);
    if (Number.isNaN(year)) throw new UsageError('--year is required.');
    const r = await calendarReport(deps.pool, year);
    for (const s of r.slots) {
      const detail =
        s.state === 'draw'
          ? `${s.drawDate} ${s.status}`
          : s.state === 'partial'
            ? `not yet probed: ${s.unprobed.join(', ')}`
            : '';
      deps.out(`${s.slot}\t${s.state}${detail ? `\t${detail}` : ''}`);
    }
    deps.out(JSON.stringify(r));
    return 0;
  }
  throw new UsageError('report eras | report calendar --year YYYY');
}
