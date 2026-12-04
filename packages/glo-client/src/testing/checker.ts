import { checkTicket, gloRewardLabelFor } from '@lekvero/shared';
import type { DrawResult } from '@lekvero/shared';

export interface FakeVerdict {
  date: string;
  number: string;
  statusType: number;
  status_data: { reward: string }[];
}

/**
 * SYNTHETIC getcheckLotteryResult body for `numbers`, with verdicts computed
 * from `draw` by our own matching engine (so it "agrees" by construction).
 * `tamper` lets a test make the fake checker disagree or misbehave.
 * Categories without an observed GLO label get a label no mapper knows.
 */
export function fakeCheckerBody(
  draw: DrawResult,
  numbers: readonly string[],
  tamper?: (verdict: FakeVerdict) => FakeVerdict,
): string {
  const result = numbers.map((number) => {
    const wins = checkTicket(draw, number).wins;
    const verdict: FakeVerdict = {
      date: draw.drawDate,
      number,
      statusType: wins.length > 0 ? 1 : 2,
      status_data: wins.map((w) => ({ reward: gloRewardLabelFor(w.category) ?? 'unknown-label' })),
    };
    return tamper ? tamper(verdict) : verdict;
  });
  return JSON.stringify({
    statusMessage: 'getcheckLotteryResult - Success',
    statusCode: 200,
    message: null,
    status: true,
    response: {
      responseStatus: { operation: 'publicWebTicketCheck', status: 'Success', code: '00000' },
      result,
    },
  });
}
