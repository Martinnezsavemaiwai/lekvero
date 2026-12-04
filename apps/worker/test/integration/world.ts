/**
 * Test harness: PostgreSQL 17 (real roles) + the local fake GLO server.
 * Nothing here can reach a non-loopback host.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { dbFor } from '@lekvero/db';
import type { ClaimedPurge } from '@lekvero/db';
import { freshDatabase } from '@lekvero/db/testing';
import type { TestDb } from '@lekvero/db/testing';
import { GloClient } from '@lekvero/glo-client';
import type { GloClientConfigInput } from '@lekvero/glo-client';
import { FakeClock, FakeGlo, fakeCheckerBody } from '@lekvero/glo-client/testing';
import type { FakeVerdict, Scenario } from '@lekvero/glo-client/testing';
import { GloByDateEnvelopeSchema, GloLatestEnvelopeSchema, mapGloDraw } from '@lekvero/shared';
import type { DrawResult } from '@lekvero/shared';
import { runCli } from '../../src/cli';
import type { CliDeps } from '../../src/cli';
import { createLogger } from '../../src/logger';
import type { CachePurger } from '../../src/purge';

void dbFor;

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../fixtures/glo/v1');
export const fixtureBytes = (rel: string): Buffer => readFileSync(join(FIXTURES, rel));
export const byDateFixture = (date: string): Buffer =>
  fixtureBytes(`live/result-by-date/${date}.json`);

/** Draw as GLO's by-date body would be mapped (what the checker is "supposed" to agree with). */
export function drawOfBody(body: Buffer | string): DrawResult {
  const env = GloByDateEnvelopeSchema.parse(JSON.parse(body.toString()));
  return mapGloDraw(env.response!.result);
}

/** SYNTHETIC variant of a by-date fixture: replaces the first fifth-prize number. Not GLO data. */
export function variantBody(date: string, replacement: string): Buffer {
  const json = JSON.parse(byDateFixture(date).toString()) as {
    response: { result: { data: { fifth: { number: { value: string }[] } } } };
  };
  json.response.result.data.fifth.number[0]!.value = replacement;
  return Buffer.from(JSON.stringify(json));
}

export function drawOfLatestBody(body: Buffer): DrawResult {
  return mapGloDraw(GloLatestEnvelopeSchema.parse(JSON.parse(body.toString())).response);
}

export class InjectedFailure extends Error {
  constructor() {
    super('injected failure');
  }
}

/** Drizzle wraps driver errors ("Failed query"); find the injected one anywhere in the cause chain. */
export async function rejectsInjected(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (e) {
    for (let c: unknown = e; c; c = (c as { cause?: unknown }).cause) {
      if (c instanceof InjectedFailure) return;
    }
    throw e;
  }
  throw new Error('expected the injected failure, but the call succeeded');
}

export type CheckerMode =
  | { type: 'agree' }
  | { type: 'tamper'; fn: (v: FakeVerdict) => FakeVerdict }
  | { type: 'scenario'; scenario: Scenario };

export class World {
  readonly glo = new FakeGlo();
  readonly clock = new FakeClock();
  readonly logs: string[] = [];
  db!: TestDb;
  /** draw date → scenario served for getLotteryResult */
  byDate = new Map<string, Scenario>();
  /** Served for by-date requests with no entry in `byDate` (default: HTTP 404). */
  byDateFallback: Scenario | null = null;
  /** Every date asked of getLotteryResult, in order. */
  readonly byDateRequests: string[] = [];
  latest: Buffer | null = null;
  checker: CheckerMode = { type: 'agree' };
  checkerCalls = 0;

  async start(label: string): Promise<this> {
    this.db = await freshDatabase(label);
    await this.glo.start();
    this.glo.setHandler((req) => {
      if (req.path.endsWith('/getLatestLottery')) {
        return this.latest ? { type: 'body', body: this.latest } : { type: 'status', status: 404 };
      }
      if (req.path.endsWith('/getLotteryResult')) {
        const { date: day, month, year } = JSON.parse(req.body) as Record<string, string>;
        const key = `${year}-${month}-${day}`;
        this.byDateRequests.push(key);
        return this.byDate.get(key) ?? this.byDateFallback ?? { type: 'status', status: 404 };
      }
      if (req.path.endsWith('/getcheckLotteryResult')) {
        this.checkerCalls++;
        if (this.checker.type === 'scenario') return this.checker.scenario;
        const parsed = JSON.parse(req.body) as {
          period_date: string;
          number: { lottery_num: string }[];
        };
        const served = this.byDate.get(parsed.period_date);
        const draw =
          served?.type === 'body'
            ? drawOfBody(served.body as Buffer)
            : this.latest && drawOfLatestBody(this.latest).drawDate === parsed.period_date
              ? drawOfLatestBody(this.latest)
              : null;
        if (!draw) return { type: 'status', status: 500 };
        const body = fakeCheckerBody(
          draw,
          parsed.number.map((n) => n.lottery_num),
          this.checker.type === 'tamper' ? this.checker.fn : undefined,
        );
        return { type: 'body', body };
      }
      return undefined;
    });
    return this;
  }

  serve(date: string, body: Buffer): void {
    this.byDate.set(date, { type: 'body', body });
  }

  /** Fast, deterministic client; override retry/circuit per test. */
  client(over: Partial<GloClientConfigInput> = {}): GloClient {
    return new GloClient(
      {
        baseUrl: this.glo.baseUrl,
        minIntervalMs: 0,
        allowFastIntervalForLoopbackTests: true,
        timeoutMs: 2_000,
        retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 50, totalBudgetMs: 10_000 },
        ...over,
      },
      { clock: this.clock, random: () => 0.5 },
    );
  }

  /** Logger writing into `logs` so tests can assert on everything that was logged. */
  logger() {
    const sink = new Writable({
      write: (chunk: Buffer, _enc, cb) => {
        this.logs.push(chunk.toString());
        cb();
      },
    });
    return createLogger('debug', sink);
  }

  cli(client: GloClient, purger?: CachePurger, now?: () => Date) {
    const out: string[] = [];
    const err: string[] = [];
    const deps: CliDeps = {
      pool: this.db.writer,
      client,
      actor: 'it-worker',
      log: this.logger(),
      ...(purger ? { purger } : {}),
      ...(now ? { now } : {}),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    };
    return { out, err, run: (...argv: string[]) => runCli(argv, deps), deps };
  }

  async q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.owner.query(sql, params)).rows as T[];
  }

  async one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
    const rows = await this.q<T>(sql, params);
    if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
    return rows[0]!;
  }

  async stop(): Promise<void> {
    await this.glo.stop();
    await this.db.close();
  }
}

export class RecordingPurger implements CachePurger {
  readonly events: ClaimedPurge[] = [];
  failNext = 0;
  onPurge: ((e: ClaimedPurge) => Promise<void>) | null = null;
  async purge(e: ClaimedPurge): Promise<void> {
    await this.onPurge?.(e);
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('simulated cdn outage');
    }
    this.events.push(e);
  }
}

/**
 * Failure injection: make the first statement matching `match` throw (once),
 * on whatever connection runs it. Returns a restore function.
 */
export function failOnce(world: World, match: (sql: string, params: unknown[]) => boolean) {
  const pool = world.db.writer as unknown as { connect: (...a: unknown[]) => unknown };
  const original = pool.connect.bind(pool);
  let armed = true;
  const patch = (client: { query: (...q: unknown[]) => unknown }) => {
    const q = client.query.bind(client);
    client.query = (...args: unknown[]) => {
      const first = args[0] as string | { text: string; values?: unknown[] };
      const text = typeof first === 'string' ? first : first.text;
      // drizzle calls query({ name, text, types }, params); raw callers query(text, params)
      const values =
        (typeof first === 'string' ? undefined : first.values) ?? (args[1] as unknown[]) ?? [];
      if (armed && typeof text === 'string' && match(text, values)) {
        armed = false;
        return Promise.reject(new InjectedFailure());
      }
      return q(...args);
    };
  };
  // pg.Pool uses both connect() and connect(callback) internally
  pool.connect = (cb?: unknown) => {
    if (typeof cb === 'function') {
      return original(
        (err: unknown, client: { query: (...q: unknown[]) => unknown }, done: unknown) => {
          if (client) patch(client);
          (cb as (...x: unknown[]) => void)(err, client, done);
        },
      );
    }
    return (original() as Promise<{ query: (...q: unknown[]) => unknown }>).then((c) => {
      patch(c);
      return c;
    });
  };
  return () => {
    pool.connect = original;
  };
}
