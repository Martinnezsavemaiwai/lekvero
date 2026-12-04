import { z } from 'zod';
import type { GloClientConfigInput } from '@lekvero/glo-client';

const EnvSchema = z.object({
  /** Ingestion (writer) role. Never the migration owner or the API reader. */
  INGEST_DATABASE_URL: z.string().min(1),
  /**
   * Base URL of the GLO API. M5 is offline-only: the client itself refuses every
   * non-loopback host, so only a local fake/mock server can ever be configured.
   */
  GLO_API_BASE_URL: z.string().min(1),
  LEKVERO_ENV: z.enum(['local', 'test']),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Recorded in audit_log.actor for automated steps. */
  WORKER_ACTOR: z.string().min(1).default('worker'),
  GLO_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(5_000),
});

export interface WorkerConfig {
  readonly databaseUrl: string;
  readonly env: 'local' | 'test';
  readonly logLevel: z.infer<typeof EnvSchema>['LOG_LEVEL'];
  readonly actor: string;
  readonly glo: GloClientConfigInput;
}

/**
 * LEKVERO_ENV must be `local` or `test`: there is deliberately no value that
 * means "production" in M5. Live access needs a reviewed code change and an ADR.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const e = EnvSchema.parse(env);
  return {
    databaseUrl: e.INGEST_DATABASE_URL,
    env: e.LEKVERO_ENV,
    logLevel: e.LOG_LEVEL,
    actor: e.WORKER_ACTOR,
    glo: {
      baseUrl: e.GLO_API_BASE_URL,
      minIntervalMs: e.GLO_MIN_INTERVAL_MS,
      // Test-only escape hatch of the client; it only works together with a loopback target.
      allowFastIntervalForLoopbackTests: e.LEKVERO_ENV === 'test',
    },
  };
}
