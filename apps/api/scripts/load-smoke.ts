/**
 * Local load smoke for the public API (M7 acceptance stand-in for k6).
 *
 *   pnpm --filter @lekvero/api load-smoke -- [baseUrl] [rps] [seconds] [date]
 *
 * Sends requests at a constant arrival rate (open model: a slow server does
 * not slow the sender down), across the read endpoints, and prints latency
 * percentiles and the error rate. Point it only at a local server.
 */
const [base = 'http://127.0.0.1:4000', rpsArg = '200', secArg = '30', date = '2024-03-01'] =
  process.argv.slice(2).filter((a) => a !== '--');
const rps = Number(rpsArg);
const seconds = Number(secArg);

const host = new URL(base).hostname;
if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
  console.error(`refusing to load-test a non-local host: ${host}`);
  process.exit(2);
}

const paths = [
  '/api/v1/draws/latest',
  `/api/v1/draws/${date}`,
  '/api/v1/draws?limit=24',
  `/api/v1/draws/${date}/check?numbers=123456,654321,000000`,
  `/api/v1/draws/${date}/versions`,
  '/api/v1/prize-categories',
];

const latencies: number[] = [];
const statuses = new Map<number, number>();
let failures = 0;

async function one(path: string): Promise<void> {
  const t0 = performance.now();
  try {
    const res = await fetch(base + path);
    await res.arrayBuffer();
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
  } catch {
    failures++;
  }
  latencies.push(performance.now() - t0);
}

const total = rps * seconds;
const start = performance.now();
const inflight: Promise<void>[] = [];
for (let i = 0; i < total; i++) {
  const due = start + (i * 1000) / rps;
  const wait = due - performance.now();
  if (wait > 1) await new Promise((r) => setTimeout(r, wait));
  inflight.push(one(paths[i % paths.length]!));
}
await Promise.all(inflight);
const elapsed = (performance.now() - start) / 1000;

latencies.sort((a, b) => a - b);
const pct = (p: number) =>
  latencies[Math.min(latencies.length - 1, Math.ceil((p / 100) * latencies.length) - 1)]!;
const ok = statuses.get(200) ?? 0;
const errors = total - ok;
console.log(
  JSON.stringify(
    {
      target: base,
      requests: total,
      achieved_rps: Number((total / elapsed).toFixed(1)),
      p50_ms: Number(pct(50).toFixed(1)),
      p95_ms: Number(pct(95).toFixed(1)),
      p99_ms: Number(pct(99).toFixed(1)),
      max_ms: Number(latencies.at(-1)!.toFixed(1)),
      statuses: Object.fromEntries(statuses),
      network_failures: failures,
      error_rate: Number((errors / total).toFixed(4)),
    },
    null,
    2,
  ),
);
process.exit(errors > 0 ? 1 : 0);

export {};
