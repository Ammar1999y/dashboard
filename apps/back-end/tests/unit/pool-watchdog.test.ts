/**
 * The watchdog ends the process only for a pool that is still unusable on a
 * second look: a pool replacing a dropped connection must not restart it. And
 * a full pool counts as unusable only when nothing in it will ever move.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { PoolSession } from '@/db/pool-stuck';

import { isPoolStuck } from '@/db/pool-stuck';

import { watchApplicationPool } from '@/lib/pool-watchdog';

const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function watch(answers: boolean[]) {
  const wedged = { count: 0 };
  const queue = [...answers];
  stops.push(
    watchApplicationPool({
      usable: async () => queue.shift() ?? true,
      onWedged: () => {
        wedged.count += 1;
      },
      intervalMs: 10,
      confirmMs: 10,
    })
  );
  return wedged;
}

test('a pool unusable on both looks ends the process', async () => {
  const wedged = watch([false, false]);
  await Bun.sleep(80);
  expect(wedged.count).toBe(1);
});

test('a pool that recovers before the second look does not', async () => {
  const wedged = watch([false, true]);
  await Bun.sleep(80);
  expect(wedged.count).toBe(0);
});

test('a usable pool does not', async () => {
  const wedged = watch([true, true, true]);
  await Bun.sleep(80);
  expect(wedged.count).toBe(0);
});

test('a watch stopped during the second look does not', async () => {
  const wedged = watch([false, false]);
  await Bun.sleep(12);
  stops.splice(0).forEach((stop) => stop());
  await Bun.sleep(40);
  expect(wedged.count).toBe(0);
});

test('a watch stopped while the second look is still asking does not', async () => {
  const wedged = { count: 0 };
  const looks = { count: 0 };
  const second = Promise.withResolvers<boolean>();
  const stop = watchApplicationPool({
    usable: async () => {
      looks.count += 1;
      return looks.count === 1 ? false : second.promise;
    },
    onWedged: () => {
      wedged.count += 1;
    },
    intervalMs: 5,
    confirmMs: 5,
  });
  stops.push(stop);
  while (looks.count < 2) await Bun.sleep(1);
  stop();
  second.resolve(false);
  await Bun.sleep(10);
  expect(wedged.count).toBe(0);
});

describe('a pool whose statement has waited past the limit', () => {
  const LIMIT_MS = 1000;
  const silent: PoolSession = { state: 'idle', quietMs: LIMIT_MS };
  const look = (
    readSessions: () => Promise<readonly PoolSession[]>,
    waitedMs = LIMIT_MS
  ) =>
    isPoolStuck({ waitedMs, limitMs: LIMIT_MS, connections: 3, readSessions });
  const reading = (...sessions: PoolSession[]) => look(async () => sessions);

  test('is stuck when it is full and every connection is silent', async () => {
    expect(await reading(silent, silent, silent)).toBe(true);
  });

  test.each<[string, PoolSession]>([
    [
      'runs a slow statement or waits on a lock',
      { state: 'active', quietMs: 600_000 },
    ],
    [
      'is inside a transaction',
      { state: 'idle in transaction', quietMs: 600_000 },
    ],
    ['finished one within the limit', { state: 'idle', quietMs: LIMIT_MS - 1 }],
    ['may not be read', { state: null, quietMs: 600_000 }],
  ])('is left alone while one connection %s', async (_what, session) => {
    expect(await reading(silent, session, silent)).toBe(false);
  });

  test('is left alone while it may still open a connection', async () => {
    expect(await reading(silent, silent)).toBe(false);
  });

  test('is left alone when the database is away', async () => {
    expect(await look(() => Promise.reject(new Error('refused')))).toBe(false);
    expect(await reading()).toBe(false);
  });

  test('is not looked into before the limit, as when the pool is idle and answers', async () => {
    const asked = { count: 0 };
    const read = async () => {
      asked.count += 1;
      return [silent, silent, silent];
    };
    expect(await look(read, LIMIT_MS - 1)).toBe(false);
    expect(asked.count).toBe(0);
  });
});
