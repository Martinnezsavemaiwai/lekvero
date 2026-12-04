import type { PrizeCategoryCode } from '../prize-categories';

/**
 * Reward labels returned by GLO's own checker (getcheckLotteryResult), mapped
 * to our category codes. ONLY labels actually observed in archived responses
 * are listed; anything else returns undefined so callers fail loudly instead
 * of guessing.
 */
const OBSERVED_LABELS: Readonly<Record<string, PrizeCategoryCode>> = Object.freeze({
  'รางวัลที่ 1': 'first',
  'รางวัลข้างเคียงรางวัลที่ 1': 'near1',
  'รางวัลเลขท้าย 2 ตัว': 'last2',
});

export function categoryFromGloRewardLabel(label: string): PrizeCategoryCode | undefined {
  return OBSERVED_LABELS[label];
}

/**
 * Categories whose GLO checker label has been observed. Only these can be
 * cross-checked: for any other category GLO's label is unknown, so a checker
 * verdict could not be compared and would count as a mismatch.
 */
export const CHECKER_OBSERVABLE_CATEGORIES: ReadonlySet<PrizeCategoryCode> = new Set(
  Object.values(OBSERVED_LABELS),
);

/** Reverse lookup, for building synthetic checker responses in tests. */
export function gloRewardLabelFor(category: PrizeCategoryCode): string | undefined {
  return Object.entries(OBSERVED_LABELS).find(([, c]) => c === category)?.[0];
}
