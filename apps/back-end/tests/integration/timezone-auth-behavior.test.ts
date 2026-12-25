/** Behavior gates for every security decision that consumes timestamptz strings. */
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { SeededUser, SignedInSession } from '../helpers/session';

import { eq, sql } from 'drizzle-orm';

import { app } from '@/app';
import { db } from '@/db';
import {
  sessions,
  users,
  verificationCodes,
  verificationSessions,
} from '@/db/schema';

import { CustomError } from '@app/shared/error-class';
import { OTP_PROOF_THROTTLE_CODE } from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import { otpMsg } from '@app/shared/messages/otp';

import { MAX_FAILED_ATTEMPTS } from '@/lib/auth/login-guard';
import { generateUuidV7 } from '@/lib/id';
import { hashOtpCode } from '@/lib/otp/hash';
import {
  OTP_MAX_ATTEMPTS,
  OTP_MAX_DAILY_VERIFY_ATTEMPTS,
  OTP_MAX_VERIFY_ATTEMPTS,
} from '@/lib/otp/limits';
import { processOtpSend } from '@/lib/otp/send';
import { otpGuessWasEvaluated, processOtpVerify } from '@/lib/otp/verify';
import { parseCursor } from '@/lib/users/session-page';

import { resetTables } from '../helpers/database';
import { resetMailbox, sentMail, settleDelivery } from '../helpers/mailbox';
import {
  authedRequest,
  baseHeaders,
  seedUser,
  signedInUser,
  uniqueEmail,
} from '../helpers/session';

const FIVE_MINUTES = 5 * 60 * 1000;
const RIGHT_CODE = '123456';
const WRONG_CODE = '000000';

interface Fixture {
  locked: SeededUser;
  otp: SeededUser;
  cursor: SignedInSession;
}

const state: { fixture: Fixture | null } = { fixture: null };

function fx(): Fixture {
  if (!state.fixture) throw new Error('fixture not seeded');
  return state.fixture;
}

async function rejected(operation: Promise<unknown>): Promise<CustomError> {
  try {
    await operation;
  } catch (error) {
    if (error instanceof CustomError) return error;
    throw error;
  }
  throw new Error('expected operation to reject');
}

function retryAfter(error: CustomError): number {
  return Number(error.responseHeaders?.['Retry-After']);
}

async function otpState(id: string) {
  const [row] = await db
    .select({
      attemptNumber: verificationSessions.attemptNumber,
      verifyAttemptNumber: verificationSessions.verifyAttemptNumber,
      verifyAttemptDaily: verificationSessions.verifyAttemptDaily,
      isBlocked: verificationSessions.isBlocked,
      blockedUntil: verificationSessions.blockedUntil,
      nextAllowedAt: verificationSessions.nextAllowedAt,
    })
    .from(verificationSessions)
    .where(eq(verificationSessions.id, id));
  return row ?? null;
}

beforeAll(async () => {
  await resetTables();
  state.fixture = {
    locked: await seedUser(),
    otp: await seedUser(),
    cursor: await signedInUser(),
  };
});

test('CI still DECLARES a non-UTC timezone for the database tiers', () => {
  // Asserted from the workflow FILE, unconditionally, because the runtime check
  // below cannot protect its own precondition: `REQUIRE_NON_UTC_TZ` is set in
  // exactly one place — the same `back-end.yml` block that sets `TZ` — so removing the
  // timezone configuration removed the guard with it and this file passed green
  // while asserting nothing. Deleting either line now fails here.
  //
  // Not asserted from `process.env` unconditionally: a developer whose own
  // machine sits at UTC would fail a suite they have not broken, and a gate that
  // fails for that reason is a gate that gets deleted.
  // The workflows live at the repository root, two levels above this workspace.
  const workflowPath = path.join(
    import.meta.dir,
    '..',
    '..',
    '..',
    '..',
    '.github',
    'workflows',
    'back-end.yml'
  );
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed path derived from this module's own location, never from input
  const workflow = readFileSync(workflowPath, 'utf8');
  const declared = /^\s*TZ:\s*(\S+)\s*$/m.exec(workflow)?.[1];

  expect(declared).toBeString();
  expect(declared).not.toBe('UTC');
  expect(workflow).toInclude("REQUIRE_NON_UTC_TZ: '1'");
});

test('CI executes these gates in the exact declared timezone', () => {
  if (process.env.REQUIRE_NON_UTC_TZ !== '1') return;

  expect(process.env.TZ).toBe('Asia/Riyadh');
  expect(new Date().getTimezoneOffset()).not.toBe(0);
});

describe('future timestamps remain future outside UTC', () => {
  test('an armed account lock refuses a correct password', async () => {
    const lockedUntil = new Date(Date.now() + FIVE_MINUTES);
    await db
      .update(users)
      .set({ failedLoginAttempts: MAX_FAILED_ATTEMPTS, lockedUntil })
      .where(eq(users.id, fx().locked.userId));

    const [before] = await db
      .select({
        failedLoginAttempts: users.failedLoginAttempts,
        lockedUntil: users.lockedUntil,
      })
      .from(users)
      .where(eq(users.id, fx().locked.userId));
    expect(before?.lockedUntil?.getTime() ?? 0).toBeGreaterThan(Date.now());

    const response = await app.handle(
      new Request('http://localhost/api/auth/sign-in/email', {
        method: 'POST',
        headers: baseHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          email: fx().locked.email,
          password: fx().locked.password,
        }),
      })
    );

    expect(response.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    const [after] = await db
      .select({
        failedLoginAttempts: users.failedLoginAttempts,
        lockedUntil: users.lockedUntil,
      })
      .from(users)
      .where(eq(users.id, fx().locked.userId));
    expect(after).toEqual(before);
    expect(
      await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.userId, fx().locked.userId))
    ).toEqual([]);
  });

  test('a SEND-capped row refuses send without delivery', async () => {
    const [session] = await db
      .insert(verificationSessions)
      .values({
        userId: fx().otp.userId,
        channel: 'email',
        identifier: fx().otp.email,
        purpose: 'verify_contact',
        attemptNumber: OTP_MAX_ATTEMPTS,
        isBlocked: true,
        blockedUntil: new Date(Date.now() + FIVE_MINUTES),
      })
      .returning({ id: verificationSessions.id });
    if (!session) throw new Error('blocked send fixture was not inserted');

    const error = await rejected(
      processOtpSend({
        userId: fx().otp.userId,
        identifier: fx().otp.email,
        channel: 'email',
        purpose: 'verify_contact',
      })
    );

    expect(error.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);

    const after = await otpState(session.id);
    expect(after?.isBlocked).toBe(true);
    expect(after?.blockedUntil?.getTime() ?? 0).toBeGreaterThan(Date.now());
    await settleDelivery();
    expect(sentMail()).toEqual([]);
  });

  test('a VERIFY-blocked row does NOT refuse a resend, and keeps the daily budget', async () => {
    const [session] = await db
      .insert(verificationSessions)
      .values({
        userId: fx().otp.userId,
        channel: 'sms',
        identifier: '+966500000111',
        purpose: 'passwordless_login',

        attemptNumber: 1,
        verifyAttemptNumber: OTP_MAX_VERIFY_ATTEMPTS,
        verifyAttemptDaily: 3,
        isBlocked: true,
        blockedUntil: new Date(Date.now() + FIVE_MINUTES),
      })
      .returning({ id: verificationSessions.id });
    if (!session) throw new Error('verify-blocked fixture was not inserted');

    await processOtpSend({
      userId: fx().otp.userId,
      identifier: '+966500000111',
      channel: 'sms',
      purpose: 'passwordless_login',
    });

    const after = await otpState(session.id);
    expect(after?.isBlocked).toBe(false);
    expect(after?.blockedUntil).toBeNull();

    expect(after?.verifyAttemptDaily).toBe(3);
  });

  test('a blocked verification row refuses a correct code without consuming it', async () => {
    const [session] = await db
      .insert(verificationSessions)
      .values({
        userId: fx().otp.userId,
        channel: 'email',
        identifier: fx().otp.email,
        purpose: 'forgot_password',
        attemptNumber: 1,
        isBlocked: true,
        blockedUntil: new Date(Date.now() + FIVE_MINUTES),
      })
      .returning({ id: verificationSessions.id });
    if (!session) throw new Error('blocked verify fixture was not inserted');
    await db.insert(verificationCodes).values({
      sessionId: session.id,
      code: hashOtpCode(RIGHT_CODE),
      expiresAt: new Date(Date.now() + FIVE_MINUTES * 2),
    });
    const before = await otpState(session.id);

    const error = await rejected(
      processOtpVerify({
        userId: fx().otp.userId,
        channel: 'email',
        purpose: 'forgot_password',
        identifier: fx().otp.email,
        code: RIGHT_CODE,
      })
    );

    expect(error.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    // A per-cycle block: a new code does lift it.
    expect(error.message).toBe(otpMsg.verifyBlocked);
    expect(await otpState(session.id)).toEqual(before);
    expect(
      await db
        .select({ id: verificationCodes.id })
        .from(verificationCodes)
        .where(eq(verificationCodes.sessionId, session.id))
    ).toHaveLength(1);
  });

  test('a live resend cooldown refuses send without delivery or mutation', async () => {
    const [session] = await db
      .insert(verificationSessions)
      .values({
        userId: fx().otp.userId,
        channel: 'email',
        identifier: fx().otp.email,
        purpose: 'passwordless_login',
        attemptNumber: 1,
        nextAllowedAt: new Date(Date.now() + FIVE_MINUTES),
      })
      .returning({ id: verificationSessions.id });
    if (!session) throw new Error('cooldown fixture was not inserted');
    const before = await otpState(session.id);

    const error = await rejected(
      processOtpSend({
        userId: fx().otp.userId,
        identifier: fx().otp.email,
        channel: 'email',
        purpose: 'passwordless_login',
      })
    );

    expect(error.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    expect(retryAfter(error)).toBeGreaterThan(FIVE_MINUTES / 1000 - 5);
    // +1: `nextAllowedAt` is rounded to hundredths, and the wait is rounded up.
    expect(retryAfter(error)).toBeLessThanOrEqual(FIVE_MINUTES / 1000 + 1);
    expect(await otpState(session.id)).toEqual(before);
    await settleDelivery();
    expect(sentMail()).toEqual([]);
  });

  test('a session-list cursor preserves the stored instant and advances', async () => {
    const actor = fx().cursor;
    const [current] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, actor.user.userId));
    if (!current) throw new Error('signed-in fixture has no session');

    const currentCreatedAt = new Date(Date.now() - 60_000);
    await db
      .update(sessions)
      .set({ createdAt: currentCreatedAt })
      .where(eq(sessions.id, current.id));
    const olderId = generateUuidV7();
    await db.insert(sessions).values({
      id: olderId,
      userId: actor.user.userId,
      token: `timezone-cursor-${olderId}`,
      createdAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const first = await app.handle(
      authedRequest(
        actor,
        `/api/dash/users/${actor.user.userId}/sessions?limit=1`
      )
    );
    const firstBody = (await first.json()) as {
      data?: { sessions?: { id: string }[]; nextCursor?: string | null };
    };
    const cursor = firstBody.data?.nextCursor ?? null;
    expect(first.status).toBe(HTTP_STATUS.OK);
    expect(firstBody.data?.sessions?.map((row) => row.id)).toEqual([
      current.id,
    ]);
    expect(cursor).not.toBeNull();

    const parsed = parseCursor(cursor);
    const stored = await db.execute<{ epoch_ms: string }>(sql`
      select extract(epoch from created_at) * 1000 as epoch_ms
      from sessions
      where id = ${current.id}
    `);
    expect(parsed?.id).toBe(current.id);
    expect(parsed?.createdAt.getTime()).toBe(Number(stored[0]?.epoch_ms));

    const second = await app.handle(
      authedRequest(
        actor,
        `/api/dash/users/${actor.user.userId}/sessions?limit=1&cursor=${encodeURIComponent(cursor ?? '')}`
      )
    );
    const secondBody = (await second.json()) as {
      data?: { sessions?: { id: string }[]; nextCursor?: string | null };
    };
    expect(second.status).toBe(HTTP_STATUS.OK);
    expect(secondBody.data?.sessions?.map((row) => row.id)).toEqual([olderId]);
    expect(secondBody.data?.nextCursor).toBeNull();
  });
});

/**
 * The daily verify cap holds whatever code is sent, until its window, anchored
 * by the database clock, ages out.
 */
describe('the daily verify cap', () => {
  const HOUR_S = 60 * 60;
  /** A window anchored an hour ago has 23 hours left. */
  const REMAINING_S = 23 * HOUR_S;

  function expectDailyCapRefusal(error: CustomError): void {
    expect(error.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    expect(error.code).toBe(OTP_PROOF_THROTTLE_CODE);
    // Must not tell the user to request a new code.
    expect(error.message).toBe(otpMsg.dailyVerifyCapReached);
    expect(retryAfter(error)).toBeGreaterThan(REMAINING_S - 120);
    // +1: the anchor is rounded to hundredths, and the wait is rounded up.
    expect(retryAfter(error)).toBeLessThanOrEqual(REMAINING_S + 1);
  }

  test('refuses a send without a code, a delivery or a mutation', async () => {
    resetMailbox();
    // What a verify that spent the cap leaves: the row blocked for six hours.
    const [session] = await db
      .insert(verificationSessions)
      .values({
        userId: fx().otp.userId,
        channel: 'email',
        identifier: fx().otp.email,
        purpose: 'two_factor',
        attemptNumber: 1,
        verifyAttemptDaily: OTP_MAX_DAILY_VERIFY_ATTEMPTS,
        verifyAttemptWindowStart: sql`now() - interval '1 hour'`,
        isBlocked: true,
        blockedUntil: new Date(Date.now() + 6 * HOUR_S * 1000),
      })
      .returning({ id: verificationSessions.id });
    if (!session) throw new Error('daily-capped fixture was not inserted');
    const before = await otpState(session.id);

    expectDailyCapRefusal(
      await rejected(
        processOtpSend({
          userId: fx().otp.userId,
          identifier: fx().otp.email,
          channel: 'email',
          purpose: 'two_factor',
        })
      )
    );

    expect(await otpState(session.id)).toEqual(before);
    expect(
      await db
        .select({ id: verificationCodes.id })
        .from(verificationCodes)
        .where(eq(verificationCodes.sessionId, session.id))
    ).toEqual([]);
    await settleDelivery();
    expect(sentMail()).toEqual([]);
  });

  const verifyCases = [
    {
      name: 'refuses a correct code under a spent cap',
      dailyBefore: OTP_MAX_DAILY_VERIFY_ATTEMPTS,
      blockedForMs: null,
      codeLiveForMs: FIVE_MINUTES,
      code: RIGHT_CODE,
      evaluated: false,
    },
    {
      name: 'refuses a correct code under a live block on a spent cap',
      dailyBefore: OTP_MAX_DAILY_VERIFY_ATTEMPTS,
      blockedForMs: 6 * HOUR_S * 1000,
      codeLiveForMs: FIVE_MINUTES,
      code: RIGHT_CODE,
      evaluated: false,
    },
    {
      name: 'answers the wrong guess that spends the cap',
      dailyBefore: OTP_MAX_DAILY_VERIFY_ATTEMPTS - 1,
      blockedForMs: null,
      codeLiveForMs: FIVE_MINUTES,
      code: WRONG_CODE,
      evaluated: true,
    },
    {
      name: 'answers an expired code under a spent cap, stamping no block',
      dailyBefore: OTP_MAX_DAILY_VERIFY_ATTEMPTS,
      blockedForMs: -60_000,
      codeLiveForMs: -60_000,
      code: RIGHT_CODE,
      evaluated: false,
    },
    {
      name: 'answers a code under a retired key under a spent cap',
      dailyBefore: OTP_MAX_DAILY_VERIFY_ATTEMPTS,
      blockedForMs: null,
      codeLiveForMs: FIVE_MINUTES,
      code: RIGHT_CODE,
      evaluated: false,
      retiredKey: true,
    },
  ] as const;

  test.each(verifyCases)('$name', async (scenario) => {
    const retiredKey = 'retiredKey' in scenario && scenario.retiredKey;
    const user = await seedUser();
    const [session] = await db
      .insert(verificationSessions)
      .values({
        userId: user.userId,
        channel: 'email',
        identifier: user.email,
        purpose: 'change_password',
        attemptNumber: 1,
        verifyAttemptDaily: scenario.dailyBefore,
        verifyAttemptWindowStart: sql`now() - interval '1 hour'`,
        ...(scenario.blockedForMs !== null && {
          isBlocked: true,
          blockedUntil: new Date(Date.now() + scenario.blockedForMs),
        }),
      })
      .returning({ id: verificationSessions.id });
    if (!session) throw new Error('daily-capped fixture was not inserted');
    await db.insert(verificationCodes).values({
      sessionId: session.id,
      // A well-formed envelope naming a key the keyring no longer holds.
      code: retiredKey
        ? `o1:removedgen:${'A'.repeat(43)}`
        : hashOtpCode(RIGHT_CODE),
      expiresAt: new Date(Date.now() + scenario.codeLiveForMs),
    });
    const before = await otpState(session.id);
    const verified = { called: false };

    const error = await rejected(
      processOtpVerify({
        userId: user.userId,
        channel: 'email',
        purpose: 'change_password',
        identifier: user.email,
        code: scenario.code,
        onVerified: async () => {
          verified.called = true;
        },
      })
    );

    expectDailyCapRefusal(error);
    expect(otpGuessWasEvaluated(error)).toBe(scenario.evaluated);
    expect(verified.called).toBe(false);
    const after = await otpState(session.id);
    expect(after?.verifyAttemptDaily).toBe(OTP_MAX_DAILY_VERIFY_ATTEMPTS);
    if (scenario.codeLiveForMs < 0) expect(after?.isBlocked).toBe(false);
    // Nothing read a code, so nothing may change.
    if (retiredKey) expect(after).toEqual(before);
    expect(
      await db
        .select({ id: verificationCodes.id })
        .from(verificationCodes)
        .where(eq(verificationCodes.sessionId, session.id))
    ).toHaveLength(1);
  });

  test('lets a send through once its window has aged out', async () => {
    resetMailbox();
    const oldEmail = uniqueEmail();
    const newEmail = uniqueEmail();
    const [session] = await db
      .insert(verificationSessions)
      .values({
        userId: fx().otp.userId,
        channel: 'email',
        identifier: oldEmail,
        targetIdentifier: oldEmail,
        purpose: 'change_email',
        attemptNumber: 1,
        verifyAttemptDaily: OTP_MAX_DAILY_VERIFY_ATTEMPTS,
        verifyAttemptWindowStart: sql`now() - interval '25 hours'`,
      })
      .returning({ id: verificationSessions.id });
    if (!session) throw new Error('aged fixture was not inserted');

    await processOtpSend({
      userId: fx().otp.userId,
      identifier: newEmail,
      channel: 'email',
      purpose: 'change_email',
    });

    const [row] = await db
      .select({ targetIdentifier: verificationSessions.targetIdentifier })
      .from(verificationSessions)
      .where(eq(verificationSessions.id, session.id));
    // A contact change proves, and later commits, the contact it went to.
    expect(row?.targetIdentifier).toBe(newEmail);
    await settleDelivery();
    expect(sentMail().map((mail) => mail.to)).toEqual([newEmail]);
  });
});
