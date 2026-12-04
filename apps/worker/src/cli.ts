import { parseArgs } from 'node:util';
import {
  LekveroDbError,
  approveResultSet,
  inspectResultSet,
  listResultSets,
  rejectResultSetByOperator,
} from '@lekvero/db';
import type { PrizeMap, ResultSetInspection } from '@lekvero/db';
import type { GloClient } from '@lekvero/glo-client';
import type pg from 'pg';
import { ingest } from './ingest';
import type { Logger } from './logger';
import { dispatchPurges } from './purge';
import type { CachePurger } from './purge';
import { DEFAULT_RECONCILE_LIMIT, MAX_RECONCILE_LIMIT, reconcile } from './reconcile';
import { HISTORY_USAGE, runBackfillCommand, runReportCommand } from './cli-history';
import { UsageError, id } from './usage';

const DETECTED_BY = ['reconcile', 'validator', 'operator', 'public_report'] as const;

export interface CliDeps {
  readonly pool: pg.Pool;
  readonly client: GloClient;
  readonly actor: string;
  readonly log: Logger;
  /** Without a purger, approvals still commit and their purge events stay queued. */
  readonly purger?: CachePurger;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Clock for "today" (ICT); injectable for tests. */
  readonly now?: () => Date;
}

const USAGE = `lekvero-worker (offline-only; no live GLO access)

  ingest latest
  ingest date <YYYY-MM-DD>
  reconcile [--limit <1-${MAX_RECONCILE_LIMIT}>]      (default ${DEFAULT_RECONCILE_LIMIT} most recent published draws)
  review list [--status PENDING|VALIDATED|QUARANTINED|VERIFIED|REJECTED] [--date YYYY-MM-DD]
  review inspect <result-set-id>
  approve <result-set-id> --operator <id> --reason <text> --evidence-ref <ref> \\
          --content-hash <hex> --expect-current none
  correct <result-set-id> --operator <id> --reason <text> --evidence-ref <ref> \\
          --content-hash <hex> --expect-current <result-set-id> \\
          [--detected-by ${DETECTED_BY.join('|')}]
  reject  <result-set-id> --operator <id> --reason <text> --content-hash <hex>
  purge run
${HISTORY_USAGE}

'approve' publishes a draw for the first time; 'correct' replaces a draw's published
result. Both, and 'reject', need the --content-hash / --expect-current values printed
by 'review inspect', so they only ever apply to exactly what was reviewed.`;

function required<T extends string>(
  values: Record<string, string | boolean | undefined>,
  name: T,
): string {
  const v = values[name];
  if (typeof v !== 'string' || v.length === 0) throw new UsageError(`--${name} is required.`);
  return v;
}

function diffPrizes(cur: PrizeMap, next: PrizeMap): string[] {
  const lines: string[] = [];
  for (const cat of [...new Set([...Object.keys(cur), ...Object.keys(next)])].sort()) {
    const a = cur[cat];
    const b = next[cat];
    const as = a ? [...a.numbers].sort().join(',') : '-';
    const bs = b ? [...b.numbers].sort().join(',') : '-';
    if (as !== bs || a?.amountBaht !== b?.amountBaht) {
      lines.push(
        `  ${cat}: ${as} (${a?.amountBaht ?? 'n/a'}) -> ${bs} (${b?.amountBaht ?? 'n/a'})`,
      );
    }
  }
  return lines;
}

function renderInspection(i: ResultSetInspection, out: (l: string) => void): void {
  const s = i.state;
  out(`result_set ${s.resultSetId}  draw ${s.drawDate}  v${s.version}  ${s.status}`);
  if (i.statusReason) out(`reason: ${i.statusReason}`);
  out(
    `current result set of this draw: ${s.currentResultSetId ?? 'none (never published)'}${s.currentResultSetId === s.resultSetId ? ' (this one)' : ''}`,
  );
  out(
    `raw payload ${i.raw.id}: HTTP ${i.raw.httpStatus}, ${i.raw.byteSize} bytes, sha256 ${i.raw.sha256Hex}`,
  );
  out('checks:');
  for (const c of s.checks) {
    out(
      `  ${c.checkKind}/${c.checkCode}: ${c.outcome} by ${c.performedBy}${c.evidenceRef ? ` [${c.evidenceRef}]` : ''}`,
    );
  }
  if (i.currentPrizes) {
    const d = diffPrizes(i.currentPrizes, i.prizes);
    out(
      d.length
        ? 'differences from the current version:'
        : 'identical prizes to the current version',
    );
    d.forEach((l) => out(l));
  } else {
    for (const [cat, p] of Object.entries(i.prizes)) {
      out(`  ${cat}: ${p.numbers.join(',')} (${p.amountBaht ?? 'n/a'})`);
    }
  }
  if (i.blockers.length > 0) {
    out('NOT approvable:');
    i.blockers.forEach((b) => out(`  - ${b}`));
  } else {
    const cmd = i.token.expectedCurrentResultSetId === null ? 'approve' : 'correct';
    out(
      `${cmd} with:\n  ${cmd} ${s.resultSetId} --operator <you> --reason "<what you compared>" --evidence-ref "<official artefact>" --content-hash ${i.token.contentHash} --expect-current ${i.token.expectedCurrentResultSetId ?? 'none'}`,
    );
  }
  out(
    `reject with:\n  reject ${s.resultSetId} --operator <you> --reason "<why>" --content-hash ${i.token.contentHash}`,
  );
}

/** Run one CLI command; returns the process exit code (0 ok, 1 failed, 2 usage). */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const { pool, actor, log, out } = deps;
  try {
    const [cmd, sub, ...rest] = argv;
    switch (cmd) {
      case 'ingest': {
        const target =
          sub === 'latest'
            ? ({ kind: 'latest' } as const)
            : sub === 'date' && rest[0]
              ? ({ kind: 'date', date: rest[0] } as const)
              : null;
        if (!target) throw new UsageError('ingest latest | ingest date <YYYY-MM-DD>');
        const r = await ingest({ pool, client: deps.client, actor, log }, target);
        out(JSON.stringify(r));
        return r.status === 'failed' ? 1 : 0;
      }
      case 'review': {
        if (sub === 'list') {
          const { values } = parseArgs({
            args: rest,
            options: { status: { type: 'string' }, date: { type: 'string' } },
          });
          const rows = await listResultSets(pool, {
            ...(values.status ? { status: values.status } : {}),
            ...(values.date ? { drawDate: values.date } : {}),
          });
          for (const r of rows) {
            out(
              `${r.id}\t${r.drawDate}\tv${r.version}\t${r.status}${r.isCurrent ? '\tCURRENT' : ''}${r.hasCheckerPass ? '\tchecker:PASS' : ''}${r.statusReason ? `\t${r.statusReason}` : ''}`,
            );
          }
          if (rows.length === 0) out('(none)');
          return 0;
        }
        if (sub === 'inspect') {
          renderInspection(await inspectResultSet(pool, id(rest[0])), out);
          return 0;
        }
        throw new UsageError('review list | review inspect <id>');
      }
      case 'reconcile': {
        const { values, positionals } = parseArgs({
          args: [sub, ...rest].filter((a): a is string => a !== undefined),
          allowPositionals: true,
          options: { limit: { type: 'string' } },
        });
        if (positionals.length > 0) throw new UsageError('reconcile takes no arguments.');
        const limit =
          values.limit === undefined ? DEFAULT_RECONCILE_LIMIT : id(values.limit, '--limit');
        if (limit < 1 || limit > MAX_RECONCILE_LIMIT) {
          throw new UsageError(`--limit must be between 1 and ${MAX_RECONCILE_LIMIT}.`);
        }
        const report = await reconcile({ pool, client: deps.client, actor, log }, { limit });
        if (report.checked === 0) out('(no published draws)');
        for (const e of report.draws) {
          const detail =
            e.status === 'candidate'
              ? `result_set ${e.resultSetId} v${e.version} ${e.resultStatus}${e.newVersion ? ' (new)' : ' (already pending)'}; next: review inspect ${e.resultSetId}`
              : e.status === 'failed'
                ? `${e.kind}: ${e.error}`
                : e.status === 'missing_upstream'
                  ? 'GLO returned no data for a published draw; nothing changed'
                  : `current result_set ${e.currentResultSetId}`;
          out(`${e.drawDate}\t${e.status}\t${detail}`);
        }
        out(JSON.stringify(report));
        return report.draws.some((e) => e.status === 'failed') ? 1 : 0;
      }
      case 'approve':
      case 'correct':
      case 'reject': {
        const { values, positionals } = parseArgs({
          args: [sub ?? '', ...rest],
          allowPositionals: true,
          options: {
            operator: { type: 'string' },
            reason: { type: 'string' },
            'evidence-ref': { type: 'string' },
            'content-hash': { type: 'string' },
            'expect-current': { type: 'string' },
            ...(cmd === 'correct' ? { 'detected-by': { type: 'string' as const } } : {}),
          },
        });
        const resultSetId = id(positionals[0]);
        const operator = required(values, 'operator');
        const reason = required(values, 'reason');
        const contentHash = required(values, 'content-hash');
        if (cmd === 'reject') {
          await rejectResultSetByOperator(pool, actor, {
            resultSetId,
            operator,
            reason,
            expectedContentHash: contentHash,
          });
          out(`rejected result_set ${resultSetId}`);
          return 0;
        }
        const exp = required(values, 'expect-current');
        let expectedCurrentResultSetId: number | null;
        let detectedBy: (typeof DETECTED_BY)[number] | undefined;
        if (cmd === 'correct') {
          if (exp === 'none') {
            throw new UsageError(
              'correct replaces a published result: --expect-current must be the current result-set id (use approve for a first publication).',
            );
          }
          expectedCurrentResultSetId = id(exp, '--expect-current');
          const d = values['detected-by'] ?? 'reconcile';
          if (typeof d !== 'string' || !(DETECTED_BY as readonly string[]).includes(d)) {
            throw new UsageError(`--detected-by must be one of ${DETECTED_BY.join(', ')}.`);
          }
          detectedBy = d as (typeof DETECTED_BY)[number];
        } else {
          expectedCurrentResultSetId = exp === 'none' ? null : id(exp, '--expect-current');
        }
        const outcome = await approveResultSet(pool, actor, {
          intent: cmd === 'correct' ? 'correction' : 'publish',
          resultSetId,
          operator,
          reason,
          evidenceRef: required(values, 'evidence-ref'),
          expectedContentHash: contentHash,
          expectedCurrentResultSetId,
          ...(detectedBy ? { detectedBy } : {}),
        });
        out(JSON.stringify(outcome));
        // Only now, after the commit, tell the cache. A failure here never undoes the approval:
        // the event stays queued in the outbox and `purge run` retries it.
        if (deps.purger) {
          const p = await dispatchPurges({ pool, actor, log, purger: deps.purger });
          out(`purge: ${p.purged} done, ${p.failed} queued for retry`);
        } else {
          out('purge event queued (no purger configured; run `purge run`)');
        }
        return 0;
      }
      case 'backfill':
        return await runBackfillCommand([sub, ...rest], deps);
      case 'report':
        return await runReportCommand([sub, ...rest], deps);
      case 'purge': {
        if (sub !== 'run') throw new UsageError('purge run');
        if (!deps.purger) throw new UsageError('no purger configured');
        out(JSON.stringify(await dispatchPurges({ pool, actor, log, purger: deps.purger })));
        return 0;
      }
      default:
        throw new UsageError('Unknown command.');
    }
  } catch (e) {
    if (
      e instanceof UsageError ||
      (e as { code?: string }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
    ) {
      deps.err(`${(e as Error).message}\n\n${USAGE}`);
      return 2;
    }
    if (e instanceof LekveroDbError) {
      deps.err(`${e.name}: ${e.message}`);
      return 1;
    }
    throw e;
  }
}
