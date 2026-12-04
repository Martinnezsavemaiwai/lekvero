/**
 * Response schemas of the public API. They are the single source of the
 * OpenAPI document (openapi.ts) and the contract tests parse every response
 * with them, so the spec and the code cannot drift apart.
 */
import { z } from 'zod';
import { MATCH_TYPES, PRIZE_CATEGORY_CODES, PRIZE_STRUCTURE_CODES } from '@lekvero/shared';

const Baht = z
  .string()
  .regex(/^\d+\.\d{2}$/)
  .describe('Amount in baht, two decimals, as a string');
const IsoDate = z.iso.date();
const IsoTime = z.iso.datetime({ offset: true });

export const SourceSchema = z
  .object({
    code: z.string(),
    name: z.string(),
    url: z.string().nullable(),
    licence: z.string().nullable(),
    terms_url: z.string().nullable(),
    fetched_at: IsoTime,
  })
  .meta({ id: 'Source' });

export const PrizeSchema = z
  .object({
    category: z.enum(PRIZE_CATEGORY_CODES),
    name_th: z.string(),
    name_en: z.string(),
    match_type: z.enum(MATCH_TYPES),
    digits: z.number().int(),
    amount_baht: Baht.nullable().describe('Per ticket for this draw; null when not verified'),
    numbers: z.array(z.string().regex(/^\d{2,6}$/)),
  })
  .meta({ id: 'Prize' });

const DrawCommon = {
  draw_date: IsoDate,
  display_date_th: z.string().describe('Buddhist-Era date in Thai, e.g. "1 มีนาคม 2567"'),
  version: z.number().int().min(1),
  verification_status: z.literal('VERIFIED'),
  source: SourceSchema,
  attribution: z.string(),
};

export const DrawSchema = z
  .object({
    ...DrawCommon,
    prize_structure: z.enum(PRIZE_STRUCTURE_CODES),
    verified_at: IsoTime,
    corrected: z.boolean().describe('True when the published result was ever corrected'),
    prizes: z.array(PrizeSchema),
  })
  .meta({ id: 'Draw' });

export const DrawSummarySchema = z
  .object({
    draw_date: IsoDate,
    display_date_th: z.string(),
    version: z.number().int().min(1),
    verification_status: z.literal('VERIFIED'),
    prize_structure: z.enum(PRIZE_STRUCTURE_CODES),
    first_prize: z
      .string()
      .regex(/^\d{6}$/)
      .nullable(),
    corrected: z.boolean(),
  })
  .meta({ id: 'DrawSummary' });

export const DrawListSchema = z
  .object({
    items: z.array(DrawSummarySchema),
    next_cursor: z.string().nullable().describe('Pass as `cursor` for the next (older) page'),
    attribution: z.string(),
  })
  .meta({ id: 'DrawList' });

export const VersionsSchema = z
  .object({
    draw_date: IsoDate,
    versions: z.array(
      z.object({ version: z.number().int(), verified_at: IsoTime, is_current: z.boolean() }),
    ),
    corrections: z.array(
      z.object({
        from_version: z.number().int(),
        to_version: z.number().int(),
        detected_by: z.enum(['reconcile', 'validator', 'operator', 'public_report']),
        corrected_at: IsoTime,
      }),
    ),
    attribution: z.string(),
  })
  .meta({ id: 'Versions' });

export const CheckSchema = z
  .object({
    ...DrawCommon,
    results: z.array(
      z.object({
        number: z.string().regex(/^\d{6}$/),
        is_winner: z.boolean(),
        wins: z.array(
          z.object({
            category: z.enum(PRIZE_CATEGORY_CODES),
            matched_number: z.string(),
            amount_baht: Baht.nullable(),
          }),
        ),
        total_amount_baht: Baht.nullable().describe('Null when a winning amount is unknown'),
      }),
    ),
  })
  .meta({ id: 'CheckResult' });

export const PrizeCategoriesSchema = z
  .object({
    categories: z.array(
      z.object({
        code: z.enum(PRIZE_CATEGORY_CODES),
        name_th: z.string(),
        name_en: z.string(),
        match_type: z.enum(MATCH_TYPES),
        digits: z.number().int(),
      }),
    ),
    structures: z.array(
      z.object({
        code: z.enum(PRIZE_STRUCTURE_CODES),
        description: z.string(),
        expected_counts: z.record(z.string(), z.number().int()),
      }),
    ),
  })
  .meta({ id: 'PrizeCategories' });

export const HealthSchema = z
  .object({
    status: z.enum(['ok', 'degraded']),
    service: z.literal('lekvero-api'),
    database: z.enum(['ok', 'unavailable', 'not_configured']),
  })
  .meta({ id: 'Health' });

export const ProblemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    instance: z.string().optional(),
  })
  .meta({ id: 'Problem', description: 'RFC 9457 problem details' });
