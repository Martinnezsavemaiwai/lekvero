import { describe, expect, it } from 'vitest';
import { candidatesFor, monthsBetween, parseMonth, slotOf, slotsBetween } from '../../src/calendar';

describe('draw calendar planning', () => {
  it('slot A probes the 1st, 2nd, the end of the previous month, then the 3rd', () => {
    expect(candidatesFor('2025-01-A')).toEqual([
      '2025-01-01',
      '2025-01-02',
      '2024-12-31',
      '2024-12-30',
      '2025-01-03',
    ]);
    // leap and non-leap February end
    expect(candidatesFor('2024-03-A').slice(2, 4)).toEqual(['2024-02-29', '2024-02-28']);
    expect(candidatesFor('2023-03-A').slice(2, 4)).toEqual(['2023-02-28', '2023-02-27']);
    // a 30-day previous month
    expect(candidatesFor('2024-12-A').slice(2, 4)).toEqual(['2024-11-30', '2024-11-29']);
  });

  it('slot B probes the 16th, 17th, 15th, then the 18th', () => {
    expect(candidatesFor('2025-01-B')).toEqual([
      '2025-01-16',
      '2025-01-17',
      '2025-01-15',
      '2025-01-18',
    ]);
  });

  it('every candidate date belongs to exactly one slot', () => {
    const seen = new Map<string, string>();
    for (const slot of slotsBetween('2019-01', '2026-12', 'asc')) {
      for (const d of candidatesFor(slot)) {
        expect(seen.get(d), `${d} in ${slot} and ${seen.get(d)}`).toBeUndefined();
        seen.set(d, slot);
        expect(slotOf(d)).toBe(slot);
      }
    }
    expect(slotOf('2024-03-10')).toBeNull();
    expect(slotOf('2024-03-29')).toBeNull(); // not the end of February, not near the 16th
  });

  it('known GLO draw dates map to the expected slots', () => {
    expect(slotOf('2024-03-01')).toBe('2024-03-A');
    expect(slotOf('2025-01-17')).toBe('2025-01-B');
    expect(slotOf('2020-01-17')).toBe('2020-01-B');
    expect(slotOf('2020-12-30')).toBe('2021-01-A');
    expect(slotOf('2025-05-02')).toBe('2025-05-A');
  });

  it('lists months and slots in either direction, inclusive', () => {
    expect(monthsBetween('2024-11', '2025-02')).toEqual([
      '2024-11',
      '2024-12',
      '2025-01',
      '2025-02',
    ]);
    expect(slotsBetween('2024-12', '2025-01', 'desc')).toEqual([
      '2025-01-B',
      '2025-01-A',
      '2024-12-B',
      '2024-12-A',
    ]);
    expect(slotsBetween('2025-01', '2025-01', 'asc')).toEqual(['2025-01-A', '2025-01-B']);
  });

  it('rejects malformed or reversed months', () => {
    expect(() => parseMonth('2024-13')).toThrow(/YYYY-MM/);
    expect(() => parseMonth('24-01')).toThrow(/YYYY-MM/);
    expect(() => monthsBetween('2025-02', '2025-01')).toThrow(/after/);
    expect(() => candidatesFor('2025-01-C')).toThrow(/slot/);
  });
});
