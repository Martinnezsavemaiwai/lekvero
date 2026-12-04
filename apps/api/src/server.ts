import { createPool } from '@lekvero/db';
import { buildApp } from './app';
import { loadConfig } from './config';
import { cachedRepository, pgRepository } from './repository';

const config = loadConfig();
const pool = config.API_DATABASE_URL ? createPool(config.API_DATABASE_URL, 'lekvero-api') : null;
const app = buildApp(
  config,
  pool
    ? {
        repo: cachedRepository(pgRepository(pool), {
          maxEntries: config.CACHE_MAX_ENTRIES,
          ttlSeconds: config.CACHE_TTL_SECONDS,
        }),
      }
    : {},
);
if (!pool) app.log.warn('API_DATABASE_URL is not set: only /health and the OpenAPI document work');

app.listen({ host: config.API_HOST, port: config.API_PORT }).catch((err: unknown) => {
  app.log.error(err);
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(
    signal,
    () =>
      void app
        .close()
        .then(() => pool?.end())
        .then(() => process.exit(0)),
  );
}
