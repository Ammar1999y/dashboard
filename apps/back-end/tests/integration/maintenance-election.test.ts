/**
 * `runElected` against the real pool: each elector reserves its own
 * connection, so these are separate PostgreSQL sessions, which is what two
 * containers are.
 */
import { beforeAll, describe, expect, test } from 'bun:test';

import { sql } from 'drizzle-orm';

import { db } from '@/db';
import { MAX_ELECTED_JOBS, MAX_POOL_CONNECTIONS } from '@/db/limits';

import { runElected } from '@/lib/maintenance/election';

import { assertHarnessDatabase } from '../helpers/database';

beforeAll(() => assertHarnessDatabase());

describe('the scheduled-job election', () => {
  test('concurrent electors of one job yield exactly one runner', async () => {
    const ELECTORS = 4;
    const gate = Promise.withResolvers<void>();
    const runs: number[] = [];
    let settled = 0;

    const electors = Array.from({ length: ELECTORS }, (_, index) =>
      runElected('election-probe', async () => {
        runs.push(index);
        // Held until every other elector has been answered, so none of them
        // can win merely by arriving after the winner finished.
        await gate.promise;
        return index;
      }).finally(() => {
        settled += 1;
        if (settled === ELECTORS - 1) gate.resolve();
      })
    );

    const outcomes = await Promise.all(electors);

    expect(runs).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.elected)).toEqual(
      runs.map((index) => ({ elected: true, result: index }))
    );
  });

  test('the lock is released after a run, including one that throws', async () => {
    await expect(
      runElected('election-release', () =>
        Promise.reject(new Error('sweep exploded'))
      )
    ).rejects.toThrow('sweep exploded');

    expect(await runElected('election-release', async () => 'next')).toEqual({
      elected: true,
      result: 'next',
    });
  });

  test('different jobs do not block each other', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const holding = runElected('election-a', async () => {
      started.resolve();
      await gate.promise;
    });
    await started.promise;

    const other = await runElected('election-b', async () => 'ran');
    gate.resolve();
    await holding;

    expect(other).toEqual({ elected: true, result: 'ran' });
  });

  test('an aborted signal gives up before taking a connection, and the job does not run', async () => {
    const stopping = new AbortController();
    stopping.abort();
    let ran = false;

    await expect(
      runElected(
        'election-abort',
        async () => {
          ran = true;
        },
        { signal: stopping.signal }
      )
    ).rejects.toThrow();
    expect(ran).toBe(false);
  });

  test('more jobs than the pool has connections all finish, and a request is answered meanwhile', async () => {
    const finished: number[] = [];
    const jobs = Array.from({ length: MAX_POOL_CONNECTIONS + 3 }, (_, index) =>
      runElected(`election-crowd-${index}`, async () => {
        // Long enough that every job allowed to start holds its connection.
        await Bun.sleep(50);
        await db.execute(sql`select 1`);
        finished.push(index);
      })
    );
    await Bun.sleep(20);
    await db.execute(sql`select 1`);
    const finishedBeforeTheAnswer = finished.length;

    const outcomes = await Promise.all(jobs);

    expect(outcomes.every(({ elected }) => elected)).toBe(true);
    // First come, first served; two that run together may end either way round.
    expect(finished.toSorted((a, b) => a - b)).toEqual(jobs.map((_, i) => i));
    expect(finishedBeforeTheAnswer).toBeLessThan(jobs.length);
  }, 15_000);

  /** Takes every turn with jobs that end when `gate` opens. */
  const fillTurns = (gate: Promise<void>) =>
    Array.from({ length: MAX_ELECTED_JOBS }, (_, index) =>
      runElected(`election-busy-${index}`, () => gate)
    );

  test('a job waiting its turn is abandoned when the server stops, and runs nothing', async () => {
    const gate = Promise.withResolvers<void>();
    const busy = fillTurns(gate.promise);
    const stopping = new AbortController();
    let ran = false;
    const waiting = runElected(
      'election-waiting',
      async () => {
        ran = true;
      },
      { signal: stopping.signal }
    );
    stopping.abort();

    await expect(waiting).rejects.toThrow();
    gate.resolve();
    await Promise.all(busy);
    expect(ran).toBe(false);
  });

  test('a second firing of a job that still waits adds no turn', async () => {
    const gate = Promise.withResolvers<void>();
    const busy = fillTurns(gate.promise);
    let runs = 0;
    const fire = () =>
      runElected('election-twice', async () => {
        runs += 1;
      });
    const first = fire();

    expect(await fire()).toEqual({ elected: false });
    gate.resolve();
    expect(await first).toMatchObject({ elected: true });
    await Promise.all(busy);
    expect(runs).toBe(1);
  });

  test('long jobs run one at a time and leave a turn for the others', async () => {
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    const long = (name: string, until: Promise<void>) =>
      runElected(
        name,
        async () => {
          order.push(name);
          await until;
        },
        { isLong: true }
      );
    const first = long('election-long-1', gate.promise);
    const second = long('election-long-2', Promise.resolve());
    await runElected('election-short', async () => {
      order.push('election-short');
    });

    // These two start together, in either order; the second long one waits.
    expect(new Set(order)).toEqual(
      new Set(['election-long-1', 'election-short'])
    );
    gate.resolve();
    await Promise.all([first, second]);
    expect(order.at(-1)).toBe('election-long-2');
  });

  test('a run past its limit is asked to stop and gives its turn away', async () => {
    const gate = Promise.withResolvers<void>();
    const asked: boolean[] = [];
    const hung = Array.from({ length: MAX_ELECTED_JOBS }, (_, index) =>
      runElected(
        `election-hung-${index}`,
        async (stopping) => {
          stopping.addEventListener('abort', () => {
            asked.push(true);
          });
          await gate.promise;
        },
        { limitMs: 100 }
      )
    );

    // Every turn is held by a run that never ends by itself.
    expect(await runElected('election-next', async () => 'ran')).toEqual({
      elected: true,
      result: 'ran',
    });
    expect(asked).toHaveLength(MAX_ELECTED_JOBS);
    gate.resolve();
    await Promise.all(hung);
  });
});
