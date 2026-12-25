/**
 * How long every session of the pool must have been silent, and a statement
 * waiting for one, before the pool counts as stuck. Above
 * `IDLE_IN_TRANSACTION_TIMEOUT_MS`, which frees a pool that open transactions
 * hold, so a restart is left for what nothing else ends.
 */
export const POOL_STUCK_AFTER_MS = 3 * 60_000;

export interface PoolSession {
  /** `pg_stat_activity.state`; `null` when the role may not read it. */
  state: string | null;
  /** Since that state last changed, by PostgreSQL's own clock. */
  quietMs: number;
}

interface PoolLook {
  /** How long a statement has waited for a connection of this pool. */
  waitedMs: number;
  limitMs: number;
  /** What the pool holds when it is full. */
  connections: number;
  /** The pool's sessions, asked over another pool; asked only once the wait is long. */
  readSessions: () => Promise<readonly PoolSession[]>;
}

/**
 * Whether every connection is held by code that will never use it again.
 *
 * ⚠️ Both halves are needed. The wait alone also describes a healthy pool: a
 * statement may be queued behind a slow one, or behind the callers of a burst.
 * So PostgreSQL is asked what the connections do: while any of them runs a
 * statement, waits on a lock, is inside a transaction or finished something
 * within the limit, the pool is slow and not stuck. A silent connection nobody
 * holds takes the waiting statement at once, so a full pool of silent ones and
 * a statement left waiting mean that all are held and none is used.
 *
 * No answer from PostgreSQL is `false`: it is away, and a restart of this
 * process cures nothing.
 */
export async function isPoolStuck({
  waitedMs,
  limitMs,
  connections,
  readSessions,
}: PoolLook): Promise<boolean> {
  if (waitedMs < limitMs) return false;
  const sessions = await readSessions().catch(() => []);
  return (
    sessions.length >= connections &&
    sessions.every(
      ({ state, quietMs }) => state === 'idle' && quietMs >= limitMs
    )
  );
}
