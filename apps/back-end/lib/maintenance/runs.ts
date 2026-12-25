/**
 * The last run of every scheduled job, kept so that an outside monitor can ask
 * what failed or never came (`GET /api/health/operations`): a log line tells
 * nobody by itself. Written only while `OPERATIONS_MONITOR` is on, but for the
 * row of the backup, which `scripts/backup/backup.sh` writes from outside.
 */
import type { SweepOutcome } from '@/lib/maintenance/schedule';

import { sql } from 'drizzle-orm';

import { db, withTransaction } from '@/db';
import { jobRuns } from '@/db/schema';

import { bestEffort, errorClassOf } from '@/utils/log';

/** A job waits its turn behind a long one, which may take this long. */
const LATE_AFTER_MS = 3_600_000;
/** The name `backup.sh` records its run under. Not a scheduled job of this process. */
const BACKUP = 'backup';
/** A day, and the time a run may take; `MAX_AGE_HOURS` in `backup.env.example`. */
const BACKUP_LATE_AFTER_MS = 26 * 3_600_000;
/** Longer than the 15-minute jobs can be silent while anything records them. */
const GAP = '2 hours';

/**
 * Gives a job of a new release its row, so one that never runs is seen. Where
 * nothing was recorded for `GAP`, the monitor or the server was off: the rows
 * would call every daily and weekly job overdue, so all start again. The
 * backup's row says nothing of the server and is left alone.
 */
export async function registerJobs(names: readonly string[]): Promise<void> {
  if (names.length === 0) return;
  await bestEffort('scheduled jobs not registered', () =>
    withTransaction(async (tx) => {
      await tx.delete(jobRuns).where(
        sql`${jobRuns.name} <> ${BACKUP} and not exists (
          select 1 from job_runs
          where name <> ${BACKUP}
            and greatest(last_run_at, registered_at) > now() - ${GAP}::interval
        )`
      );
      await tx
        .insert(jobRuns)
        .values(names.map((name) => ({ name })))
        .onConflictDoNothing();
    })
  );
}

/** Never fails the job it records: a database that is down fails the monitor by itself. */
export async function recordRun(
  name: string,
  result: SweepOutcome | { error: unknown }
): Promise<void> {
  const failed = 'error' in result;
  const status = failed ? ('failed' as const) : result.status;
  const run = {
    lastRunAt: sql`now()`,
    lastStatus: status,
    errorClass: failed ? errorClassOf(result.error).slice(0, 100) : null,
    durationMs: failed ? null : Math.round(result.durationMs),
    ...(status === 'ok' && { lastOkAt: sql`now()` }),
  };
  await bestEffort(
    'scheduled run not recorded',
    () =>
      db
        .insert(jobRuns)
        .values({ name, ...run })
        .onConflictDoUpdate({ target: jobRuns.name, set: run }),
    { job: name }
  );
}

type JobRun = typeof jobRuns.$inferSelect;

export interface RunProblem {
  check: 'job';
  name: string;
  state: 'failed' | 'degraded' | 'overdue' | 'never';
  /** The last run that did what it was asked to. */
  lastOkAt: string | null;
}

/**
 * When a job counts as not having run: its second firing after the last one has
 * passed. The first may have fallen on a restart, which is not a fault, and
 * whatever stops them all is seen on the jobs of every few minutes.
 */
function lateAt(expression: string, since: Date): number {
  const next = (from: Date) =>
    Bun.cron.parse(expression, from, { tz: 'UTC' }) ?? from;
  return next(next(since)).getTime() + LATE_AFTER_MS;
}

/**
 * Only where a backup was ever recorded: a deployment that never set one up has
 * no row, and is not told about it.
 */
function backupProblems(run: JobRun | undefined, now: Date): RunProblem[] {
  if (!run) return [];
  const last = run.lastRunAt ?? run.registeredAt;
  const isLate = now.getTime() - last.getTime() > BACKUP_LATE_AFTER_MS;
  if (!isLate && run.lastStatus === 'ok') return [];
  return [
    {
      check: 'job',
      name: BACKUP,
      state: run.lastStatus === 'failed' ? 'failed' : 'overdue',
      lastOkAt: run.lastOkAt?.toISOString() ?? null,
    },
  ];
}

export function runProblems(
  expected: ReadonlyArray<{ name: string; expression: string }>,
  runs: readonly JobRun[],
  now: Date
): RunProblem[] {
  const byName = new Map(runs.map((run) => [run.name, run]));
  const late = expected.flatMap(({ name, expression }) => {
    const run = byName.get(name);
    const problem = (state: RunProblem['state']): RunProblem[] => [
      {
        check: 'job',
        name,
        state,
        lastOkAt: run?.lastOkAt?.toISOString() ?? null,
      },
    ];
    if (!run) return problem('never');
    if (run.lastStatus === 'failed' || run.lastStatus === 'degraded')
      return problem(run.lastStatus);
    const since = run.lastRunAt ?? run.registeredAt;
    return now.getTime() > lateAt(expression, since)
      ? problem(run.lastRunAt ? 'overdue' : 'never')
      : [];
  });
  return [...late, ...backupProblems(byName.get(BACKUP), now)];
}

export const readRuns = (): Promise<JobRun[]> => db.select().from(jobRuns);
