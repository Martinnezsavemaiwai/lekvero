import {
  getLatestPublicDraw,
  getPublicDraw,
  getPublicHistory,
  listPublicDraws,
  pingDatabase,
} from '@lekvero/db';
import type { PublicDraw, PublicDrawSummary, PublicHistory } from '@lekvero/db';
import type pg from 'pg';
import { LruCache } from './lru';

export interface ListQuery {
  readonly year?: number;
  /** Return draws strictly before this date (keyset cursor). */
  readonly before?: string;
  readonly limit: number;
}

/** Everything the API reads. Only published (current, VERIFIED) data ever comes back. */
export interface DrawRepository {
  latest(): Promise<PublicDraw | null>;
  byDate(drawDate: string): Promise<PublicDraw | null>;
  list(q: ListQuery): Promise<PublicDrawSummary[]>;
  history(drawDate: string): Promise<PublicHistory | null>;
  ready(): Promise<boolean>;
}

export function pgRepository(pool: pg.Pool): DrawRepository {
  return {
    latest: () => getLatestPublicDraw(pool),
    byDate: (d) => getPublicDraw(pool, d),
    list: (q) => listPublicDraws(pool, q),
    history: (d) => getPublicHistory(pool, d),
    ready: () => pingDatabase(pool),
  };
}

/**
 * Read-through LRU in front of a repository (system design §6). Misses (null)
 * are cached too, so a burst for an unpublished date does not hit the DB each
 * time. The TTL bounds how long a correction takes to show here; the CDN purge
 * handles the edge.
 */
export function cachedRepository(
  inner: DrawRepository,
  opts: { maxEntries: number; ttlSeconds: number; now?: () => number },
): DrawRepository {
  const cache = new LruCache<{ value: unknown }>(opts.maxEntries, opts.ttlSeconds * 1000, opts.now);
  // concurrent misses for one key share a single database query (stampede guard)
  const inflight = new Map<string, Promise<unknown>>();
  const memo = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit) return Promise.resolve(hit.value as T);
    const pending = inflight.get(key);
    if (pending) return pending as Promise<T>;
    const p = load()
      .then((value) => {
        cache.set(key, { value }); // failures are never cached
        return value;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
  return {
    latest: () => memo('latest', () => inner.latest()),
    byDate: (d) => memo(`draw:${d}`, () => inner.byDate(d)),
    list: (q) => memo(`list:${q.year ?? ''}:${q.before ?? ''}:${q.limit}`, () => inner.list(q)),
    history: (d) => memo(`history:${d}`, () => inner.history(d)),
    ready: () => inner.ready(),
  };
}
