/** Deliberately broken (SYNTHETIC) upstream responses never reach publication. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingest } from '../../src/ingest';
import { World, fixtureBytes } from './world';

let w: World;
beforeAll(async () => {
  w = await new World().start('malformed');
});
afterAll(() => w.stop());

const CASES = [
  'bad-price.json',
  'duplicate-in-fifth.json',
  'five-digit-number.json',
  'missing-first.json',
  'near1-not-adjacent.json',
  'numeric-value.json',
  'status-false.json',
  'wrong-count-fourth.json',
];

describe('synthetic malformed responses', () => {
  it.each(CASES)(
    '%s: raw bytes kept; either rejected or quarantined; never approvable',
    async (file) => {
      const body = fixtureBytes(`synthetic/malformed/${file}`);
      const date = '2024-03-01';
      w.serve(date, body);
      const r = await ingest(
        { pool: w.db.writer, client: w.client(), actor: 'it-worker', log: w.logger() },
        { kind: 'date', date },
      );

      if (r.status === 'failed') {
        expect(r.bodyReceived).toBe(true);
        expect(['schema', 'unstorable']).toContain(r.kind);
        const [row] = await w.q<{ bytes: Buffer }>(
          'SELECT body_bytes AS bytes FROM raw_payload WHERE id = $1',
          [r.rawPayloadId],
        );
        expect(Buffer.compare(row!.bytes, body)).toBe(0);
      } else {
        expect(r).toMatchObject({
          status: 'ok',
          resultStatus: 'QUARANTINED',
          evidence: { status: 'validation_failed' },
        });
      }
      const draw = await w.q<{ c: string | null }>(
        "SELECT current_result_set_id AS c FROM draw WHERE draw_date = '2024-03-01'",
      );
      expect(draw.every((d) => d.c === null)).toBe(true);
      expect(
        await w.q("SELECT 1 FROM result_set WHERE verification_status IN ('VERIFIED','VALIDATED')"),
      ).toHaveLength(0);
      expect(w.checkerCalls).toBe(0);
    },
  );
});
