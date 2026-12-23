import { describe, expect, test } from 'bun:test';

import { HTTP_STATUS } from '@app/shared/http-status';

import { OTP_MAX_CHALLENGE_GUESSES } from '@/lib/otp/limits';

import {
  challengeOf,
  describeRequesterBinding,
  PASSWORD_RECOVERY,
  RIGHT_CODE,
  sendKnown,
  WRONG_CODE,
} from '../helpers/requester-binding';
import { seedUser } from '../helpers/session';

describeRequesterBinding(PASSWORD_RECOVERY);

describe('each code allows three guesses and nothing outlives it', () => {
  test('concurrent guesses are charged one at a time', async () => {
    const user = await seedUser();
    const owner = await sendKnown(PASSWORD_RECOVERY, user);

    await Promise.all(
      Array.from({ length: OTP_MAX_CHALLENGE_GUESSES * 2 }, () =>
        PASSWORD_RECOVERY.verify(user.email, WRONG_CODE, owner.cookie)
      )
    );
    expect(
      await challengeOf(user.userId, PASSWORD_RECOVERY.purpose, owner.requester)
    ).toEqual({ guesses: OTP_MAX_CHALLENGE_GUESSES });
    expect(
      await PASSWORD_RECOVERY.verify(user.email, RIGHT_CODE, owner.cookie)
    ).toBe(HTTP_STATUS.BAD_REQUEST);
  }, 60_000);
});
