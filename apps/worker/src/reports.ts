import { listCoverage, listLatestProbes } from '@lekvero/db';
import type { CoverageRow } from '@lekvero/db';
import type pg from 'pg';
import { candidatesFor, slotOf, slotsBetween } from './calendar';
import type { Slot } from './calendar';

export interface EraSegment {
  readonly prizeStructure: string;
  readonly firstDraw: string;
  readonly lastDraw: string;
  readonly draws: number;
}

export interface EraReport {
  readonly draws: number;
  readonly earliestDraw: string | null;
  readonly latestDraw: string | null;
  /** First stored draw that has front-three (`last3f`) numbers (data-sources §6 q6). */
  readonly firstLast3fDraw: string | null;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly published: number;
  /** Consecutive runs of one prize structure, oldest first. */
  readonly eras: readonly EraSegment[];
  /** Structure changes between neighbouring stored draws. */
  readonly boundaries: readonly {
    readonly from: string;
    readonly to: string;
    readonly lastBefore: string;
    readonly firstAfter: string;
  }[];
  /** A structure that comes back after another one: worth a manual look. */
  readonly anomalies: readonly string[];
  /** Draws whose date is not a candidate of any calendar slot. */
  readonly offCalendarDraws: readonly string[];
  /** Imported but not decided: an operator must approve, correct or reject them. */
  readonly awaitingOperator: readonly Pick<
    CoverageRow,
    'drawDate' | 'resultSetId' | 'status' | 'statusReason'
  >[];
}

/** Era-boundary detection over everything stored (pure over `rows`; exported for tests). */
export function buildEraReport(rows: readonly CoverageRow[]): EraReport {
  const eras: { prizeStructure: string; firstDraw: string; lastDraw: string; draws: number }[] = [];
  for (const r of rows) {
    const last = eras.at(-1);
    if (last && last.prizeStructure === r.prizeStructure) {
      last.lastDraw = r.drawDate;
      last.draws++;
    } else {
      eras.push({
        prizeStructure: r.prizeStructure,
        firstDraw: r.drawDate,
        lastDraw: r.drawDate,
        draws: 1,
      });
    }
  }
  const boundaries = eras.slice(1).map((e, i) => ({
    from: eras[i]!.prizeStructure,
    to: e.prizeStructure,
    lastBefore: eras[i]!.lastDraw,
    firstAfter: e.firstDraw,
  }));
  const seen = new Set<string>();
  const anomalies: string[] = [];
  for (const e of eras) {
    if (seen.has(e.prizeStructure)) {
      anomalies.push(
        `${e.prizeStructure} returns at ${e.firstDraw} after another structure; check these draws`,
      );
    }
    seen.add(e.prizeStructure);
  }
  const byStatus: Record<string, number> = {};
  for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  return {
    draws: rows.length,
    earliestDraw: rows[0]?.drawDate ?? null,
    latestDraw: rows.at(-1)?.drawDate ?? null,
    firstLast3fDraw: rows.find((r) => r.hasLast3f)?.drawDate ?? null,
    byStatus,
    published: rows.filter((r) => r.isCurrent).length,
    eras,
    boundaries,
    anomalies,
    offCalendarDraws: rows.filter((r) => slotOf(r.drawDate) === null).map((r) => r.drawDate),
    awaitingOperator: rows
      .filter((r) => r.status === 'VALIDATED' || r.status === 'QUARANTINED')
      .map(({ drawDate, resultSetId, status, statusReason }) => ({
        drawDate,
        resultSetId,
        status,
        statusReason,
      })),
  };
}

export async function eraReport(pool: pg.Pool): Promise<EraReport> {
  return buildEraReport(await listCoverage(pool));
}

export type CalendarSlotState =
  | {
      readonly slot: Slot;
      readonly state: 'draw';
      readonly drawDate: string;
      readonly status: string;
    }
  | { readonly slot: Slot; readonly state: 'empty' }
  | { readonly slot: Slot; readonly state: 'partial'; readonly unprobed: readonly string[] }
  | { readonly slot: Slot; readonly state: 'unprobed' };

export interface CalendarReport {
  readonly year: number;
  readonly slots: readonly CalendarSlotState[];
}

/** What is known about each slot of a year: a stored draw, all candidates empty, or still open. */
export async function calendarReport(pool: pg.Pool, year: number): Promise<CalendarReport> {
  const y = String(year).padStart(4, '0');
  const slots = slotsBetween(`${y}-01`, `${y}-12`, 'asc');
  const coverage = await listCoverage(pool);
  const draws = new Map(coverage.map((r) => [r.drawDate, r]));
  const probes = new Map(
    (await listLatestProbes(pool, { fromSlot: slots[0]!, toSlot: slots.at(-1)! })).map((p) => [
      p.probeDate,
      p.outcome,
    ]),
  );
  return {
    year,
    slots: slots.map((slot): CalendarSlotState => {
      const candidates = candidatesFor(slot);
      const drawn = candidates.map((d) => draws.get(d)).find((r) => r !== undefined);
      if (drawn) return { slot, state: 'draw', drawDate: drawn.drawDate, status: drawn.status };
      const unprobed = candidates.filter((d) => probes.get(d) !== 'NO_DATA');
      if (unprobed.length === 0) return { slot, state: 'empty' };
      if (unprobed.length === candidates.length) return { slot, state: 'unprobed' };
      return { slot, state: 'partial', unprobed };
    }),
  };
}
