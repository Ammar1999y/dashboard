import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { CustomError } from '@app/shared/error-class';
import { HTTP_STATUS } from '@app/shared/http-status';

import * as store from '@/components/form/store';
import { holdSubmit } from '@/components/form/use-form-submit';

const refusal = (status: number, retryAfter?: string) => {
  const error = new CustomError('refused', status);
  if (retryAfter !== undefined)
    error.responseHeaders = { 'Retry-After': retryAfter };
  return error;
};

const setHold = spyOn(store, 'setSubmitHold');
afterEach(() => setHold.mockClear());

describe('holdSubmit', () => {
  test('holds the button until a 503’s stated wait ends', () => {
    const before = Date.now();
    holdSubmit(refusal(HTTP_STATUS.SERVICE_UNAVAILABLE, '2'));
    const [until] = setHold.mock.calls[0] ?? [];
    expect(until).toBeGreaterThanOrEqual(before + 2000);
    expect(until).toBeLessThanOrEqual(Date.now() + 2000);
  });

  test.each([
    ['a 503 without Retry-After, such as offline', refusal(503)],
    ['a 503 asking for no wait', refusal(503, '0')],
    ['a 429, which forms handle themselves', refusal(429, '2')],
    ['a plain error', new Error('x')],
  ])('leaves the button alone for %s', (_, error) => {
    holdSubmit(error);
    expect(setHold).not.toHaveBeenCalled();
  });
});
