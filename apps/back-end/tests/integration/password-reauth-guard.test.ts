/**
 * The password check behind every authenticated re-authentication: what a
 * locked account is told, how the admin window's proof is labelled, what an
 * unevaluatable stored hash answers, and the contact change that would strand
 * the only second factor.
 */
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import type { SeededUser, SignedInSession } from '../helpers/session';

import { eq } from 'drizzle-orm';

import { app } from '@/app';
import { db } from '@/db';
import {
  accounts,
  auditLogs,
  twoFactorCredentials,
  twoFactorMethods,
  users,
  verificationSessions,
} from '@/db/schema';

import { CUSTOM_AUTH_CODE } from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_INVALID_CREDENTIALS,
  twoFactorMsg,
} from '@app/shared/messages/auth';
import { userMsg } from '@app/shared/messages/users';
import { PHONE_OTP_AVAILABLE } from '@app/shared/validation/otp';

import {
  LOCK_DURATION_SECONDS,
  MAX_FAILED_ATTEMPTS,
} from '@/lib/auth/login-guard';
import { REAUTH_ATTEMPT_LIMIT } from '@/lib/auth/reauth/session';
import { PUBLIC_ORIGIN } from '@/lib/env';

import { resetTables } from '../helpers/database';
import { expectAuthError, expectError } from '../helpers/expect-body';
import { sentMail, settleDelivery } from '../helpers/mailbox';
import { payProductionPasswordCost } from '../helpers/password-cost';
import {
  authedRequest,
  baseHeaders,
  seedUser,
  signIn,
  uniquePhone,
} from '../helpers/session';
import { resetSqliteStores } from '../helpers/sqlite';

payProductionPasswordCost();

beforeAll(async () => {
  await resetTables();
});

beforeEach(() => {
  resetSqliteStores();
});

/** `origin` because the Better Auth paths validate it on any cookie-bearing request. */
function post(
  session: SignedInSession,
  path: string,
  body: unknown
): Promise<Response> {
  return app.handle(
    authedRequest(session, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: PUBLIC_ORIGIN },
      body: JSON.stringify(body),
    })
  );
}

function signInRaw(email: string, password: string): Promise<Response> {
  return app.handle(
    new Request('http://localhost/api/auth/sign-in/email', {
      method: 'POST',
      headers: baseHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ email, password }),
    })
  );
}

async function lockAccount(userId: string): Promise<void> {
  await db
    .update(users)
    .set({
      failedLoginAttempts: MAX_FAILED_ATTEMPTS,
      lockedUntil: new Date(Date.now() + LOCK_DURATION_SECONDS * 1000),
    })
    .where(eq(users.id, userId));
}

async function lockState(userId: string) {
  const [row] = await db
    .select({
      failedLoginAttempts: users.failedLoginAttempts,
      lockedUntil: users.lockedUntil,
    })
    .from(users)
    .where(eq(users.id, userId));
  return row;
}

async function storedHash(userId: string): Promise<string | null> {
  const [row] = await db
    .select({ password: accounts.password })
    .from(accounts)
    .where(eq(accounts.userId, userId));
  return row?.password ?? null;
}

async function proofPurposes(userId: string): Promise<unknown[]> {
  const rows = await db
    .select({ newData: auditLogs.newData })
    .from(auditLogs)
    .where(eq(auditLogs.userId, userId))
    .orderBy(auditLogs.createdAt, auditLogs.id);
  return rows
    .map((row) => (row.newData as { purpose?: unknown } | null)?.purpose)
    .filter((purpose) => purpose !== undefined);
}

function uniqueEmail(prefix: string): string {
  return `${prefix}.${crypto.randomUUID().slice(0, 8)}@gmail.com`;
}

interface ReauthSurface {
  path: string;
  body: (user: SeededUser) => Record<string, unknown>;
  /** A binding's problem, or the prefix's auth problem, which also has `message`. */
  binding: boolean;
}

describe('a locked account, re-authenticating with its correct password', () => {
  const surfaces: ReauthSurface[] = [
    {
      path: '/api/dash/auth/reauth',
      body: (user: SeededUser) => ({ password: user.password }),
      binding: true,
    },
    {
      path: '/api/dash/users/me/change-password',
      body: (user: SeededUser) => ({
        currentPassword: user.password,
        newPassword: 'Harness!Rotated1',
      }),
      binding: true,
    },
    {
      path: '/api/dash/users/me/change-email',
      body: (user: SeededUser) => ({
        currentPassword: user.password,
        newEmail: uniqueEmail('locked'),
      }),
      binding: true,
    },
    // `requireReauthPassword`, the app-owned 2FA endpoints.
    {
      path: '/api/auth/two-factor/totp/start',
      body: (user: SeededUser) => ({ password: user.password }),
      binding: false,
    },
    // `path-policy.ts`, the Better Auth paths that reach `password.verify`.
    {
      path: '/api/auth/two-factor/get-totp-uri',
      body: (user: SeededUser) => ({ password: user.password }),
      binding: false,
    },
  ];

  test.each(surfaces)(
    '$path is told the account is locked, not that the password is wrong',
    async ({ path, body, binding }) => {
      const user = await seedUser();
      const session = await signIn(user);
      await lockAccount(user.userId);
      const before = await lockState(user.userId);
      const hashBefore = await storedHash(user.userId);

      const response = await post(session, path, body(user));

      expect(response.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
      const retryAfter = Number(response.headers.get('retry-after'));
      expect(retryAfter).toBeGreaterThan(0);
      // +1: `lockedUntil` is rounded to hundredths, and the wait is rounded up.
      expect(retryAfter).toBeLessThanOrEqual(LOCK_DURATION_SECONDS + 1);
      const expectLocked = binding ? expectError : expectAuthError;
      const problem = await expectLocked(
        response,
        HTTP_STATUS.TOO_MANY_REQUESTS,
        userMsg.accountTemporarilyLocked
      );
      expect(problem.code).toBe(binding ? undefined : CUSTOM_AUTH_CODE);

      // A lock is not a failed attempt, and nothing was written.
      expect(await lockState(user.userId)).toEqual(before);
      expect(await storedHash(user.userId)).toBe(hashBefore);
      await settleDelivery();
      expect(sentMail()).toEqual([]);
    }
  );

  test('the anonymous sign-in still cannot tell a lock from an unknown account', async () => {
    const user = await seedUser();
    await lockAccount(user.userId);

    const locked = await signInRaw(user.email, user.password);
    const unknown = await signInRaw(uniqueEmail('nobody'), user.password);

    expect(locked.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(unknown.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    const lockedBody = await locked.json();
    expect(lockedBody).toEqual(await unknown.json());
    expect(lockedBody).toMatchObject({ message: MSG_INVALID_CREDENTIALS });
    expect(locked.headers.get('retry-after')).toBeNull();
  });
});

test('the binding and the 2FA paths spend one per-user re-authentication budget', async () => {
  const user = await seedUser();
  const session = await signIn(user);

  // Malformed bodies: the gate charges each before the body is read, and none
  // buys an Argon2 run or a failed attempt.
  for (let spent = 1; spent < REAUTH_ATTEMPT_LIMIT.limit; spent++) {
    const malformed = await post(session, '/api/dash/auth/reauth', {});
    expect(malformed.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  }

  // The last unit, spent by a 2FA path.
  const started = await post(session, '/api/auth/two-factor/totp/start', {
    password: user.password,
  });
  expect(started.status).toBe(HTTP_STATUS.OK);
  const proofs = await proofPurposes(user.userId);
  expect(proofs).toEqual(['sign_in', 'reauth_two_factor']);
  const secretOf = async () => {
    const [credential] = await db
      .select({ secret: twoFactorCredentials.secret })
      .from(twoFactorCredentials)
      .where(eq(twoFactorCredentials.userId, user.userId));
    return credential?.secret;
  };
  const secret = await secretOf();
  expect(secret).toBeString();

  for (const path of [
    '/api/auth/two-factor/totp/start',
    '/api/auth/two-factor/get-totp-uri',
    '/api/dash/auth/reauth',
  ]) {
    const refused = await post(session, path, { password: user.password });
    expect([path, refused.status]).toEqual([
      path,
      HTTP_STATUS.TOO_MANY_REQUESTS,
    ]);
  }

  // Refused before the password was checked, and nothing was rewritten.
  expect(await proofPurposes(user.userId)).toEqual(proofs);
  expect(await secretOf()).toBe(secret);
  expect(await lockState(user.userId)).toEqual({
    failedLoginAttempts: 0,
    lockedUntil: null,
  });
});

test('the admin re-auth window is audited as its own purpose', async () => {
  const user = await seedUser();
  const session = await signIn(user);

  const response = await post(session, '/api/dash/auth/reauth', {
    password: user.password,
  });

  expect(response.status).toBe(HTTP_STATUS.OK);
  expect(await proofPurposes(user.userId)).toEqual(['sign_in', 'reauth_admin']);
});

describe('a stored hash whose PHC string argon2 cannot parse', () => {
  test.each([
    [
      'a garbage body',
      (pepperId: string) => `p1:${pepperId}:$argon2id$${'g'.repeat(60)}`,
    ],
    [
      'a non-numeric memory cost',
      (pepperId: string, phc: string) =>
        `p1:${pepperId}:${phc.replace(/m=\d+/, 'm=abc')}`,
    ],
  ] as const)(
    '%s answers the wrong-password 401 and charges an attempt',
    async (_label, corrupt) => {
      const user = await seedUser();
      const stored = await storedHash(user.userId);
      const [, pepperId = '', ...phcParts] = stored?.split(':') ?? [];
      await db
        .update(accounts)
        .set({ password: corrupt(pepperId, phcParts.join(':')) })
        .where(eq(accounts.userId, user.userId));

      const corrupted = await signInRaw(user.email, user.password);
      const unknown = await signInRaw(uniqueEmail('nobody'), user.password);

      expect(corrupted.status).toBe(HTTP_STATUS.UNAUTHORIZED);
      expect(await corrupted.json()).toEqual(await unknown.json());
      // The throw used to roll the increment back, so lockout never engaged.
      const after = await lockState(user.userId);
      expect(after?.failedLoginAttempts).toBe(1);
    }
  );
});

test('a change-email that would strand the only second factor is refused before any code is sent', async () => {
  const user = await seedUser();
  // Before the factor exists, or sign-in would stop at the challenge.
  const session = await signIn(user);
  await db.insert(twoFactorMethods).values({
    userId: user.userId,
    method: 'otp',
    channel: 'email',
    isDefault: true,
  });
  await db
    .update(users)
    .set({ twoFactorEnabled: true })
    .where(eq(users.id, user.userId));

  const response = await post(session, '/api/dash/users/me/change-email', {
    currentPassword: user.password,
    newEmail: uniqueEmail('stranding'),
  });

  await expectError(
    response,
    HTTP_STATUS.CONFLICT,
    twoFactorMsg.contactChangeStrands
  );
  await settleDelivery();
  expect(sentMail()).toEqual([]);
  expect(
    await db
      .select({ id: verificationSessions.id })
      .from(verificationSessions)
      .where(eq(verificationSessions.userId, user.userId))
  ).toEqual([]);
  const [row] = await db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, user.userId));
  expect(row?.email).toBe(user.email);
});

// The integration tier's phone-contact row runs it.
test.if(PHONE_OTP_AVAILABLE)(
  'a change-phone that would strand the only second factor is refused before any code is sent',
  async () => {
    const user = await seedUser({
      phoneNumber: uniquePhone(),
      phoneNumberVerified: true,
    });
    // Before the factor exists, or sign-in would stop at the challenge.
    const session = await signIn(user);
    await db.insert(twoFactorMethods).values({
      userId: user.userId,
      method: 'otp',
      channel: 'sms',
      isDefault: true,
    });
    await db
      .update(users)
      .set({ twoFactorEnabled: true })
      .where(eq(users.id, user.userId));

    const response = await post(session, '/api/dash/users/me/change-phone', {
      currentPassword: user.password,
      newPhoneNumber: uniquePhone(),
      channel: 'sms',
    });

    await expectError(
      response,
      HTTP_STATUS.CONFLICT,
      twoFactorMsg.contactChangeStrands
    );
    expect(
      await db
        .select({ id: verificationSessions.id })
        .from(verificationSessions)
        .where(eq(verificationSessions.userId, user.userId))
    ).toEqual([]);
  }
);
