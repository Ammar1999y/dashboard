/**
 * Subprocess body for `schedule-drain.test.ts`.
 *
 * Registers ONE job on the real `startSchedule`, waits for `Bun.cron` to fire it
 * for real, and then stops the schedule while that callback is still running —
 * which is the only window `stopAndDrain` exists for and the only way to reach
 * it. Emits one JSON line per event so the parent asserts on ORDER, not on
 * timing.
 *
 * `argv[2]` picks which branch is exercised: `drain` gives the job less time
 * than the deadline, `timeout` gives it more, `elected` registers the job
 * twice as `shared`, so both firings contend for its PostgreSQL lock, and
 * `throws` fails the first firing and drains during the second, a minute later.
 * `halted` halts the schedule before its first firing and waits past it.
 * `crowd` registers more jobs than the pool has connections, each asking the
 * pool for its work, and asks it one thing more as a request would. `queued`
 * registers more than may run at once and stops while the rest wait.
 */
/* eslint-disable unicorn/no-process-exit -- this fixture IS a process entry
   point: its stdout and exit code are the assertion. */
import { sql } from 'drizzle-orm';

import { db } from '@/db';
import { MAX_ELECTED_JOBS, MAX_POOL_CONNECTIONS } from '@/db/limits';

import { startSchedule } from '@/lib/maintenance/schedule';

const MODES = [
  'drain',
  'timeout',
  'elected',
  'throws',
  'halted',
  'crowd',
  'queued',
] as const;
const mode =
  MODES.find((candidate) => candidate === process.argv[2]) ?? 'drain';
const JOB_MS = {
  drain: 300,
  timeout: 5000,
  elected: 3000,
  throws: 300,
  halted: 300,
  crowd: 200,
  queued: 1000,
}[mode];
const DRAIN_MS = {
  drain: 5000,
  timeout: 300,
  elected: 10_000,
  throws: 5000,
  halted: 5000,
  crowd: 15_000,
  queued: 5000,
}[mode];

class ProbeSweepError extends Error {
  override name = 'ProbeSweepError';
}

function emit(msg: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ msg, ...extra }));
}

const started = Promise.withResolvers<void>();
const firings = { count: 0 };

const probe = {
  name: 'drain-probe',
  expression: '* * * * *',
  shared: ['elected', 'crowd', 'queued'].includes(mode),
  run: async () => {
    firings.count += 1;
    emit('probe started');
    if (mode === 'throws' && firings.count === 1)
      throw new ProbeSweepError('probe sweep failed');
    started.resolve();
    await Bun.sleep(JOB_MS);
    if (mode === 'crowd') await db.execute(sql`select 1`);
    emit('probe finished');
    return { status: 'ok' as const, hasMore: false, durationMs: JOB_MS };
  },
};

/** Named by mode: every child of the test shares one database, and so its locks. */
const crowd = (length: number) =>
  Array.from({ length }, (_, index) => ({
    ...probe,
    name: `${mode}-${index}`,
  }));
const JOBS = {
  drain: [probe],
  timeout: [probe],
  elected: [probe, probe],
  throws: [probe],
  halted: [probe],
  crowd: crowd(MAX_POOL_CONNECTIONS + 3),
  queued: crowd(MAX_ELECTED_JOBS + 2),
}[mode];

// Several jobs are due at one minute only when all are registered before it.
const untilTheMinute = 60_000 - (Date.now() % 60_000);
if (JOBS.length > 1 && untilTheMinute < 3000)
  await Bun.sleep(untilTheMinute + 100);

const schedule = startSchedule(JOBS);

// What shutdown does before draining requests: past this, the next boundary
// must start nothing, however long the drain that follows takes.
if (mode === 'halted') {
  schedule.halt();
  await Bun.sleep(60_000 - (Date.now() % 60_000) + 2000);
  const drained = await schedule.stopAndDrain(DRAIN_MS);
  emit('drain returned', { mode, drained });
  emit(drained ? 'stores closed' : 'stores left open for forced exit');
  process.exit(0);
}

// Up to one minute, two for `throws`: `Bun.cron` fires on the next boundary
// and offers no way to trigger a job by hand.
await started.promise;
// The losing firing is still being answered when the winner starts; draining
// now would abort its wait for a connection instead of letting it lose.
await Bun.sleep({ elected: 1000, queued: 300 }[mode as string] ?? 0);

if (mode === 'crowd') {
  const answered = await Promise.race([
    db.execute(sql`select 1`).then(() => true),
    Bun.sleep(5000).then(() => false),
  ]);
  emit('request', { answered, firings: firings.count });
  for (let i = 0; i < 100 && firings.count < JOBS.length; i += 1)
    await Bun.sleep(100);
}

const drained = await schedule.stopAndDrain(DRAIN_MS);
emit('drain returned', { mode, drained });

// The BRANCH is what mirrors `server.ts`, not just the order. A store closed
// while a sweep is mid-batch is what the drain exists to prevent, so the
// coordinator closes stores only on positive proof that nothing is in flight —
// and on a timed-out drain it logs `stores left open for forced exit` and
// returns WITHOUT closing them. Emitting `stores closed` unconditionally here
// pinned the sequence that behaviour replaced, so the one test naming the
// timed-out drain asserted the opposite of what ships.
emit(drained ? 'stores closed' : 'stores left open for forced exit');
process.exit(0);
