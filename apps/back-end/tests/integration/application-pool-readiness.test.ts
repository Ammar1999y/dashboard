/**
 * Readiness and the application pool. Bun's pool can wedge when connections
 * die while it reconnects: every query then fails at once, for good, while the
 * readiness probe's own pool still answers. Readiness must fail then, so the
 * orchestrator restarts the process, and must not fail for a connection the
 * pool simply replaces.
 *
 * The wedge itself is not reproduced here: it needs a storm of terminations
 * and lands on a share of runs only. A forced answer stands in for it.
 *
 * A stuck pool is: as many holders as connections, each waiting for one more,
 * which is how the scheduled jobs once stopped the server.
 */
import { SQL } from 'bun';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { sql } from 'drizzle-orm';

import { app } from '@/app';
import * as database from '@/db';
import { MAX_POOL_CONNECTIONS } from '@/db/limits';
import { reserveConnection } from '@/db/transaction';

import { HTTP_STATUS } from '@app/shared/http-status';

import { SQLITE_MAINTENANCE_TOKEN } from '@/lib/env.server';

import { assertHarnessDatabase } from '../helpers/database';
import { adminUrl } from '../helpers/provision';
import { baseHeaders } from '../helpers/session';

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function readiness() {
  const response = await app.handle(
    new Request('http://localhost/api/health/storage', {
      headers: baseHeaders({
        'x-maintenance-token': SQLITE_MAINTENANCE_TOKEN ?? '',
      }),
    })
  );
  const body = (await response.json()) as {
    checks?: Record<string, unknown>;
  };
  return { status: response.status, postgres: body.checks?.postgres };
}

describe('readiness and the application pool', () => {
  test('a dropped connection the pool replaces does not fail it', async () => {
    const name = await assertHarnessDatabase();
    const admin = new SQL(adminUrl(), { max: 1 });
    cleanups.push(() => admin.close());
    await admin`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${name}`;

    expect(await database.applicationPoolUsable()).toBe(true);
    expect(await readiness()).toEqual({
      status: HTTP_STATUS.OK,
      postgres: true,
    });
  });

  // The probe's own connection idles between polls, so it is what a restart of
  // PostgreSQL ends first. One round meets that connection three times in four.
  test('nor does the dropped connection of the probe itself, however often', async () => {
    const name = await assertHarnessDatabase();
    const admin = new SQL(adminUrl(), { max: 1 });
    cleanups.push(() => admin.close());
    for (let round = 0; round < 20; round += 1) {
      await database.pingDatabase();
      await admin`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${name}`;
      expect(await database.pingDatabase()).toBe(true);
    }
  });

  test('an unusable application pool fails it, though the server answers', async () => {
    const lines = spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => lines.mockRestore());
    const pool = spyOn(database, 'applicationPoolUsable').mockResolvedValue(
      false
    );
    cleanups.push(() => pool.mockRestore());

    expect(await readiness()).toEqual({
      status: HTTP_STATUS.SERVICE_UNAVAILABLE,
      postgres: false,
    });
    expect(Bun.inspect(lines.mock.calls)).toContain(
      'health.postgres applicationPoolUnusable'
    );
  });
});

describe('a pool whose every connection is held', () => {
  const LIMIT_MS = 500;

  /** Holds the whole pool as elected jobs did, each lock on its own connection. */
  async function holdPool() {
    const held = await Promise.all(
      Array.from({ length: MAX_POOL_CONNECTIONS }, () =>
        reserveConnection(database.db.$client)
      )
    );
    const free = { isDone: false };
    const release = async () => {
      if (free.isDone) return;
      free.isDone = true;
      await Promise.all(held.map((connection) => connection.release()));
    };
    cleanups.push(release);
    await Promise.all(
      held.map((connection, index) =>
        connection`select pg_try_advisory_lock_shared(hashtext(${`pool-stuck-${index}`}))`.then(
          () => connection`select pg_advisory_unlock_all()`
        )
      )
    );
    return { held, release };
  }

  test('by holders that all wait for another is unusable, and usable once one lets go', async () => {
    const { release } = await holdPool();
    const work = database.db.execute(sql`select 1 as done`);

    expect(await database.applicationPoolUsable(LIMIT_MS)).toBe(false);
    // The time a healthy pool may be full is not over.
    expect(await database.applicationPoolUsable()).toBe(true);

    await release();
    await work;
    expect(await database.applicationPoolUsable(LIMIT_MS)).toBe(true);
  });

  test('is left alone while one of them still works', async () => {
    const { held } = await holdPool();
    const [busy] = held;
    if (!busy) throw new Error('no connection');
    const working = busy`select pg_sleep(4)`.execute();

    expect(await database.applicationPoolUsable(LIMIT_MS)).toBe(true);
    await working;
  });
});
