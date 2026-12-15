import { describe, expect, test } from 'bun:test';

import { CustomError } from '@app/shared/error-class';
import { anonymousOtpSentSchema as otpSentSchema } from '@app/shared/responses/auth';
import { otpCodeSchema } from '@app/shared/validation/otp';

import { cleanOtpInput } from '@/utils/otp-code';

import { waitFromError } from '@/hooks/use-resend-cooldown';

describe('cleanOtpInput', () => {
  test.each([
    ['123456', '123456'],
    [' 123 456 ', '123456'],
    ['123-456', '123456'],
    ['١٢٣٤٥٦', '123456'],
    ['۱۲۳۴۵۶', '123456'],
    ['12٣4٥6', '123456'],
    ['1234567890', '123456'],
    ['abc', ''],
    ['12a', '12'],
    ['', ''],
  ])('%j becomes %j', (typed, kept) => {
    expect(cleanOtpInput(typed)).toBe(kept);
  });

  test('what it keeps of a pasted message is a code the server accepts', () => {
    const pasted = 'رمزك: ١٢٣ ٤٥٦';

    expect(otpCodeSchema.safeParse(cleanOtpInput(pasted)).success).toBe(true);
  });
});

describe('the resend wait', () => {
  test('reads nextAllowedIn from a send’s data and drops the rest', () => {
    expect(otpSentSchema.parse({ nextAllowedIn: 30 })).toEqual({
      nextAllowedIn: 30,
    });
    expect(
      otpSentSchema.parse({ nextAllowedIn: 90, attemptsRemaining: 3 })
    ).toEqual({ nextAllowedIn: 90 });
  });

  test.each([
    [null],
    [undefined],
    [{}],
    [{ nextAllowedIn: '30' }],
    [{ nextAllowedIn: 0 }],
    [{ nextAllowedIn: -5 }],
  ])('is no send answer: %j', (data) => {
    expect(otpSentSchema.safeParse(data).success).toBe(false);
  });

  test('reads a refused send’s Retry-After in whole seconds, rounding up', () => {
    const refused = new CustomError('m', 429);
    refused.responseHeaders = { 'Retry-After': '45' };
    expect(waitFromError(refused)).toBe(45);

    const later = new CustomError('m', 429);
    later.responseHeaders = {
      'Retry-After': new Date(Date.now() + 10_500).toUTCString(),
    };
    expect(waitFromError(later)).toBeGreaterThanOrEqual(10);
    expect(waitFromError(later)).toBeLessThanOrEqual(11);
  });

  test('a refusal without Retry-After, or not a refusal, names no wait', () => {
    expect(waitFromError(new CustomError('m', 429))).toBeUndefined();
    expect(waitFromError(new Error('m'))).toBeUndefined();
  });
});
