import { storeRawPayload } from '@lekvero/db';
import type { StoredRawPayload } from '@lekvero/db';
import type { RawExchange } from '@lekvero/glo-client';
import type pg from 'pg';

export const SOURCE_CODE = 'glo_api';

/**
 * "Raw first": persist exactly the bytes that were received (status, content
 * type and allow-listed headers included) before anything interprets them.
 * Identical exchanges are stored once. Used for successful responses AND for
 * any response whose body arrived but was unusable (HTTP error, malformed JSON,
 * schema drift). Failures with NO body (network, timeout, circuit open, oversize)
 * have nothing to store.
 */
export function storeExchange(
  pool: pg.Pool,
  actor: string,
  raw: RawExchange,
  opts: { importRunId: number; provenance: string },
): Promise<StoredRawPayload> {
  return storeRawPayload(pool, actor, {
    sourceCode: SOURCE_CODE,
    endpoint: raw.url,
    requestMethod: raw.method,
    requestParams: raw.requestParams,
    httpStatus: raw.httpStatus,
    fetchedAt: raw.fetchedAt,
    contentType: raw.contentType,
    responseHeaders: { ...raw.responseHeaders },
    body: raw.body,
    provenance: opts.provenance,
    importRunId: opts.importRunId,
  });
}
