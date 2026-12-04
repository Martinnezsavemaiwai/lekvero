/** OpenAPI 3.1 document generated from the response schemas (schemas.ts) and the route table. */
import { z } from 'zod';
import './schemas'; // registers every schema with an id

export const API_PREFIX = '/api/v1';

export interface RouteDoc {
  readonly path: string; // OpenAPI form, e.g. /draws/{date}
  readonly operationId: string;
  readonly summary: string;
  readonly response: string; // component id
  readonly cacheControl: string;
  readonly parameters?: readonly {
    name: string;
    in: 'path' | 'query';
    required: boolean;
    description: string;
    schema: Record<string, unknown>;
  }[];
  readonly errors: readonly (400 | 404 | 429 | 503)[];
}

const DATE_PARAM = {
  name: 'date',
  in: 'path' as const,
  required: true,
  description: 'Draw date (ISO 8601, Gregorian), e.g. 2024-03-01',
  schema: { type: 'string', format: 'date' },
};

export const ROUTES: readonly RouteDoc[] = [
  {
    path: '/draws/latest',
    operationId: 'getLatestDraw',
    summary: 'Latest published (verified) draw',
    response: 'Draw',
    cacheControl: 'public, max-age=0, s-maxage=60, stale-while-revalidate=600',
    errors: [404, 429],
  },
  {
    path: '/draws',
    operationId: 'listDraws',
    summary: 'Published draws, newest first (keyset pagination)',
    response: 'DrawList',
    cacheControl: 'public, max-age=0, s-maxage=3600',
    parameters: [
      {
        name: 'year',
        in: 'query',
        required: false,
        description: 'Gregorian year, e.g. 2025',
        schema: { type: 'integer', minimum: 1990, maximum: 2100 },
      },
      {
        name: 'cursor',
        in: 'query',
        required: false,
        description: 'Opaque cursor from `next_cursor`',
        schema: { type: 'string' },
      },
      {
        name: 'limit',
        in: 'query',
        required: false,
        description: 'Page size (default 24)',
        schema: { type: 'integer', minimum: 1, maximum: 100, default: 24 },
      },
    ],
    errors: [400, 429],
  },
  {
    path: '/draws/{date}',
    operationId: 'getDraw',
    summary: 'Full published result of one draw, with source and version',
    response: 'Draw',
    cacheControl:
      'public, max-age=0, s-maxage=86400 (verified and older than 7 days), otherwise s-maxage=300',
    parameters: [DATE_PARAM],
    errors: [400, 404, 429],
  },
  {
    path: '/draws/{date}/versions',
    operationId: 'getDrawVersions',
    summary: 'Published versions of a draw and its corrections',
    response: 'Versions',
    cacheControl: 'public, max-age=0, s-maxage=3600',
    parameters: [DATE_PARAM],
    errors: [400, 404, 429],
  },
  {
    path: '/draws/{date}/check',
    operationId: 'checkNumbers',
    summary: 'Check up to 10 six-digit numbers against the published result',
    response: 'CheckResult',
    cacheControl: 'public, max-age=0, s-maxage=86400',
    parameters: [
      DATE_PARAM,
      {
        name: 'numbers',
        in: 'query',
        required: true,
        description: 'Comma-separated six-digit numbers, at most 10',
        schema: { type: 'string', pattern: '^\\d{6}(,\\d{6}){0,9}$' },
      },
    ],
    errors: [400, 404, 429],
  },
  {
    path: '/prize-categories',
    operationId: 'listPrizeCategories',
    summary: 'Prize categories, match rules and the counts of each prize-structure era',
    response: 'PrizeCategories',
    cacheControl: 'public, max-age=0, s-maxage=86400',
    errors: [429],
  },
  {
    path: '/health',
    operationId: 'health',
    summary: 'Liveness and readiness',
    response: 'Health',
    cacheControl: 'no-store',
    errors: [503],
  },
];

const ERROR_TEXT = {
  400: 'Invalid request',
  404: 'Not published',
  429: 'Rate limited',
  503: 'Database unavailable',
};

export function buildOpenApi(): Record<string, unknown> {
  const { schemas } = z.toJSONSchema(z.globalRegistry, {
    uri: (id) => `#/components/schemas/${id}`,
  }) as { schemas: Record<string, Record<string, unknown>> };
  for (const s of Object.values(schemas)) delete s.$schema;
  const json = (ref: string, type = 'application/json') => ({
    content: { [type]: { schema: { $ref: `#/components/schemas/${ref}` } } },
  });
  const paths: Record<string, unknown> = {};
  for (const r of ROUTES) {
    const responses: Record<string, unknown> = {
      200: {
        description: 'OK',
        headers: {
          ETag: { schema: { type: 'string' } },
          'Cache-Control': { schema: { type: 'string' }, description: r.cacheControl },
        },
        ...json(r.response),
      },
    };
    if (r.response !== 'Health') responses[304] = { description: 'Not modified (If-None-Match)' };
    for (const e of r.errors) {
      responses[e] = { description: ERROR_TEXT[e], ...json('Problem', 'application/problem+json') };
    }
    paths[r.path] = {
      get: {
        operationId: r.operationId,
        summary: r.summary,
        ...(r.parameters ? { parameters: r.parameters } : {}),
        responses,
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Lekvero public API',
      version: '1.0.0',
      description:
        'Read-only Thai Government Lottery results. Informational only; data from the Government Lottery Office (GLO). Only verified, operator-approved results are served.',
    },
    servers: [{ url: API_PREFIX }],
    paths,
    components: { schemas },
  };
}
