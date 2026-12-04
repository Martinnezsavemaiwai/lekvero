import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PublicDraw, PublicDrawSummary, PublicHistory } from '@lekvero/db';
import { GloByDateEnvelopeSchema, mapGloDraw } from '@lekvero/shared';
import type { DrawResult } from '@lekvero/shared';
import type { DrawRepository, ListQuery } from '../../src/repository';

const FIXTURES = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../fixtures/glo/v1/live/result-by-date',
);

/** Archived GLO by-date response, mapped to the canonical draw. */
export function fixtureDraw(date: string): DrawResult {
  const env = GloByDateEnvelopeSchema.parse(
    JSON.parse(readFileSync(join(FIXTURES, `${date}.json`), 'utf8')),
  );
  return mapGloDraw(env.response!.result);
}

let nextId = 100;
export function publicDraw(
  result: DrawResult,
  opts: { version?: number; corrections?: number } = {},
): PublicDraw {
  return {
    stored: {
      resultSetId: nextId++,
      drawDate: result.drawDate,
      version: opts.version ?? 1,
      verificationStatus: 'VERIFIED',
      statusReason: null,
      isCurrent: true,
      result,
    },
    verifiedAt: new Date('2026-11-20T10:00:00Z'),
    provenance: {
      sourceCode: 'glo_api',
      sourceName: 'Government Lottery Office (GLO) public API',
      sourceUrl: 'https://www.glo.or.th/api',
      licence: 'Creative Commons Non-Commercial (Any)',
      termsUrl: null,
      fetchedAt: new Date('2026-11-16T16:30:00Z'),
    },
    corrections: opts.corrections ?? 0,
  };
}

/** In-memory repository over published draws (what the DB would return). */
export class FakeRepo implements DrawRepository {
  readonly calls: string[] = [];
  isReady = true;
  failWith: Error | null = null;

  constructor(readonly draws: PublicDraw[]) {}

  private guard(call: string) {
    this.calls.push(call);
    if (this.failWith) throw this.failWith;
  }

  async latest() {
    this.guard('latest');
    return (
      [...this.draws].sort((a, b) => b.stored.drawDate.localeCompare(a.stored.drawDate))[0] ?? null
    );
  }
  async byDate(d: string) {
    this.guard(`byDate:${d}`);
    return this.draws.find((x) => x.stored.drawDate === d) ?? null;
  }
  async list(q: ListQuery): Promise<PublicDrawSummary[]> {
    this.guard('list');
    return [...this.draws]
      .sort((a, b) => b.stored.drawDate.localeCompare(a.stored.drawDate))
      .filter((x) => q.year === undefined || x.stored.drawDate.startsWith(`${q.year}-`))
      .filter((x) => q.before === undefined || x.stored.drawDate < q.before)
      .slice(0, q.limit)
      .map((x) => ({
        drawDate: x.stored.drawDate,
        resultSetId: x.stored.resultSetId,
        version: x.stored.version,
        prizeStructure: x.stored.result.prizeStructure,
        firstPrize: x.stored.result.prizes.find((p) => p.category === 'first')?.numbers[0] ?? null,
        corrections: x.corrections,
      }));
  }
  async history(d: string): Promise<PublicHistory | null> {
    this.guard(`history:${d}`);
    const x = this.draws.find((y) => y.stored.drawDate === d);
    if (!x) return null;
    return {
      drawDate: d,
      versions: [
        {
          resultSetId: x.stored.resultSetId,
          version: x.stored.version,
          verifiedAt: x.verifiedAt,
          isCurrent: true,
        },
      ],
      corrections: [],
    };
  }
  async ready() {
    return this.isReady;
  }
}
