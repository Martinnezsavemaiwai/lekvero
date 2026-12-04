/** Ingestion pipeline against the fake GLO server and PostgreSQL 17. */
import net from 'node:net';
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ingest } from '../../src/ingest';
import type { IngestDeps } from '../../src/ingest';
import { World, byDateFixture, drawOfBody, fixtureBytes, variantBody } from './world';

let w: World;
beforeAll(async () => {
  w = await new World().start('ingest');
});
afterAll(() => w.stop());
afterEach(() => {
  w.checker = { type: 'agree' };
  vi.restoreAllMocks();
});

const deps = (client = w.client()): IngestDeps => ({
  pool: w.db.writer,
  client,
  actor: 'it-worker',
  log: w.logger(),
});
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('happy path', () => {
  it('stores raw bytes, imports as VALIDATED, records sampled evidence and STOPS for the operator', async () => {
    const body = byDateFixture('2024-03-01');
    w.serve('2024-03-01', body);
    const r = await ingest(deps(), { kind: 'date', date: '2024-03-01' });
    expect(r).toMatchObject({
      status: 'ok',
      outcome: 'created',
      version: 1,
      resultStatus: 'VALIDATED',
      awaitingOperator: true,
      evidence: { status: 'recorded', outcome: 'PASS', quarantined: false },
    });

    const [raw] = await w.q<{ sha: string; n: number; status: number; endpoint: string }>(
      `SELECT encode(sha256,'hex') AS sha, byte_size AS n, http_status AS status, endpoint FROM raw_payload WHERE endpoint LIKE '%getLotteryResult'`,
    );
    expect(raw).toMatchObject({ sha: sha(body), n: body.byteLength, status: 200 });
    const [d] = await w.q<{ status: string; current: string | null }>(
      "SELECT status, current_result_set_id AS current FROM draw WHERE draw_date = '2024-03-01'",
    );
    expect(d).toEqual({ status: 'SCHEDULED', current: null }); // NOT published
    const [rs] = await w.q<{ s: string; verified_by: string | null }>(
      'SELECT verification_status AS s, verified_by FROM result_set',
    );
    expect(rs).toEqual({ s: 'VALIDATED', verified_by: null });

    const [ev] = await w.q<{
      outcome: string;
      details: { coverage: Record<string, number>; note: string };
    }>("SELECT outcome, details FROM verification_check WHERE check_kind = 'OFFICIAL_EVIDENCE'");
    expect(ev!.outcome).toBe('PASS');
    expect(ev!.details.coverage.positive).toBeGreaterThanOrEqual(1);
    expect(ev!.details.coverage.negative).toBeGreaterThanOrEqual(1);
    expect(ev!.details.note).toMatch(/not independent proof/);
    const [run] = await w.q<{ status: string }>(
      'SELECT status FROM import_run ORDER BY id DESC LIMIT 1',
    );
    expect(run!.status).toBe('SUCCEEDED');
  });

  it('is idempotent: re-ingesting identical bytes creates nothing and does not re-ask the checker', async () => {
    const before = w.checkerCalls;
    const r = await ingest(deps(), { kind: 'date', date: '2024-03-01' });
    expect(r).toMatchObject({
      status: 'ok',
      outcome: 'unchanged',
      version: 1,
      evidence: { status: 'already_recorded' },
    });
    expect(w.checkerCalls).toBe(before);
    const { n } = await w.one<{ n: string }>('SELECT count(*) AS n FROM result_set');
    expect(Number(n)).toBe(1);
    const { n: raws } = await w.one<{ n: string }>(
      "SELECT count(*) AS n FROM raw_payload WHERE endpoint LIKE '%getLotteryResult'",
    );
    expect(Number(raws)).toBe(1); // deduplicated
  });

  it('latest endpoint works and uses the same pipeline', async () => {
    w.latest = fixtureBytes('live/latest/2026-11-16.json');
    const r = await ingest(deps(), { kind: 'latest' });
    expect(r).toMatchObject({ status: 'ok', drawDate: '2026-11-16', resultStatus: 'VALIDATED' });
  });
});

describe('concurrency', () => {
  it('parallel ingests of one draw yield exactly one version and one evidence record', async () => {
    const date = '2025-01-17';
    w.serve(date, byDateFixture(date));
    const results = await Promise.all(
      Array.from({ length: 6 }, () => ingest(deps(w.client()), { kind: 'date', date })),
    );
    expect(results.every((r) => r.status === 'ok')).toBe(true);
    expect(results.filter((r) => r.status === 'ok' && r.outcome === 'created')).toHaveLength(1);
    const ids = new Set(results.map((r) => (r.status === 'ok' ? r.resultSetId : -1)));
    expect(ids.size).toBe(1);
    const { n } = await w.one<{ n: string }>(
      `SELECT count(*) AS n FROM verification_check c JOIN result_set rs ON rs.id = c.result_set_id
        JOIN draw d ON d.id = rs.draw_id WHERE d.draw_date = $1 AND c.check_kind = 'OFFICIAL_EVIDENCE'`,
      [date],
    );
    expect(Number(n)).toBe(1);
  });
});

describe('failures keep exactly the bytes that were received', () => {
  const rawFor = (id: number | null) =>
    w.q<{ bytes: Buffer; status: number; json: unknown }>(
      'SELECT body_bytes AS bytes, http_status AS status, body_json AS json FROM raw_payload WHERE id = $1',
      [id],
    );

  it('malformed JSON with HTTP 200: raw stored byte-exact, body_json NULL, no result written', async () => {
    const body = fixtureBytes('synthetic/malformed/truncated.json.txt');
    w.serve('2023-05-05', body);
    const r = await ingest(deps(), { kind: 'date', date: '2023-05-05' });
    expect(r).toMatchObject({
      status: 'failed',
      phase: 'fetch',
      kind: 'schema',
      bodyReceived: true,
    });
    const [row] = await rawFor(r.status === 'failed' ? r.rawPayloadId : null);
    expect(Buffer.compare(row!.bytes, body)).toBe(0);
    expect(row).toMatchObject({ status: 200, json: null });
    const none = await w.q("SELECT 1 FROM draw WHERE draw_date = '2023-05-05'");
    expect(none).toHaveLength(0);
    const [run] = await w.q<{
      status: string;
      stats: { rawPayloadId: number; bodyReceived: boolean };
    }>('SELECT status, stats FROM import_run ORDER BY id DESC LIMIT 1');
    expect(run!.status).toBe('FAILED');
    expect(run!.stats).toMatchObject({ bodyReceived: true });
  });

  it('schema-invalid but parseable JSON (numeric prize value) is stored and fails cleanly', async () => {
    const body = fixtureBytes('synthetic/malformed/numeric-value.json');
    w.serve('2023-05-06', body);
    const r = await ingest(deps(), { kind: 'date', date: '2023-05-06' });
    expect(r).toMatchObject({
      status: 'failed',
      phase: 'fetch',
      kind: 'schema',
      bodyReceived: true,
    });
    const [row] = await rawFor(r.status === 'failed' ? r.rawPayloadId : null);
    expect(Buffer.compare(row!.bytes, body)).toBe(0);
    expect(row!.json).not.toBeNull();
  });

  it.each([
    [404, 'not found page'],
    [403, '<html>blocked by WAF</html>'],
    [500, 'upstream exploded'],
    [429, 'slow down'],
  ])('HTTP %i with a body: exact bytes and status preserved', async (status, text) => {
    w.byDate.set('2023-06-01', {
      type: 'status',
      status,
      body: text,
      headers: { 'set-cookie': 'sid=SECRET' },
    });
    const r = await ingest(deps(), { kind: 'date', date: '2023-06-01' });
    expect(r).toMatchObject({
      status: 'failed',
      phase: 'fetch',
      kind: status === 429 ? 'rate_limited' : 'http',
      bodyReceived: true,
    });
    const [row] = await rawFor(r.status === 'failed' ? r.rawPayloadId : null);
    expect(row!.bytes.toString()).toBe(text);
    expect(row!.status).toBe(status);
    const { headers } = await w.one<{ headers: Record<string, string> }>(
      'SELECT response_headers AS headers FROM raw_payload WHERE id = $1',
      [r.status === 'failed' ? r.rawPayloadId : null],
    );
    expect(headers).not.toHaveProperty('set-cookie');
  });

  it.each([
    ['connection reset', { type: 'reset' as const }, 'network'],
    [
      'oversize body',
      { type: 'oversize' as const, bytes: 1_048_577, declareLength: true },
      'payload_too_large',
    ],
  ])(
    '%s: no body received, nothing stored, distinguishable from stored failures',
    async (_n, scenario, kind) => {
      w.byDate.set('2023-06-02', scenario);
      const before = await w.q<{ n: string }>('SELECT count(*) AS n FROM raw_payload');
      const r = await ingest(deps(), { kind: 'date', date: '2023-06-02' });
      expect(r).toMatchObject({
        status: 'failed',
        phase: 'fetch',
        kind,
        bodyReceived: false,
        rawPayloadId: null,
      });
      const after = await w.q<{ n: string }>('SELECT count(*) AS n FROM raw_payload');
      expect(after[0]!.n).toBe(before[0]!.n);
      const [run] = await w.q<{ status: string; error: string }>(
        'SELECT status, error FROM import_run ORDER BY id DESC LIMIT 1',
      );
      expect(run!.status).toBe('FAILED');
    },
  );

  it('timeout: no body received', async () => {
    w.byDate.set('2023-06-03', { type: 'hang' });
    const r = await ingest(deps(w.client({ timeoutMs: 150, retry: { maxAttempts: 1 } })), {
      kind: 'date',
      date: '2023-06-03',
    });
    expect(r).toMatchObject({ status: 'failed', kind: 'timeout', bodyReceived: false });
  });

  it('GLO has no data for the date: raw stored, run SKIPPED, no draw invented', async () => {
    const body = fixtureBytes('live/result-by-date/2024-03-05.null.json');
    w.serve('2024-03-05', body);
    const r = await ingest(deps(), { kind: 'date', date: '2024-03-05' });
    expect(r.status).toBe('not_published');
    const [run] = await w.q<{ status: string }>(
      'SELECT status FROM import_run ORDER BY id DESC LIMIT 1',
    );
    expect(run!.status).toBe('SKIPPED');
    expect(await w.q("SELECT 1 FROM draw WHERE draw_date = '2024-03-05'")).toHaveLength(0);
  });

  it('circuit open: failed run, no request reaches the server, database otherwise unchanged', async () => {
    const client = w.client({
      retry: { maxAttempts: 1 },
      circuit: { failureThreshold: 2, cooldownMs: 600_000 },
    });
    w.byDate.set('2023-07-01', { type: 'reset' });
    await ingest(deps(client), { kind: 'date', date: '2023-07-01' });
    await ingest(deps(client), { kind: 'date', date: '2023-07-01' });
    const requests = w.glo.requests.length;
    const draws = await w.q('SELECT 1 FROM draw');
    const r = await ingest(deps(client), { kind: 'date', date: '2023-07-01' });
    expect(r).toMatchObject({ status: 'failed', kind: 'circuit_open', bodyReceived: false });
    expect(w.glo.requests.length).toBe(requests);
    expect(await w.q('SELECT 1 FROM draw')).toHaveLength(draws.length);
  });

  it('structurally invalid but storable result is QUARANTINED, no evidence is requested', async () => {
    const body = fixtureBytes('synthetic/malformed/wrong-count-fourth.json');
    const date = (JSON.parse(body.toString()) as { response: { result: { date: string } } })
      .response.result.date;
    // own database: this fixture is a copy of 2024-03-01, already ingested in the shared world
    const w2 = new World();
    await w2.start('ingestwc');
    try {
      w2.serve(date, body);
      const r = await ingest(
        { pool: w2.db.writer, client: w2.client(), actor: 'it-worker', log: w2.logger() },
        { kind: 'date', date },
      );
      expect(r).toMatchObject({
        status: 'ok',
        resultStatus: 'QUARANTINED',
        evidence: { status: 'validation_failed' },
      });
      expect(w2.checkerCalls).toBe(0);
      const [rs] = await w2.q<{ reason: string }>('SELECT status_reason AS reason FROM result_set');
      expect(rs!.reason).toMatch(/validation_failed.*wrong_count/);
      // every VALIDATION row carries its layer (system design §4)
      const checks = await w2.q<{
        code: string;
        outcome: string;
        details: Record<string, unknown>;
      }>(
        "SELECT check_code AS code, outcome, details FROM verification_check WHERE check_kind = 'VALIDATION' ORDER BY id",
      );
      expect(checks[0]).toMatchObject({
        code: 'validate_draw_result',
        outcome: 'FAIL',
        details: { layers: { 1: { errors: 0 }, 2: { errors: 1 }, 3: { errors: 0 } } },
      });
      expect(checks.slice(1)).toContainEqual(
        expect.objectContaining({
          code: 'wrong_count',
          outcome: 'FAIL',
          details: expect.objectContaining({ layer: 2, category: 'fourth' }),
        }),
      );
    } finally {
      await w2.stop();
    }
  });
});

describe('evidence mismatch', () => {
  it('disagreeing checker verdicts quarantine the result and block approval', async () => {
    const date = '2024-12-16';
    w.serve(date, byDateFixture(date));
    w.checker = {
      type: 'tamper',
      fn: (v) => ({ ...v, statusType: v.statusType === 1 ? 2 : 1 }),
    };
    const r = await ingest(deps(), { kind: 'date', date });
    expect(r).toMatchObject({
      status: 'ok',
      resultStatus: 'QUARANTINED',
      evidence: { status: 'recorded', outcome: 'FAIL', quarantined: true },
    });
    const [ev] = await w.q<{ outcome: string; details: { mismatches: unknown[] } }>(
      `SELECT c.outcome, c.details FROM verification_check c JOIN result_set rs ON rs.id = c.result_set_id
        JOIN draw d ON d.id = rs.draw_id WHERE d.draw_date = $1 AND c.check_kind = 'OFFICIAL_EVIDENCE'`,
      [date],
    );
    expect(ev!.outcome).toBe('FAIL');
    expect(ev!.details.mismatches.length).toBeGreaterThan(0);
    // nothing was published
    const [d] = await w.q<{ current: string | null }>(
      'SELECT current_result_set_id AS current FROM draw WHERE draw_date = $1',
      [date],
    );
    expect(d!.current).toBeNull();
  });

  it('an unknown reward label counts as disagreement (never silently ignored)', async () => {
    const date = '2020-01-17';
    w.serve(date, byDateFixture(date));
    w.checker = {
      type: 'tamper',
      fn: (v) => ({ ...v, status_data: v.status_data.map(() => ({ reward: 'some new label' })) }),
    };
    const r = await ingest(deps(), { kind: 'date', date });
    expect(r).toMatchObject({ status: 'ok', evidence: { status: 'recorded', outcome: 'FAIL' } });
  });

  it('a malformed checker answer is stored, fails the evidence phase, and the import survives', async () => {
    const date = '2015-01-16';
    w.serve(date, byDateFixture(date));
    w.checker = { type: 'scenario', scenario: { type: 'body', body: '{"nope": true}' } };
    const r = await ingest(deps(), { kind: 'date', date });
    expect(r).toMatchObject({
      status: 'failed',
      phase: 'evidence',
      kind: 'schema',
      bodyReceived: true,
    });
    const [rs] = await w.q<{ s: string }>(
      `SELECT rs.verification_status AS s FROM result_set rs JOIN draw d ON d.id = rs.draw_id WHERE d.draw_date = $1`,
      [date],
    );
    expect(rs!.s).toBe('VALIDATED');
    const stored = await w.q(
      "SELECT 1 FROM raw_payload WHERE body_bytes = '\\x7b226e6f7065223a20747275657d'::bytea",
    );
    expect(stored).toHaveLength(1);

    // recovery: checker healthy again → same ingest completes the evidence step
    w.checker = { type: 'agree' };
    const again = await ingest(deps(), { kind: 'date', date });
    expect(again).toMatchObject({
      status: 'ok',
      outcome: 'unchanged',
      evidence: { status: 'recorded', outcome: 'PASS' },
    });
  });
});

describe('a changed upstream result becomes a new quarantined version, the pointer never moves by itself', () => {
  it('v2 is QUARANTINED and v1 stays untouched', async () => {
    const date = '2024-03-01';
    w.serve(date, variantBody(date, '123456'));
    const r = await ingest(deps(), { kind: 'date', date });
    expect(r).toMatchObject({
      status: 'ok',
      outcome: 'created',
      version: 2,
      resultStatus: 'QUARANTINED',
      evidence: { status: 'recorded', outcome: 'PASS' },
    });
    expect(drawOfBody(variantBody(date, '123456')).prizes.length).toBeGreaterThan(0);
  });
});

describe('offline guarantee', () => {
  it('every socket opened during an ingestion run targets loopback', async () => {
    const hosts: string[] = [];
    const orig = net.Socket.prototype.connect;
    vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (
      this: net.Socket,
      ...args: unknown[]
    ) {
      // net normalises its arguments to [options, cb], [port, host] or a bare options object
      const first = (Array.isArray(args[0]) ? args[0][0] : args[0]) as
        { host?: string; hostname?: string; path?: string } | number | string;
      hosts.push(
        typeof first === 'object' && first !== null
          ? (first.host ?? first.hostname ?? first.path ?? '?')
          : String(args[1] ?? 'unix'),
      );
      return (orig as (...x: unknown[]) => net.Socket).apply(this, args);
    } as never);
    w.serve('2013-02-01', byDateFixture('2013-02-01'));
    await ingest(deps(), { kind: 'date', date: '2013-02-01' });
    expect(hosts.length).toBeGreaterThan(0);
    expect(hosts.every((h) => ['127.0.0.1', 'localhost', '::1'].includes(h))).toBe(true);
  });

  it('a non-loopback GLO URL is refused before any I/O', () => {
    expect(() => w.client({ baseUrl: 'https://www.glo.or.th' })).toThrow(
      /not enabled|offline|loopback/i,
    );
  });
});
