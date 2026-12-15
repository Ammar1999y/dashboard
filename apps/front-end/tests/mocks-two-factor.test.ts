import { describe, expect, test } from 'bun:test';

import * as z from 'zod';
import {
  CUSTOM_AUTH_CODE,
  REAUTH_REQUIRED_CODE,
} from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_INVALID_CREDENTIALS,
  MSG_LOGIN_REQUIRED,
  MSG_REAUTH_REQUIRED,
  twoFactorMsg,
} from '@app/shared/messages/auth';
import { MSG_INVALID_INPUT, MSG_NOT_FOUND } from '@app/shared/messages/common';
import { otpMsg } from '@app/shared/messages/otp';
import { MAX_PASSKEYS_PER_USER } from '@app/shared/validation/constants';

import {
  call,
  PASSWORD,
  seededUser,
  signIn,
  signInUnproven,
  store,
  useMockApi,
} from './mocks-harness';

const { SEEDED_BACKUP_CODES, SEEDED_TOTP_SECRET } =
  await import('@/mocks/seed');
const {
  defaultOption,
  enrolmentState,
  MOCK_OTP_CODE,
  offeredMethods,
  totpCodeAt,
  totpStep,
} = await import('@/mocks/lib/two-factor-model');

useMockApi();

const P = '/api/auth/two-factor';

const failureOf = ({ json }: { json: unknown }) =>
  z.object({ code: z.string(), message: z.string() }).parse(json);

const dataOf = ({ json }: { json: unknown }) =>
  z
    .object({ message: z.string().optional(), data: z.unknown() })
    .strict()
    .parse(json).data;

const messageOf = ({ json }: { json: unknown }) =>
  z.object({ message: z.string() }).parse(json).message;

const methodsOf = async () =>
  z
    .object({
      methods: z.array(
        z.object({
          method: z.string(),
          channel: z.string().nullable(),
          contactKind: z.string().nullable(),
          isDefault: z.boolean(),
        })
      ),
    })
    .parse(dataOf(await call('GET', `${P}/methods`))).methods;

const optionsOf = async () =>
  (await methodsOf()).map(({ method, contactKind }) =>
    contactKind ? `${method}:${contactKind}` : method
  );

const secretOf = (userId: string) => {
  const secret = store.twoFactor.find(userId)?.totp?.secret;
  if (!secret) throw new Error('no authenticator secret');
  return secret;
};

/** The admin has a verified email and phone, and no second factor. */
const ADMIN = 'admin@gmail.com';
const adminId = () => seededUser(ADMIN).id;

const enrolEmailOtp = async () => {
  await call('POST', `${P}/otp/send`, { channel: 'email' });
  return call('POST', `${P}/otp/verify`, {
    channel: 'email',
    code: MOCK_OTP_CODE,
  });
};

describe('the second-factor routes without a session', () => {
  test.each([
    ['GET', `${P}/methods`],
    ['GET', `${P}/trusted-devices`],
    ['POST', `${P}/totp/start`],
    ['POST', `${P}/disable`],
    ['POST', `${P}/methods/default`],
    ['GET', '/api/auth/passkey/list-user-passkeys'],
  ])('%s %s is a 401 in the plugin error shape', async (method, path) => {
    const answer = await call(method, path, method === 'POST' ? {} : undefined);

    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(answer)).toEqual({
      code: CUSTOM_AUTH_CODE,
      message: MSG_LOGIN_REQUIRED,
    });
  });
});

describe('GET /two-factor/methods', () => {
  test('is empty for an account with no second factor', async () => {
    await signIn(ADMIN);

    expect(await methodsOf()).toEqual([]);
  });

  test('lists what the seeded account enrolled, with its default', async () => {
    await signIn('user7@gmail.com');

    expect(await methodsOf()).toEqual([
      { method: 'totp', channel: null, contactKind: null, isDefault: true },
      {
        method: 'backup_code',
        channel: null,
        contactKind: null,
        isDefault: false,
      },
    ]);
  });
});

describe('the proof an enrolment asks for', () => {
  test('without a window or a password is REAUTH_REQUIRED, and nothing starts', async () => {
    await signInUnproven(ADMIN);

    const answer = await call('POST', `${P}/totp/start`, {});

    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(answer)).toEqual({
      code: REAUTH_REQUIRED_CODE,
      message: MSG_REAUTH_REQUIRED,
    });
    expect(store.twoFactor.find(adminId())).toBeUndefined();
  });

  test('a password sent with the request stands in for the window', async () => {
    await signInUnproven(ADMIN);

    const answer = await call('POST', `${P}/totp/start`, {
      password: PASSWORD,
    });

    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('a password the schema refuses is the sign-in refusal, window or not', async () => {
    await signIn(ADMIN);

    const answer = await call('POST', `${P}/totp/start`, { password: 'x' });

    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(answer)).toEqual({
      code: CUSTOM_AUTH_CODE,
      message: MSG_INVALID_CREDENTIALS,
    });
  });

  test('listing, setting the default and revoking a device need none', async () => {
    await signInUnproven('user7@gmail.com');

    expect((await call('GET', `${P}/methods`)).status).toBe(HTTP_STATUS.OK);
    expect(
      (await call('POST', `${P}/methods/default`, { method: 'totp' })).status
    ).toBe(HTTP_STATUS.OK);
    expect((await call('GET', `${P}/trusted-devices`)).status).toBe(
      HTTP_STATUS.OK
    );
  });
});

describe('enrolling an authenticator app', () => {
  const start = async () => {
    const answer = await call('POST', `${P}/totp/start`, {});
    return z.object({ totpURI: z.string() }).parse(dataOf(answer)).totpURI;
  };

  test('start answers a URI an authenticator can read, and enables nothing', async () => {
    await signIn(ADMIN);

    const uri = new URL(await start());

    expect(uri.protocol).toBe('otpauth:');
    expect(uri.searchParams.get('secret')).toMatch(/^[A-Z2-7]+$/);
    expect(await methodsOf()).toEqual([]);
    expect(store.twoFactor.find(adminId())?.enabled).toBe(false);
  });

  test('a wrong code is refused as often as it is tried, and a right one enables it', async () => {
    await signIn(ADMIN);
    await start();

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const wrong = await call('POST', `${P}/totp/confirm`, { code: '000000' });
      expect(wrong.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(failureOf(wrong).message).toBe(twoFactorMsg.invalidCode);
    }

    const code = await totpCodeAt(secretOf(adminId()), totpStep());
    const answer = await call('POST', `${P}/totp/confirm`, { code });

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(twoFactorMsg.enabled);
    expect(dataOf(answer)).toEqual({ method: 'totp' });
    expect(await optionsOf()).toEqual(['totp']);
    expect(store.twoFactor.find(adminId())?.enabled).toBe(true);
  });

  test('a code from the neighbouring period is accepted, an older one is not', async () => {
    await signIn(ADMIN);
    await start();
    const secret = secretOf(adminId());

    const stale = await totpCodeAt(secret, totpStep() - 3);
    expect(
      (await call('POST', `${P}/totp/confirm`, { code: stale })).status
    ).toBe(HTTP_STATUS.BAD_REQUEST);

    const previous = await totpCodeAt(secret, totpStep() - 1);
    expect(
      (await call('POST', `${P}/totp/confirm`, { code: previous })).status
    ).toBe(HTTP_STATUS.OK);
  });

  test('a code too short for the schema is the 422 with the invalid-code text', async () => {
    await signIn(ADMIN);
    await start();

    const answer = await call('POST', `${P}/totp/confirm`, { code: '12' });

    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(failureOf(answer).message).toBe(twoFactorMsg.invalidCode);
  });

  test('confirming without a start, or after it lapsed, asks to start again', async () => {
    await signIn(ADMIN);
    expect(
      failureOf(await call('POST', `${P}/totp/confirm`, { code: '123456' }))
        .message
    ).toBe(twoFactorMsg.totpEnrolmentExpired);

    await start();
    for (const proof of store.proofs.all()) store.proofs.remove(proof.id);
    const answer = await call('POST', `${P}/totp/confirm`, { code: '123456' });

    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(answer).message).toBe(twoFactorMsg.totpEnrolmentExpired);
  });

  test('an enrolled app is never silently replaced', async () => {
    await signIn('user7@gmail.com');

    const answer = await call('POST', `${P}/totp/start`, {});

    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(failureOf(answer).message).toBe(twoFactorMsg.totpAlreadyEnrolled);
    expect(secretOf(seededUser('user7@gmail.com').id)).toBe(SEEDED_TOTP_SECRET);
  });

  test('starting again before confirming replaces the pending secret', async () => {
    await signIn(ADMIN);
    await start();
    const first = secretOf(adminId());
    await start();

    expect(secretOf(adminId())).not.toBe(first);
    const stale = await totpCodeAt(first, totpStep());
    expect(
      (await call('POST', `${P}/totp/confirm`, { code: stale })).status
    ).toBe(HTTP_STATUS.BAD_REQUEST);
  });
});

describe('enrolling a code to the email or phone', () => {
  test('send answers the wait before the next one, and refuses an early resend', async () => {
    await signIn(ADMIN);

    const first = await call('POST', `${P}/otp/send`, { channel: 'email' });
    expect(first.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(first)).toBe(twoFactorMsg.codeSent);
    expect(dataOf(first)).toEqual({ nextAllowedIn: 30 });

    const early = await call('POST', `${P}/otp/send`, { channel: 'email' });
    expect(early.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    expect(failureOf(early).message).toMatch(/\d/);
  });

  test('the wait doubles each time, and the sixth send is blocked', async () => {
    await signIn(ADMIN);
    const waits: unknown[] = [];

    for (let send = 0; send < 5; send += 1) {
      const answer = await call('POST', `${P}/otp/send`, { channel: 'email' });
      expect(answer.status).toBe(HTTP_STATUS.OK);
      waits.push(dataOf(answer));
      for (const proof of store.proofs.all())
        store.proofs.update(proof.id, {
          sentAt: new Date(Date.now() - 3_600_000).toISOString(),
        });
    }

    expect(waits).toEqual([
      { nextAllowedIn: 30 },
      { nextAllowedIn: 60 },
      { nextAllowedIn: 120 },
      { nextAllowedIn: 240 },
      { nextAllowedIn: 480 },
    ]);
    const blocked = await call('POST', `${P}/otp/send`, { channel: 'email' });
    expect(blocked.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
  });

  test('an unverified contact cannot be enrolled', async () => {
    await signIn('user18@gmail.com');
    expect(seededUser('user18@gmail.com').emailVerified).toBe(false);

    const answer = await call('POST', `${P}/otp/send`, { channel: 'email' });

    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(answer).message).toBe(twoFactorMsg.contactUnverified);
  });

  test('a channel the deployment does not offer is the 422 with the unavailable text', async () => {
    await signIn(ADMIN);

    const answer = await call('POST', `${P}/otp/send`, {
      channel: 'whatsapp',
    });

    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(failureOf(answer).message).toBe(twoFactorMsg.methodUnavailable);
  });

  test('send needs the proof, verify does not', async () => {
    await signInUnproven(ADMIN);
    expect(
      failureOf(await call('POST', `${P}/otp/send`, { channel: 'email' })).code
    ).toBe(REAUTH_REQUIRED_CODE);

    await signIn(ADMIN);
    await call('POST', `${P}/otp/send`, { channel: 'email' });
    await call('POST', '/api/auth/sign-out');
    await signInUnproven(ADMIN);
    store.proofs.all().forEach((proof) => store.proofs.update(proof.id, {}));

    const answer = await call('POST', `${P}/otp/verify`, {
      channel: 'email',
      code: '000000',
    });
    expect(failureOf(answer).code).not.toBe(REAUTH_REQUIRED_CODE);
  });

  test('a wrong code, and a code nobody asked for, are the same refusal', async () => {
    await signIn(ADMIN);
    const unasked = await call('POST', `${P}/otp/verify`, {
      channel: 'email',
      code: MOCK_OTP_CODE,
    });
    expect(unasked.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(unasked).message).toBe(twoFactorMsg.invalidCode);

    await call('POST', `${P}/otp/send`, { channel: 'email' });
    const wrong = await call('POST', `${P}/otp/verify`, {
      channel: 'email',
      code: '000000',
    });
    expect(wrong.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(wrong).message).toBe(twoFactorMsg.invalidCode);
  });

  test('a body the schema refuses is the 422 with the input text', async () => {
    await signIn(ADMIN);

    const answer = await call('POST', `${P}/otp/verify`, {
      channel: 'email',
      code: 'abc',
    });

    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(failureOf(answer).message).toBe(otpMsg.invalidInput);
  });

  test('the right code enables the method, and a code is spent once', async () => {
    await signIn(ADMIN);

    const answer = await enrolEmailOtp();

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(twoFactorMsg.enabled);
    expect(dataOf(answer)).toEqual({ method: 'otp', channel: 'email' });
    expect(await methodsOf()).toEqual([
      {
        method: 'otp',
        channel: 'email',
        contactKind: 'email',
        isDefault: false,
      },
    ]);
    expect(
      (
        await call('POST', `${P}/otp/verify`, {
          channel: 'email',
          code: MOCK_OTP_CODE,
        })
      ).status
    ).toBe(HTTP_STATUS.BAD_REQUEST);
  });

  test('a phone enrolment is one row whichever channel delivers it', async () => {
    await signIn(ADMIN);

    for (const channel of ['sms', 'email'] as const) {
      await call('POST', `${P}/otp/send`, { channel });
      await call('POST', `${P}/otp/verify`, { channel, code: MOCK_OTP_CODE });
    }

    expect((await methodsOf()).map(({ contactKind }) => contactKind)).toEqual([
      'email',
      'phone',
    ]);
  });
});

describe('backup codes', () => {
  const generate = async () => {
    const answer = await call('POST', `${P}/generate-backup-codes`, {});
    return z
      .object({ backupCodes: z.array(z.string()), setId: z.string() })
      .parse(dataOf(answer));
  };

  test('generate shows ten codes once, with the set they belong to, and enables nothing', async () => {
    await signIn(ADMIN);

    const { backupCodes, setId } = await generate();

    expect(backupCodes).toHaveLength(10);
    for (const code of backupCodes)
      expect(code).toMatch(/^[\dA-Za-z]{5}-[\dA-Za-z]{5}$/);
    expect(setId).toBeTruthy();
    expect(await methodsOf()).toEqual([]);
  });

  test('acknowledging the set that was shown enables the method', async () => {
    await signIn(ADMIN);
    const { setId } = await generate();

    const answer = await call('POST', `${P}/backup-codes/acknowledge`, {
      setId,
    });

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(twoFactorMsg.enabled);
    expect(await optionsOf()).toEqual(['backup_code']);
  });

  test('a set that is no longer the current one is a 409, and enables nothing', async () => {
    await signIn(ADMIN);
    const { setId } = await generate();
    await generate();

    const answer = await call('POST', `${P}/backup-codes/acknowledge`, {
      setId,
    });

    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(failureOf(answer).message).toBe(twoFactorMsg.staleBackupSet);
    expect(await methodsOf()).toEqual([]);
  });

  test('a missing or malformed set is refused before the proof is asked for', async () => {
    await signInUnproven(ADMIN);

    for (const body of [{}, { setId: 'nope' }]) {
      const answer = await call('POST', `${P}/backup-codes/acknowledge`, body);
      expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
      expect(failureOf(answer).message).toBe(otpMsg.invalidInput);
    }
  });

  test('acknowledging with nothing generated is the unavailable 404', async () => {
    await signIn(ADMIN);

    const answer = await call('POST', `${P}/backup-codes/acknowledge`, {
      setId: '01910000-0000-7000-8000-000000000001',
    });

    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(failureOf(answer).message).toBe(twoFactorMsg.methodUnavailable);
  });

  test('both steps need the proof', async () => {
    await signInUnproven(ADMIN);
    expect(
      failureOf(await call('POST', `${P}/generate-backup-codes`, {})).code
    ).toBe(REAUTH_REQUIRED_CODE);
  });

  test('a new set invalidates the acknowledgement of the old one', async () => {
    await signIn('user7@gmail.com');
    const user = seededUser('user7@gmail.com');
    const offered = () =>
      offeredMethods(
        enrolmentState(
          store.twoFactor.find(user.id) ??
            (() => {
              throw new Error('no state');
            })(),
          user
        )
      ).map(({ id }) => id);
    expect(offered()).toContain('backup_code');

    await generate();

    expect(offered()).not.toContain('backup_code');
    expect(await optionsOf()).toContain('backup_code');
  });
});

describe('the default method', () => {
  test('is chosen among what is enrolled, and moves', async () => {
    await signIn('user7@gmail.com');

    const answer = await call('POST', `${P}/methods/default`, {
      method: 'backup_code',
    });

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(dataOf(answer)).toEqual({ defaultMethod: 'backup_code' });
    expect(
      (await methodsOf()).filter(({ isDefault }) => isDefault)
    ).toHaveLength(1);
  });

  test('a method not enrolled is the unavailable 404', async () => {
    await signIn('user7@gmail.com');

    const answer = await call('POST', `${P}/methods/default`, {
      method: 'passkey',
    });

    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(failureOf(answer).message).toBe(twoFactorMsg.methodUnavailable);
  });

  test('a code method without its contact is the 422 with the same text', async () => {
    await signIn('user7@gmail.com');

    const answer = await call('POST', `${P}/methods/default`, {
      method: 'otp',
    });

    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(failureOf(answer).message).toBe(twoFactorMsg.methodUnavailable);
  });

  test('a challenge routes to it first, and never to a backup code on its own', () => {
    const user = seededUser('user7@gmail.com');
    const row = store.twoFactor.find(user.id);
    if (!row) throw new Error('no state');
    const state = enrolmentState(row, user);

    expect(defaultOption(offeredMethods(state))).toBe('totp');
    const onlyCodes = enrolmentState(
      {
        ...row,
        methods: row.methods.filter(({ method }) => method === 'backup_code'),
      },
      user
    );
    expect(defaultOption(offeredMethods(onlyCodes))).toBeNull();
  });
});

describe('removing one method', () => {
  test('removes it, names the option that went, and drops the trusted devices', async () => {
    await signIn('user7@gmail.com');
    const user = seededUser('user7@gmail.com');
    expect(store.twoFactor.find(user.id)?.trustedDevices).toHaveLength(2);

    const answer = await call('POST', `${P}/methods/disable`, {
      method: 'backup_code',
    });

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(twoFactorMsg.disabled);
    expect(dataOf(answer)).toEqual({ removedMethod: 'backup_code' });
    expect(await optionsOf()).toEqual(['totp']);
    expect(store.twoFactor.find(user.id)?.trustedDevices).toEqual([]);
    expect(store.twoFactor.find(user.id)?.enabled).toBe(true);
  });

  test('removing the authenticator drops its secret, so the old app cannot bring it back', async () => {
    await signIn('user7@gmail.com');
    const user = seededUser('user7@gmail.com');

    await call('POST', `${P}/methods/disable`, { method: 'totp' });

    expect(store.twoFactor.find(user.id)?.totp).toBeNull();
  });

  test('closes the window it was proven with', async () => {
    await signIn('user7@gmail.com');
    await call('POST', `${P}/methods/disable`, { method: 'backup_code' });

    const answer = await call('POST', `${P}/methods/disable`, {
      method: 'totp',
    });

    expect(failureOf(answer).code).toBe(REAUTH_REQUIRED_CODE);
  });

  test('the only method stays, with the text that points at turning it off', async () => {
    await signIn('user7@gmail.com');
    await call('POST', `${P}/methods/disable`, { method: 'backup_code' });
    await call('POST', '/api/dash/auth/reauth', { password: PASSWORD });

    const answer = await call('POST', `${P}/methods/disable`, {
      method: 'totp',
    });

    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(failureOf(answer).message).toBe(twoFactorMsg.lastMethod);
  });

  test('a method whose removal leaves nothing a challenge offers is refused alike', async () => {
    await signIn(ADMIN);
    await call('POST', `${P}/generate-backup-codes`, {});
    const row = store.twoFactor.find(adminId());
    if (!row?.backupCodes) throw new Error('no codes');
    // A verified authenticator and codes nobody acknowledged: the only usable
    // method is the authenticator.
    store.twoFactor.update(adminId(), {
      enabled: true,
      totp: { secret: 's'.repeat(32), verified: true, lastStep: null },
      methods: [
        { method: 'totp', channel: null, contactKind: null, isDefault: false },
        {
          method: 'backup_code',
          channel: null,
          contactKind: null,
          isDefault: false,
        },
      ],
    });

    const answer = await call('POST', `${P}/methods/disable`, {
      method: 'totp',
    });

    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(failureOf(answer).message).toBe(twoFactorMsg.lastMethod);
  });

  test('a code method is named by its contact, and a missing one is refused', async () => {
    await signIn(ADMIN);
    await enrolEmailOtp();
    await call('POST', `${P}/otp/send`, { channel: 'sms' });
    await call('POST', `${P}/otp/verify`, {
      channel: 'sms',
      code: MOCK_OTP_CODE,
    });

    const unnamed = await call('POST', `${P}/methods/disable`, {
      method: 'otp',
    });
    expect(unnamed.status).toBe(HTTP_STATUS.UNPROCESSABLE);

    const answer = await call('POST', `${P}/methods/disable`, {
      method: 'otp',
      contactKind: 'phone',
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(dataOf(answer)).toEqual({ removedMethod: 'otp:phone' });
    expect(await optionsOf()).toEqual(['otp:email']);
  });
});

describe('POST /two-factor/disable', () => {
  test('turns two-factor off for good, and keeps the passkeys', async () => {
    await signIn('user18@gmail.com');
    const user = seededUser('user18@gmail.com');

    const answer = await call('POST', `${P}/disable`, {});

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(twoFactorMsg.disabled);
    expect(await methodsOf()).toEqual([]);
    const row = store.twoFactor.find(user.id);
    expect(row?.enabled).toBe(false);
    expect(row?.passkeys).toHaveLength(1);
  });

  test('needs the proof', async () => {
    await signInUnproven('user18@gmail.com');

    const answer = await call('POST', `${P}/disable`, {});

    expect(failureOf(answer).code).toBe(REAUTH_REQUIRED_CODE);
    expect((await methodsOf()).length).toBeGreaterThan(0);
  });
});

describe('trusted devices', () => {
  const idsOf = async () =>
    z
      .object({ devices: z.array(z.object({ id: z.string() })) })
      .parse(dataOf(await call('GET', `${P}/trusted-devices`)))
      .devices.map(({ id }) => id);

  test('are listed newest use first, without the ones that lapsed', async () => {
    await signIn('user7@gmail.com');
    const user = seededUser('user7@gmail.com');
    const [recent, old] = store.twoFactor.find(user.id)?.trustedDevices ?? [];
    if (!recent || !old) throw new Error('no devices');

    expect(await idsOf()).toEqual([recent.id, old.id]);

    store.twoFactor.update(user.id, {
      trustedDevices: [
        { ...old, expiresAt: new Date(Date.now() - 1000).toISOString() },
        recent,
      ],
    });
    expect(await idsOf()).toEqual([recent.id]);
  });

  test('one can be revoked, which needs no proof; a stranger’s or a missing one is a 404', async () => {
    await signInUnproven('user7@gmail.com');
    const [first] = await idsOf();

    const answer = await call('POST', `${P}/trusted-devices/revoke`, {
      id: first,
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(dataOf(answer)).toEqual({ revoked: true });
    expect(await idsOf()).toHaveLength(1);

    const missing = await call('POST', `${P}/trusted-devices/revoke`, {
      id: first,
    });
    expect(missing.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(failureOf(missing).message).toBe(MSG_NOT_FOUND);
  });

  test('an id that is not an id is a 422', async () => {
    await signIn('user7@gmail.com');

    const answer = await call('POST', `${P}/trusted-devices/revoke`, {
      id: 'x',
    });

    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(failureOf(answer).message).toBe(MSG_INVALID_INPUT);
  });

  test('a device is trusted only right after a second factor was proven on the session', async () => {
    await signIn(ADMIN);

    const refused = await call('POST', `${P}/trust-device`, {});
    expect(refused.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(failureOf(refused).message).toBe(twoFactorMsg.trustRequiresProof);

    await call('POST', `${P}/totp/start`, {});
    const code = await totpCodeAt(secretOf(adminId()), totpStep());
    await call('POST', `${P}/totp/confirm`, { code });

    expect((await call('POST', `${P}/trust-device`, {})).status).toBe(
      HTTP_STATUS.OK
    );
    expect(await idsOf()).toHaveLength(1);
    expect((await call('POST', `${P}/trust-device`, {})).status).toBe(
      HTTP_STATUS.FORBIDDEN
    );
  });
});

describe('passkeys', () => {
  const PK = '/api/auth/passkey';

  const grant = async (body: object = {}) =>
    z
      .object({ grant: z.string() })
      .parse(dataOf(await call('POST', `${P}/passkey/grant`, body))).grant;

  const register = async (grantToken: string | undefined, name?: string) =>
    call('POST', `${PK}/verify-registration`, {
      response: { id: `credential-${Math.random()}` },
      name,
      grant: grantToken,
    });

  const listed = async () =>
    z
      .array(z.object({ id: z.string(), name: z.string().nullable() }))
      .parse((await call('GET', `${PK}/list-user-passkeys`)).json);

  test('the grant needs the proof, and registering spends it', async () => {
    await signInUnproven(ADMIN);
    expect(failureOf(await call('POST', `${P}/passkey/grant`, {})).code).toBe(
      REAUTH_REQUIRED_CODE
    );

    const token = await grant({ password: PASSWORD });
    expect(token).toHaveLength(32);

    const first = await register(token, 'مفتاح');
    expect(first.status).toBe(HTTP_STATUS.OK);
    const again = await register(token);
    expect(again.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(failureOf(again).message).toBe(MSG_INVALID_CREDENTIALS);
  });

  test('a registration enables the method and is listed with its name', async () => {
    await signIn(ADMIN);

    await register(await grant(), 'مفتاح الهاتف');

    expect(await listed()).toEqual([
      { id: expect.any(String), name: 'مفتاح الهاتف' },
    ]);
    expect(await optionsOf()).toEqual(['passkey']);
  });

  test('a registration with no grant, or a response naming no credential, is refused', async () => {
    await signIn(ADMIN);

    expect((await register(undefined)).status).toBe(HTTP_STATUS.UNAUTHORIZED);

    const answer = await call('POST', `${PK}/verify-registration`, {
      response: {},
      grant: await grant(),
    });
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(failureOf(answer).message).toBe(twoFactorMsg.passkeyNotSaved);
    expect(await listed()).toEqual([]);
  });

  test('an account at the passkey limit is refused before the grant is spent', async () => {
    await signIn(ADMIN);
    await register(await grant(), 'الأول');
    const [first] = store.twoFactor.find(adminId())?.passkeys ?? [];
    if (!first) throw new Error('the registration stored no passkey');
    const atLimit = Array.from({ length: MAX_PASSKEYS_PER_USER }, (_, n) => ({
      ...first,
      id: `passkey-${n}`,
      credentialId: `credential-${n}`,
    }));
    store.twoFactor.update(adminId(), { passkeys: atLimit });

    const token = await grant();
    const refused = await register(token);
    expect(refused.status).toBe(HTTP_STATUS.CONFLICT);
    expect(failureOf(refused).message).toBe(twoFactorMsg.passkeyLimitReached);

    store.twoFactor.update(adminId(), { passkeys: atLimit.slice(1) });
    expect((await register(token)).status).toBe(HTTP_STATUS.OK);
  });

  test('the options exclude what is registered, so the same authenticator is refused', async () => {
    await signIn('user18@gmail.com');

    const answer = await call('GET', `${PK}/generate-register-options`);

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(answer.json).toMatchObject({
      challenge: expect.any(String),
      excludeCredentials: [{ id: 'seeded-credential-1', type: 'public-key' }],
      authenticatorSelection: { userVerification: 'required' },
    });
  });

  test('deleting needs a fresh grant each time, and another user’s passkey is the unavailable 404', async () => {
    await signIn('user18@gmail.com');
    await register(await grant(), 'ثانٍ');
    const [mine, second] = await listed();
    if (!mine || !second) throw new Error('no passkeys');

    const stranger = await call('POST', `${PK}/delete-passkey`, {
      id: '01910000-0000-7000-8000-000000000001',
      grant: await grant(),
    });
    expect(stranger.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(failureOf(stranger).message).toBe(twoFactorMsg.methodUnavailable);

    const token = await grant();
    const deleted = await call('POST', `${PK}/delete-passkey`, {
      id: second.id,
      grant: token,
    });
    expect(deleted.status).toBe(HTTP_STATUS.OK);
    expect(dataOf(deleted)).toEqual({ deleted: true });
    expect(await listed()).toEqual([mine]);

    const spent = await call('POST', `${PK}/delete-passkey`, {
      id: mine.id,
      grant: token,
    });
    expect(spent.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });

  test('a malformed id is the 422, before the grant is looked at', async () => {
    await signIn(ADMIN);

    const answer = await call('POST', `${PK}/delete-passkey`, {
      id: 'x',
      grant: 'nope',
    });

    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(failureOf(answer).message).toBe(MSG_INVALID_INPUT);
  });

  test('the last passkey of the only usable method cannot be deleted', async () => {
    await signIn(ADMIN);
    await register(await grant());
    const [only] = await listed();
    if (!only) throw new Error('no passkey');

    const answer = await call('POST', `${PK}/delete-passkey`, {
      id: only.id,
      grant: await grant(),
    });

    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(failureOf(answer).message).toBe(twoFactorMsg.lastMethod);
    expect(await listed()).toHaveLength(1);
  });

  test('deleting the last passkey while another method remains drops the method and the trusted devices', async () => {
    await signIn('user18@gmail.com');
    const user = seededUser('user18@gmail.com');
    store.twoFactor.update(user.id, {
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
    const [only] = await listed();
    if (!only) throw new Error('no passkey');

    const answer = await call('POST', `${PK}/delete-passkey`, {
      id: only.id,
      grant: await grant(),
    });

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(await optionsOf()).toEqual(['otp:phone']);
    expect(store.twoFactor.find(user.id)?.trustedDevices).toEqual([]);
  });
});

describe('seeded state', () => {
  test('the seeded authenticator and codes are what the account would hold', () => {
    const user = seededUser('user7@gmail.com');
    const row = store.twoFactor.find(user.id);

    expect(row?.totp?.secret).toBe(SEEDED_TOTP_SECRET);
    expect(row?.backupCodes?.codes).toEqual(SEEDED_BACKUP_CODES);
    expect(
      offeredMethods(enrolmentState(row ?? store.twoFactor.all()[0], user)).map(
        ({ id }) => id
      )
    ).toEqual(['totp', 'backup_code']);
  });
});
