/**
 * `RATE_LIMIT=off`: no limiter refuses, the OTP send cap included, a request
 * with no client IP is not refused for it, the cache misses, the readiness
 * probe checks PostgreSQL only, and nothing is written to `SQLITE_DIR`. A
 * child process, because the switch is read at module load and this worker
 * runs with it on.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { app } from '@/app';

import { HTTP_STATUS } from '@app/shared/http-status';

import { requestWithoutClientIp } from '../helpers/rate-limit';

const RUNNER = 'tests/fixtures/_rate-limit-off-child.ts';

const sqliteDir = await mkdtemp(path.join(os.tmpdir(), 'rate-limit-off-'));

afterAll(async () => {
  await rm(sqliteDir, { recursive: true, force: true });
});

test('with the limits on, a request with no client IP is refused', async () => {
  // The control for the child's anonymous request below.
  const response = await requestWithoutClientIp(app);
  expect(response.status).toBe(HTTP_STATUS.SERVICE_UNAVAILABLE);
});

test('with the limits off, nothing is limited and no SQLite file is opened', async () => {
  const proc = Bun.spawn([process.execPath, '--no-env-file', RUNNER], {
    env: { ...process.env, SQLITE_DIR: sqliteDir, RATE_LIMIT: 'off' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect({ code, err: code === 0 ? '' : err }).toEqual({ code: 0, err: '' });
  // The app's request log shares stdout.
  const line = out.split('\n').find((entry) => entry.startsWith('{"refusals"'));
  const result: unknown = JSON.parse(line ?? '');

  expect(result).toEqual({
    refusals: 0,
    otpRefusals: 0,
    admissionRefusals: 0,
    overBudget: true,
    cached: null,
    anonymousStatus: HTTP_STATUS.NOT_FOUND,
    health: {
      status: HTTP_STATUS.OK,
      body: { status: 'ok', checks: { postgres: true, migrations: true } },
    },
  });
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a temp directory this file created
  expect(await readdir(sqliteDir)).toEqual([]);
}, 60_000);
