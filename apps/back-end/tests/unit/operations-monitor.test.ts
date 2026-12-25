/** What counts as late, and what counts as failing or slow (`GET /api/health/operations`). */
import { describe, expect, test } from 'bun:test';

import {
  countAnswer,
  recentTraffic,
  SLOW_ANSWER_MS,
  TRAFFIC_WINDOW_MINUTES,
  trafficProblems,
} from '@/lib/http/traffic';
import { runProblems } from '@/lib/maintenance/runs';

const at = (time: string) => new Date(`2026-12-${time}Z`);
const row = (
  name: string,
  lastRunAt: Date | null,
  registeredAt = at('01T00:00:00')
) => ({
  name,
  registeredAt,
  lastRunAt,
  lastOkAt: lastRunAt,
  lastStatus: lastRunAt && ('ok' as const),
  errorClass: null,
  durationMs: 1,
});
const nightly = [{ name: 'nightly', expression: '30 3 * * *' }];
const jobs = (lastRunAt: Date | null, now: Date, registeredAt?: Date) =>
  runProblems(nightly, [row('nightly', lastRunAt, registeredAt)], now).map(
    ({ name, state }) => `${name} ${state}`
  );

describe('a job is late', () => {
  test('once its second firing after the last run has passed, and an hour', () => {
    const last = at('10T03:30:05');
    expect(jobs(last, at('11T12:00:00'))).toEqual([]);
    expect(jobs(last, at('12T04:20:00'))).toEqual([]);
    expect(jobs(last, at('12T04:31:00'))).toEqual(['nightly overdue']);
  });

  test('counted from the release that added it, when it never ran', () => {
    const added = at('10T09:00:00');
    expect(jobs(null, at('11T12:00:00'), added)).toEqual([]);
    expect(jobs(null, at('12T04:31:00'), added)).toEqual(['nightly never']);
  });
});

describe('the backup, which runs outside this process', () => {
  const now = at('12T04:00:00');
  const backup = (lastRunAt: Date, lastStatus: 'ok' | 'failed') =>
    runProblems(
      nightly,
      [
        row('nightly', at('12T03:30:00')),
        { ...row('backup', lastRunAt), lastStatus },
      ],
      now
    ).map(({ name, state }) => `${name} ${state}`);

  test('is not asked for where none was ever recorded', () => {
    expect(jobs(at('12T03:30:00'), now)).toEqual([]);
  });

  test('is a problem once it failed, or is over 26 hours old', () => {
    expect(backup(at('11T23:30:00'), 'ok')).toEqual([]);
    expect(backup(at('11T02:01:00'), 'ok')).toEqual([]);
    expect(backup(at('11T01:59:00'), 'ok')).toEqual(['backup overdue']);
    expect(backup(at('11T23:30:00'), 'failed')).toEqual(['backup failed']);
  });
});

describe('the traffic of the last minutes', () => {
  const MINUTE = 60_000;
  const answer = (
    status: number,
    durationMs = 10,
    path = '/api/dash/users'
  ) => ({
    path,
    status,
    durationMs,
  });

  test('counts failures and slow answers, forgets them, and leaves out the monitor itself', () => {
    const start = 1_000_000 * MINUTE;
    countAnswer(answer(200), start);
    countAnswer(answer(404), start);
    countAnswer(answer(500), start + 1);
    countAnswer(answer(503, SLOW_ANSWER_MS + 1), start + MINUTE);
    countAnswer(answer(503, 10, '/api/health/operations'), start + MINUTE);
    expect(recentTraffic(start + MINUTE)).toEqual({
      answered: 4,
      failed: 2,
      slow: 1,
    });
    const later = start + TRAFFIC_WINDOW_MINUTES * MINUTE;
    expect(recentTraffic(later)).toEqual({ answered: 1, failed: 1, slow: 1 });
    expect(recentTraffic(later + MINUTE)).toEqual({
      answered: 0,
      failed: 0,
      slow: 0,
    });
  });

  test('asks for a person at five failures, or one slow answer in five of a hundred or more', () => {
    expect(trafficProblems({ answered: 10, failed: 4, slow: 9 })).toEqual([]);
    expect(trafficProblems({ answered: 10, failed: 5, slow: 0 })).toEqual([
      'errors',
    ]);
    expect(trafficProblems({ answered: 100, failed: 0, slow: 20 })).toEqual([]);
    expect(trafficProblems({ answered: 100, failed: 0, slow: 21 })).toEqual([
      'slow',
    ]);
  });
});
