import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { GloClient, GloOfflineGuardError } from '@lekvero/glo-client';
import type { HttpTransport } from '@lekvero/glo-client';
import { runCli } from '../../src/cli';
import type { CliDeps } from '../../src/cli';
import { loadConfig } from '../../src/config';
import { createLogger, describeError } from '../../src/logger';
import { retryDelayMs } from '../../src/purge';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const ENV = {
  INGEST_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db',
  GLO_API_BASE_URL: 'http://127.0.0.1:9999',
  LEKVERO_ENV: 'test',
};

describe('config', () => {
  it('loads a local/test configuration with safe defaults', () => {
    const c = loadConfig(ENV);
    expect(c).toMatchObject({ env: 'test', actor: 'worker', logLevel: 'info' });
    expect(c.glo).toMatchObject({
      baseUrl: 'http://127.0.0.1:9999',
      allowFastIntervalForLoopbackTests: true,
    });
  });

  it('has no production mode: only local and test exist in M5', () => {
    expect(() => loadConfig({ ...ENV, LEKVERO_ENV: 'production' })).toThrow();
    expect(() => loadConfig({ ...ENV, LEKVERO_ENV: undefined })).toThrow();
    expect(loadConfig({ ...ENV, LEKVERO_ENV: 'local' }).glo.allowFastIntervalForLoopbackTests).toBe(
      false,
    );
  });

  it('requires the database and GLO URLs', () => {
    expect(() => loadConfig({ LEKVERO_ENV: 'test' })).toThrow();
  });

  it('a configured live GLO host is rejected when the client is built, before any I/O', () => {
    const live = loadConfig({ ...ENV, GLO_API_BASE_URL: 'https://www.glo.or.th' });
    let calls = 0;
    const transport: HttpTransport = {
      request: () => {
        calls++;
        throw new Error('must not be reached');
      },
    };
    expect(() => new GloClient(live.glo, { transport })).toThrow(GloOfflineGuardError);
    expect(calls).toBe(0);
  });
});

describe('offline-only by construction', () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith('.ts'));
  const source = files.map((f) => [f, readFileSync(join(SRC, f), 'utf8')] as const);

  it('no worker source names a live GLO host or opens its own network connection', () => {
    for (const [name, text] of source) {
      expect(text, name).not.toMatch(/glo\.or\.th/i);
      expect(text, name).not.toMatch(/from 'node:(http|https|net|tls|dns)'/);
      expect(text, name).not.toMatch(/\bfetch\(|undici|axios|node-fetch/);
    }
  });

  it('the worker can never promote a result itself: no call to the legacy verification functions', () => {
    for (const [name, text] of source) {
      expect(text, name).not.toMatch(
        /verifyResultSet|approveCorrection|recordOfficialEvidence|recordOperatorReview/,
      );
    }
    // the single publication path is the operator-gated transaction
    const approvers = source.filter(([, t]) => /approveResultSet\(/.test(t)).map(([n]) => n);
    expect(approvers).toEqual(['cli.ts']);
  });

  it('the only way out is the GLO client (which is loopback-only)', () => {
    const users = source.filter(([, t]) => /@lekvero\/glo-client/.test(t)).map(([n]) => n);
    expect(users.sort()).toEqual([
      'bin.ts',
      'cli.ts',
      'config.ts',
      'evidence.ts',
      'ingest.ts',
      'raw-store.ts',
    ]);
    const testing = source.filter(([, t]) => /glo-client\/testing/.test(t));
    expect(testing, 'test-only entry point must not be used by production code').toEqual([]);
  });
});

describe('logger', () => {
  const capture = () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _e, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    return { lines, log: createLogger('info', sink) };
  };

  it('emits structured JSON and redacts bodies, headers and credentials even if passed by mistake', () => {
    const { lines, log } = capture();
    log.info(
      {
        runId: 7,
        body: 'RAW-BODY',
        headers: { 'set-cookie': 'sid=abc' },
        nested: {
          token: 'TOK',
          password: 'PW',
          body: 'NESTED-BODY',
          connectionString: 'postgres://u:p@h/db',
        },
      },
      'hello',
    );
    const rec = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(rec).toMatchObject({
      service: 'lekvero-worker',
      msg: 'hello',
      runId: 7,
      body: '[redacted]',
    });
    for (const secret of ['RAW-BODY', 'sid=abc', 'TOK', 'PW', 'NESTED-BODY', 'u:p@h']) {
      expect(lines[0]).not.toContain(secret);
    }
  });

  it('describeError is bounded and never needs a response body', () => {
    expect(describeError(new Error('x'.repeat(1000))).message).toHaveLength(300);
    expect(describeError('nope')).toEqual({ name: 'NonError', message: 'non-error value thrown' });
    const e = Object.assign(new Error('boom'), { kind: 'http' });
    expect(describeError(e)).toEqual({ name: 'Error', kind: 'http', message: 'boom' });
  });
});

describe('purge retry backoff', () => {
  it('doubles from 30 s and is capped at one hour', () => {
    expect([1, 2, 3].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000]);
    expect(retryDelayMs(30)).toBe(3_600_000);
  });
});

describe('cli usage errors (no database is touched)', () => {
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const deps = {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
    } as unknown as CliDeps;
    const code = await runCli(argv, deps);
    return { code, out, err };
  };

  it.each([
    [[]],
    [['nope']],
    [['ingest']],
    [['ingest', 'date']],
    [['review']],
    [['review', 'inspect']],
    [['review', 'inspect', 'x']],
    [['purge']],
    [['approve', '1']],
    [['reject', '1', '--operator', 'alice']],
    [['review', 'list', '--bogus']],
    [['correct', '1']],
    [
      [
        'correct',
        '1',
        '--operator',
        'alice',
        '--reason',
        'compared against the PDF',
        '--evidence-ref',
        'pdf',
        '--content-hash',
        'ab',
        '--expect-current',
        'none',
      ],
    ],
    [
      [
        'correct',
        '1',
        '--operator',
        'alice',
        '--reason',
        'compared against the PDF',
        '--evidence-ref',
        'pdf',
        '--content-hash',
        'ab',
        '--expect-current',
        '2',
        '--detected-by',
        'gut-feeling',
      ],
    ],
    [['reconcile', 'now']],
    [['backfill', 'now']],
    [['backfill', '--from', '2024-13']],
    [['backfill', '--to', '2024']],
    [['backfill', '--from', '2025-02', '--to', '2025-01']],
    [['backfill', '--direction', 'up']],
    [['backfill', '--max-requests', '0']],
    [['backfill', '--max-requests', '1001']],
    [['backfill', '--stop-after-empty', '49']],
    [['backfill', '--bogus']],
    [['report']],
    [['report', 'eras', 'now']],
    [['report', 'calendar']],
    [['report', 'calendar', '--year', 'next']],
    [['report', 'calendar', '--year', '1989']],
    [['report', 'calendar', '--year', '2024', 'extra']],
    [['reconcile', '--limit', '0']],
    [['reconcile', '--limit', '61']],
    [['reconcile', '--limit', 'six']],
  ])('%j → exit 2 with usage', async (argv) => {
    const r = await run(...argv);
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/lekvero-worker \(offline-only; no live GLO access\)/);
  });
});
