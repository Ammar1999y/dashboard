/**
 * Waiting for the server to have a connection free. `maxWorkers` counts the
 * runs already going, and one of another worktree may start later.
 *
 * Only a pool that holds NO connection fails its caller when the server refuses
 * one: with a connection open, Bun queues behind it (measured with a role
 * allowed two). So a worker that has opened one in each pool is never refused
 * in the middle of a case, and nothing here touches what the application does
 * when a pool is full.
 */
import { SQL } from 'bun';

/** PostgreSQL `too_many_connections`, in the field Bun puts it. */
const TOO_MANY_CONNECTIONS = '53300';
/** Under the database tiers' 30 s a hook, so the sentence below is what fails. */
const WAIT_MS = 25_000;
const PAUSE_MS = 250;

const isServerFull = (error: unknown): boolean =>
  error instanceof SQL.PostgresError && error.errno === TOO_MANY_CONNECTIONS;

/**
 * What `ask` answers, asked again while the server has no connection free. For
 * a first statement alone: it was refused before it was sent, so asking again
 * repeats nothing.
 */
export async function onceConnected<T>(
  ask: () => PromiseLike<T>,
  waitMs = WAIT_MS
): Promise<T> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      return await ask();
    } catch (error) {
      if (!isServerFull(error)) throw error;
      if (performance.now() >= deadline)
        throw new Error(
          `PostgreSQL had no connection free for ${waitMs / 1000} s: another test run or a program beside this one holds them all. Nothing here failed; run this again when it ends.`,
          { cause: error }
        );
      await Bun.sleep(PAUSE_MS);
    }
  }
}

/** Before a child process, whose pools hold nothing yet: one connection, tried and let go. */
export async function roomForChild(url: string): Promise<void> {
  const client = new SQL(url, { max: 1 });
  try {
    await onceConnected(() => client`select 1`);
  } finally {
    await client.close();
  }
}
