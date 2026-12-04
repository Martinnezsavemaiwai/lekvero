import type { PublicDraw, PublicDrawSummary, PublicHistory } from '@lekvero/db';
import { PRIZE_CATEGORIES, PRIZE_STRUCTURES, PRIZE_CATEGORY_CODES } from '@lekvero/shared';
import type { CheckResult, PrizeStructureCode } from '@lekvero/shared';
import type { z } from 'zod';
import type {
  CheckSchema,
  DrawSchema,
  DrawSummarySchema,
  PrizeCategoriesSchema,
  VersionsSchema,
} from './schemas';

/** Shown with every draw (system design §5; licence terms still unconfirmed, see docs/legal). */
export const ATTRIBUTION =
  'ข้อมูลผลสลากจากสำนักงานสลากกินแบ่งรัฐบาล (GLO, www.glo.or.th). Results data from the Government Lottery Office of Thailand. Informational only: always confirm with GLO before claiming a prize.';

const thaiDate = new Intl.DateTimeFormat('th-TH-u-ca-buddhist', {
  timeZone: 'UTC',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

/** "2024-03-01" → "1 มีนาคม 2567" (Buddhist Era). */
export function displayDateTh(isoDate: string): string {
  return thaiDate.format(new Date(`${isoDate}T00:00:00Z`));
}

function source(d: PublicDraw) {
  const p = d.provenance;
  return {
    code: p.sourceCode,
    name: p.sourceName,
    url: p.sourceUrl,
    licence: p.licence,
    terms_url: p.termsUrl,
    fetched_at: p.fetchedAt.toISOString(),
  };
}

function common(d: PublicDraw) {
  return {
    draw_date: d.stored.drawDate,
    display_date_th: displayDateTh(d.stored.drawDate),
    version: d.stored.version,
    verification_status: 'VERIFIED' as const,
    source: source(d),
    attribution: ATTRIBUTION,
  };
}

export function presentDraw(d: PublicDraw): z.infer<typeof DrawSchema> {
  return {
    ...common(d),
    prize_structure: d.stored.result.prizeStructure,
    verified_at: d.verifiedAt.toISOString(),
    corrected: d.corrections > 0,
    prizes: d.stored.result.prizes.map((p) => {
      const def = PRIZE_CATEGORIES[p.category];
      return {
        category: p.category,
        name_th: def.nameTh,
        name_en: def.nameEn,
        match_type: def.matchType,
        digits: def.digits,
        amount_baht: p.amountBaht,
        numbers: [...p.numbers],
      };
    }),
  };
}

export function presentSummary(s: PublicDrawSummary): z.infer<typeof DrawSummarySchema> {
  return {
    draw_date: s.drawDate,
    display_date_th: displayDateTh(s.drawDate),
    version: s.version,
    verification_status: 'VERIFIED',
    prize_structure: s.prizeStructure as PrizeStructureCode,
    first_prize: s.firstPrize,
    corrected: s.corrections > 0,
  };
}

export function presentHistory(h: PublicHistory): z.infer<typeof VersionsSchema> {
  return {
    draw_date: h.drawDate,
    versions: h.versions.map((v) => ({
      version: v.version,
      verified_at: v.verifiedAt.toISOString(),
      is_current: v.isCurrent,
    })),
    corrections: h.corrections.map((c) => ({
      from_version: c.fromVersion,
      to_version: c.toVersion,
      detected_by: c.detectedBy as 'reconcile' | 'validator' | 'operator' | 'public_report',
      corrected_at: c.correctedAt.toISOString(),
    })),
    attribution: ATTRIBUTION,
  };
}

export function presentCheck(
  d: PublicDraw,
  results: readonly CheckResult[],
): z.infer<typeof CheckSchema> {
  return {
    ...common(d),
    results: results.map((r) => ({
      number: r.ticket,
      is_winner: r.isWinner,
      wins: r.wins.map((w) => ({
        category: w.category,
        matched_number: w.matchedNumber,
        amount_baht: w.amountBaht,
      })),
      total_amount_baht: r.totalAmountBaht,
    })),
  };
}

export function presentPrizeCategories(): z.infer<typeof PrizeCategoriesSchema> {
  return {
    categories: PRIZE_CATEGORY_CODES.map((c) => {
      const def = PRIZE_CATEGORIES[c];
      return {
        code: c,
        name_th: def.nameTh,
        name_en: def.nameEn,
        match_type: def.matchType,
        digits: def.digits,
      };
    }),
    structures: Object.values(PRIZE_STRUCTURES).map((s) => ({
      code: s.code,
      description: s.description,
      expected_counts: { ...s.expectedCounts } as Record<string, number>,
    })),
  };
}
