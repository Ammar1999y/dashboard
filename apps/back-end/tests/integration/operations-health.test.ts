/**
 * `GET /api/health/operations`, what an outside monitor polls: 200 while every
 * job did its work, 503 with a name when one did not. Switched off, as it ships,
 * it is a path nobody serves.
 */
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import path from 'node:path';

import { eq, sql } from 'drizzle-orm';

import { createApp } from '@/app';
import { db } from '@/db';
import { jobRuns } from '@/db/schema';
import * as schemaVersion from '@/db/schema-version';
import { operationsHealthBinding } from '@/modules/health/operations';
import { processOutput } from '@/scripts/process-output';

import { HTTP_STATUS } from '@app/shared/http-status';
import {
  operationsOkSchema,
  operationsProblemsSchema,
} from '@app/shared/responses/health';

import { SQLITE_MAINTENANCE_TOKEN } from '@/lib/env.server';
import * as runs from '@/lib/maintenance/runs';
import { SCHEDULED_JOBS } from '@/lib/maintenance/schedule';

import { resetTables } from '../helpers/database';
import { baseHeaders } from '../helpers/session';

const OK = { status: 'ok', hasMore: false, durationMs: 5 } as const;
const SWEEP = 'verification-expiry-sweep';
const NIGHTLY = 'database-retention-sweep';
const NAMES = SCHEDULED_JOBS.map(({ name }) => name);

// `createApp` registers what it is given, whatever this process's switch says.
const app = createApp({ bindings: [operationsHealthBinding], prefixes: [] });

const ask = (headers: Record<string, string> = {}) =>
  app.handle(
    new Request('http://localhost/api/health/operations', {
      headers: baseHeaders(headers),
    })
  );

/** What the answer names, without the disk: a developer's may be full. */
async function problems() {
  const response = await ask({
    'x-maintenance-token': SQLITE_MAINTENANCE_TOKEN ?? '',
  });
  const body: unknown = await response.json();
  if (response.status === HTTP_STATUS.OK) {
    operationsOkSchema.parse(body);
    return [];
  }
  expect(response.status).toBe(HTTP_STATUS.SERVICE_UNAVAILABLE);
  return operationsProblemsSchema
    .parse(body)
    .problems.filter(({ check }) => check !== 'disk');
}

const age = (interval: string, name?: string) =>
  db
    .update(jobRuns)
    .set({
      lastRunAt: sql`now() - ${interval}::interval`,
      registeredAt: sql`now() - ${interval}::interval`,
    })
    .where(name === undefined ? undefined : eq(jobRuns.name, name));

beforeEach(async () => {
  await resetTables();
  for (const name of NAMES) await runs.recordRun(name, OK);
});

describe('the operations address', () => {
  test('answers nobody without the token', async () => {
    for (const token of [null, 'x'.repeat(40)]) {
      const response = await ask(token ? { 'x-maintenance-token': token } : {});
      expect(response.status).toBe(HTTP_STATUS.UNAUTHORIZED);
      expect(await response.json()).toEqual({ status: 'unauthorized' });
    }
  });

  test('finds nothing while every job did its work', async () => {
    expect(await problems()).toEqual([]);
  });

  test('names a job that failed or left its work undone, until it succeeds', async () => {
    await runs.recordRun(SWEEP, { error: new RangeError('x') });
    await runs.recordRun(NIGHTLY, { ...OK, status: 'degraded' });
    expect(await problems()).toEqual([
      expect.objectContaining({
        check: 'job',
        name: SWEEP,
        state: 'failed',
        lastOkAt: expect.any(String),
      }),
      expect.objectContaining({ name: NIGHTLY, state: 'degraded' }),
    ]);
    const [row] = await db
      .select()
      .from(jobRuns)
      .where(eq(jobRuns.name, SWEEP));
    expect(row?.errorClass).toBe('RangeError');

    await runs.recordRun(SWEEP, OK);
    await runs.recordRun(NIGHTLY, OK);
    expect(await problems()).toEqual([]);
  });

  test('names a job that stopped running, and one a release added that never ran', async () => {
    await age('2 hours', SWEEP);
    await db.delete(jobRuns).where(eq(jobRuns.name, NIGHTLY));
    expect(await problems()).toEqual([
      expect.objectContaining({ name: SWEEP, state: 'overdue' }),
      expect.objectContaining({
        name: NIGHTLY,
        state: 'never',
        lastOkAt: null,
      }),
    ]);

    // Its first firing is still to come, so a deployment raises nothing.
    await runs.registerJobs(NAMES);
    expect(await problems()).toEqual([
      expect.objectContaining({ name: SWEEP, state: 'overdue' }),
    ]);
  });

  test('switched on again after weeks, it calls nothing overdue', async () => {
    await runs.recordRun(NIGHTLY, { error: new RangeError('x') });
    await age('40 days');
    expect(await problems()).toHaveLength(NAMES.length);
    await runs.registerJobs(NAMES);
    expect(await problems()).toEqual([]);
  });

  test("the server's own silence says nothing of the backup, nor the backup of it", async () => {
    await db.insert(jobRuns).values({
      name: 'backup',
      lastRunAt: sql`now() - interval '30 hours'`,
      lastStatus: 'ok',
    });
    const late = expect.objectContaining({ name: 'backup', state: 'overdue' });
    expect(await problems()).toEqual([late]);

    await age('40 days');
    await db
      .update(jobRuns)
      .set({ lastRunAt: sql`now()` })
      .where(eq(jobRuns.name, 'backup'));
    await runs.registerJobs(NAMES);
    expect(await problems()).toEqual([]);
    expect(await db.$count(jobRuns)).toBe(NAMES.length + 1);
  });

  test('a restart keeps what is known', async () => {
    await runs.recordRun(NIGHTLY, { error: new RangeError('x') });
    await runs.registerJobs(NAMES);
    expect(await problems()).toEqual([
      expect.objectContaining({ name: NIGHTLY, state: 'failed' }),
    ]);
  });

  test('says the migrations are missing, whether they were compared or not', async () => {
    const behind = [{ check: 'migrations' as const, state: 'failed' as const }];
    const check = spyOn(schemaVersion, 'isSchemaCurrent').mockResolvedValue(
      false
    );
    try {
      expect(await problems()).toEqual(behind);
      check.mockResolvedValue(null);
      await db.execute(sql`alter table job_runs rename to job_runs_away`);
      try {
        expect(await problems()).toEqual(behind);
      } finally {
        await db.execute(sql`alter table job_runs_away rename to job_runs`);
      }
    } finally {
      check.mockRestore();
    }
  });
});

describe('the switch', () => {
  interface Answer {
    status: number;
    headers: Record<string, string>;
    body: string;
  }
  async function boot(state: string | undefined) {
    const { OPERATIONS_MONITOR: _pinned, ...env } = process.env;
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        path.join(import.meta.dir, '../fixtures/_operations-monitor-child.ts'),
      ],
      {
        cwd: path.join(import.meta.dir, '../..'),
        env: { ...env, ...(state && { OPERATIONS_MONITOR: state }) },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    const { stdout, stderr, code } = await processOutput(child);
    expect(code, stderr).toBe(0);
    const line = stdout
      .split('\n')
      .find((entry) => entry.startsWith('{"answers"'));
    return JSON.parse(line ?? '') as {
      answers: [operations: Answer[], unknown: Answer[]];
      registered: boolean;
      answered: number;
    };
  }

  test('unset, the address answers as any unknown path and nothing is counted', async () => {
    const { answers, registered, answered } = await boot(undefined);
    const [operations, unknown] = answers;
    expect(registered).toBe(false);
    expect(operations[0]?.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(
      JSON.parse(
        JSON.stringify(operations).replaceAll('operations', 'unknown')
      ) as Answer[]
    ).toEqual(unknown);
    expect(answered).toBe(0);
  }, 60_000);

  test('on, it is served behind the token and answers are counted', async () => {
    const { answers, registered, answered } = await boot('on');
    expect(registered).toBe(true);
    const [withToken, without, post] = answers[0];
    expect(withToken?.body).toMatch(/^\{"status":"(?:ok|problems)"/);
    expect(without?.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(post?.status).toBe(405);
    expect(answered).toBe(1);
  }, 60_000);
});
