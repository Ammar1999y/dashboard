import { describe, expect, test } from 'bun:test';
import type { MockTwoFactor } from '@/mocks/store';

import * as z from 'zod';
import {
  CUSTOM_AUTH_CODE,
  TWO_FACTOR_UNAVAILABLE_CODE,
} from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_INVALID_CREDENTIALS,
  twoFactorMsg,
} from '@app/shared/messages/auth';
import { MSG_INVALID_INPUT } from '@app/shared/messages/common';
import { otpMsg } from '@app/shared/messages/otp';
import { CAPTCHA_HEADER } from '@app/shared/validation/auth';

import {
  call,
  messageOf,
  PASSWORD,
  rawSignIn,
  seededUser,
  store,
  useMockApi,
} from './mocks-harness';

const { SEEDED_BACKUP_CODES } = await import('@/mocks/seed');
const { emptyTwoFactor, MOCK_OTP_CODE, totpCodeAt, totpStep } =
  await import('@/mocks/lib/two-factor-model');

useMockApi();

const AUTH = '/api/auth';
const TWO_FACTOR = `${AUTH}/two-factor`;

/**
 * The seeded accounts that hold a second factor, found by what they hold rather
 * than by name: an authenticator app with backup codes, a code to the email
 * alone, and a passkey with a code to the phone.
 */
const holderOf = (holds: (row: MockTwoFactor) => boolean) => {
  const row = store.twoFactor.all().find(holds);
  const user = row && store.users.find(row.id);
  if (!user) throw new Error('no seeded account holds the factor under test');
  return user.email;
};

const TOTP_USER = holderOf((row) => row.totp?.verified === true);
const EMAIL_CODE_USER = holderOf(
  (row) =>
    row.methods.length === 1 &&
    row.methods[0]?.method === 'otp' &&
    row.methods[0].contactKind === 'email'
);
const PASSKEY_USER = holderOf((row) => row.passkeys.length > 0);
const NO_FACTOR_USER = 'admin@gmail.com';
/** An editor whose email was never verified, and who holds no second factor. */
const UNVERIFIED_USER = 'user4@gmail.com';

const failureOf = ({ json }: { json: unknown }) =>
  z.object({ code: z.string(), message: z.string() }).parse(json);

const envelopeOf = ({ json }: { json: unknown }) =>
  z.object({ message: z.string(), data: z.unknown() }).parse(json);

/** A plugin's answer: `{ data }`, with no message. */
const pluginData = ({ json }: { json: unknown }) =>
  z.strictObject({ data: z.unknown() }).parse(json).data;

const challengeShape = z.object({
  twoFactorRedirect: z.literal(true),
  twoFactorMethods: z.array(z.string()),
  twoFactorOptions: z.array(
    z.object({
      id: z.string(),
      method: z.string(),
      contactKind: z.string().nullable(),
      channel: z.string().nullable(),
      nextAllowedIn: z.number().optional(),
    })
  ),
  defaultMethod: z.string().nullable(),
});

const signedIn = async () =>
  (await call('GET', `${AUTH}/get-session`)).json !== null;

const authenticatorCode = (email: string) => {
  const secret = store.twoFactor.find(seededUser(email).id)?.totp?.secret;
  if (!secret) throw new Error('no authenticator secret');
  return totpCodeAt(secret, totpStep());
};

const wrongCode = '000000';

describe('a sign-in that meets a second factor', () => {
  test('answers a challenge and no session', async () => {
    const answer = await rawSignIn(TOTP_USER);
    expect(answer.status).toBe(HTTP_STATUS.OK);
    const challenge = challengeShape.parse(answer.json);
    expect(challenge.twoFactorOptions.map(({ id }) => id)).toEqual([
      'totp',
      'backup_code',
    ]);
    expect(challenge.defaultMethod).toBe('totp');
    expect(await signedIn()).toBe(false);
  });

  test('an account with no second factor signs in as before', async () => {
    const answer = await rawSignIn(NO_FACTOR_USER);
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(await signedIn()).toBe(true);
  });

  test('an unusable factor refuses the login instead of downgrading it', async () => {
    store.twoFactor.update(seededUser(TOTP_USER).id, {
      totp: null,
      backupCodes: null,
    });

    const answer = await rawSignIn(TOTP_USER);
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(failureOf(answer)).toEqual({
      code: TWO_FACTOR_UNAVAILABLE_CODE,
      message: twoFactorMsg.twoFactorUnavailable,
    });
    expect(await signedIn()).toBe(false);
  });

  test('never offers a backup code as the default', async () => {
    const { id } = seededUser(TOTP_USER);
    const row = store.twoFactor.find(id);
    if (!row) throw new Error('no second factor seeded');
    store.twoFactor.update(id, {
      methods: row.methods.map((entry) => ({
        ...entry,
        isDefault: entry.method === 'backup_code',
      })),
    });
    const challenge = challengeShape.parse((await rawSignIn(TOTP_USER)).json);
    expect(challenge.twoFactorOptions[0]?.id).toBe('backup_code');
    expect(challenge.defaultMethod).toBe('totp');
  });

  test('carries the remember-me choice with the challenge', async () => {
    await call('POST', `${AUTH}/sign-in/email`, {
      email: TOTP_USER,
      password: PASSWORD,
      rememberMe: false,
    });
    expect(store.challenge.get()?.rememberMe).toBe(false);
  });
});

describe('the authenticator app', () => {
  test('a right code opens the session and spends the challenge', async () => {
    await rawSignIn(TOTP_USER);
    const answer = await call('POST', `${TWO_FACTOR}/verify-totp`, {
      code: await authenticatorCode(TOTP_USER),
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(
      z
        .object({ token: z.string(), user: z.object({ id: z.string() }) })
        .parse(answer.json).user.id
    ).toBe(seededUser(TOTP_USER).id);
    expect(await signedIn()).toBe(true);
    expect(store.challenge.get()).toBeNull();
  });

  test('a wrong code is refused and counts', async () => {
    await rawSignIn(TOTP_USER);
    const answer = await call('POST', `${TWO_FACTOR}/verify-totp`, {
      code: wrongCode,
    });
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(answer)).toEqual({
      code: CUSTOM_AUTH_CODE,
      message: twoFactorMsg.invalidCode,
    });
    expect(store.challenge.get()?.attempts).toBe(1);
  });

  test('the sixth attempt ends the challenge, whatever the method', async () => {
    await rawSignIn(TOTP_USER);
    for (let attempt = 0; attempt < 3; attempt++)
      await call('POST', `${TWO_FACTOR}/verify-totp`, { code: wrongCode });
    for (let attempt = 0; attempt < 2; attempt++)
      await call('POST', `${TWO_FACTOR}/verify-backup-code`, {
        code: 'wrong-code',
      });

    const sixth = await call('POST', `${TWO_FACTOR}/verify-totp`, {
      code: await authenticatorCode(TOTP_USER),
    });
    expect(sixth.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(sixth).message).toBe(twoFactorMsg.tooManyAttempts);

    const after = await call('POST', `${TWO_FACTOR}/verify-totp`, {
      code: await authenticatorCode(TOTP_USER),
    });
    expect(after.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(after).message).toBe(twoFactorMsg.challengeMissing);
  });

  test('a code already used is a wrong code', async () => {
    await rawSignIn(TOTP_USER);
    const code = await authenticatorCode(TOTP_USER);
    expect(
      (await call('POST', `${TWO_FACTOR}/verify-totp`, { code })).status
    ).toBe(HTTP_STATUS.OK);

    await call('POST', `${AUTH}/sign-out`);
    await rawSignIn(TOTP_USER);
    const replay = await call('POST', `${TWO_FACTOR}/verify-totp`, { code });
    expect(replay.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });

  test('without a challenge the answer is the expired-session text', async () => {
    const answer = await call('POST', `${TWO_FACTOR}/verify-totp`, {
      code: wrongCode,
    });
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(answer).message).toBe(twoFactorMsg.challengeMissing);
  });

  test('a method the challenge did not offer is unavailable', async () => {
    await rawSignIn(EMAIL_CODE_USER);
    const answer = await call('POST', `${TWO_FACTOR}/verify-totp`, {
      code: wrongCode,
    });
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(answer).message).toBe(twoFactorMsg.methodUnavailable);
  });

  test('a body that is not a code is refused before the challenge is read', async () => {
    const answer = await call('POST', `${TWO_FACTOR}/verify-totp`, { code: 1 });
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(answer).message).toBe(MSG_INVALID_INPUT);
  });
});

describe('backup codes', () => {
  test('a code opens the session once', async () => {
    const [code] = SEEDED_BACKUP_CODES;
    await rawSignIn(TOTP_USER);
    expect(
      (await call('POST', `${TWO_FACTOR}/verify-backup-code`, { code })).status
    ).toBe(HTTP_STATUS.OK);
    expect(
      store.twoFactor.find(seededUser(TOTP_USER).id)?.backupCodes?.remaining
    ).toBe(SEEDED_BACKUP_CODES.length - 1);

    await call('POST', `${AUTH}/sign-out`);
    await rawSignIn(TOTP_USER);
    const again = await call('POST', `${TWO_FACTOR}/verify-backup-code`, {
      code,
    });
    expect(again.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });
});

describe('a code sent to the account', () => {
  const sendBody = { option: 'otp:email' };

  test('is offered with no wait and sent only when asked', async () => {
    const challenge = challengeShape.parse(
      (await rawSignIn(EMAIL_CODE_USER)).json
    );
    expect(challenge.defaultMethod).toBe('otp:email');
    expect(challenge.twoFactorOptions[0]?.nextAllowedIn).toBe(0);

    const sent = await call('POST', `${TWO_FACTOR}/otp/send`, sendBody);
    expect(sent.status).toBe(HTTP_STATUS.OK);
    expect(envelopeOf(sent)).toMatchObject({
      message: twoFactorMsg.codeSent,
      data: { nextAllowedIn: 30 },
    });
  });

  test('a send too soon after the last is a 429 with the wait', async () => {
    await rawSignIn(EMAIL_CODE_USER);
    await call('POST', `${TWO_FACTOR}/otp/send`, sendBody);
    const early = await call('POST', `${TWO_FACTOR}/otp/send`, sendBody);
    expect(early.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    expect(failureOf(early).message).toMatch(/\d/);
  });

  test('the wait a later sign-in is offered is what is left', async () => {
    await rawSignIn(EMAIL_CODE_USER);
    await call('POST', `${TWO_FACTOR}/otp/send`, sendBody);
    await call('POST', `${AUTH}/sign-out`);

    const challenge = challengeShape.parse(
      (await rawSignIn(EMAIL_CODE_USER)).json
    );
    const wait = challenge.twoFactorOptions[0]?.nextAllowedIn ?? 0;
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(30);
  });

  test('a right code opens the session', async () => {
    await rawSignIn(EMAIL_CODE_USER);
    await call('POST', `${TWO_FACTOR}/otp/send`, sendBody);
    const answer = await call('POST', `${TWO_FACTOR}/otp/verify`, {
      code: MOCK_OTP_CODE,
      option: 'otp:email',
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(envelopeOf(answer)).toMatchObject({
      message: otpMsg.loginSuccess,
      data: { loggedIn: true },
    });
    expect(await signedIn()).toBe(true);
  });

  test('a wrong code is refused and counts, a code never sent does not', async () => {
    await rawSignIn(EMAIL_CODE_USER);
    const unsent = await call('POST', `${TWO_FACTOR}/otp/verify`, {
      code: MOCK_OTP_CODE,
      option: 'otp:email',
    });
    expect(unsent.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(unsent).message).toBe(twoFactorMsg.invalidCode);
    expect(store.challenge.get()?.attempts).toBe(0);

    await call('POST', `${TWO_FACTOR}/otp/send`, sendBody);
    const wrong = await call('POST', `${TWO_FACTOR}/otp/verify`, {
      code: wrongCode,
      option: 'otp:email',
    });
    expect(wrong.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(store.challenge.get()?.attempts).toBe(1);
  });

  test('an option the challenge did not offer is unavailable', async () => {
    await rawSignIn(EMAIL_CODE_USER);
    const answer = await call('POST', `${TWO_FACTOR}/otp/send`, {
      option: 'otp:phone',
    });
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(answer).message).toBe(twoFactorMsg.methodUnavailable);
  });
});

describe('a passkey', () => {
  const credential = 'seeded-credential-1';

  test('is the default, and its options name the account’s credentials', async () => {
    const challenge = challengeShape.parse(
      (await rawSignIn(PASSKEY_USER)).json
    );
    expect(challenge.defaultMethod).toBe('passkey');

    const options = await call('POST', `${TWO_FACTOR}/passkey/options`, {});
    expect(options.status).toBe(HTTP_STATUS.OK);
    expect(pluginData(options)).toMatchObject({
      allowCredentials: [{ id: credential, type: 'public-key' }],
      userVerification: 'required',
    });
  });

  test('a credential the account holds opens the session', async () => {
    await rawSignIn(PASSKEY_USER);
    await call('POST', `${TWO_FACTOR}/passkey/options`, {});
    const answer = await call('POST', `${TWO_FACTOR}/passkey/verify`, {
      response: { id: credential },
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(await signedIn()).toBe(true);
  });

  test('another credential is refused and counts', async () => {
    await rawSignIn(PASSKEY_USER);
    await call('POST', `${TWO_FACTOR}/passkey/options`, {});
    const answer = await call('POST', `${TWO_FACTOR}/passkey/verify`, {
      response: { id: 'someone-elses-credential' },
    });
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(answer).message).toBe(twoFactorMsg.invalidCode);
    expect(store.challenge.get()?.attempts).toBe(1);
  });

  test('a verification with no ceremony started compares nothing', async () => {
    await rawSignIn(PASSKEY_USER);
    const answer = await call('POST', `${TWO_FACTOR}/passkey/verify`, {
      response: { id: credential },
    });
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(store.challenge.get()?.attempts).toBe(0);
  });

  test('a ceremony is spent by one verification', async () => {
    await rawSignIn(PASSKEY_USER);
    await call('POST', `${TWO_FACTOR}/passkey/options`, {});
    await call('POST', `${TWO_FACTOR}/passkey/verify`, {
      response: { id: 'someone-elses-credential' },
    });
    const again = await call('POST', `${TWO_FACTOR}/passkey/verify`, {
      response: { id: credential },
    });
    expect(again.status).toBe(HTTP_STATUS.BAD_REQUEST);
  });
});

describe('remembering a device', () => {
  test('is allowed once, right after a second factor, and skips it next time', async () => {
    await rawSignIn(TOTP_USER);
    await call('POST', `${TWO_FACTOR}/verify-totp`, {
      code: await authenticatorCode(TOTP_USER),
    });
    expect((await call('POST', `${TWO_FACTOR}/trust-device`)).status).toBe(
      HTTP_STATUS.OK
    );
    expect((await call('POST', `${TWO_FACTOR}/trust-device`)).status).toBe(
      HTTP_STATUS.FORBIDDEN
    );

    await call('POST', `${AUTH}/sign-out`);
    const next = await rawSignIn(TOTP_USER);
    expect(next.status).toBe(HTTP_STATUS.OK);
    expect(await signedIn()).toBe(true);
  });

  test('is refused to a session that did not just prove one', async () => {
    await rawSignIn(NO_FACTOR_USER);
    const answer = await call('POST', `${TWO_FACTOR}/trust-device`);
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(failureOf(answer).message).toBe(twoFactorMsg.trustRequiresProof);
  });
});

const sendBody = (email: string) => ({ channel: 'email', email });

describe('signing in with a code instead of a password', () => {
  test('a send answers one body for a real account and an invented one', async () => {
    const known = await call(
      'POST',
      `${AUTH}/passwordless/send`,
      sendBody(NO_FACTOR_USER)
    );
    const unknown = await call(
      'POST',
      `${AUTH}/passwordless/send`,
      sendBody('nobody@gmail.com')
    );
    expect(known.status).toBe(HTTP_STATUS.OK);
    expect(known.json).toEqual(unknown.json);
    expect(envelopeOf(known)).toMatchObject({
      message: otpMsg.sendSuccess,
      data: { nextAllowedIn: 30 },
    });
    expect(
      store.proofs.all().filter((proof) => proof.kind === 'otp')
    ).toHaveLength(1);
  });

  test('a body the schema refuses is the invalid-input text', async () => {
    const answer = await call('POST', `${AUTH}/passwordless/send`, {
      channel: 'email',
      email: 'not-an-email',
    });
    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(answer)).toBe(otpMsg.invalidInput);
  });

  test('a right code signs in and verifies the contact', async () => {
    const user = seededUser(UNVERIFIED_USER);
    expect(user.emailVerified).toBe(false);
    await call('POST', `${AUTH}/passwordless/send`, sendBody(user.email));

    const answer = await call('POST', `${AUTH}/passwordless/verify`, {
      ...sendBody(user.email),
      code: MOCK_OTP_CODE,
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(envelopeOf(answer)).toMatchObject({
      message: otpMsg.loginSuccess,
      data: { loggedIn: true },
    });
    expect(await signedIn()).toBe(true);
    expect(store.users.find(user.id)?.emailVerified).toBe(true);
  });

  test('three wrong codes spend the code, so the right one fails until a new send', async () => {
    const user = seededUser(UNVERIFIED_USER);
    const send = () =>
      call('POST', `${AUTH}/passwordless/send`, sendBody(user.email));
    const verify = (code: string) =>
      call('POST', `${AUTH}/passwordless/verify`, {
        ...sendBody(user.email),
        code,
      });
    await send();

    for (let guess = 0; guess < 3; guess += 1)
      expect(messageOf(await verify(wrongCode))).toBe(otpMsg.invalidOrExpired);
    const spent = await verify(MOCK_OTP_CODE);
    expect(spent.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(spent)).toBe(otpMsg.invalidOrExpired);

    store.proofs
      .all()
      .forEach((proof) =>
        store.proofs.update(proof.id, { sentAt: new Date(0).toISOString() })
      );
    await send();
    expect((await verify(MOCK_OTP_CODE)).status).toBe(HTTP_STATUS.OK);
  });

  test('a code verifies only in the browser it was sent to', async () => {
    const user = seededUser(UNVERIFIED_USER);
    await call('POST', `${AUTH}/passwordless/send`, sendBody(user.email));
    const sentTo = store.otpRequester.get();
    expect(sentTo).not.toBeNull();

    store.otpRequester.set(null);
    const elsewhere = await call('POST', `${AUTH}/passwordless/verify`, {
      ...sendBody(user.email),
      code: MOCK_OTP_CODE,
    });
    expect(elsewhere.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(elsewhere)).toBe(otpMsg.invalidOrExpired);

    store.otpRequester.set(sentTo);
    const home = await call('POST', `${AUTH}/passwordless/verify`, {
      ...sendBody(user.email),
      code: MOCK_OTP_CODE,
    });
    expect(home.status).toBe(HTTP_STATUS.OK);
  });

  test("each browser holds its own code, and a match spends every browser's", async () => {
    const user = seededUser(UNVERIFIED_USER);
    const send = () =>
      call('POST', `${AUTH}/passwordless/send`, sendBody(user.email));
    const verify = () =>
      call('POST', `${AUTH}/passwordless/verify`, {
        ...sendBody(user.email),
        code: MOCK_OTP_CODE,
      });
    await send();
    const first = store.otpRequester.get();
    store.otpRequester.set(null);
    await send();
    expect(
      store.proofs.all().filter((proof) => proof.kind === 'otp')
    ).toHaveLength(2);

    expect((await verify()).status).toBe(HTTP_STATUS.OK);
    expect(
      store.proofs.all().filter((proof) => proof.kind === 'otp')
    ).toHaveLength(0);
    store.otpRequester.set(first);
    expect((await verify()).status).toBe(HTTP_STATUS.BAD_REQUEST);
  });

  test('a wrong code, an unsent one and an unknown address are one answer', async () => {
    await call('POST', `${AUTH}/passwordless/send`, sendBody(NO_FACTOR_USER));
    const answers = await Promise.all([
      call('POST', `${AUTH}/passwordless/verify`, {
        ...sendBody(NO_FACTOR_USER),
        code: wrongCode,
      }),
      call('POST', `${AUTH}/passwordless/verify`, {
        ...sendBody(TOTP_USER),
        code: MOCK_OTP_CODE,
      }),
      call('POST', `${AUTH}/passwordless/verify`, {
        ...sendBody('nobody@gmail.com'),
        code: MOCK_OTP_CODE,
      }),
    ]);
    for (const answer of answers) {
      expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(failureOf(answer)).toEqual({
        code: CUSTOM_AUTH_CODE,
        message: otpMsg.invalidOrExpired,
      });
    }
    expect(await signedIn()).toBe(false);
  });

  test('an account with a second factor is challenged', async () => {
    await call('POST', `${AUTH}/passwordless/send`, sendBody(TOTP_USER));
    const answer = await call('POST', `${AUTH}/passwordless/verify`, {
      ...sendBody(TOTP_USER),
      code: MOCK_OTP_CODE,
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    challengeShape.parse(answer.json);
    expect(store.challenge.get()?.firstFactor).toBe('passwordless');
    expect(await signedIn()).toBe(false);
  });

  test('the contact that received the code is not a second factor', async () => {
    await call('POST', `${AUTH}/passwordless/send`, sendBody(EMAIL_CODE_USER));
    const answer = await call('POST', `${AUTH}/passwordless/verify`, {
      ...sendBody(EMAIL_CODE_USER),
      code: MOCK_OTP_CODE,
    });
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(failureOf(answer).code).toBe(TWO_FACTOR_UNAVAILABLE_CODE);
    expect(await signedIn()).toBe(false);
  });

  test('an account whose role is off is refused as at sign-in', async () => {
    const member = seededUser('user2@gmail.com');
    await call('POST', `${AUTH}/passwordless/send`, sendBody(member.email));
    const answer = await call('POST', `${AUTH}/passwordless/verify`, {
      ...sendBody(member.email),
      code: MOCK_OTP_CODE,
    });
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(answer)).toEqual({
      code: CUSTOM_AUTH_CODE,
      message: MSG_INVALID_CREDENTIALS,
    });
    expect(await signedIn()).toBe(false);
  });

  test('a deactivated account is not found, and says the same as an unknown one', async () => {
    const inactive = seededUser('user5@gmail.com');
    expect(inactive.isActive).toBe(false);
    await call('POST', `${AUTH}/passwordless/send`, sendBody(inactive.email));
    const answer = await call('POST', `${AUTH}/passwordless/verify`, {
      ...sendBody(inactive.email),
      code: MOCK_OTP_CODE,
    });
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(answer).message).toBe(otpMsg.invalidOrExpired);
  });
});

describe('confirming a contact', () => {
  const unverified = () => seededUser(UNVERIFIED_USER);

  test('sends to an unverified contact, and a right code verifies it', async () => {
    expect(unverified().emailVerified).toBe(false);
    const sent = await call(
      'POST',
      `${AUTH}/otp/send`,
      sendBody(unverified().email)
    );
    expect(sent.status).toBe(HTTP_STATUS.OK);

    const wrong = await call('POST', `${AUTH}/otp/verify`, {
      ...sendBody(unverified().email),
      code: wrongCode,
    });
    expect(wrong.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(wrong)).toBe(otpMsg.invalidOrExpired);

    const answer = await call('POST', `${AUTH}/otp/verify`, {
      ...sendBody(unverified().email),
      code: MOCK_OTP_CODE,
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(envelopeOf(answer)).toMatchObject({
      message: otpMsg.verifySuccess('email'),
      data: { verified: true },
    });
    expect(store.users.find(unverified().id)?.emailVerified).toBe(true);
  });

  test('a verified contact gets no code, and says the same', async () => {
    const before = store.proofs.all().length;
    const answer = await call(
      'POST',
      `${AUTH}/otp/send`,
      sendBody(NO_FACTOR_USER)
    );
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(store.proofs.all()).toHaveLength(before);
  });
});

describe('forgetting the password', () => {
  const NEW_PASSWORD = 'Brand@New1234';
  const resetBody = (email: string, code = MOCK_OTP_CODE) => ({
    ...sendBody(email),
    code,
    newPassword: NEW_PASSWORD,
  });

  test('an account with no second factor resets with the code', async () => {
    await call(
      'POST',
      `${AUTH}/forgot-password/send`,
      sendBody(NO_FACTOR_USER)
    );
    const wrong = await call(
      'POST',
      `${AUTH}/forgot-password/reset`,
      resetBody(NO_FACTOR_USER, wrongCode)
    );
    expect(wrong.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(wrong)).toBe(otpMsg.invalidOrExpired);

    const answer = await call(
      'POST',
      `${AUTH}/forgot-password/reset`,
      resetBody(NO_FACTOR_USER)
    );
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(envelopeOf(answer)).toMatchObject({
      message: otpMsg.passwordResetSuccess,
      data: { reset: true },
    });
    expect(seededUser(NO_FACTOR_USER).password).toBe(NEW_PASSWORD);
  });

  test('a body the schema refuses, a code never sent and an unknown address share one text', async () => {
    const answers = await Promise.all([
      call('POST', `${AUTH}/forgot-password/reset`, {
        ...resetBody(NO_FACTOR_USER),
        newPassword: 'short',
      }),
      call('POST', `${AUTH}/forgot-password/reset`, resetBody(NO_FACTOR_USER)),
      call(
        'POST',
        `${AUTH}/forgot-password/reset`,
        resetBody('nobody@gmail.com')
      ),
    ]);
    expect(answers.map(({ status }) => status)).toEqual([
      HTTP_STATUS.UNPROCESSABLE,
      HTTP_STATUS.BAD_REQUEST,
      HTTP_STATUS.BAD_REQUEST,
    ]);
    expect(answers.map((answer) => messageOf(answer))).toEqual([
      otpMsg.invalidInput,
      otpMsg.invalidOrExpired,
      otpMsg.invalidOrExpired,
    ]);
    expect(seededUser(NO_FACTOR_USER).password).toBe(PASSWORD);
  });

  describe('for an account with a second factor', () => {
    const reset = async () => {
      await call('POST', `${AUTH}/forgot-password/send`, sendBody(TOTP_USER));
      const answer = await call(
        'POST',
        `${AUTH}/forgot-password/reset`,
        resetBody(TOTP_USER)
      );
      return z
        .object({
          reset: z.literal(false),
          twoFactorRequired: z.literal(true),
          grant: z.string(),
          options: z.array(z.object({ id: z.string() })),
          defaultMethod: z.string().nullable(),
        })
        .parse(envelopeOf(answer).data);
    };

    test('the code only buys a grant, and the password stays', async () => {
      const grant = await reset();
      expect(grant.options.map(({ id }) => id)).toEqual([
        'totp',
        'backup_code',
      ]);
      expect(grant.defaultMethod).toBe('totp');
      expect(seededUser(TOTP_USER).password).toBe(PASSWORD);
    });

    test('a factor’s proof spends the grant and writes the password', async () => {
      const { grant } = await reset();
      const body = {
        grant,
        option: 'totp',
        code: await authenticatorCode(TOTP_USER),
        newPassword: NEW_PASSWORD,
      };
      const answer = await call(
        'POST',
        `${AUTH}/forgot-password/complete`,
        body
      );
      expect(answer.status).toBe(HTTP_STATUS.OK);
      expect(envelopeOf(answer).data).toEqual({ reset: true });
      expect(seededUser(TOTP_USER).password).toBe(NEW_PASSWORD);

      const spent = await call('POST', `${AUTH}/forgot-password/complete`, {
        ...body,
        option: 'backup_code',
        code: SEEDED_BACKUP_CODES[0],
      });
      expect(spent.status).toBe(HTTP_STATUS.BAD_REQUEST);
    });

    test('a wrong proof is refused, and the sixth attempt ends the grant', async () => {
      const { grant } = await reset();
      const attempt = (code: string) =>
        call('POST', `${AUTH}/forgot-password/complete`, {
          grant,
          option: 'backup_code',
          code,
          newPassword: NEW_PASSWORD,
        });
      for (let count = 0; count < 5; count++) {
        const refused = await attempt('wrong-codes');
        expect(refused.status).toBe(HTTP_STATUS.BAD_REQUEST);
        expect(messageOf(refused)).toBe(twoFactorMsg.invalidCode);
      }
      const sixth = await attempt(SEEDED_BACKUP_CODES[0] ?? '');
      expect(messageOf(sixth)).toBe(otpMsg.recoveryAttemptsExhausted);
      expect((await attempt(SEEDED_BACKUP_CODES[0] ?? '')).status).toBe(
        HTTP_STATUS.BAD_REQUEST
      );
      expect(seededUser(TOTP_USER).password).toBe(PASSWORD);
    });

    test('an option the grant was not issued with is the one answer for a bad code', async () => {
      const { grant } = await reset();
      const answer = await call('POST', `${AUTH}/forgot-password/complete`, {
        grant,
        option: 'otp:email',
        code: MOCK_OTP_CODE,
        newPassword: NEW_PASSWORD,
      });
      expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(messageOf(answer)).toBe(otpMsg.invalidOrExpired);
    });
  });

  test('a second factor on the contact the code reached refuses the reset', async () => {
    await call(
      'POST',
      `${AUTH}/forgot-password/send`,
      sendBody(EMAIL_CODE_USER)
    );
    const answer = await call(
      'POST',
      `${AUTH}/forgot-password/reset`,
      resetBody(EMAIL_CODE_USER)
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(otpMsg.recoveryBlockedByTwoFactor);
    expect(seededUser(EMAIL_CODE_USER).password).toBe(PASSWORD);
  });

  test('a code to the other contact is a factor of its own', async () => {
    const user = seededUser(PASSKEY_USER);
    store.users.update(user.id, { emailVerified: true });
    store.twoFactor.update(user.id, {
      methods: [
        ...(store.twoFactor.find(user.id)?.methods ?? []),
        {
          method: 'otp',
          channel: 'email',
          contactKind: 'email',
          isDefault: false,
        },
      ],
    });
    const phone = z.string().parse(user.phoneNumber);

    await call('POST', `${AUTH}/forgot-password/send`, {
      channel: 'sms',
      phoneNumber: phone,
    });
    const granted = envelopeOf(
      await call('POST', `${AUTH}/forgot-password/reset`, {
        channel: 'sms',
        phoneNumber: phone,
        code: MOCK_OTP_CODE,
        newPassword: NEW_PASSWORD,
      })
    );
    const { grant, options } = z
      .object({
        grant: z.string(),
        options: z.array(z.object({ id: z.string() })),
      })
      .parse(granted.data);
    expect(options.map(({ id }) => id)).toEqual(['otp:email']);

    const sent = await call(
      'POST',
      `${AUTH}/forgot-password/second-factor/send`,
      { grant, option: 'otp:email' }
    );
    expect(sent.status).toBe(HTTP_STATUS.OK);
    expect(envelopeOf(sent).data).toEqual({ nextAllowedIn: 30 });

    const done = await call('POST', `${AUTH}/forgot-password/complete`, {
      grant,
      option: 'otp:email',
      code: MOCK_OTP_CODE,
      newPassword: NEW_PASSWORD,
    });
    expect(done.status).toBe(HTTP_STATUS.OK);
    expect(seededUser(PASSKEY_USER).password).toBe(NEW_PASSWORD);
  });
});

describe('Google', () => {
  const start = (body: unknown = { callbackURL: '/dash/oauth-complete' }) =>
    call('POST', `${AUTH}/oauth/google/start`, body);

  test('offers itself through the capabilities', async () => {
    const answer = await call('GET', `${AUTH}/capabilities`);
    expect(answer.json).toEqual({ data: { oauthProviders: ['google'] } });
  });

  test('hands the browser on, and the outcome is read once', async () => {
    const started = await start();
    expect(started.status).toBe(HTTP_STATUS.OK);
    const {
      data: { url },
    } = z
      .strictObject({ data: z.object({ url: z.url() }) })
      .parse(started.json);
    expect(new URL(url).pathname).toBe('/dash/oauth-complete');

    const result = await call('GET', `${AUTH}/oauth/result`);
    expect(result.json).toEqual({ data: { loggedIn: true } });
    expect(await signedIn()).toBe(true);

    const again = await call('GET', `${AUTH}/oauth/result`);
    expect(again.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(again)).toEqual({
      code: CUSTOM_AUTH_CODE,
      message: MSG_INVALID_CREDENTIALS,
    });
  });

  test('another origin as the callback is refused', async () => {
    const answer = await start({ callbackURL: 'https://evil.example/steal' });
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });

  test('a body the strict schema does not know is refused', async () => {
    const answer = await start({ callbackURL: '/dash', provider: 'x' });
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
  });

  test('an account with a second factor is challenged, with its email left out', async () => {
    const admin = seededUser(NO_FACTOR_USER);
    store.twoFactor.insert({
      ...emptyTwoFactor(admin.id),
      enabled: true,
      methods: [
        { method: 'totp', channel: null, contactKind: null, isDefault: true },
        {
          method: 'otp',
          channel: 'email',
          contactKind: 'email',
          isDefault: false,
        },
      ],
      totp: { secret: 'a-secret', verified: true, lastStep: null },
    });

    await start();
    const result = await call('GET', `${AUTH}/oauth/result`);
    const challenge = challengeShape.parse(result.json);
    expect(challenge.twoFactorOptions.map(({ id }) => id)).toEqual(['totp']);
    expect(await signedIn()).toBe(false);
  });

  test('a result nobody started is refused', async () => {
    const answer = await call('GET', `${AUTH}/oauth/result`);
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });
});

describe('a captcha token on a public sign-in route', () => {
  const email = 'admin@gmail.com';

  test.each([
    ['/api/auth/otp/send', { channel: 'email', email }],
    ['/api/auth/passwordless/send', { channel: 'email', email }],
    ['/api/auth/forgot-password/send', { channel: 'email', email }],
    ['/api/auth/sign-in/email', { email, password: PASSWORD }],
  ])(
    'is spent by the first request that carries it: %s',
    async (path, body) => {
      const headers = { [CAPTCHA_HEADER]: 'token:' + path };

      const first = await call('POST', path, body, headers);
      const again = await call('POST', path, body, headers);

      expect(first.status).toBe(HTTP_STATUS.OK);
      expect(again.status).toBe(HTTP_STATUS.FORBIDDEN);
      expect(messageOf(again)).toBe(otpMsg.captchaFailed);
    }
  );
});
