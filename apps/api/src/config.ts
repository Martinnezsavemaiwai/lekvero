import { z } from 'zod';

const EnvSchema = z.object({
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Reader-role connection (lekvero_api). Required to serve draws; /health works without it. */
  API_DATABASE_URL: z.string().min(1).optional(),
  /** In-app per-IP guard (the edge does the real rate limiting): bucket size and refill rate. */
  RATE_LIMIT_BURST: z.coerce.number().int().min(1).max(10_000).default(60),
  RATE_LIMIT_PER_SECOND: z.coerce.number().min(0.1).max(10_000).default(20),
  /** In-memory LRU in front of the database. */
  CACHE_TTL_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(100_000).default(1000),
  /** Behind a CDN or proxy, take the client IP from X-Forwarded-For. */
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export type ApiConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  return EnvSchema.parse(env);
}
