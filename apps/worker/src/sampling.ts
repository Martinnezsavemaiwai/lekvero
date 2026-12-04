import { createHash } from 'node:crypto';
import { contentHash } from '@lekvero/db';
import type { EvidenceCoverage } from '@lekvero/db';
import { CHECKER_OBSERVABLE_CATEGORIES, checkTicket } from '@lekvero/shared';
import type { DrawResult, PrizeCategoryCode } from '@lekvero/shared';

/** GLO documents at most 10 numbers per checker call. */
export const MAX_SAMPLE = 10;

export interface EvidenceSample {
  readonly numbers: string[];
  /** Expected win categories per sampled number, from OUR matcher over the COMPLETE result. */
  readonly expected: Readonly<Record<string, PrizeCategoryCode[]>>;
  readonly coverage: EvidenceCoverage;
  /** Candidates dropped because they would win a category GLO's checker label is unknown for. */
  readonly skippedUnobservable: number;
}

/** Deterministic six-digit number #i for this draw content. */
function derive(seed: string, i: number): string {
  const h = createHash('sha256').update(`${seed}|${i}`).digest();
  return String(h.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

function bump(n: string, pos: number): string {
  const d = (Number(n[pos]) + 1) % 10;
  return `${n.slice(0, pos)}${d}${n.slice(pos + 1)}`;
}

/**
 * Pick up to MAX_SAMPLE numbers to ask GLO's own checker about.
 *
 * - Fully deterministic (seeded by draw date + content hash): same draw, same sample.
 * - Every candidate is classified against the COMPLETE result with the
 *   production matcher; a number is only "negative" if the matcher says it wins
 *   nothing, never because we made it up.
 * - Only numbers whose expected wins all have an OBSERVED GLO checker label are
 *   used: for any other category the verdict could not be compared.
 * - Mix: multi-prize and single-prize positives (where the draw offers them),
 *   near-miss and arbitrary negatives.
 */
export function buildEvidenceSample(draw: DrawResult, max = MAX_SAMPLE): EvidenceSample {
  const seed = `${draw.drawDate}|${contentHash(draw).toString('hex')}`;
  const published = (cat: PrizeCategoryCode) =>
    draw.prizes.find((p) => p.category === cat)?.numbers ?? [];

  const candidates: string[] = [];
  const push = (n: string) => {
    if (/^[0-9]{6}$/.test(n) && !candidates.includes(n)) candidates.push(n);
  };
  for (const n of [...published('first'), ...published('near1')]) push(n);
  published('last2').forEach((l2, k) => {
    for (let j = 0; j < 4; j++) push(`${derive(seed, 1000 + k * 10 + j).slice(0, 4)}${l2}`);
  });
  // near misses of the first prize (checked, not assumed, to be non-winning)
  for (const f of published('first')) {
    if (f.length === 6) for (const pos of [0, 2, 5]) push(bump(f, pos));
  }
  for (let i = 0; i < 400; i++) push(derive(seed, i));

  const classify = (n: string) => {
    const wins = checkTicket(draw, n).wins.map((w) => w.category);
    return { n, wins, observable: wins.every((c) => CHECKER_OBSERVABLE_CATEGORIES.has(c)) };
  };
  const all = candidates.map(classify);
  const skippedUnobservable = all.filter((c) => !c.observable).length;
  const usable = all.filter((c) => c.observable);
  const multi = usable.filter((c) => c.wins.length >= 2);
  const single = usable.filter((c) => c.wins.length === 1);
  const negative = usable.filter((c) => c.wins.length === 0);

  const chosen: typeof usable = [];
  const take = (pool: typeof usable, n: number, distinctCats = false) => {
    const seen = new Set<string>(distinctCats ? chosen.flatMap((c) => c.wins) : []);
    for (const c of pool) {
      if (n <= 0 || chosen.length >= max) return;
      if (chosen.includes(c)) continue;
      if (distinctCats && c.wins.every((w) => seen.has(w))) continue;
      chosen.push(c);
      c.wins.forEach((w) => seen.add(w));
      n--;
    }
  };
  take(multi, 2);
  take(single, 4, true);
  take(negative, 4);
  take(single, max); // top up with more positives, then negatives, until full
  take(negative, max);

  const numbers = chosen.map((c) => c.n);
  return {
    numbers,
    expected: Object.fromEntries(chosen.map((c) => [c.n, c.wins])),
    coverage: {
      positive: chosen.filter((c) => c.wins.length > 0).length,
      negative: chosen.filter((c) => c.wins.length === 0).length,
      multiPrize: chosen.filter((c) => c.wins.length >= 2).length,
      sampled: numbers.length,
    },
    skippedUnobservable,
  };
}
