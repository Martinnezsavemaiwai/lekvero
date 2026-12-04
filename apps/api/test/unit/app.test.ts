import { describe, expect, it } from 'vitest';
import { checkTicket } from '@lekvero/shared';
import type { z } from 'zod';
import { buildApp } from '../../src/app';
import type { AppDeps } from '../../src/app';
import { loadConfig } from '../../src/config';
import { ROUTES } from '../../src/openapi';
import {
  CheckSchema,
  DrawListSchema,
  DrawSchema,
  HealthSchema,
  PrizeCategoriesSchema,
  ProblemSchema,
  VersionsSchema,
} from '../../src/schemas';
import { FakeRepo, fixtureDraw, publicDraw } from './helpers';

const D0301 = fixtureDraw('2024-03-01');
const D1216 = fixtureDraw('2024-12-16');
const D0117 = fixtureDraw('2025-01-17');
const D2011 = fixtureDraw('2011-02-01');

const NOW = () => new Date('2026-12-04T05:00:00Z');

function setup(opts: { repo?: FakeRepo | null; burst?: number; now?: () => Date } = {}) {
  const repo =
    opts.repo === null
      ? undefined
      : (opts.repo ??
        new FakeRepo([
          publicDraw(D0301),
          publicDraw(D1216, { version: 2, corrections: 1 }),
          publicDraw(D0117),
          publicDraw(D2011),
        ]));
  const deps: AppDeps = { now: opts.now ?? NOW, ...(repo ? { repo } : {}) };
  const app = buildApp(
    { LOG_LEVEL: 'silent', RATE_LIMIT_BURST: opts.burst ?? 1000, RATE_LIMIT_PER_SECOND: 1000 },
    deps,
  );
  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers });
  return { app, repo, get };
}

/** Contract check: the body must satisfy the very schema the OpenAPI document is built from. */
function parse<S extends z.ZodType>(schema: S, body: string): z.infer<S> {
  return schema.parse(JSON.parse(body));
}

function expectProblem(
  res: { statusCode: number; headers: Record<string, unknown>; body: string },
  status: number,
) {
  expect(res.statusCode).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
  const p = parse(ProblemSchema, res.body);
  expect(p.status).toBe(status);
  expect(p.type).toMatch(/^urn:lekvero:problem:/);
  return p;
}

describe('health', () => {
  it('works without a database and says so', async () => {
    const { get } = setup({ repo: null });
    for (const url of ['/health', '/api/v1/health']) {
      const res = await get(url);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers.etag).toBeUndefined();
      expect(parse(HealthSchema, res.body)).toEqual({
        status: 'ok',
        service: 'lekvero-api',
        database: 'not_configured',
      });
    }
  });

  it('is 503 degraded when the database is unreachable', async () => {
    const repo = new FakeRepo([]);
    repo.isReady = false;
    const res = await setup({ repo }).get('/api/v1/health');
    expect(res.statusCode).toBe(503);
    expect(parse(HealthSchema, res.body)).toMatchObject({
      status: 'degraded',
      database: 'unavailable',
    });
  });
});

describe('draws', () => {
  it('GET /draws/latest: newest published draw with source, attribution and a Buddhist-Era date', async () => {
    const { get } = setup();
    const res = await get('/api/v1/draws/latest');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['cache-control']).toBe(
      'public, max-age=0, s-maxage=60, stale-while-revalidate=600',
    );
    expect(res.headers.etag).toMatch(/^"rs\d+"$/);
    const d = parse(DrawSchema, res.body);
    expect(d).toMatchObject({
      draw_date: '2025-01-17',
      display_date_th: '17 มกราคม 2568',
      version: 1,
      verification_status: 'VERIFIED',
      prize_structure: 'MODERN_FRONT3_BACK3',
      corrected: false,
      source: { code: 'glo_api', fetched_at: '2026-11-16T16:30:00.000Z' },
    });
    expect(d.attribution).toMatch(/Government Lottery Office/);
    expect(d.prizes.map((p) => p.category)).toEqual(D0117.prizes.map((p) => p.category));
    expect(d.prizes[0]).toMatchObject({ name_th: 'รางวัลที่ 1', match_type: 'EXACT6', digits: 6 });
  });

  it('If-None-Match with the ETag gives 304 and no body', async () => {
    const { get } = setup();
    const first = await get('/api/v1/draws/2024-03-01');
    const etag = String(first.headers.etag);
    const again = await get('/api/v1/draws/2024-03-01', { 'if-none-match': `W/${etag}, "other"` });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe('');
    expect(again.headers.etag).toBe(etag);
  });

  it('GET /draws/{date}: long cache once settled, short while recent', async () => {
    const old = await setup().get('/api/v1/draws/2024-03-01');
    expect(old.statusCode).toBe(200);
    expect(old.headers['cache-control']).toBe('public, max-age=0, s-maxage=86400');
    expect(parse(DrawSchema, old.body).display_date_th).toBe('1 มีนาคม 2567');

    const recent = await setup({ now: () => new Date('2024-03-03T00:00:00Z') }).get(
      '/api/v1/draws/2024-03-01',
    );
    expect(recent.headers['cache-control']).toBe('public, max-age=0, s-maxage=300');
  });

  it('a corrected draw says so', async () => {
    const d = parse(DrawSchema, (await setup().get('/api/v1/draws/2024-12-16')).body);
    expect(d).toMatchObject({ version: 2, corrected: true });
  });

  it('unpublished dates are 404 problem+json, briefly cacheable', async () => {
    const res = await setup().get('/api/v1/draws/2024-03-16');
    const p = expectProblem(res, 404);
    expect(p).toMatchObject({
      detail: 'No published result for 2024-03-16.',
      instance: '/api/v1/draws/2024-03-16',
    });
    expect(res.headers['cache-control']).toBe('public, max-age=0, s-maxage=60');
  });

  it('invalid dates are 400 and never reach the database', async () => {
    const { get, repo } = setup();
    for (const url of [
      '/api/v1/draws/2024-02-30',
      '/api/v1/draws/20240301',
      '/api/v1/draws/2024-3-1/versions',
    ]) {
      expectProblem(await get(url), 400);
    }
    expect(repo!.calls).toEqual([]);
  });

  it('GET /draws pages newest first with an opaque cursor', async () => {
    const { get } = setup();
    const p1 = parse(DrawListSchema, (await get('/api/v1/draws?limit=2')).body);
    expect(p1.items.map((i) => i.draw_date)).toEqual(['2025-01-17', '2024-12-16']);
    expect(p1.items[0]).toMatchObject({
      first_prize: D0117.prizes[0]!.numbers[0],
      corrected: false,
    });
    expect(p1.items[1]!.corrected).toBe(true);
    expect(p1.next_cursor).toEqual(expect.any(String));

    const p2 = parse(
      DrawListSchema,
      (await get(`/api/v1/draws?limit=2&cursor=${p1.next_cursor}`)).body,
    );
    expect(p2.items.map((i) => i.draw_date)).toEqual(['2024-03-01', '2011-02-01']);
    expect(p2.next_cursor).toBeNull();

    const y = parse(DrawListSchema, (await get('/api/v1/draws?year=2024')).body);
    expect(y.items.map((i) => i.draw_date)).toEqual(['2024-12-16', '2024-03-01']);
    expect(y.items[1]!.display_date_th).toBe('1 มีนาคม 2567');
  });

  it('GET /draws rejects bad paging input', async () => {
    const { get } = setup();
    for (const q of [
      'limit=0',
      'limit=101',
      'limit=x',
      'year=1989',
      'cursor=bogus',
      'cursor=ZDoyMDI0LTEzLTAx',
    ]) {
      expectProblem(await get(`/api/v1/draws?${q}`), 400);
    }
  });

  it('GET /draws/{date}/versions', async () => {
    const res = await setup().get('/api/v1/draws/2024-03-01/versions');
    expect(res.headers['cache-control']).toBe('public, max-age=0, s-maxage=3600');
    expect(parse(VersionsSchema, res.body)).toMatchObject({
      draw_date: '2024-03-01',
      versions: [{ version: 1, is_current: true }],
      corrections: [],
    });
    expectProblem(await setup().get('/api/v1/draws/2024-03-16/versions'), 404);
  });
});

describe('check', () => {
  const first = D0301.prizes.find((p) => p.category === 'first')!.numbers[0]!;
  const near = D0301.prizes.find((p) => p.category === 'near1')!.numbers[0]!;
  const last2 = D0301.prizes.find((p) => p.category === 'last2')!.numbers[0]!;
  const numbers = [first, near, `1234${last2}`, '000000', first];

  it('gives exactly what checkTicket gives, in request order (duplicates kept)', async () => {
    const res = await setup().get(`/api/v1/draws/2024-03-01/check?numbers=${numbers.join(',')}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=0, s-maxage=86400');
    expect(res.headers.etag).toMatch(/^"rs\d+-[0-9a-f]{12}"$/);
    const body = parse(CheckSchema, res.body);
    expect(body).toMatchObject({ draw_date: '2024-03-01', verification_status: 'VERIFIED' });
    expect(body.attribution).toMatch(/GLO/);
    expect(body.results).toHaveLength(numbers.length);
    body.results.forEach((r, i) => {
      const expected = checkTicket(D0301, numbers[i]);
      expect(r).toEqual({
        number: expected.ticket,
        is_winner: expected.isWinner,
        wins: expected.wins.map((w) => ({
          category: w.category,
          matched_number: w.matchedNumber,
          amount_baht: w.amountBaht,
        })),
        total_amount_baht: expected.totalAmountBaht,
      });
    });
    expect(body.results[0]!.wins.map((w) => w.category)).toContain('first');
  });

  it('agrees with checkTicket for every six-digit number of every prize, on every fixture draw', async () => {
    const { get } = setup();
    for (const draw of [D0301, D1216, D0117, D2011]) {
      const all = draw.prizes.filter((p) => p.numbers[0]?.length === 6).flatMap((p) => p.numbers);
      for (let i = 0; i < all.length; i += 10) {
        const batch = all.slice(i, i + 10);
        const body = parse(
          CheckSchema,
          (await get(`/api/v1/draws/${draw.drawDate}/check?numbers=${batch.join(',')}`)).body,
        );
        body.results.forEach((r, j) => {
          const e = checkTicket(draw, batch[j]);
          expect(r.wins.map((w) => w.category)).toEqual(e.wins.map((w) => w.category));
          expect(r.total_amount_baht).toBe(e.totalAmountBaht);
        });
      }
    }
  });

  it('rejects missing, malformed or too many numbers', async () => {
    const { get, repo } = setup();
    for (const q of [
      '',
      '?numbers=',
      '?numbers=12345',
      '?numbers=1234567',
      '?numbers=12345a',
      `?numbers=${Array(11).fill('123456').join(',')}`,
    ]) {
      expectProblem(await get(`/api/v1/draws/2024-03-01/check${q}`), 400);
    }
    expect(repo!.calls).toEqual([]);
    expectProblem(await get('/api/v1/draws/2024-03-16/check?numbers=123456'), 404);
  });
});

describe('reference data, OpenAPI, errors and limits', () => {
  it('GET /prize-categories lists categories and the counts of each era', async () => {
    const res = await setup({ repo: null }).get('/api/v1/prize-categories');
    expect(res.statusCode).toBe(200);
    const body = parse(PrizeCategoriesSchema, res.body);
    expect(body.categories.map((c) => c.code)).toEqual([
      'first',
      'near1',
      'second',
      'third',
      'fourth',
      'fifth',
      'last3f',
      'last3b',
      'last2',
    ]);
    expect(body.structures.find((s) => s.code === 'LEGACY_LAST3X4')!.expected_counts).toMatchObject(
      {
        last3b: 4,
      },
    );
  });

  it('serves an OpenAPI 3.1 document that describes every route', async () => {
    const res = await setup({ repo: null }).get('/api/v1/openapi.json');
    expect(res.statusCode).toBe(200);
    const doc = JSON.parse(res.body) as {
      openapi: string;
      paths: Record<
        string,
        {
          get: {
            responses: Record<string, { content?: Record<string, { schema: { $ref: string } }> }>;
          };
        }
      >;
      components: { schemas: Record<string, unknown> };
    };
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths).sort()).toEqual(ROUTES.map((r) => r.path).sort());
    for (const [path, item] of Object.entries(doc.paths)) {
      const ok = item.get.responses['200']!.content!['application/json']!.schema.$ref;
      const id = ok.replace('#/components/schemas/', '');
      expect(doc.components.schemas[id], `${path} → ${id}`).toBeDefined();
    }
    for (const id of [
      'Draw',
      'DrawList',
      'DrawSummary',
      'Versions',
      'CheckResult',
      'PrizeCategories',
      'Health',
      'Problem',
      'Source',
      'Prize',
    ]) {
      expect(doc.components.schemas[id], id).toBeDefined();
    }
    // every $ref in the document resolves
    const refs = [...res.body.matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)].map(
      (m) => m[1]!,
    );
    for (const r of refs) expect(doc.components.schemas[r], r).toBeDefined();
  });

  it('every documented path is actually served (no 404 from the router)', async () => {
    const { get } = setup();
    for (const r of ROUTES) {
      const url = `/api/v1${r.path.replace('{date}', '2024-03-01')}${r.path.endsWith('/check') ? '?numbers=123456' : ''}`;
      expect((await get(url)).statusCode, url).toBe(200);
    }
  });

  it('draw routes are 503 without a database', async () => {
    expectProblem(await setup({ repo: null }).get('/api/v1/draws/latest'), 503);
  });

  it('a repository failure is a 500 problem that leaks nothing', async () => {
    const repo = new FakeRepo([]);
    repo.failWith = new Error('connection terminated: password=SECRET');
    const res = await setup({ repo }).get('/api/v1/draws/latest');
    const p = expectProblem(res, 500);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).not.toContain('SECRET');
    expect(p.detail).toBeUndefined();
  });

  it('unknown routes are 404 problem+json', async () => {
    expectProblem(await setup().get('/api/v1/nope'), 404);
    expectProblem(await setup().get('/nope'), 404);
  });

  it('rate limits per client with Retry-After, but never /health', async () => {
    const { get } = setup({ burst: 2 });
    expect((await get('/api/v1/prize-categories')).statusCode).toBe(200);
    expect((await get('/api/v1/prize-categories')).statusCode).toBe(200);
    const limited = await get('/api/v1/prize-categories');
    expectProblem(limited, 429);
    expect(limited.headers['retry-after']).toBe('1');
    expect(limited.headers['cache-control']).toBe('no-store');
    expect((await get('/health')).statusCode).toBe(200);
    expect((await get('/api/v1/health')).statusCode).toBe(200);
  });
});

describe('config', () => {
  it('applies defaults', () => {
    expect(loadConfig({})).toEqual({
      API_HOST: '127.0.0.1',
      API_PORT: 4000,
      LOG_LEVEL: 'info',
      RATE_LIMIT_BURST: 60,
      RATE_LIMIT_PER_SECOND: 20,
      CACHE_TTL_SECONDS: 60,
      CACHE_MAX_ENTRIES: 1000,
      TRUST_PROXY: false,
    });
  });
  it('rejects an invalid port', () => {
    expect(() => loadConfig({ API_PORT: '70000' })).toThrow();
  });
  it('parses the proxy flag strictly', () => {
    expect(loadConfig({ TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
    expect(() => loadConfig({ TRUST_PROXY: 'yes' })).toThrow();
  });
});
