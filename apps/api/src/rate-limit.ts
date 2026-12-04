import { LruCache } from './lru';

/**
 * Per-key token bucket. A cheap in-app guard only: the CDN/edge does the real
 * rate limiting (system design §5). Buckets live in an LRU so memory is bounded.
 */
export class RateLimiter {
  private readonly buckets: LruCache<{ tokens: number; at: number }>;

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
    private readonly now: () => number = Date.now,
    maxKeys = 10_000,
  ) {
    // a full bucket refills within burst/perSecond seconds; keep idle keys a bit longer
    this.buckets = new LruCache(maxKeys, Math.ceil((burst / perSecond) * 1000) + 60_000, now);
  }

  /** Takes one token. Returns 0 when allowed, else the seconds to wait. */
  take(key: string): number {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: t };
    const tokens = Math.min(this.burst, b.tokens + ((t - b.at) / 1000) * this.perSecond);
    if (tokens >= 1) {
      this.buckets.set(key, { tokens: tokens - 1, at: t });
      return 0;
    }
    this.buckets.set(key, { tokens, at: t });
    return Math.max(1, Math.ceil((1 - tokens) / this.perSecond));
  }
}
