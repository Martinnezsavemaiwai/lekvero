import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { checkTickets } from '@lekvero/shared';
import type { ApiConfig } from './config';
import { API_PREFIX, ROUTES, buildOpenApi } from './openapi';
import {
  ATTRIBUTION,
  presentCheck,
  presentDraw,
  presentHistory,
  presentPrizeCategories,
  presentSummary,
} from './present';
import { ProblemError, problemBody, problemCacheControl } from './problem';
import { RateLimiter } from './rate-limit';
import type { DrawRepository } from './repository';

export type AppConfig = Pick<
  ApiConfig,
  'LOG_LEVEL' | 'RATE_LIMIT_BURST' | 'RATE_LIMIT_PER_SECOND' | 'TRUST_PROXY'
>;

export interface AppDeps {
  /** Without a repository only /health (and the OpenAPI document) are served. */
  readonly repo?: DrawRepository;
  /** Clock, injectable for tests. */
  readonly now?: () => Date;
}

const DEFAULTS: AppConfig = {
  LOG_LEVEL: 'info',
  RATE_LIMIT_BURST: 60,
  RATE_LIMIT_PER_SECOND: 20,
  TRUST_PROXY: false,
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER_RE = /^\d{6}$/;
const MAX_CHECK_NUMBERS = 10;
const DEFAULT_LIMIT = 24;
const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;

const cacheOf = (path: string) => ROUTES.find((r) => r.path === path)!.cacheControl;

function validDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function dateParam(req: FastifyRequest): string {
  const { date } = req.params as { date: string };
  if (!validDate(date)) throw new ProblemError('invalid-request', 'date must be YYYY-MM-DD.');
  return date;
}

function intQuery(v: unknown, name: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^\d+$/.test(v) || Number(v) < min || Number(v) > max) {
    throw new ProblemError('invalid-request', `${name} must be an integer from ${min} to ${max}.`);
  }
  return Number(v);
}

const encodeCursor = (date: string) => Buffer.from(`d:${date}`).toString('base64url');
function decodeCursor(c: unknown): string | undefined {
  if (c === undefined) return undefined;
  const s = typeof c === 'string' ? Buffer.from(c, 'base64url').toString() : '';
  const date = s.startsWith('d:') ? s.slice(2) : '';
  if (!validDate(date)) throw new ProblemError('invalid-request', 'cursor is not valid.');
  return date;
}

function requireRepo(deps: AppDeps): DrawRepository {
  if (!deps.repo) throw new ProblemError('unavailable', 'No database is configured.');
  return deps.repo;
}

function send<T>(reply: FastifyReply, body: T, cacheControl: string, etag?: string): T {
  reply.header('cache-control', cacheControl);
  if (etag) reply.header('etag', etag);
  return body;
}

/**
 * The read-only public API (M7). Every draw it returns is a current, VERIFIED
 * result set; the repository never hands out anything else.
 */
export function buildApp(config: Partial<AppConfig> = {}, deps: AppDeps = {}): FastifyInstance {
  const cfg = { ...DEFAULTS, ...config };
  const now = deps.now ?? (() => new Date());
  const app = Fastify({ logger: { level: cfg.LOG_LEVEL }, trustProxy: cfg.TRUST_PROXY });
  const limiter = new RateLimiter(cfg.RATE_LIMIT_BURST, cfg.RATE_LIMIT_PER_SECOND, () =>
    now().getTime(),
  );
  const openapi = buildOpenApi();

  app.addHook('onRequest', async (req) => {
    if (req.url.startsWith('/health') || req.url.startsWith(`${API_PREFIX}/health`)) return;
    const wait = limiter.take(req.ip);
    if (wait > 0) {
      throw new ProblemError('rate-limited', `Retry in ${wait} s.`, {
        'retry-after': String(wait),
      });
    }
  });

  // ETag on every 200 JSON response (draw routes set their own, derived from result_set.id),
  // then honour If-None-Match.
  app.addHook('onSend', async (req, reply, payload) => {
    if (reply.statusCode !== 200 || typeof payload !== 'string') return payload;
    if (String(reply.getHeader('cache-control')) === 'no-store') return payload;
    let etag = reply.getHeader('etag') as string | undefined;
    if (!etag) {
      etag = `"h${createHash('sha256').update(payload).digest('hex').slice(0, 20)}"`;
      reply.header('etag', etag);
    }
    const inm = req.headers['if-none-match'];
    if (inm && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) {
      reply.code(304);
      reply.removeHeader('content-type');
      reply.removeHeader('content-length');
      return '';
    }
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    const p =
      err instanceof ProblemError
        ? err
        : (err as { statusCode?: number }).statusCode === 400
          ? new ProblemError('invalid-request', (err as Error).message)
          : null;
    if (!p) {
      req.log.error({ err }, 'unhandled error');
      reply.code(500).header('cache-control', 'no-store').type('application/problem+json');
      return problemBody('internal', req.url.split('?')[0]!);
    }
    for (const [k, v] of Object.entries(p.headers)) reply.header(k, v);
    reply
      .code(p.status)
      .header('cache-control', problemCacheControl(p.code))
      .type('application/problem+json');
    return problemBody(p.code, req.url.split('?')[0]!, p.detail);
  });

  app.setNotFoundHandler((req, reply) => {
    reply
      .code(404)
      .header('cache-control', problemCacheControl('not-found'))
      .type('application/problem+json');
    return problemBody('not-found', req.url.split('?')[0]!, 'No such resource.');
  });

  const health = async (_req: FastifyRequest, reply: FastifyReply) => {
    const database = deps.repo
      ? (await deps.repo.ready())
        ? ('ok' as const)
        : ('unavailable' as const)
      : ('not_configured' as const);
    reply.code(database === 'unavailable' ? 503 : 200);
    return send(
      reply,
      {
        status: database === 'unavailable' ? ('degraded' as const) : ('ok' as const),
        service: 'lekvero-api' as const,
        database,
      },
      'no-store',
    );
  };
  app.get('/health', health);

  app.register(
    async (api) => {
      api.get('/health', health);

      api.get('/openapi.json', async (_req, reply) =>
        send(reply, openapi, 'public, max-age=0, s-maxage=3600'),
      );

      api.get('/prize-categories', async (_req, reply) =>
        send(reply, presentPrizeCategories(), cacheOf('/prize-categories')),
      );

      api.get('/draws/latest', async (_req, reply) => {
        const d = await requireRepo(deps).latest();
        if (!d) throw new ProblemError('not-found', 'No draw has been published yet.');
        return send(reply, presentDraw(d), cacheOf('/draws/latest'), `"rs${d.stored.resultSetId}"`);
      });

      api.get('/draws', async (req, reply) => {
        const q = req.query as Record<string, unknown>;
        const limit = intQuery(q.limit, 'limit', 1, 100) ?? DEFAULT_LIMIT;
        const year = intQuery(q.year, 'year', 1990, 2100);
        const before = decodeCursor(q.cursor);
        // one extra row tells whether another page exists
        const rows = await requireRepo(deps).list({
          ...(year !== undefined ? { year } : {}),
          ...(before !== undefined ? { before } : {}),
          limit: limit + 1,
        });
        const page = rows.slice(0, limit);
        return send(
          reply,
          {
            items: page.map(presentSummary),
            next_cursor: rows.length > limit ? encodeCursor(page.at(-1)!.drawDate) : null,
            attribution: ATTRIBUTION,
          },
          cacheOf('/draws'),
        );
      });

      api.get('/draws/:date', async (req, reply) => {
        const date = dateParam(req);
        const d = await requireRepo(deps).byDate(date);
        if (!d) throw new ProblemError('not-found', `No published result for ${date}.`);
        const settled = now().getTime() - new Date(`${date}T00:00:00Z`).getTime() > SEVEN_DAYS_MS;
        return send(
          reply,
          presentDraw(d),
          `public, max-age=0, s-maxage=${settled ? 86400 : 300}`,
          `"rs${d.stored.resultSetId}"`,
        );
      });

      api.get('/draws/:date/versions', async (req, reply) => {
        const date = dateParam(req);
        const h = await requireRepo(deps).history(date);
        if (!h) throw new ProblemError('not-found', `No published result for ${date}.`);
        return send(reply, presentHistory(h), cacheOf('/draws/{date}/versions'));
      });

      api.get('/draws/:date/check', async (req, reply) => {
        const date = dateParam(req);
        const raw = (req.query as Record<string, unknown>).numbers;
        const numbers = typeof raw === 'string' && raw.length > 0 ? raw.split(',') : [];
        if (
          numbers.length === 0 ||
          numbers.length > MAX_CHECK_NUMBERS ||
          !numbers.every((n) => NUMBER_RE.test(n))
        ) {
          throw new ProblemError(
            'invalid-request',
            `numbers must be 1 to ${MAX_CHECK_NUMBERS} comma-separated six-digit numbers.`,
          );
        }
        const d = await requireRepo(deps).byDate(date);
        if (!d) throw new ProblemError('not-found', `No published result for ${date}.`);
        const results = checkTickets(d.stored.result, numbers);
        const key = createHash('sha256').update(numbers.join(',')).digest('hex').slice(0, 12);
        return send(
          reply,
          presentCheck(d, results),
          cacheOf('/draws/{date}/check'),
          `"rs${d.stored.resultSetId}-${key}"`,
        );
      });
    },
    { prefix: API_PREFIX },
  );

  return app;
}
