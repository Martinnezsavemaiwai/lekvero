/**
 * Draw calendar planning (pure). GLO has no endpoint that lists draws, so the
 * calendar is discovered by probing candidate dates (data-sources §6 q3).
 *
 * Each month has two slots: A (around the 1st) and B (around the 16th). A slot
 * holds at most one draw, so probing stops at the first date that has one.
 * Candidates are ordered by how often GLO uses them: the regular day first,
 * then the known substitutes (the 2nd, the end of the previous month, the 17th…).
 */

export type Slot = `${number}-${string}-${'A' | 'B'}`;
export type Direction = 'asc' | 'desc';

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const SLOT_RE = /^(\d{4})-(0[1-9]|1[0-2])-([AB])$/;

export function parseMonth(month: string): { year: number; month: number } {
  const m = MONTH_RE.exec(month);
  if (!m) throw new Error(`Expected a month as YYYY-MM, got "${month}".`);
  return { year: Number(m[1]), month: Number(m[2]) };
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
const iso = (y: number, m: number, d: number) => `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function shift(year: number, month: number, by: number): { year: number; month: number } {
  const i = year * 12 + (month - 1) + by;
  return { year: Math.floor(i / 12), month: (i % 12) + 1 };
}

/** Every month from `from` to `to`, inclusive, ascending. */
export function monthsBetween(from: string, to: string): string[] {
  const a = parseMonth(from);
  const b = parseMonth(to);
  if (a.year * 12 + a.month > b.year * 12 + b.month) {
    throw new Error(`--from ${from} is after --to ${to}.`);
  }
  const out: string[] = [];
  for (let c = a; c.year * 12 + c.month <= b.year * 12 + b.month; c = shift(c.year, c.month, 1)) {
    out.push(`${pad(c.year, 4)}-${pad(c.month)}`);
  }
  return out;
}

export function slotsBetween(from: string, to: string, direction: Direction): Slot[] {
  const slots = monthsBetween(from, to).flatMap((m) => [`${m}-A`, `${m}-B`] as Slot[]);
  return direction === 'asc' ? slots : slots.reverse();
}

export function candidatesFor(slot: string): string[] {
  const m = SLOT_RE.exec(slot);
  if (!m) throw new Error(`Expected a slot as YYYY-MM-A or YYYY-MM-B, got "${slot}".`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (m[3] === 'B') return [16, 17, 15, 18].map((d) => iso(year, month, d));
  const prev = shift(year, month, -1);
  const last = daysIn(prev.year, prev.month);
  return [
    iso(year, month, 1),
    iso(year, month, 2),
    iso(prev.year, prev.month, last),
    iso(prev.year, prev.month, last - 1),
    iso(year, month, 3),
  ];
}

/** The slot a date is a candidate of, or null when it is not a candidate date at all. */
export function slotOf(date: string): Slot | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (day >= 15 && day <= 18) return `${pad(year, 4)}-${pad(month)}-B` as Slot;
  if (day >= 1 && day <= 3) return `${pad(year, 4)}-${pad(month)}-A` as Slot;
  const last = daysIn(year, month);
  if (day >= last - 1) {
    const next = shift(year, month, 1);
    return `${pad(next.year, 4)}-${pad(next.month)}-A` as Slot;
  }
  return null;
}
