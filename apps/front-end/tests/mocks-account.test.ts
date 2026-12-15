import { describe, expect, test } from 'bun:test';

import * as z from 'zod';
import { REAUTH_REQUIRED_CODE } from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_LOGIN_REQUIRED,
  MSG_REAUTH_REQUIRED,
  twoFactorMsg,
} from '@app/shared/messages/auth';
import { otpMsg } from '@app/shared/messages/otp';
import {
  MSG_EMAIL_EXISTS,
  MSG_PHONE_EXISTS,
  userMsg,
} from '@app/shared/messages/users';

import {
  call,
  messageOf,
  PASSWORD,
  seededUser,
  signIn,
  signInUnproven,
  store,
  useMockApi,
} from './mocks-harness';

const { MOCK_OTP_CODE } = await import('@/mocks/lib/two-factor-model');

useMockApi();

const ME = '/api/dash/users/me';

const codeOf = ({ json }: { json: unknown }) =>
  z.object({ code: z.string().optional() }).parse(json).code;

const NEW_EMAIL = 'fresh.address@gmail.com';
const NEW_PHONE = '0555123456';
const NEW_PHONE_STORED = '966555123456';

const requestEmailCode = (extra: object = {}) =>
  call('POST', `${ME}/change-email`, { newEmail: NEW_EMAIL, ...extra });

const verifyEmail = (code: string = MOCK_OTP_CODE, newEmail = NEW_EMAIL) =>
  call('POST', `${ME}/change-email/verify`, { newEmail, code });

const requestPhoneCode = (extra: object = {}) =>
  call('POST', `${ME}/change-phone`, {
    newPhoneNumber: NEW_PHONE,
    channel: 'sms',
    ...extra,
  });

const verifyPhone = (code: string = MOCK_OTP_CODE) =>
  call('POST', `${ME}/change-phone/verify`, {
    newPhoneNumber: NEW_PHONE,
    channel: 'sms',
    code,
  });

describe('the self-service routes without a session', () => {
  test.each([
    ['change-email', { newEmail: NEW_EMAIL }],
    ['change-email/verify', { newEmail: NEW_EMAIL, code: MOCK_OTP_CODE }],
    ['change-password', { newPassword: 'Newpass@123' }],
    ['change-phone', { newPhoneNumber: NEW_PHONE, channel: 'sms' }],
    [
      'change-phone/verify',
      { newPhoneNumber: NEW_PHONE, channel: 'sms', code: MOCK_OTP_CODE },
    ],
  ])('%s is a 401', async (path, body) => {
    const answer = await call('POST', `${ME}/${path}`, body);

    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(messageOf(answer)).toBe(MSG_LOGIN_REQUIRED);
  });
});

describe('POST /me/change-email', () => {
  test('sends a code to the new address, and changes nothing yet', async () => {
    await signIn('admin@gmail.com');

    const answer = await requestEmailCode();

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(userMsg.emailChangeCodeSent);
    expect(answer.json).toMatchObject({ data: { otpSent: true } });
    expect(seededUser('admin@gmail.com').email).toBe('admin@gmail.com');
  });

  test('needs the window, or the password sent with it', async () => {
    await signInUnproven('admin@gmail.com');

    const refused = await requestEmailCode();
    expect(refused.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(codeOf(refused)).toBe(REAUTH_REQUIRED_CODE);
    expect(messageOf(refused)).toBe(MSG_REAUTH_REQUIRED);

    const answer = await requestEmailCode({ currentPassword: PASSWORD });
    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('refuses the address the account already has', async () => {
    await signIn('admin@gmail.com');

    const answer = await call('POST', `${ME}/change-email`, {
      newEmail: 'Admin@gmail.com ',
    });

    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(answer)).toBe(userMsg.newEmailSameAsCurrent);
  });

  test('does not say whether another account holds the address', async () => {
    await signIn('admin@gmail.com');

    const answer = await requestEmailCode({
      newEmail: seededUser('user7@gmail.com').email,
    });

    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('a provider the form does not accept is a 422, before the proof is asked for', async () => {
    await signInUnproven('admin@gmail.com');

    const answer = await requestEmailCode({ newEmail: 'someone@example.com' });

    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
  });

  test('refuses a change that would leave the account no second factor it can complete', async () => {
    await signIn('user9@gmail.com');

    const answer = await requestEmailCode();

    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(answer)).toBe(twoFactorMsg.contactChangeStrands);
  });

  test('the first send is answered before the early resend is refused', async () => {
    await signIn('admin@gmail.com');
    await requestEmailCode();

    const early = await requestEmailCode();

    expect(early.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
  });
});

describe('POST /me/change-email/verify', () => {
  test('commits the address verified, and ends every session', async () => {
    await signIn('user7@gmail.com');
    const { id } = seededUser('user7@gmail.com');
    await requestEmailCode();

    const answer = await verifyEmail();

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(userMsg.emailChanged);
    expect(answer.json).toMatchObject({ data: { verified: true } });
    expect(store.users.find(id)).toMatchObject({
      email: NEW_EMAIL,
      emailVerified: true,
    });
    expect(store.session.get()).toBeNull();
    expect((await call('GET', '/api/auth/get-session')).json).toBeNull();
    expect((await call('GET', '/api/dash/users')).status).toBe(
      HTTP_STATUS.UNAUTHORIZED
    );
  });

  test('drops the trusted devices and the window with it', async () => {
    await signIn('user7@gmail.com');
    const { id } = seededUser('user7@gmail.com');
    expect(store.twoFactor.find(id)?.trustedDevices).toHaveLength(2);
    await requestEmailCode();

    await verifyEmail();

    expect(store.twoFactor.find(id)?.trustedDevices).toEqual([]);
    expect(store.reauth.get()).toBeNull();
  });

  test('drops the code method tied to the old address, and keeps two-factor on', async () => {
    await signIn('admin@gmail.com');
    const admin = seededUser('admin@gmail.com');
    store.twoFactor.insert({
      id: admin.id,
      enabled: true,
      methods: [
        {
          method: 'otp',
          channel: 'email',
          contactKind: 'email',
          isDefault: false,
        },
        {
          method: 'otp',
          channel: 'sms',
          contactKind: 'phone',
          isDefault: false,
        },
      ],
      totp: null,
      backupCodes: null,
      passkeys: [],
      trustedDevices: [],
    });
    await requestEmailCode();

    await verifyEmail();

    const row = store.twoFactor.find(admin.id);
    expect(row?.enabled).toBe(true);
    expect(row?.methods.map(({ contactKind }) => contactKind)).toEqual([
      'phone',
    ]);
  });

  test('a code nobody asked for, a lapsed one and a wrong one each say so', async () => {
    await signIn('admin@gmail.com');

    const unasked = await verifyEmail();
    expect(unasked.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(messageOf(unasked)).toBe(otpMsg.codeNotSent);

    await requestEmailCode();
    const wrong = await verifyEmail('000000');
    expect(wrong.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(wrong)).toBe(otpMsg.codeIncorrect);

    for (const proof of store.proofs.all())
      store.proofs.update(proof.id, {
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
    const lapsed = await verifyEmail();
    expect(lapsed.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(lapsed)).toBe(otpMsg.codeExpired);
    expect(seededUser('admin@gmail.com').email).toBe('admin@gmail.com');
  });

  test('a code commits only the address it was sent for', async () => {
    await signIn('admin@gmail.com');
    await requestEmailCode();

    const answer = await verifyEmail(MOCK_OTP_CODE, 'another@gmail.com');

    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(seededUser('admin@gmail.com').email).toBe('admin@gmail.com');
  });

  test('an address another account took meanwhile is the 409, and the session stays', async () => {
    await signIn('admin@gmail.com');
    await requestEmailCode();
    store.users.update(seededUser('user7@gmail.com').id, { email: NEW_EMAIL });

    const answer = await verifyEmail();

    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(answer)).toBe(MSG_EMAIL_EXISTS);
    expect(store.session.get()).not.toBeNull();
  });
});

describe('POST /me/change-password', () => {
  const body = (extra: object = {}) => ({
    newPassword: 'Newpass@123',
    ...extra,
  });

  test('changes it with the window, and closes the window', async () => {
    await signIn('admin@gmail.com');

    const answer = await call('POST', `${ME}/change-password`, body());

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(userMsg.passwordChanged);
    expect(answer.json).toMatchObject({ data: null });
    expect(seededUser('admin@gmail.com').password).toBe('Newpass@123');
    expect(store.reauth.get()).toBeNull();
    expect(store.session.get()).not.toBeNull();
  });

  test('needs the window or the current password', async () => {
    await signInUnproven('admin@gmail.com');

    const refused = await call('POST', `${ME}/change-password`, body());
    expect(refused.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(codeOf(refused)).toBe(REAUTH_REQUIRED_CODE);
    expect(seededUser('admin@gmail.com').password).toBe(PASSWORD);

    const answer = await call(
      'POST',
      `${ME}/change-password`,
      body({ currentPassword: PASSWORD })
    );
    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('a new password equal to the current one is refused before any proof', async () => {
    await signInUnproven('admin@gmail.com');

    const answer = await call(
      'POST',
      `${ME}/change-password`,
      body({ currentPassword: 'Newpass@123' })
    );

    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(answer)).toBe(userMsg.newPasswordSameAsCurrent);
  });

  test('under the window the stored password is what the new one is compared with', async () => {
    await signIn('admin@gmail.com');

    const answer = await call(
      'POST',
      `${ME}/change-password`,
      body({ newPassword: PASSWORD })
    );

    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(answer)).toBe(userMsg.newPasswordSameAsCurrent);
  });

  test('a password that breaks the rules is a 422', async () => {
    await signIn('admin@gmail.com');

    const answer = await call('POST', `${ME}/change-password`, {
      newPassword: 'short',
    });

    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
  });

  test('keeps the trusted devices: the old password was proven on a live session', async () => {
    await signIn('user7@gmail.com');
    const { id } = seededUser('user7@gmail.com');

    await call('POST', `${ME}/change-password`, body());

    expect(store.twoFactor.find(id)?.trustedDevices).toHaveLength(2);
  });
});

describe('POST /me/change-phone', () => {
  test('sends a code to the new number', async () => {
    await signIn('admin@gmail.com');

    const answer = await requestPhoneCode();

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(userMsg.phoneChangeCodeSent);
    expect(answer.json).toMatchObject({ data: { otpSent: true } });
  });

  test('needs the window, or the password sent with it', async () => {
    await signInUnproven('admin@gmail.com');

    expect(codeOf(await requestPhoneCode())).toBe(REAUTH_REQUIRED_CODE);
    expect((await requestPhoneCode({ currentPassword: PASSWORD })).status).toBe(
      HTTP_STATUS.OK
    );
  });

  test('a channel no deployment offers is the unavailable 503', async () => {
    await signIn('admin@gmail.com');

    const answer = await requestPhoneCode({ channel: 'whatsapp' });

    expect(answer.status).toBe(HTTP_STATUS.SERVICE_UNAVAILABLE);
    expect(messageOf(answer)).toBe(userMsg.verificationUnavailable);
  });

  test('refuses the number the account already has, in any spelling', async () => {
    await signIn('admin@gmail.com');

    const answer = await requestPhoneCode({
      newPhoneNumber: '+966 50 000 0000',
    });

    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(answer)).toBe(userMsg.newPhoneSameAsCurrent);
  });
});

describe('POST /me/change-phone/verify', () => {
  test('commits the number verified, and keeps the session', async () => {
    await signIn('admin@gmail.com');
    await requestPhoneCode();

    const answer = await verifyPhone();

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(userMsg.phoneChanged);
    expect(answer.json).toMatchObject({ data: { verified: true } });
    expect(seededUser('admin@gmail.com')).toMatchObject({
      phoneNumber: NEW_PHONE_STORED,
      phoneNumberVerified: true,
    });
    expect(store.session.get()).not.toBeNull();
    expect(store.reauth.get()).toBeNull();
  });

  test('drops the phone method and every trusted device', async () => {
    await signIn('user18@gmail.com');
    const { id } = seededUser('user18@gmail.com');
    store.twoFactor.update(id, {
      trustedDevices: [
        {
          id: '01910000-0000-7000-8000-0000000000aa',
          userAgent: null,
          ipAddress: null,
          lastUsedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      ],
    });
    await requestPhoneCode();

    const answer = await verifyPhone();

    expect(answer.status).toBe(HTTP_STATUS.OK);
    const row = store.twoFactor.find(id);
    expect(row?.methods.map(({ method }) => method)).toEqual(['passkey']);
    expect(row?.trustedDevices).toEqual([]);
    expect(row?.enabled).toBe(true);
  });

  test('a wrong code, and a number another account took, are refused', async () => {
    await signIn('admin@gmail.com');
    await requestPhoneCode();

    const wrong = await verifyPhone('000000');
    expect(wrong.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(wrong)).toBe(otpMsg.codeIncorrect);

    store.users.update(seededUser('user7@gmail.com').id, {
      phoneNumber: NEW_PHONE_STORED,
    });
    const taken = await verifyPhone();
    expect(taken.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(taken)).toBe(MSG_PHONE_EXISTS);
  });
});
