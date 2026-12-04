import { describe, expect, it } from 'vitest';
import { LruCache } from '../../src/lru';
import { RateLimiter } from '../../src/rate-limit';
import { cachedRepository } from '../../src/repository';
import { FakeRepo, fixtureDraw, publicDraw } from './helpers';

describe('LruCache', () => {
  it('evicts the least recently used entry and expires by TTL', () => {
    let t = 0;
    const c = new LruCache<number>(2, 1000, () => t);
    c.set('a', 1);
    c.set('b', 2);
    expect(c.get('a')).toBe(1); // a is now most recent
    c.set('c', 3); // evicts b
    expect(c.get('b')).toBeUndefined();
    expect(c.size).toBe(2);
    t = 1000;
    expect(c.get('a')).toBeUndefined();
  });

  it('a zero TTL disables caching', () => {
    const c = new LruCache<number>(10, 0);
    c.set('a', 1);
    expect(c.get('a')).toBeUndefined();
  });
});

describe('RateLimiter', () => {
  it('allows a burst, then refills at the configured rate', () => {
    let t = 0;
    const r = new RateLimiter(2, 1, () => t);
    expect(r.take('ip')).toBe(0);
    expect(r.take('ip')).toBe(0);
    expect(r.take('ip')).toBe(1);
    expect(r.take('other')).toBe(0); // per key
    t = 1000;
    expect(r.take('ip')).toBe(0);
    expect(r.take('ip')).toBeGreaterThan(0);
  });
});

describe('cachedRepository', () => {
  it('serves repeats from memory (misses too), shares in-flight loads, and expires', async () => {
    let t = 0;
    const inner = new FakeRepo([publicDraw(fixtureDraw('2024-03-01'))]);
    const repo = cachedRepository(inner, { maxEntries: 10, ttlSeconds: 60, now: () => t });
    const [a, b] = await Promise.all([repo.byDate('2024-03-01'), repo.byDate('2024-03-01')]);
    expect(a).toBe(b);
    await repo.byDate('2024-03-01');
    expect(await repo.byDate('1999-01-01')).toBeNull();
    expect(await repo.byDate('1999-01-01')).toBeNull();
    await repo.latest();
    await repo.latest();
    await repo.list({ limit: 5 });
    await repo.list({ limit: 5 });
    await repo.history('2024-03-01');
    await repo.history('2024-03-01');
    expect(inner.calls).toEqual([
      'byDate:2024-03-01',
      'byDate:1999-01-01',
      'latest',
      'list',
      'history:2024-03-01',
    ]);
    t = 60_000;
    await repo.byDate('2024-03-01');
    expect(inner.calls.at(-1)).toBe('byDate:2024-03-01');
    expect(await repo.ready()).toBe(true);
  });

  it('never caches a failure', async () => {
    const inner = new FakeRepo([]);
    const repo = cachedRepository(inner, { maxEntries: 10, ttlSeconds: 60 });
    inner.failWith = new Error('db down');
    await expect(repo.latest()).rejects.toThrow('db down');
    inner.failWith = null;
    expect(await repo.latest()).toBeNull();
    expect(inner.calls).toEqual(['latest', 'latest']);
  });
});
