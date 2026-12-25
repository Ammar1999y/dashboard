/**
 * What this process answered in the last quarter of an hour, a count a minute.
 * In memory on purpose: it is read to tell somebody that something is wrong now,
 * and the access log keeps the rest.
 */
import { HTTP_STATUS } from '@app/shared/http-status';

const MINUTE_MS = 60_000;
export const TRAFFIC_WINDOW_MINUTES = 15;

/** Realistic lists take about 0.2 s (`db/index.ts`); past this a person waits. */
export const SLOW_ANSWER_MS = 1000;

/** Fewer than these say nothing about the server: one person's bad request repeats. */
const MANY_FAILURES = 5;
const ENOUGH_ANSWERS = 100;
/** Uploads and the anonymous OTP routes are slow by design, and never this many. */
const SLOW_SHARE = 0.2;

/** Asked by the monitors, so their own calls would hide a quiet hour's failures. */
const OWN_PREFIX = '/api/health/';

interface Minute {
  minute: number;
  answered: number;
  failed: number;
  slow: number;
}

const minutes: Minute[] = [];

export function countAnswer(
  answer: { path: string; status: number; durationMs: number },
  now = Date.now()
): void {
  if (answer.path.startsWith(OWN_PREFIX)) return;
  const minute = Math.floor(now / MINUTE_MS);
  let current = minutes.at(-1);
  if (current?.minute !== minute) {
    current = { minute, answered: 0, failed: 0, slow: 0 };
    minutes.push(current);
    if (minutes.length > TRAFFIC_WINDOW_MINUTES) minutes.shift();
  }
  current.answered += 1;
  if (answer.status >= HTTP_STATUS.INTERNAL_ERROR) current.failed += 1;
  if (answer.durationMs > SLOW_ANSWER_MS) current.slow += 1;
}

type Traffic = Omit<Minute, 'minute'>;

export function recentTraffic(now = Date.now()): Traffic {
  const from = Math.floor(now / MINUTE_MS) - TRAFFIC_WINDOW_MINUTES;
  const total = { answered: 0, failed: 0, slow: 0 };
  for (const { minute, answered, failed, slow } of minutes) {
    if (minute <= from) continue;
    total.answered += answered;
    total.failed += failed;
    total.slow += slow;
  }
  return total;
}

export function trafficProblems({
  answered,
  failed,
  slow,
}: Traffic): Array<'errors' | 'slow'> {
  return [
    ...(failed >= MANY_FAILURES ? (['errors'] as const) : []),
    ...(answered >= ENOUGH_ANSWERS && slow / answered > SLOW_SHARE
      ? (['slow'] as const)
      : []),
  ];
}
