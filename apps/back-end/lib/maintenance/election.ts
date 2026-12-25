import type { ReservedSQL } from 'bun';

import { db } from '@/db';
import { MAX_ELECTED_JOBS } from '@/db/limits';
import { reserveConnection } from '@/db/transaction';

import { logLine } from '@/utils/log';

type Election<T> = { elected: true; result: T } | { elected: false };

interface ElectionOptions {
  /** The server stopping: abandons the wait for a turn or a connection, and reaches a run in progress. */
  signal?: AbortSignal;
  /**
   * A job whose length follows the size of a store rather than what is due. One
   * runs at a time, so a turn is always left for the jobs that notify people.
   */
  isLong?: boolean;
  /** How long a run may keep its turn; a parameter for the test alone. */
  limitMs?: number;
}

const MINUTE_MS = 60_000;
const RUN_LIMIT_MS = 10 * MINUTE_MS;
const LONG_RUN_LIMIT_MS = 60 * MINUTE_MS;

interface Turn {
  readonly name: string;
  readonly isLong: boolean;
  readonly start: () => void;
}

const turns = { running: 0, longRunning: 0, waiting: [] as Turn[] };

/** Starts whoever waits, first come first served; a long job lets shorter ones past while another long one runs. */
function startWaiting(): void {
  while (turns.running < MAX_ELECTED_JOBS) {
    const index = turns.waiting.findIndex(
      ({ isLong }) => !isLong || turns.longRunning === 0
    );
    const [turn] = index === -1 ? [] : turns.waiting.splice(index, 1);
    if (!turn) return;
    turns.running += 1;
    if (turn.isLong) turns.longRunning += 1;
    turn.start();
  }
}

/** Resolves when the job may start, with what gives its turn back, once however often it is called. */
async function takeTurn(
  name: string,
  { isLong, signal }: { isLong: boolean; signal: AbortSignal | undefined }
): Promise<() => void> {
  signal?.throwIfAborted();
  const started = Promise.withResolvers<void>();
  const turn: Turn = { name, isLong, start: started.resolve };
  const leave = () => {
    const index = turns.waiting.indexOf(turn);
    if (index === -1) return;
    turns.waiting.splice(index, 1);
    started.reject(signal?.reason);
  };
  turns.waiting.push(turn);
  signal?.addEventListener('abort', leave, { once: true });
  startWaiting();
  try {
    await started.promise;
  } finally {
    signal?.removeEventListener('abort', leave);
  }

  const state = { isOver: false };
  return () => {
    if (state.isOver) return;
    state.isOver = true;
    turns.running -= 1;
    if (isLong) turns.longRunning -= 1;
    startWaiting();
  };
}

/**
 * Runs `run` only when no process, in this container or another, is already
 * running the job called `name`; otherwise returns `{ elected: false }`
 * without running it.
 *
 * A session-level advisory lock on one reserved connection, held for the whole
 * run: the transaction-scoped form would keep a transaction idle across the
 * job's own queries, which run on other pool connections. The wait for that
 * connection ends in `ConnectionTimeoutError` like every other pool wait;
 * `signal` abandons it too, never a run in progress.
 *
 * ⚠️ Because a run holds one connection while it asks the same pool for more, as
 * many runs as the pool has connections leave none for their work, and every one
 * of them and every request then waits for good. So `MAX_ELECTED_JOBS` run at
 * once and the rest wait their turn holding nothing. A second firing of a job
 * that still waits is not queued: `{ elected: false }`.
 *
 * A run past its limit is asked to stop through the signal it is given and loses
 * its turn, so one that hangs does not hold up every other job.
 */
export async function runElected<T>(
  name: string,
  run: (stopping: AbortSignal) => Promise<T>,
  {
    signal,
    isLong = false,
    limitMs = isLong ? LONG_RUN_LIMIT_MS : RUN_LIMIT_MS,
  }: ElectionOptions = {}
): Promise<Election<T>> {
  if (turns.waiting.some((turn) => turn.name === name))
    return { elected: false };
  const endTurn = await takeTurn(name, { isLong, signal });
  const overrun = new AbortController();
  const timer = setTimeout(() => {
    logLine('error', {
      msg: 'scheduled job over its time limit',
      job: name,
      limitMs,
      effect: 'asked to stop, and its turn given to the next job',
    });
    overrun.abort();
    endTurn();
  }, limitMs);
  timer.unref();
  try {
    return await elect(
      name,
      () => run(AbortSignal.any([overrun.signal, ...(signal ? [signal] : [])])),
      signal
    );
  } finally {
    clearTimeout(timer);
    endTurn();
  }
}

async function elect<T>(
  name: string,
  run: () => Promise<T>,
  signal?: AbortSignal
): Promise<Election<T>> {
  const connection = await reserveConnection(db.$client, signal);
  const key = `maintenance.${name}`;
  let held = false;

  try {
    held = firstFlag(
      await connection`select pg_try_advisory_lock(hashtext(${key})) as flag`
    );
    if (!held) return { elected: false };
    return { elected: true, result: await run() };
  } finally {
    if (held) await unlock(connection, key, name);
    else await connection.release();
  }
}

async function unlock(
  connection: ReservedSQL,
  key: string,
  job: string
): Promise<void> {
  const released =
    await connection`select pg_advisory_unlock(hashtext(${key})) as flag`.then(
      firstFlag,
      () => false
    );
  if (released) {
    await connection.release();
    return;
  }

  // The session that held the lock ended mid-run, so another instance may
  // have run the job alongside this one.
  logLine('error', { msg: 'scheduled job lock lost', job });
  // Closed, not released: a pooled session still holding the lock would block
  // every later election of this job until that connection happened to close.
  await connection.close().catch(() => {});
}

function firstFlag(rows: unknown): boolean {
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
  return (
    typeof row === 'object' &&
    row !== null &&
    'flag' in row &&
    row.flag === true
  );
}
