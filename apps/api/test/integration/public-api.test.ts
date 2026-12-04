/**
 * M7: the public API against real PostgreSQL 17, connected as lekvero_reader
 * (the role the API runs as). Only current, VERIFIED result sets may leak out.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { approveCorrection } from '@lekvero/db';
import {
  PERMISSION_DENIED,
  expectPgError,
  fixtureDraw,
  freshDatabase,
  importDraw,
  variant,
  verifyWithEvidence,
} from '@lekvero/db/testing';
import type { TestDb } from '@lekvero/db/testing';
import { checkTicket } from '@lekvero/shared';
import { buildApp } from '../../src/app';
import { pgRepository } from '../../src/repository';
import {
  CheckSchema,
  DrawListSchema,
  DrawSchema,
  HealthSchema,
  VersionsSchema,
} from '../../src/schemas';

let t: TestDb;
let app: FastifyInstance;
const ids: Record<string, number> = {};

const get = (url: string) => app.inject({ method: 'GET', url });

beforeAll(async () => {
  t = await freshDatabase('public_api');

  // Published from the archived GLO bytes.
  const d0301 = fixtureDraw('2024-03-01');
  const a = await importDraw(t, d0301.draw, { body: d0301.bytes });
  await verifyWithEvidence(t, a.resultSetId);
  ids.d0301 = a.resultSetId;

  // Imported and validated, never verified: must stay invisible.
  await importDraw(t, fixtureDraw('2024-12-16').draw);

  // Published v1, then corrected to v2.
  const d0117 = fixtureDraw('2025-01-17').draw;
  const v1 = await importDraw(t, d0117);
  await verifyWithEvidence(t, v1.resultSetId);
  const v2 = await importDraw(t, variant(d0117, '000001'));
  await verifyWithEvidence(t, v2.resultSetId, true);
  await approveCorrection(t.writer, 'operator:alice', {
    toResultSetId: v2.resultSetId,
    reason: 'internal note that must not be published',
    detectedBy: 'reconcile',
    approvedBy: 'alice',
  });
  ids.v1 = v1.resultSetId;
  ids.v2 = v2.resultSetId;

  // Published v1 with a quarantined candidate v2 waiting for review.
  const d0117b = fixtureDraw('2020-01-17').draw;
  const p1 = await importDraw(t, d0117b);
  await verifyWithEvidence(t, p1.resultSetId);
  const q2 = await importDraw(t, variant(d0117b, '000002'));
  expect(q2).toMatchObject({ status: 'QUARANTINED' });
  ids.p1 = p1.resultSetId;

  app = buildApp(
    { LOG_LEVEL: 'silent', RATE_LIMIT_BURST: 10_000, RATE_LIMIT_PER_SECOND: 10_000 },
    { repo: pgRepository(t.reader), now: () => new Date('2026-12-04T05:00:00Z') },
  );
});
afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe('public API over PostgreSQL (as lekvero_reader)', () => {
  it('health reports the database', async () => {
    const res = await get('/api/v1/health');
    expect(res.statusCode).toBe(200);
    expect(HealthSchema.parse(res.json())).toMatchObject({ status: 'ok', database: 'ok' });
  });

  it('a published draw comes with its source from the provenance view', async () => {
    const res = await get('/api/v1/draws/2024-03-01');
    expect(res.statusCode).toBe(200);
    expect(res.headers.etag).toBe(`"rs${ids.d0301}"`);
    const d = DrawSchema.parse(res.json());
    expect(d).toMatchObject({
      draw_date: '2024-03-01',
      version: 1,
      verification_status: 'VERIFIED',
      corrected: false,
      source: { code: 'glo_api', fetched_at: '2026-11-16T16:30:00.000Z' },
    });
    expect(d.source.name).toMatch(/GLO|Government Lottery Office/);
    expect(d.prizes.find((p) => p.category === 'first')!.numbers).toEqual(
      fixtureDraw('2024-03-01').draw.prizes.find((p) => p.category === 'first')!.numbers,
    );
  });

  it('validated but unverified results are not published', async () => {
    expect((await get('/api/v1/draws/2024-12-16')).statusCode).toBe(404);
    expect((await get('/api/v1/draws/2024-12-16/versions')).statusCode).toBe(404);
    expect((await get('/api/v1/draws/2024-12-16/check?numbers=123456')).statusCode).toBe(404);
  });

  it('latest is the newest published draw, after its correction', async () => {
    const d = DrawSchema.parse((await get('/api/v1/draws/latest')).json());
    expect(d).toMatchObject({ draw_date: '2025-01-17', version: 2, corrected: true });
    expect(d.prizes.find((p) => p.category === 'fifth')!.numbers[0]).toBe('000001');
  });

  it('versions list verified versions and the correction, without operator or reason', async () => {
    const res = await get('/api/v1/draws/2025-01-17/versions');
    const h = VersionsSchema.parse(res.json());
    expect(h.versions.map((v) => [v.version, v.is_current])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(h.corrections).toEqual([
      {
        from_version: 1,
        to_version: 2,
        detected_by: 'reconcile',
        corrected_at: expect.any(String),
      },
    ]);
    expect(res.body).not.toMatch(/alice|internal note/);
  });

  it('a quarantined candidate stays hidden behind the published version', async () => {
    const d = DrawSchema.parse((await get('/api/v1/draws/2020-01-17')).json());
    expect(d).toMatchObject({ version: 1, corrected: false });
    expect(d.prizes.find((p) => p.category === 'fifth')!.numbers[0]).not.toBe('000002');
    const h = VersionsSchema.parse((await get('/api/v1/draws/2020-01-17/versions')).json());
    expect(h.versions.map((v) => v.version)).toEqual([1]);
  });

  it('the list holds only published draws, newest first, and pages', async () => {
    const all = DrawListSchema.parse((await get('/api/v1/draws')).json());
    expect(all.items.map((i) => [i.draw_date, i.version, i.corrected])).toEqual([
      ['2025-01-17', 2, true],
      ['2024-03-01', 1, false],
      ['2020-01-17', 1, false],
    ]);
    expect(all.next_cursor).toBeNull();

    const p1 = DrawListSchema.parse((await get('/api/v1/draws?limit=2')).json());
    expect(p1.items).toHaveLength(2);
    const p2 = DrawListSchema.parse(
      (await get(`/api/v1/draws?limit=2&cursor=${p1.next_cursor}`)).json(),
    );
    expect(p2.items.map((i) => i.draw_date)).toEqual(['2020-01-17']);
    expect(p2.next_cursor).toBeNull();

    const y = DrawListSchema.parse((await get('/api/v1/draws?year=2024')).json());
    expect(y.items.map((i) => i.draw_date)).toEqual(['2024-03-01']);
  });

  it('check agrees with checkTicket on the corrected result', async () => {
    const draw = variant(fixtureDraw('2025-01-17').draw, '000001');
    const numbers = ['000001', draw.prizes[0]!.numbers[0]!, '999999'];
    const body = CheckSchema.parse(
      (await get(`/api/v1/draws/2025-01-17/check?numbers=${numbers.join(',')}`)).json(),
    );
    body.results.forEach((r, i) => {
      const e = checkTicket(draw, numbers[i]!);
      expect(r.wins.map((w) => w.category)).toEqual(e.wins.map((w) => w.category));
      expect(r.total_amount_baht).toBe(e.totalAmountBaht);
    });
    expect(body.results[0]!.wins.map((w) => w.category)).toContain('fifth');
  });

  it('the reader sees provenance only through the view, and only for verified sets', async () => {
    await expectPgError(t.reader.query('SELECT 1 FROM raw_payload'), PERMISSION_DENIED);
    const { rows } = await t.reader.query<{ result_set_id: number }>(
      'SELECT result_set_id FROM published_result_provenance ORDER BY result_set_id',
    );
    const visible = rows.map((r) => Number(r.result_set_id));
    expect(visible).toEqual(expect.arrayContaining([ids.d0301, ids.v1, ids.v2, ids.p1]));
    expect(visible).toHaveLength(4);
  });
});
