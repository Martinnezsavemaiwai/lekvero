# ADR-0005: Draw calendar discovery and offline backfill (M6)

- Status: Implemented on `claude/m6-backfill` (offline scope chosen by the project owner before M6)
- Date: 2026-12-04

## Context

The roadmap's M6 asks for a curated draw calendar, a resumable rate-limited backfill and an era-boundary report, and expects one supervised backfill against staging. Three facts limit what can run now:

- The platform is offline-only (ADR-0003, ADR-0004). Live GLO access needs a reviewed code change and its own ADR.
- The M0 data-usage email to GLO has not been sent, so there is no permission yet (risk R1).
- There is no staging environment until M9.

The owner chose to build all of M6 offline now and run it against GLO later.

## Decision

### Calendar model (pure, `apps/worker/src/calendar.ts`)

Each month has two **slots**: `YYYY-MM-A` (around the 1st) and `YYYY-MM-B` (around the 16th). A slot holds at most one draw. Candidate dates, in probing order:

| Slot | Candidates |
|---|---|
| A | the 1st, the 2nd, the last and second-to-last day of the previous month, the 3rd |
| B | the 16th, the 17th, the 15th, the 18th |

Every candidate date belongs to exactly one slot (unit-tested over 2019–2026). Known substitute dates in the fixtures (2020-01-17, 2025-01-17, 2020-12-30 → 2021-01-A) are covered. A draw on any other date shows up in `report eras` as an off-calendar draw.

### Probe log (`calendar_probe`, migrations 0006 and 0007)

One append-only row per date asked: `probe_date`, `slot`, `outcome` (`FOUND`, `NO_DATA`, `FAILED`), the `import_run`, and the raw payload the answer is based on (required unless `FAILED`). The latest row per date is the current state. Update, delete and truncate are refused by triggers. The writer role may SELECT and INSERT. The API role has no access.

The calendar itself is not a separate table: a slot's draw is the `draw` row on one of its candidate dates, and an empty slot is one whose candidates all answered `NO_DATA`.

### Backfill (`backfill` command)

- Walks slots newest first by default (`--direction asc` is available).
- Each probe is a normal `ingest` with trigger `backfill`: raw bytes first, validation layers 1–3, versioned import, checker evidence. **Nothing is published.** Found draws wait for the operator like every other import (`approve`).
- Early exit: the first candidate with a draw ends the slot.
- Resume: a slot with a stored (non-rejected) result is `known`, and dates that answered `NO_DATA` are never asked again. Killing the process at any point loses at most the probe in flight, which `ingest` itself already tolerates.
- Stops at the request budget (`--max-requests`, default 50, max 1000), at the first failure (exit code 1, recorded as `FAILED`, asked again on the next run), or after `--stop-after-empty` consecutive empty slots (default 6, which is three months). The last rule is how the earliest coverage is found.
- Never asks about a date after today in ICT.
- Rate limiting is the GLO client's (one request at a time, minimum interval). Checker calls for found draws are not counted in the budget.
- `--dry-run` reads the resume state and lists the dates a real run would still ask. It makes no request and no write.

### Reports

- `report eras`: earliest and latest stored draw, first draw with `last3f` numbers (data-sources §6 q6), consecutive prize-structure eras and the boundaries between them, a structure that comes back (anomaly), off-calendar draw dates, status counts, and every draw still awaiting an operator.
- `report calendar --year YYYY`: each slot as `draw`, `empty`, `partial` or `unprobed`.

## Consequences and known limitations

- **The M6 acceptance run has not happened.** "Backfill from the earliest available draw to the present against staging", the closing of data-sources open questions 4 and 6, and the probe-volume estimate all wait for live access, GLO's answer to the M0 email, and a staging environment (M9). That run needs a new ADR that lifts the loopback-only rule in a reviewed change.
- **Operator approval does not scale to a full backfill.** About 350 historical draws would each need `approve`. A batch approval with its own evidence rules (for example the GLO PDF archive) is a follow-up decision, not part of this ADR.
- "Empty slot" means GLO returned no data on every candidate date. It is not proof that no draw happened (postponed or cancelled draws, or a substitute date outside the candidates).
- The validation rules "date is on the draw calendar" and "prize amounts match the era" are still open: the calendar is now discoverable, but an amount table per era does not exist yet.
- Era detection over the archived fixtures can only say the boundary lies between 2015-01-16 (legacy) and 2020-01-17 (modern). The exact draw needs the live backfill.
