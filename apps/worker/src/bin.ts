// Entry point: `pnpm --filter @lekvero/worker cli -- <command>`. Kept thin on purpose; the logic is in cli.ts.
import { createPool } from '@lekvero/db';
import { GloClient } from '@lekvero/glo-client';
import { runCli } from './cli';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { noopPurger } from './purge';

const config = loadConfig();
const log = createLogger(config.logLevel);
const pool = createPool(config.databaseUrl, 'lekvero-worker');
try {
  // Throws GloOfflineGuardError for any non-loopback GLO_API_BASE_URL (M5 is offline-only).
  const client = new GloClient(config.glo);
  process.exitCode = await runCli(process.argv.slice(2), {
    pool,
    client,
    actor: config.actor,
    log,
    purger: noopPurger, // no cache exists locally; a real purger arrives with deployment
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
  });
} finally {
  await pool.end();
}
