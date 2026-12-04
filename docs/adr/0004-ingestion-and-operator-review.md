# ADR-0004: Offline ingestion and operator-gated publication (M5)

- Status: Implemented on `claude/m5-ingestion` (approved by the project owner before M5)
- Date: 2026-11-19

## Context

M3 gave us an immutable, versioned result store with a verification lifecycle. M4 gave us an offline-only GLO client. M5 connects them. The owner's decisions: stay offline (no live GLO calls), and never publish without an explicit operator approval, because agreement from GLO's checker is only supporting evidence.

## Decision

New packages `apps/worker` (Pino logging, `node:util` argument parsing, no other new dependencies) and `packages/validation` (pure rule engine, depends only on `@lekvero/shared`).

### Data flow

```
GloClient (loopback only) ──HTTP, no tx──▶ response
   │ body received? (2xx, schema/JSON error, 4xx/5xx/429)        no body: network, timeout, oversize,
   ▼ yes                                                         circuit open → nothing to store
storeRawPayload (own tx, dedup by sha256)                         "raw first"
   ▼
validateDrawResult → recordImport (short tx, draw row FOR UPDATE, version = max + 1)
   ▼ VALIDATED | QUARANTINED (validation failed, or conflicts with an existing version)
collectCheckerEvidence: deterministic sample ──HTTP, no tx──▶ GLO checker
   ▼ recordCheckerEvidenceOnce (short tx, result_set row lock; FAIL => QUARANTINED in the same tx)
STOP: the worker never calls verifyResultSet or approveCorrection
   ▼ operator: review inspect → approve (first publication) | correct (replace published) | reject
approveResultSet (ONE tx, draw row lock):
   OPERATOR_REVIEW PASS → VERIFIED → draw pointer (+ correction row) → publication_event (outbox)
   ▼ only after COMMIT
dispatchPurges: claim (SKIP LOCKED + lease) → purger.purge() → markPurged | markPurgeFailed (backoff)
```

### Reconciliation and corrections

- `reconcile [--limit N]` (default 6, as in system design §2; max 60) lists the N most recent draws that have a current result and runs each through the same `ingest` pipeline with `import_run.trigger = 'reconcile'`, one draw at a time. It reports each draw as `unchanged`, `candidate` (new or already pending), `missing_upstream` (GLO returned no data; nothing changes) or `failed` (the others still run; exit code 1). It never publishes.
- `approve` and `correct` share `approveResultSet` but pass an `intent` (`publish` / `correction`). Under the draw lock, `publish` refuses a draw that already has a current result and `correction` refuses one that has none. `correct` also refuses `--expect-current none` before touching the database, and records `--detected-by` (default `reconcile`) in the `correction` row.
- `inspect` prints the `approve` command when the draw was never published and the `correct` command otherwise.

### Separation of concerns

1. **Validation layers 1-3** (`VALIDATION` checks, `@lekvero/validation` `validateImport`): unknown draw keys (layer 1, WARN; status, schema and date are already refused by the client), category set, counts and digit lengths (layer 2), duplicates and near1 adjacency (layer 3). Every check row records its `layer`, and the summary row records per-layer counts. "Date is on the draw calendar" and "prize amounts match the era" wait for the M6 calendar and amount table. Layer 4 is the checker cross-check below; layer 5 (correction candidate) runs inside `recordImport`.
2. **Checker cross-check** (`OFFICIAL_EVIDENCE`, code `glo_checker_crosscheck`): supporting evidence only. The details record `scope: sampled_checker_crosscheck`, the coverage, the sampled numbers with expected outcomes, and an explicit "not independent proof" note.
3. **Operator review** (`OPERATOR_REVIEW`): identity, reason, and the independent artefact the operator compared (`--evidence-ref`).
4. **Publication**: the atomic approval above.

### Evidence sampling

The sample is deterministic (seeded by draw date and content hash). Every candidate is classified by the production matcher over the **complete** result, so a "negative" is verified, never assumed. Only numbers whose expected wins are all in categories with an _observed_ GLO checker label (`first`, `near1`, `last2`) are sampled: for any other category GLO's label is unknown, so a verdict could not be compared. The mix is up to 2 multi-prize tickets (only if the draw offers them), up to 4 positives (distinct categories first) and up to 4 negatives including near misses, capped at GLO's limit of 10 per call. Coverage is stored with the evidence, and approval requires at least one positive and one negative.

### Database changes (additive; no M3 invariant changed)

- `0004_publication_event`: outbox table (`PUBLISH` / `CORRECTION`, from/to result set, approver, purge bookkeeping, lease).
- `0005_publication_event_guard`: an event must describe the draw's real current pointer; identity columns are immutable; `DONE` is terminal; no delete or truncate; the writer role may INSERT and update only the `purge_*` columns; the reader role has no access.
- The existing lifecycle trigger, pointer rules, correction rules and audit trail are **unchanged and reused**. `audit_log` already records `draw.set_current` with the previous and new current ids. The append-only `OPERATOR_REVIEW` row carries the operator, reason, evidence reference and reviewed content hash.
- `@lekvero/db` additions: `approveResultSet`, `rejectResultSetByOperator`, `recordCheckerEvidenceOnce`, `listResultSets`, `listPublishedDraws`, `inspectResultSet`, the purge-queue functions and four typed errors. `ALLOWED_RESPONSE_HEADERS` moved to `@lekvero/shared`.

### Stale-candidate protection

`inspect` prints a token (`--content-hash`, `--expect-current`). `approve` and `correct` re-read everything under the draw row lock and refuses unless all of these hold:

- the status is VALIDATED or QUARANTINED;
- the version is the highest non-rejected one;
- there is no failed validation and no non-PASS evidence;
- sufficient checker evidence exists;
- the content hash equals the reviewed one;
- the draw's current version equals the one reviewed;
- the command matches the draw: `approve` only if nothing is published yet, `correct` only if something is.

The same pure function (`assessApproval`) produces the blockers that `inspect` shows.

### Concurrency

- No transaction or lock is held during any HTTP call.
- The draw row lock serialises ingestion and approval of one draw.
- Evidence is recorded at most once per result set (row lock; a second worker's identical result is discarded).
- Purge claims use `FOR UPDATE SKIP LOCKED` plus an expiring lease.
- Purge delivery is at-least-once, so a purger must be idempotent.

### Offline guarantee

- `LEKVERO_ENV` accepts only `local` or `test`.
- `GloClient` refuses every non-loopback host (ADR-0003).
- Worker sources name no GLO host and import no HTTP library (unit-tested).
- The fake GLO server is exposed only through `@lekvero/glo-client/testing`, which production code must not import (unit-tested).
- Enabling live access still needs a reviewed code change and a new ADR.

## Consequences and known limitations

- **Operator identity is self-asserted.** It is a string given to the CLI, with no authentication. That is acceptable for a single-operator local setup and needs real authentication before anything is hosted.
- **"Never automatically VERIFIED" is enforced by the worker and its tests, not by the database.** The M3 trigger still lets a holder of the writer role call the old `verifyResultSet` on a VALIDATED result that has checker evidence alone. A stricter rule (every transition to VERIFIED needs an `OPERATOR_REVIEW` PASS) is a small trigger change, but it would alter M3 tests and the fixture seeding path. It is proposed for M6, not done here.
- Checker sampling can only touch three prize categories. Everything else relies on the operator's own comparison.
- Re-delivery of content identical to a REJECTED version reports `unchanged` (existing M3 behaviour), so rejected content cannot be re-proposed until GLO's content changes.
- The circuit breaker and rate limiter live in one process. Separate CLI invocations do not share them.
- There is no standalone fake-GLO server binary: only tests (and any mock the developer runs) can serve the CLI.
- There is no real cache purger. The CLI uses a no-op purger locally, and the outbox keeps events until a real one exists.
