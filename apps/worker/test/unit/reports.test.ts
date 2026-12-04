import { describe, expect, it } from 'vitest';
import type { CoverageRow } from '@lekvero/db';
import { buildEraReport } from '../../src/reports';

const row = (
  drawDate: string,
  prizeStructure: string,
  over: Partial<CoverageRow> = {},
): CoverageRow => ({
  drawDate,
  resultSetId: 1,
  version: 1,
  status: 'VERIFIED',
  statusReason: null,
  isCurrent: true,
  prizeStructure,
  hasLast3f: prizeStructure.startsWith('MODERN'),
  ...over,
});

describe('buildEraReport', () => {
  it('is empty-safe', () => {
    expect(buildEraReport([])).toMatchObject({
      draws: 0,
      earliestDraw: null,
      latestDraw: null,
      firstLast3fDraw: null,
      eras: [],
      boundaries: [],
      byStatus: {},
    });
  });

  it('flags a structure that comes back, and draw dates off the calendar', () => {
    const r = buildEraReport([
      row('2014-12-30', 'LEGACY_LAST3X4'),
      row('2015-01-16', 'MODERN_FRONT3_BACK3'),
      row('2015-02-01', 'LEGACY_LAST3X4', {
        status: 'QUARANTINED',
        isCurrent: false,
        statusReason: 'x',
      }),
      row('2015-02-10', 'MODERN_FRONT3_BACK3'),
    ]);
    expect(r.boundaries).toHaveLength(3);
    expect(r.anomalies).toEqual([
      'LEGACY_LAST3X4 returns at 2015-02-01 after another structure; check these draws',
      'MODERN_FRONT3_BACK3 returns at 2015-02-10 after another structure; check these draws',
    ]);
    expect(r.offCalendarDraws).toEqual(['2015-02-10']); // 2014-12-30 belongs to slot 2015-01-A
    expect(r.byStatus).toEqual({ VERIFIED: 3, QUARANTINED: 1 });
    expect(r.published).toBe(3);
    expect(r.awaitingOperator).toEqual([
      { drawDate: '2015-02-01', resultSetId: 1, status: 'QUARANTINED', statusReason: 'x' },
    ]);
  });
});
