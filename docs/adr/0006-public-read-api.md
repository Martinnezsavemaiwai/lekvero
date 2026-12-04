# ADR-0006: Public read API (M7)

- Status: Implemented on `claude/m7-public-api`
- Date: 2026-12-04

## Context

M7 serves the verified results over a public, read-only REST API (system design §5). The API connects as `lekvero_reader`, which can read the result tables but not `raw_payload`, `import_run` or the operator tables (ADR-0002). Draw responses still have to carry their source and `fetched_at`, and the reader can see result sets in every state, so the API itself must make sure nothing unverified leaks out. There is no CDN or staging until M9, and no k6 on the development machine.

## Decision

### What is public

- Only the **current, VERIFIED** result set of a draw is ever returned (`packages/db/src/public-reads.ts`). A draw with no such result set is a 404, even if a candidate exists. A QUARANTINED or VALIDATED candidate never shows, including in `/versions`.
- `/versions` lists only VERIFIED versions, and each correction only as `from_version`, `to_version`, `detected_by` and `corrected_at`. The operator's name and the free-text reason stay internal: they are operator notes, not public data.

### Provenance without widening the reader

Migration `0008_published_result_provenance` adds a `security_barrier` view that joins `result_set → raw_payload → source` and exposes only source code, name, URL, licence, terms URL and `fetched_at`, only for VERIFIED result sets. The reader gets `SELECT` on the view. It still has no access to `raw_payload` itself, so payload bytes, request parameters and hashes stay hidden.

### HTTP contract

- **OpenAPI 3.1 from the code.** The response schemas are zod schemas with registry ids (`apps/api/src/schemas.ts`). `/api/v1/openapi.json` is generated from them with `z.toJSONSchema`, and the contract tests parse every response with the same schemas, so the document and the responses cannot drift apart.
- **Errors** are RFC 9457 `application/problem+json`, with `type` `urn:lekvero:problem:<code>`. A 500 never carries a detail, so internal errors and connection strings cannot leak. 404s are edge-cacheable for 60 s, 400s for an hour, everything else is `no-store`.
- **ETag**: draw responses use `"rs<result_set.id>"`, check responses `"rs<id>-<hash of the numbers>"`, and other 200s a content hash. `If-None-Match` gives a 304. A new version changes the id, so the ETag changes with it.
- **Cache-Control** follows system design §5. The `/draws/{date}` TTL is 300 s until the draw is more than 7 days old, then 86400 s.
- **Dates** stay ISO 8601. `display_date_th` is formatted with `Intl` (`th-TH-u-ca-buddhist`).
- **Input limits**: dates are checked as real calendar dates, `limit` is 1 to 100 (default 24), and `/check` takes 1 to 10 six-digit numbers. Bad input is a 400 before the database is touched.
- **Pagination** is keyset on `draw_date` (newest first) with an opaque base64url cursor.

### In-app protection

- **LRU cache** (`CACHE_MAX_ENTRIES`, `CACHE_TTL_SECONDS`) in front of the repository. It also caches "not found", which stops floods on missing dates. Concurrent misses for one key share one query, and failures are never cached. Because a published version is immutable, the only staleness is a new or corrected draw showing up within the TTL (60 s by default), which matches the edge TTL of `/draws/latest`.
- **Rate limit**: a per-IP token bucket (`RATE_LIMIT_BURST`, `RATE_LIMIT_PER_SECOND`), returning 429 with `Retry-After`. `/health` is exempt. This is only the cheap in-app guard. The real limit belongs at the edge (M9). Behind a proxy set `TRUST_PROXY=true`, or every client shares the proxy's IP.
- **No database configured**: `/health` reports `not_configured`, and draw routes answer 503.

### Load acceptance

k6 is not installed, so `apps/api/scripts/load-smoke.ts` stands in for it. It sends at a constant arrival rate across the read endpoints and refuses non-local targets. On the development machine (local PostgreSQL 17, 30 s at 200 req/s, 6,000 requests):

| Setup | p50 | p95 | p99 | Errors |
|---|---|---|---|---|
| LRU cache on (default) | 0.9 ms | 1.7 ms | 3.7 ms | 0 |
| LRU cache off (`CACHE_TTL_SECONDS=0`) | 2.4 ms | 4.6 ms | 8.2 ms | 0 |

Both are well under the 50 ms target. This is a local check, not a capacity figure: the M9 staging run with real network and CDN is the one that counts.

## Consequences

- A published correction appears within the cache TTL, and at the edge only after the M9 purge integration. Until then, the 60 s TTL on `latest` and 300 s on recent dates bound the delay.
- Every instance has its own cache. That is fine because verified versions never change, as system design §6 already argues.
- Adding a public field means changing the zod schema, which updates the OpenAPI document and the contract tests together.
- The live acceptance on staging (latency, CDN behaviour) moves to M9.
