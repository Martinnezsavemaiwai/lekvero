import { pino } from 'pino';
import type { DestinationStream, Logger } from 'pino';

export type { Logger };

/**
 * Structured JSON logging. Policy: log identifiers, counts, statuses and
 * hashes only. Raw payload bodies, response headers, credentials and
 * connection strings are NEVER passed to the logger; the redaction list is a
 * second line of defence, not the first.
 */
const REDACT = [
  'body',
  'bodyBytes',
  'rawBody',
  'payload',
  'headers',
  'responseHeaders',
  'password',
  'token',
  'authorization',
  'cookie',
  'databaseUrl',
  'connectionString',
  '*.body',
  '*.bodyBytes',
  '*.headers',
  '*.responseHeaders',
  '*.password',
  '*.token',
  '*.authorization',
  '*.cookie',
  '*.databaseUrl',
  '*.connectionString',
];

export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: 'lekvero-worker' },
      redact: { paths: REDACT, censor: '[redacted]' },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination,
  );
}

/** Error summary that is safe to log or store: never includes a response body. */
export function describeError(err: unknown): { name: string; kind?: string; message: string } {
  if (err instanceof Error) {
    const kind = (err as { kind?: unknown }).kind;
    return {
      name: err.name,
      ...(typeof kind === 'string' ? { kind } : {}),
      message: err.message.slice(0, 300),
    };
  }
  return { name: 'NonError', message: 'non-error value thrown' };
}
