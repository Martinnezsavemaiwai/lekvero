import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { coverageSufficient } from '@lekvero/db';
import {
  CHECKER_OBSERVABLE_CATEGORIES,
  GloByDateEnvelopeSchema,
  GloLatestEnvelopeSchema,
  checkTicket,
  mapGloDraw,
} from '@lekvero/shared';
import type { DrawResult } from '@lekvero/shared';
import { buildEvidenceSample, MAX_SAMPLE } from '../../src/sampling';

const FX = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../fixtures/glo/v1/live');
const byDate = (d: string): DrawResult =>
  mapGloDraw(
    GloByDateEnvelopeSchema.parse(
      JSON.parse(readFileSync(join(FX, `result-by-date/${d}.json`), 'utf8')),
    ).response!.result,
  );
const latest = (): DrawResult =>
  mapGloDraw(
    GloLatestEnvelopeSchema.parse(
      JSON.parse(readFileSync(join(FX, 'latest/2026-11-16.json'), 'utf8')),
    ).response,
  );

const DRAWS: [string, () => DrawResult][] = [
  ...[
    '2011-02-01',
    '2013-02-01',
    '2015-01-16',
    '2020-01-17',
    '2024-03-01',
    '2024-12-16',
    '2025-01-17',
  ].map((d) => [d, () => byDate(d)] as [string, () => DrawResult]),
  ['2026-11-16 (latest)', latest],
];

describe.each(DRAWS)('evidence sample for %s', (_name, load) => {
  const draw = load();
  const s = buildEvidenceSample(draw);

  it('is deterministic and bounded', () => {
    expect(buildEvidenceSample(draw)).toEqual(s);
    expect(s.numbers.length).toBeGreaterThan(0);
    expect(s.numbers.length).toBeLessThanOrEqual(MAX_SAMPLE);
    expect(new Set(s.numbers).size).toBe(s.numbers.length);
    expect(s.numbers.every((n) => /^[0-9]{6}$/.test(n))).toBe(true);
  });

  it('expected outcomes are computed by the real matcher over the COMPLETE result', () => {
    for (const n of s.numbers) {
      expect(s.expected[n]).toEqual(checkTicket(draw, n).wins.map((w) => w.category));
    }
  });

  it('negatives really win nothing; positives only win categories GLO labels are known for', () => {
    for (const n of s.numbers) {
      const wins = checkTicket(draw, n).wins.map((w) => w.category);
      if (wins.length > 0)
        expect(wins.every((c) => CHECKER_OBSERVABLE_CATEGORIES.has(c))).toBe(true);
    }
    const negatives = s.numbers.filter((n) => !checkTicket(draw, n).isWinner);
    expect(negatives.length).toBe(s.coverage.negative);
  });

  it('covers both winning and non-winning numbers, and reports coverage honestly', () => {
    expect(coverageSufficient(s.coverage)).toBe(true);
    expect(s.coverage.sampled).toBe(s.numbers.length);
    expect(s.coverage.positive + s.coverage.negative).toBe(s.numbers.length);
    expect(s.coverage.multiPrize).toBe(
      s.numbers.filter((n) => (s.expected[n]?.length ?? 0) >= 2).length,
    );
  });
});

describe('multi-prize and near-miss cases', () => {
  it('includes a multi-prize ticket when the draw offers one (first prize also ending in a last-2 number)', () => {
    const base = byDate('2024-03-01');
    const first = base.prizes.find((p) => p.category === 'first')!.numbers[0]!;
    // SYNTHETIC: make the draw's last-2 number equal the first prize's last two digits
    const draw: DrawResult = {
      ...base,
      prizes: base.prizes.map((p) =>
        p.category === 'last2' ? { ...p, numbers: [first.slice(4)] } : p,
      ),
    };
    const s = buildEvidenceSample(draw);
    expect(s.numbers).toContain(first);
    expect(s.expected[first]).toEqual(['first', 'last2']);
    expect(s.coverage.multiPrize).toBeGreaterThanOrEqual(1);
  });

  it('reports zero multi-prize coverage when none exists, instead of inventing one', () => {
    const s = buildEvidenceSample(byDate('2024-03-01'));
    expect(s.coverage.multiPrize).toBe(0);
  });

  it('never samples a number that wins a category without an observed checker label', () => {
    const draw = byDate('2024-03-01');
    const third = draw.prizes.find((p) => p.category === 'third')!.numbers[0]!;
    expect(checkTicket(draw, third).wins.some((w) => w.category === 'third')).toBe(true);
    expect(buildEvidenceSample(draw).numbers).not.toContain(third);
    expect(buildEvidenceSample(draw).skippedUnobservable).toBeGreaterThan(0);
  });

  it('a fabricated "losing" number is not assumed losing: a near-miss that actually wins is excluded from negatives', () => {
    const base = byDate('2024-03-01');
    const first = base.prizes.find((p) => p.category === 'first')!.numbers[0]!;
    // SYNTHETIC: make the first prize's last digit +1 variant a real last-2 winner
    const nearMiss = `${first.slice(0, 5)}${(Number(first[5]) + 1) % 10}`;
    const draw: DrawResult = {
      ...base,
      prizes: base.prizes.map((p) =>
        p.category === 'last2' ? { ...p, numbers: [nearMiss.slice(4)] } : p,
      ),
    };
    const s = buildEvidenceSample(draw);
    expect(checkTicket(draw, nearMiss).isWinner).toBe(true);
    const negatives = s.numbers.filter((n) => !checkTicket(draw, n).isWinner);
    expect(negatives).not.toContain(nearMiss);
    expect(s.coverage.negative).toBe(negatives.length);
  });

  it('a different content gives a different (still deterministic) sample', () => {
    const a = buildEvidenceSample(byDate('2024-03-01'));
    const b = buildEvidenceSample(byDate('2024-12-16'));
    expect(a.numbers).not.toEqual(b.numbers);
  });
});
