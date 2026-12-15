import { describe, expect, test } from 'bun:test';

import { CustomError } from '@app/shared/error-class';
import { HTTP_STATUS } from '@app/shared/http-status';
import { withStatedWaits } from '@/lib/api/stated-wait';

const refusal = (status: number, retryAfter?: string) => {
  const error = new CustomError('refused', status);
  if (retryAfter !== undefined)
    error.responseHeaders = { 'Retry-After': retryAfter };
  return error;
};

/** Fails with `errors` in turn, then answers `'done'`. */
function attempts(...errors: CustomError[]) {
  let calls = 0;
  const attempt = () => {
    const error = errors[calls];
    calls += 1;
    return error ? Promise.reject(error) : Promise.resolve('done');
  };
  return { attempt, calls: () => calls };
}

describe('withStatedWaits', () => {
  test.each([HTTP_STATUS.TOO_MANY_REQUESTS, HTTP_STATUS.SERVICE_UNAVAILABLE])(
    'sends a %i with Retry-After again once the wait is over',
    async (status) => {
      const { attempt, calls } = attempts(refusal(status, '0'));
      const events: string[] = [];
      const answer = await withStatedWaits(attempt, {
        onWait: (ms) => events.push(`wait ${ms}`),
        onRetry: () => events.push('retry'),
      });
      expect([answer, calls(), events]).toEqual([
        'done',
        2,
        ['wait 0', 'retry'],
      ]);
    }
  );

  test.each([
    ['a 503 without Retry-After, such as offline', refusal(503)],
    ['a 500', refusal(HTTP_STATUS.INTERNAL_ERROR, '0')],
    ['a 408', refusal(HTTP_STATUS.REQUEST_TIMEOUT, '0')],
    ['a wait over a minute', refusal(503, '61')],
  ])('rejects %s as it is, sent once', async (_, error) => {
    const { attempt, calls } = attempts(error);
    await expect(withStatedWaits(attempt)).rejects.toBe(error);
    expect(calls()).toBe(1);
  });

  test('gives up after three waits', async () => {
    const last = refusal(503, '0');
    const { attempt, calls } = attempts(
      refusal(503, '0'),
      refusal(429, '0'),
      refusal(503, '0'),
      last
    );
    await expect(withStatedWaits(attempt)).rejects.toBe(last);
    expect(calls()).toBe(4);
  });

  test('an abort during the wait rejects with its reason and sends nothing more', async () => {
    const controller = new AbortController();
    const reason = new DOMException('stop', 'AbortError');
    const { attempt, calls } = attempts(refusal(503, '30'));
    const waiting = withStatedWaits(attempt, {
      signal: controller.signal,
      onWait: () => controller.abort(reason),
    });
    await expect(waiting).rejects.toBe(reason);
    expect(calls()).toBe(1);
  });
});
