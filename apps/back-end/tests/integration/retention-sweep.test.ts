/**
 * `lib/maintenance/database.ts` — the retention sweep, run by `lib/maintenance/schedule.ts`.
 *
 * `runDatabaseSweep` can delete qualifying rows anywhere in the database, not
 * only the rows the fixture seeded. The per-worker disposable database is what makes it
 * safe, and it is also what makes the strongest assertion here possible — the
 * EXACT per-table removal counts, which no prefix-scoped cleanup could check.
 *
 * **Every assertion is paired: one row that must go, one adjacent row that must
 * stay.** A sweep is only correct if it is also narrow, and a `WHERE` clause that
 * deletes too much passes any test that only checks the target vanished — a
 * data-loss incident that looks like a passing suite.
 *
 * Three conditions it sets itself rather than inheriting:
 *
 * - Cleanup. `resetTables()` empties the database, so no row needs a per-run
 *   name, and a failure between inserts leaves nothing behind.
 * - The object store. `failObjectStore('DeleteObjects')` decides whether the
 *   delete fails, whatever R2 credentials the machine holds, so both passes run:
 *   one where the row must survive a failed delete, and one where the delete
 *   SUCCEEDS, so the object goes first and the row second.
 * - The clock. Every cutoff in `lib/maintenance/database.ts` is computed in SQL
 *   (`now() - $1::interval`), so `setSystemTime` would move this process's clock
 *   and not PostgreSQL's. Ages are written into the rows instead, and the rows
 *   that must stay sit an hour or a day inside each window, so an interval
 *   written in the wrong unit fails here.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { StoreOp } from '../helpers/object-store';
import type { Tx } from '@/db';
import type { DatabaseSweepResult } from '@/lib/maintenance/database';

import { eq, sql } from 'drizzle-orm';

import { db } from '@/db';
import {
  auditLogs,
  files,
  folders,
  orphanedObjects,
  otpChallenges,
  sessions,
  trustedDevices,
  users,
  verificationCodes,
  verifications,
  verificationSessions,
} from '@/db/schema';

import {
  runDatabaseSweep,
  runVerificationSweep,
} from '@/lib/maintenance/database';
import { startSchedule } from '@/lib/maintenance/schedule';
import { SWEEP_BATCH_SIZE } from '@/lib/media/lifecycle';
import { ORPHAN_DRAIN_BATCH } from '@/lib/media/orphaned-objects';
import { TRANSITION_RETRY_BATCH } from '@/lib/media/visibility';
import { lockUser } from '@/lib/users/lock-order';

import { compareCodeUnits } from '@/utils/text';

import { holdUntilReleased, resetTables } from '../helpers/database';
import {
  failObjectStore,
  failObjectStoreKey,
  storeOps,
} from '../helpers/object-store';
import { seedUser } from '../helpers/session';
import {
  createReferrerTable,
  dropReferrerTable,
  PUBLIC_SOURCE,
  withoutSources,
  withSource,
} from '../helpers/usage-registry';

/** `SESSION_GRACE` is 30 days past `expires_at`. */
const TOKEN = {
  pastGrace: 'sweep-expired-31-days',
  insideGrace: 'sweep-expired-1-day',
  edgeOfGrace: 'sweep-expired-29-days',
  unexpired: 'sweep-still-valid',
} as const;

/**
 * `PENDING_FILE_TTL` is 24 hours past `created_at`, and only for `pending`
 * rows. A `deleting` row is finished at any age: it is a delete that lost its
 * request between phases, not a retention decision.
 */
const KEY = {
  pastTtl: 'm/2026/09/sweep-past-ttl.webp',
  edgeOfTtl: 'm/2026/09/sweep-edge-of-ttl.webp',
  fresh: 'm/2026/09/sweep-fresh.webp',
  permanent: 'm/2026/09/sweep-permanent.webp',
  orphanDeleting: 'm/2026/09/sweep-orphan-deleting.webp',
  /** A SECOND expired pending file, for the partial-failure pass only. */
  siblingPastTtl: 'm/2026/09/sweep-past-ttl-sibling.webp',
} as const;

/** Both new sweeps cut on `expires_at` against `now()`, with no grace window. */
const IDENTIFIER = {
  expiredChallenge: '2fa-sweep-expired-challenge',
  liveChallenge: '2fa-sweep-live-challenge',
  expiredDevice: 'trust-device-sweep-expired',
  liveDevice: 'trust-device-sweep-live',
} as const;

interface Pass {
  swept: DatabaseSweepResult;
  /**
   * Only the operations this pass performed, not `storeOps()` itself: the
   * recorder is process-wide and the preload's `beforeEach` clears it, so a live
   * reference reads empty by the time the first assertion runs and a whole
   * snapshot would inherit whatever the previous FILE in this worker recorded.
   */
  ops: readonly StoreOp[];
}

/** The 15-minute `verifications` job, run over the healthy pass's rows. */
const verificationPass: {
  swept: Awaited<ReturnType<typeof runVerificationSweep>> | null;
} = { swept: null };

const passes: {
  healthy: Pass | null;
  r2Down: Pass | null;
  partial: Pass | null;
} = {
  healthy: null,
  r2Down: null,
  partial: null,
};

/** The owner of every row the healthy pass seeds. */
const seeded = { userId: '' };

/** Proof-row ids, which only the insert knows. */
const proofs = {
  consumed: '',
  pastTtl: '',
  freshWithExpiredCode: '',
  freshWithLiveCode: '',
  oldRowFreshCode: '',
  oldRowLiveChallenge: '',
};

function healthy(): Pass {
  if (!passes.healthy) throw new Error('fixture not swept');
  return passes.healthy;
}

function r2Down(): Pass {
  if (!passes.r2Down) throw new Error('fixture not swept');
  return passes.r2Down;
}

function partial(): Pass {
  if (!passes.partial) throw new Error('fixture not swept');
  return passes.partial;
}

async function survivingSessionTokens(): Promise<string[]> {
  const rows = await db.select({ token: sessions.token }).from(sessions);
  return rows.map((row) => row.token).toSorted(compareCodeUnits);
}

async function survivingFileKeys(): Promise<string[]> {
  const rows = await db.select({ r2Key: files.r2Key }).from(files);
  return rows.map((row) => row.r2Key).toSorted(compareCodeUnits);
}

async function proofExists(id: string): Promise<boolean> {
  const rows = await db
    .select({ id: verificationSessions.id })
    .from(verificationSessions)
    .where(eq(verificationSessions.id, id));
  return rows.length === 1;
}

/**
 * The identifiers still present in one of the two tables keyed by one.
 *
 * Both columns are named differently by design — `verifications.identifier` is
 * Better Auth's, `trusted_devices.trust_identifier` is ours — so the table
 * supplies its own column rather than the caller naming it twice.
 */
async function survivingIdentifiers(
  table: typeof verifications | typeof trustedDevices
): Promise<string[]> {
  const column =
    table === verifications
      ? verifications.identifier
      : trustedDevices.trustIdentifier;
  const rows = await db.select({ identifier: column }).from(table);
  return rows.map((row) => row.identifier).toSorted(compareCodeUnits);
}

async function challengeCount(sessionId: string): Promise<number> {
  const rows = await db
    .select({ id: otpChallenges.id })
    .from(otpChallenges)
    .where(eq(otpChallenges.sessionId, sessionId));
  return rows.length;
}

async function codeCount(sessionId: string): Promise<number> {
  const rows = await db
    .select({ id: verificationCodes.id })
    .from(verificationCodes)
    .where(eq(verificationCodes.sessionId, sessionId));
  return rows.length;
}

/**
 * Every key the pass asked the object store to remove, single or batched, once
 * each — a delete addresses its key in every enabled bucket, so the raw ops
 * carry it once per bucket and `deletedBuckets` is what asserts that half.
 */
function deletedObjectKeys(ops: readonly StoreOp[]): string[] {
  return [
    ...new Set(
      ops.flatMap((op) =>
        op.kind === 'DeleteObjects'
          ? (op.keys ?? [])
          : op.kind === 'DeleteObject'
            ? (op.key ?? '(no key)')
            : []
      )
    ),
  ].toSorted(compareCodeUnits);
}

/** The buckets a pass swept, sorted — one batched call each, not one per row. */
function deletedBuckets(ops: readonly StoreOp[]): string[] {
  return ops
    .flatMap((op) =>
      op.kind === 'DeleteObjects' && op.bucket !== undefined ? op.bucket : []
    )
    .toSorted(compareCodeUnits);
}

/** Both configured buckets, which is what every delete has to address. */
const BOTH_BUCKETS = [
  process.env.R2_PUBLIC_BUCKET ?? '',
  process.env.R2_PRIVATE_BUCKET ?? '',
].toSorted(compareCodeUnits);

/** One sweep, with the operations it performed isolated from every other pass. */
async function sweepAndRecord(): Promise<Pass> {
  const before = storeOps().length;
  const swept = await runDatabaseSweep();
  return { swept, ops: storeOps().slice(before) };
}

const IMAGE_ROW = {
  bucketType: 'public',
  kind: 'image',
  mimeType: 'image/webp',
} as const;

async function seedFiles(userId: string): Promise<void> {
  await db.insert(files).values([
    // GOES: pending, and two days past a 24-hour TTL.
    {
      ...IMAGE_ROW,
      r2Key: KEY.pastTtl,
      displayName: 'past-ttl.webp',
      status: 'pending',
      uploadedBy: userId,
      createdAt: sql`now() - interval '2 days'`,
    },
    // STAYS: an hour short of the TTL, which is the row a mistyped interval
    // deletes out from under an open form.
    {
      ...IMAGE_ROW,
      r2Key: KEY.edgeOfTtl,
      displayName: 'edge-of-ttl.webp',
      status: 'pending',
      uploadedBy: userId,
      createdAt: sql`now() - interval '23 hours'`,
    },
    // STAYS: the upload that is still in progress.
    {
      ...IMAGE_ROW,
      r2Key: KEY.fresh,
      displayName: 'fresh.webp',
      status: 'pending',
      uploadedBy: userId,
    },
    // STAYS however old: age stops applying once the row is active.
    {
      ...IMAGE_ROW,
      r2Key: KEY.permanent,
      displayName: 'permanent.webp',
      status: 'active',
      uploadedBy: userId,
      createdAt: sql`now() - interval '2 days'`,
    },
    // GOES at any age: a delete that committed phase A and lost its request.
    {
      ...IMAGE_ROW,
      r2Key: KEY.orphanDeleting,
      displayName: 'orphan-deleting.webp',
      status: 'deleting',
      uploadedBy: userId,
    },
  ]);
}

describe('a pass with a healthy object store', () => {
  beforeAll(async () => {
    await resetTables();
    const { userId } = await seedUser();
    seeded.userId = userId;

    await db.insert(sessions).values([
      // GOES: 31 days past expiry, against a 30-day grace window.
      {
        userId,
        token: TOKEN.pastGrace,
        expiresAt: sql`now() - interval '31 days'`,
      },
      // STAYS: expired, and still worth having for anyone debugging a logout.
      {
        userId,
        token: TOKEN.insideGrace,
        expiresAt: sql`now() - interval '1 day'`,
      },
      // STAYS: one day short of the window.
      {
        userId,
        token: TOKEN.edgeOfGrace,
        expiresAt: sql`now() - interval '29 days'`,
      },
      // STAYS: live, which is what a flipped comparison takes.
      {
        userId,
        token: TOKEN.unexpired,
        expiresAt: sql`now() + interval '7 days'`,
      },
    ]);

    // The unique index is (user_id, contact_kind, purpose), so each row needs its
    // own pair; `contact_kind` is generated from `channel`.
    const [consumed] = await db
      .insert(verificationSessions)
      .values({
        userId,
        channel: 'email',
        identifier: 'sweep.consumed@gmail.com',
        purpose: 'verify_contact',
        // In the past: the column rounds to 10 ms, so `now()` can land after the
        // sweep's own clock and the row would not yet count as spent.
        verifiedAt: sql`now() - interval '1 minute'`,
        consumedAt: sql`now() - interval '1 minute'`,
      })
      .returning({ id: verificationSessions.id });
    proofs.consumed = consumed?.id ?? '';

    // Every activity column backdated together, because that is what a
    // two-day-old row looks like: the sweep judges the row's LAST activity, not
    // its birth, so a row whose `verify_attempt_window_start` still defaults to
    // `now()` is not the row this case is about.
    const [pastTtl] = await db
      .insert(verificationSessions)
      .values({
        userId,
        channel: 'sms',
        identifier: '966512345678',
        purpose: 'passwordless_login',
        createdAt: sql`now() - interval '2 days'`,
        lastSentAt: sql`now() - interval '2 days'`,
        nextAllowedAt: sql`now() - interval '2 days' + interval '30 seconds'`,
        verifyAttemptWindowStart: sql`now() - interval '2 days'`,
      })
      .returning({ id: verificationSessions.id });
    proofs.pastTtl = pastTtl?.id ?? '';

    // An hour inside the 1-day TTL, unconsumed.
    const [freshWithExpiredCode] = await db
      .insert(verificationSessions)
      .values({
        userId,
        channel: 'email',
        identifier: 'sweep.fresh@gmail.com',
        purpose: 'forgot_password',
        createdAt: sql`now() - interval '23 hours'`,
      })
      .returning({ id: verificationSessions.id });
    proofs.freshWithExpiredCode = freshWithExpiredCode?.id ?? '';

    const [freshWithLiveCode] = await db
      .insert(verificationSessions)
      .values({
        userId,
        channel: 'email',
        identifier: 'sweep.pending@gmail.com',
        purpose: 'passwordless_login',
      })
      .returning({ id: verificationSessions.id });
    proofs.freshWithLiveCode = freshWithLiveCode?.id ?? '';

    // The case a `created_at` TTL got wrong. A send cycle REUSES its row —
    // `processOtpSend` upserts on `(user, contact_kind, purpose)` and refreshes
    // `last_sent_at`, `next_allowed_at` and the code, never `created_at`. So a
    // user returning after a day and asking for a code had that code deleted by
    // the next nightly run, on every OTP surface at once.
    const [oldRowFreshCode] = await db
      .insert(verificationSessions)
      .values({
        userId,
        channel: 'whatsapp',
        identifier: '966512345679',
        purpose: 'change_phone',
        // `chk_change_purpose_has_target`: a change_* proof names the NEW contact.
        targetIdentifier: '966512345680',
        createdAt: sql`now() - interval '3 days'`,
        verifyAttemptWindowStart: sql`now() - interval '3 days'`,
        lastSentAt: sql`now()`,
        nextAllowedAt: sql`now() + interval '30 seconds'`,
      })
      .returning({ id: verificationSessions.id });
    proofs.oldRowFreshCode = oldRowFreshCode?.id ?? '';

    // Every activity column three days old, so only its live anonymous code
    // keeps it: the predicate's second NOT EXISTS, alone.
    const [oldRowLiveChallenge] = await db
      .insert(verificationSessions)
      .values({
        userId,
        channel: 'sms',
        identifier: '966512345681',
        purpose: 'forgot_password',
        createdAt: sql`now() - interval '3 days'`,
        lastSentAt: sql`now() - interval '3 days'`,
        verifyAttemptWindowStart: sql`now() - interval '3 days'`,
      })
      .returning({ id: verificationSessions.id });
    proofs.oldRowLiveChallenge = oldRowLiveChallenge?.id ?? '';

    await db.insert(verificationCodes).values([
      // GOES BY CASCADE: live, on a row that is going anyway.
      {
        sessionId: proofs.consumed,
        code: 'o1:sweep:cascade',
        expiresAt: sql`now() + interval '10 minutes'`,
      },
      // GOES: expired, on a row that must survive it.
      {
        sessionId: proofs.freshWithExpiredCode,
        code: 'o1:sweep:expired',
        expiresAt: sql`now() - interval '1 minute'`,
      },
      // STAYS: the code sweep's "stays" partner — a user mid-flow, and the row a
      // comparison slipped by one operator takes.
      {
        sessionId: proofs.freshWithLiveCode,
        code: 'o1:sweep:live',
        expiresAt: sql`now() + interval '10 minutes'`,
      },
      // STAYS: a code issued seconds ago onto a row three days old.
      {
        sessionId: proofs.oldRowFreshCode,
        code: 'o1:sweep:resent',
        expiresAt: sql`now() + interval '10 minutes'`,
      },
    ]);

    await db.insert(otpChallenges).values([
      // GOES: expired, on a row that must survive it.
      {
        sessionId: proofs.freshWithExpiredCode,
        requester: 'sweep-expired',
        code: 'o1:sweep:challenge-expired',
        expiresAt: sql`now() - interval '1 minute'`,
        nextAllowedAt: sql`now() - interval '1 minute'`,
      },
      // STAYS, and keeps its three-day-old row.
      {
        sessionId: proofs.oldRowLiveChallenge,
        requester: 'sweep-live',
        code: 'o1:sweep:challenge-live',
        expiresAt: sql`now() + interval '10 minutes'`,
        nextAllowedAt: sql`now()`,
      },
    ]);

    // Both new sweeps filter on `expires_at` alone, so their "stays" partner is
    // a row a minute the other side of now — the margin an inverted comparison
    // or a missing sign has to cross.
    await db.insert(verifications).values([
      // GOES: a 2FA challenge nobody completed.
      {
        identifier: IDENTIFIER.expiredChallenge,
        value: userId,
        expiresAt: sql`now() - interval '1 minute'`,
      },
      // STAYS: a challenge still in flight.
      {
        identifier: IDENTIFIER.liveChallenge,
        value: userId,
        expiresAt: sql`now() + interval '9 minutes'`,
      },
    ]);

    await db.insert(trustedDevices).values([
      // GOES: past `trustDeviceMaxAge`; it already grants no skip.
      {
        userId,
        trustIdentifier: IDENTIFIER.expiredDevice,
        expiresAt: sql`now() - interval '1 minute'`,
      },
      // STAYS: a device the user would expect to still see listed.
      {
        userId,
        trustIdentifier: IDENTIFIER.liveDevice,
        expiresAt: sql`now() + interval '29 days'`,
      },
    ]);

    // `lib/maintenance/database.ts` names two tables it deliberately skips. Ancient, so
    // "nothing qualified" cannot be the reason it survives.
    await db.insert(auditLogs).values({
      userId,
      userEmail: 'sweep.audit@gmail.com',
      tableName: 'users',
      recordId: userId,
      action: 'UPDATE',
      createdAt: sql`now() - interval '400 days'`,
    });

    await seedFiles(userId);
    passes.healthy = await withoutSources(sweepAndRecord);
    verificationPass.swept = await runVerificationSweep();
  });

  test('reports ok, with the exact number of rows each table should have lost', () => {
    expect(healthy().swept.status).toBe('ok');
    // The narrowness assertion, in one place: every row seeded above either
    // qualifies or sits just outside, so any predicate reaching one row further
    // moves a count here. Nothing else in the database can contribute — the
    // sweep is database-wide and `resetTables()` ran first.
    expect(healthy().swept.removed).toEqual({
      sessions: { removed: 1, hasMore: false },
      verificationSessions: { removed: 2, hasMore: false },
      verificationCodes: { removed: 1, hasMore: false },
      otpChallenges: { removed: 1, hasMore: false },
      trustedDevices: { removed: 1, hasMore: false },
      // `stamped: 0`, with an active row in no folder present (`KEY.permanent`):
      // no owner table is registered here, and the unfiled guards fail closed
      // while none is. The registered case is the `unfiled files` block below.
      files: {
        removed: 2,
        unfiled: { stamped: 0, reaped: 0 },
        hasMore: false,
        degraded: false,
      },
      transitions: {
        reverted: 0,
        finished: 0,
        failed: 0,
        hasMore: false,
        degraded: false,
      },
      orphanedObjects: {
        removed: 0,
        failed: 0,
        hasMore: false,
        degraded: false,
      },
    });
    // The "stays" partner of the backlog signal asserted under a failing R2
    // below: a completed pass must not ask to be re-run.
    expect(healthy().swept.hasMore).toBe(false);
  });

  test('an expired session past the grace window is removed; one inside it stays', async () => {
    expect(await survivingSessionTokens()).toEqual(
      [TOKEN.insideGrace, TOKEN.edgeOfGrace, TOKEN.unexpired].toSorted(
        compareCodeUnits
      )
    );
  });

  test('a consumed proof row is removed, and its live code goes with it by cascade', async () => {
    expect(await proofExists(proofs.consumed)).toBe(false);
    expect(await codeCount(proofs.consumed)).toBe(0);
    // The cascade is a property of the FK, so its partner has to be a live code
    // on a row that stays — otherwise "no codes anywhere" passes this too.
    expect(await proofExists(proofs.freshWithLiveCode)).toBe(true);
    expect(await codeCount(proofs.freshWithLiveCode)).toBe(1);
  });

  test('a proof row past its TTL is removed; a fresh unconsumed one stays', async () => {
    expect(await proofExists(proofs.pastTtl)).toBe(false);
    expect(await proofExists(proofs.freshWithExpiredCode)).toBe(true);
  });

  test('a resend keeps an old row alive, and its brand-new code with it', async () => {
    expect(await proofExists(proofs.oldRowFreshCode)).toBe(true);
    expect(await codeCount(proofs.oldRowFreshCode)).toBe(1);
  });

  test('an expired code is removed without taking its still-live session', async () => {
    expect(await codeCount(proofs.freshWithExpiredCode)).toBe(0);
    expect(await proofExists(proofs.freshWithExpiredCode)).toBe(true);
  });

  test('an anonymous code keeps its row as a code does, and goes once expired', async () => {
    expect(await proofExists(proofs.oldRowLiveChallenge)).toBe(true);
    expect(await challengeCount(proofs.oldRowLiveChallenge)).toBe(1);
    expect(await challengeCount(proofs.freshWithExpiredCode)).toBe(0);
  });

  test('the nightly pass leaves verifications to their own 15-minute job, which removes exactly the expired one', () => {
    expect(verificationPass.swept).toMatchObject({
      status: 'ok',
      removed: { verifications: { removed: 1, hasMore: false } },
      hasMore: false,
    });
  });

  test('an expired 2FA challenge is removed; one still in flight stays', async () => {
    expect(await survivingIdentifiers(verifications)).toEqual([
      IDENTIFIER.liveChallenge,
    ]);
  });

  test('an expired trusted device is removed; a live one stays listed', async () => {
    expect(await survivingIdentifiers(trustedDevices)).toEqual([
      IDENTIFIER.liveDevice,
    ]);
  });

  test('the pending file past its TTL and the orphaned deleting row lose their objects and then their rows; the recent, near-boundary and active rows keep both', async () => {
    expect(await survivingFileKeys()).toEqual(
      [KEY.edgeOfTtl, KEY.fresh, KEY.permanent].toSorted(compareCodeUnits)
    );
    // Rows alone cannot see the inverse failure: a sweep that deleted the wrong
    // OBJECT and left its row reads as "untouched" in `files` while the image is
    // gone from the bucket.
    expect(deletedObjectKeys(healthy().ops)).toEqual(
      [KEY.pastTtl, KEY.orphanDeleting].toSorted(compareCodeUnits)
    );
    // One batched call per bucket, not one round trip per row — and EVERY
    // bucket, not the one the row names: a stale visibility transition can have
    // left a copy in the other one, and the row about to be deleted is the last
    // thing that records the key at all.
    expect(deletedBuckets(healthy().ops)).toEqual(BOTH_BUCKETS);
  });

  test('audit_logs and users are not swept at any age', async () => {
    // The two tables the module says it declines to touch, and the reason it can
    // decline: the audit trail is what justifies expiring the proof rows above,
    // and `audit_logs.user_id` is `onDelete: 'restrict'`, so a user row cannot
    // go while one of these points at it. A retention pass that grew a fifth
    // table would land here rather than in a support ticket.
    const audits = await db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(eq(auditLogs.userId, seeded.userId));
    expect(audits).toHaveLength(1);

    const owners = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, seeded.userId));
    expect(owners).toHaveLength(1);
  });
});

describe('a pass whose object-store delete fails', () => {
  beforeAll(async () => {
    await resetTables();
    const { userId } = await seedUser();
    await seedFiles(userId);
    // Requested, not depended on: the probe needed a machine holding no R2
    // credentials for this branch to run at all.
    failObjectStore('DeleteObjects');
    passes.r2Down = await sweepAndRecord();
  });

  test('every row SURVIVES, so no object is ever orphaned', async () => {
    // The one case where not deleting is correct: the key is the only record of
    // the object, and a row removed ahead of its object is unrecoverable. The
    // expired row is now `deleting` — marked, so the next run finishes it — but
    // it is still there.
    expect(await survivingFileKeys()).toEqual(
      [
        KEY.pastTtl,
        KEY.edgeOfTtl,
        KEY.fresh,
        KEY.permanent,
        KEY.orphanDeleting,
      ].toSorted(compareCodeUnits)
    );
    expect(r2Down().swept.removed.files.removed).toBe(0);
  });

  test('a batch that made no progress still reports unfinished work', () => {
    // Or a total R2 outage reads as a clean sweep and nothing reschedules it.
    expect(r2Down().swept.removed.files.hasMore).toBe(true);
    expect(r2Down().swept.hasMore).toBe(true);
    // And it reports DEGRADED, not `ok`. `hasMore` alone is indistinguishable
    // from an ordinary backlog, so an alert built on the sweep-level status —
    // the signal the sibling SQLite job defines and the only one either job
    // emits — stayed quiet through a total object-store outage while abandoned
    // uploads accumulated in the bucket and were billed.
    expect(r2Down().swept.status).toBe('degraded');
    expect(r2Down().swept.removed.files.degraded).toBe(true);
    // And the failure stays inside its own table: the three with nothing to do
    // must not inherit the backlog flag.
    expect(r2Down().swept.removed.sessions).toEqual({
      removed: 0,
      hasMore: false,
    });
    expect(r2Down().swept.removed.verificationSessions).toEqual({
      removed: 0,
      hasMore: false,
    });
    expect(r2Down().swept.removed.verificationCodes).toEqual({
      removed: 0,
      hasMore: false,
    });
    expect(r2Down().swept.removed.otpChallenges).toEqual({
      removed: 0,
      hasMore: false,
    });
  });

  test('the doomed keys are attempted once, not looped against the per-run ceiling', () => {
    // A loop that re-selected the same failing rows would show repeated
    // attempts against a provider already refusing them, and the three keys
    // that must never be addressed would still be absent — so one equality
    // carries both halves.
    expect(deletedObjectKeys(r2Down().ops)).toEqual(
      [KEY.pastTtl, KEY.orphanDeleting].toSorted(compareCodeUnits)
    );
    expect(deletedBuckets(r2Down().ops)).toEqual(BOTH_BUCKETS);
  });
});

/**
 * One object's delete fails while a sibling's succeeds.
 *
 * The branch this covers is the one the whole-kind switch cannot express, and it
 * was left untested in the original port for exactly that reason:
 * `failObjectStore('DeleteObject')` refuses every key, so "the failed row stayed"
 * and "no row was removed" are the same observation. Per-key injection separates
 * them, and the property is that the sweep is **row-wise, not batch-wise** — one
 * unreachable object must not hold back its neighbours, and must not be counted
 * as swept either.
 *
 * A whole-batch rollback and a row-wise sweep are indistinguishable when one row
 * fails and nothing else is eligible. That is why this pass seeds a second
 * expired file rather than reusing the single-file fixture above.
 */
describe('a pass where one object fails and its sibling succeeds', () => {
  beforeAll(async () => {
    await resetTables();
    const { userId } = await seedUser();
    await seedFiles(userId);
    // The sibling: same age, same bucket, same status — so the ONLY difference
    // between the two is which one the object store refuses.
    await db.insert(files).values({
      ...IMAGE_ROW,
      r2Key: KEY.siblingPastTtl,
      displayName: 'past-ttl-sibling.webp',
      status: 'pending',
      uploadedBy: userId,
      createdAt: sql`now() - interval '2 days'`,
    });

    // Inside one `DeleteObjects` call the refused key comes back in `Errors`
    // while its neighbours are removed — how R2 reports it, and how the stub
    // reproduces it.
    failObjectStoreKey('DeleteObjects', KEY.pastTtl);
    passes.partial = await sweepAndRecord();
  });

  test('the sibling and the orphan are swept and the failed row is kept', async () => {
    expect(await survivingFileKeys()).toEqual(
      [KEY.pastTtl, KEY.edgeOfTtl, KEY.fresh, KEY.permanent].toSorted(
        compareCodeUnits
      )
    );
    // Exactly two, not zero and not three: zero would mean one bad object
    // stalled the batch, three would mean a row went without its object.
    expect(partial().swept.removed.files.removed).toBe(2);
  });

  test('unfinished work is still reported, so the failed row is retried later', () => {
    expect(partial().swept.removed.files.hasMore).toBe(true);
    expect(partial().swept.hasMore).toBe(true);
    // Degraded on ANY failed delete, not only on a run that removed nothing:
    // partial progress still means a store this pass was asked to sweep was not
    // fully swept, and `hasMore` alone reads as an ordinary backlog.
    expect(partial().swept.status).toBe('degraded');
    expect(partial().swept.removed.files.degraded).toBe(true);
  });

  test('all three objects were addressed in one call per bucket, and nothing else was', () => {
    const doomed = [
      KEY.pastTtl,
      KEY.siblingPastTtl,
      KEY.orphanDeleting,
    ].toSorted(compareCodeUnits);
    const calls = partial().ops.filter((op) => op.kind === 'DeleteObjects');
    const [first, second, ...retries] = calls;
    expect(
      [first, second].map((op) => op?.keys?.toSorted(compareCodeUnits))
    ).toEqual([doomed, doomed]);
    expect(deletedObjectKeys(partial().ops)).toEqual(doomed);
    expect(deletedBuckets(calls.slice(0, 2))).toEqual(BOTH_BUCKETS);
    // The run drains while a pass removes something, so the refused row, now
    // alone in the queue, is tried once more; that try removes nothing and ends
    // the run.
    expect(retries.map((op) => op.keys)).toEqual([
      [KEY.pastTtl],
      [KEY.pastTtl],
    ]);
  });
});

/**
 * A full batch of `deleting` rows whose objects the store keeps refusing, and
 * one row behind them whose delete would succeed. Taken in heap order, or by age
 * without restamping, every run picks the same refused batch again and the row
 * behind it is never reached.
 */
describe('a batch of persistently refused deletes', () => {
  const behind = 'm/2026/09/sweep-behind-refused.webp';
  const refused = Array.from(
    { length: SWEEP_BATCH_SIZE },
    (_, index) => `m/2026/09/sweep-refused-${index}.webp`
  );
  const runs: Pass[] = [];

  beforeAll(async () => {
    await resetTables();
    const { userId } = await seedUser();
    await db.insert(files).values(
      refused.map((r2Key) => ({
        ...IMAGE_ROW,
        r2Key,
        displayName: 'refused.webp',
        status: 'deleting' as const,
        uploadedBy: userId,
        updatedAt: sql`now() - interval '2 days'`,
      }))
    );
    await db.insert(files).values({
      ...IMAGE_ROW,
      r2Key: behind,
      displayName: 'behind.webp',
      status: 'deleting',
      uploadedBy: userId,
      updatedAt: sql`now() - interval '1 day'`,
    });
    for (const key of refused) failObjectStoreKey('DeleteObjects', key);
    runs.push(await sweepAndRecord(), await sweepAndRecord());
  }, 30_000);

  test('the first run tries the refused batch, keeps every row, and moves them to the back', async () => {
    const [first] = runs;
    expect(first?.swept.removed.files).toMatchObject({
      removed: 0,
      hasMore: true,
      degraded: true,
    });
    expect(deletedObjectKeys(first?.ops ?? [])).not.toContain(behind);
    expect(
      await db.$count(
        files,
        sql`${files.status} = 'deleting' and ${files.updatedAt} > now() - interval '1 hour'`
      )
    ).toBe(SWEEP_BATCH_SIZE);
  });

  test('the next run reaches the row behind them and removes it; the refused rows stay', async () => {
    const [, second] = runs;
    expect(deletedObjectKeys(second?.ops ?? [])).toContain(behind);
    expect(second?.swept.removed.files.removed).toBe(1);
    expect(await survivingFileKeys()).toEqual(
      refused.toSorted(compareCodeUnits)
    );
  });
});

/**
 * The record-upload route admits more pending uploads a day from one account
 * than one file pass takes, and the job runs nightly: a run that stopped at one
 * batch let that backlog grow without end.
 */
describe('an abandoned-upload backlog deeper than one batch', () => {
  const fresh = 'm/2026/09/backlog-fresh.webp';
  let pass: Pass;

  beforeAll(async () => {
    await resetTables();
    const { userId } = await seedUser();
    await db.insert(files).values([
      ...Array.from({ length: SWEEP_BATCH_SIZE + 1 }, (_, index) => ({
        ...IMAGE_ROW,
        r2Key: `m/2026/09/abandoned-${index}.webp`,
        displayName: 'abandoned.webp',
        status: 'pending' as const,
        uploadedBy: userId,
        createdAt: sql`now() - interval '2 days'`,
      })),
      {
        ...IMAGE_ROW,
        r2Key: fresh,
        displayName: 'fresh.webp',
        status: 'pending',
        uploadedBy: userId,
      },
    ]);
    pass = await sweepAndRecord();
  }, 30_000);

  test('one run removes every expired upload and its object, and reports nothing left', async () => {
    expect(pass.swept.removed.files).toMatchObject({
      removed: SWEEP_BATCH_SIZE + 1,
      hasMore: false,
      degraded: false,
    });
    expect(pass.swept.status).toBe('ok');
    expect(deletedObjectKeys(pass.ops)).toHaveLength(SWEEP_BATCH_SIZE + 1);
    expect(await survivingFileKeys()).toEqual([fresh]);
  });

  test('the upload still inside its TTL keeps its object', () => {
    expect(deletedObjectKeys(pass.ops)).not.toContain(fresh);
  });
});

describe('the scheduled job in front of it', () => {
  beforeAll(async () => {
    await resetTables();
    const { userId } = await seedUser();
    await db.insert(sessions).values({
      userId,
      token: TOKEN.pastGrace,
      expiresAt: sql`now() - interval '31 days'`,
    });
    await seedFiles(userId);
  });

  test('the schedule registers both sweeps and drains on stop', async () => {
    const handle = startSchedule();

    // Registration is half the assertion: `Bun.cron` throws on a malformed
    // expression, so a five-field typo fails here rather than at 03:30 UTC on
    // the day nobody is watching.
    expect(typeof handle.stopAndDrain).toBe('function');
    // The other half: with nothing in flight the drain resolves true rather
    // than waiting out its budget.
    expect(await handle.stopAndDrain(5000)).toBe(true);
    // Registering runs nothing: the first sweep waits for its firing.
    expect(await survivingSessionTokens()).toEqual([TOKEN.pastGrace]);
    expect(storeOps()).toEqual([]);
  });

  test('verifications are swept by their own elected job every 15 minutes', async () => {
    // The nightly ceiling reclaimed 20,000 rows a day, below what one
    // captcha-solving caller of the Google start writes.
    const logged = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const handle = startSchedule();
      expect(await handle.stopAndDrain(5000)).toBe(true);
      const started = logged.mock.calls
        .map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
        .find((line) => line.msg === 'maintenance schedule started');

      expect(started?.jobs).toContainEqual(
        expect.objectContaining({
          name: 'verification-expiry-sweep',
          expression: '*/15 * * * *',
          shared: true,
        })
      );
    } finally {
      logged.mockRestore();
    }
  });

  test('a run the shutdown has stopped touches nothing and reports the rest as left over', async () => {
    // Before the stop reached the passes, a deploy overlapping the nightly run
    // waited on all of it and then forced the exit mid-R2 call.
    const stopping = new AbortController();
    stopping.abort();

    const swept = await runDatabaseSweep(Date.now(), stopping.signal);

    expect(swept.status).toBe('ok');
    expect(swept.hasMore).toBe(true);
    expect(swept.removed.sessions).toEqual({ removed: 0, hasMore: true });
    expect(swept.removed.files).toMatchObject({ removed: 0, hasMore: true });
    expect(await survivingSessionTokens()).toEqual([TOKEN.pastGrace]);
    expect(storeOps()).toEqual([]);
  });
});

/**
 * A row another transaction holds is skipped rather than waited for, and the
 * pass still reports it: `hasMore` is the backlog signal operators alert on.
 */
describe('a pass that skips a held row', () => {
  beforeAll(async () => {
    await resetTables();
  });

  async function sweepWhileHeld(
    acquire: (tx: Tx) => Promise<unknown>
  ): Promise<DatabaseSweepResult> {
    const hold = holdUntilReleased(acquire);
    await hold.acquired;
    try {
      return await runDatabaseSweep();
    } finally {
      hold.release();
      await hold.finished;
    }
  }

  test('an expired session another transaction holds stays, and is reported as left over', async () => {
    const { userId } = await seedUser();
    const [held] = await db
      .insert(sessions)
      .values({
        userId,
        token: TOKEN.pastGrace,
        expiresAt: sql`now() - interval '31 days'`,
      })
      .returning({ id: sessions.id });
    if (!held) throw new Error('no session inserted');

    const swept = await sweepWhileHeld((tx) =>
      tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.id, held.id))
        .for('update')
    );

    expect(swept.removed.sessions).toEqual({ removed: 0, hasMore: true });
    expect(swept.hasMore).toBe(true);
    expect(await survivingSessionTokens()).toContain(TOKEN.pastGrace);

    const next = await runDatabaseSweep();
    expect(next.removed.sessions).toEqual({ removed: 1, hasMore: false });
    expect(next.hasMore).toBe(false);
  });

  test('a spent proof whose owner another transaction holds stays, and is reported as left over', async () => {
    const { userId } = await seedUser();
    const [proof] = await db
      .insert(verificationSessions)
      .values({
        userId,
        channel: 'email',
        identifier: 'sweep.held-owner@gmail.com',
        purpose: 'verify_contact',
        // In the past for the same reason as the spent proof above.
        verifiedAt: sql`now() - interval '1 minute'`,
        consumedAt: sql`now() - interval '1 minute'`,
      })
      .returning({ id: verificationSessions.id });
    if (!proof) throw new Error('no proof inserted');

    const swept = await sweepWhileHeld((tx) => lockUser(tx, userId));

    expect(swept.removed.verificationSessions).toEqual({
      removed: 0,
      hasMore: true,
    });
    expect(swept.hasMore).toBe(true);
    expect(await proofExists(proof.id)).toBe(true);

    const next = await runDatabaseSweep();
    expect(next.removed.verificationSessions).toEqual({
      removed: 1,
      hasMore: false,
    });
    expect(next.hasMore).toBe(false);
  });
});

/**
 * Unfiled files — active, in no folder, referenced by no record: the state an
 * entity upload reaches when the record that held it is deleted. The sweep
 * stamps one the first time it sees it and reaps it `UNFILED_RETENTION_DAYS`
 * after the stamp; a folder (adoption) or a new owner clears the stamp.
 */
describe('unfiled files', () => {
  const UNFILED = {
    fresh: 'm/2026/09/unfiled-fresh.webp',
    due: 'm/2026/09/unfiled-due.webp',
    inside: 'm/2026/09/unfiled-inside.webp',
    refiled: 'm/2026/09/unfiled-refiled.webp',
    library: 'm/2026/09/unfiled-library.webp',
  } as const;

  const EDITED = new Date('2026-01-01T00:00:00Z');

  const unfiledPass: { pass: Pass | null } = { pass: null };

  beforeAll(async () => {
    await resetTables();
    const { userId } = await seedUser();
    const [folder] = await db
      .insert(folders)
      .values({ name: 'Kept' })
      .returning({ id: folders.id });
    if (!folder) throw new Error('folder fixture missing');
    await db.insert(files).values([
      // STAMPED this pass, and stays: the window starts now.
      {
        ...IMAGE_ROW,
        r2Key: UNFILED.fresh,
        displayName: 'fresh.webp',
        status: 'active',
        uploadedBy: userId,
        updatedAt: EDITED,
      },
      // GOES: stamped eight days ago against a seven-day window.
      {
        ...IMAGE_ROW,
        r2Key: UNFILED.due,
        displayName: 'due.webp',
        status: 'active',
        uploadedBy: userId,
        unfiledAt: sql`now() - interval '8 days'`,
      },
      // STAYS: a day inside the window.
      {
        ...IMAGE_ROW,
        r2Key: UNFILED.inside,
        displayName: 'inside.webp',
        status: 'active',
        uploadedBy: userId,
        unfiledAt: sql`now() - interval '6 days'`,
      },
      // STAYS, and loses its stamp: it was moved into a folder after being
      // stamped, which is exactly the adoption the listing offers.
      {
        ...IMAGE_ROW,
        r2Key: UNFILED.refiled,
        displayName: 'refiled.webp',
        status: 'active',
        uploadedBy: userId,
        folderId: folder.id,
        unfiledAt: sql`now() - interval '8 days'`,
        updatedAt: EDITED,
      },
      // STAYS, never stamped: a library file is not unfiled.
      {
        ...IMAGE_ROW,
        r2Key: UNFILED.library,
        displayName: 'library.webp',
        status: 'active',
        uploadedBy: userId,
        folderId: folder.id,
      },
    ]);
    await createReferrerTable();
    // The unfiled scope exists for projects that hold files on their own
    // records, and its guards match nothing until one says so.
    unfiledPass.pass = await withSource(PUBLIC_SOURCE, sweepAndRecord);
  });

  afterAll(async () => {
    await dropReferrerTable();
  });

  test('one stamped, one reaped, the filed one unstamped, the rest untouched', async () => {
    const pass = unfiledPass.pass;
    if (!pass) throw new Error('fixture not swept');
    expect(pass.swept.removed.files).toEqual({
      removed: 1,
      unfiled: { stamped: 1, reaped: 1 },
      hasMore: false,
      degraded: false,
    });
    expect(pass.swept.status).toBe('ok');

    const rows = await db
      .select({
        r2Key: files.r2Key,
        unfiledAt: files.unfiledAt,
        updatedAt: files.updatedAt,
      })
      .from(files);
    const stamps = new Map(rows.map((row) => [row.r2Key, row.unfiledAt]));
    // `retryTransitions` reads it as the age of a visibility change.
    for (const { r2Key, updatedAt } of rows)
      if (r2Key === UNFILED.fresh || r2Key === UNFILED.refiled)
        expect(updatedAt).toEqual(EDITED);
    expect(stamps.keys().toArray().toSorted(compareCodeUnits)).toEqual(
      [
        UNFILED.fresh,
        UNFILED.inside,
        UNFILED.refiled,
        UNFILED.library,
      ].toSorted(compareCodeUnits)
    );
    expect(stamps.get(UNFILED.fresh)).toBeInstanceOf(Date);
    expect(stamps.get(UNFILED.inside)).toBeInstanceOf(Date);
    expect(stamps.get(UNFILED.refiled)).toBeNull();
    expect(stamps.get(UNFILED.library)).toBeNull();

    // The object went with the row, and only that one.
    expect(deletedObjectKeys(pass.ops)).toEqual([UNFILED.due]);
  });

  test('a pass with no owner table registered stamps nothing, reaps nothing, and takes the stamped rows off the clock', async () => {
    // The state before a feature owns files: `unreferenced()` fails closed, so no row is
    // unfiled and the reaper has nothing to collect. Answering "true" there put
    // every claimed entity upload of every project on a seven-day clock.
    const before = await db
      .select({ id: files.id })
      .from(files)
      .where(eq(files.r2Key, UNFILED.fresh));
    expect(before).toHaveLength(1);

    const pass = await withoutSources(sweepAndRecord);
    expect(pass.swept.removed.files).toMatchObject({
      unfiled: { stamped: 0, reaped: 0 },
    });
    const stamps = await db
      .select({ unfiledAt: files.unfiledAt })
      .from(files)
      .where(eq(files.r2Key, UNFILED.fresh));
    expect(stamps[0]?.unfiledAt).toBeNull();
  });
});

/**
 * A bounded step that filled its batch has not finished, and the job has to say
 * so. Both object-store steps take a fixed number of rows per pass, and both
 * used to derive the whole of their contribution to `hasMore` from `failed > 0`:
 * a clean pass over a full batch reported `status: "ok", hasMore: false` with
 * the remainder still queued, so the operator saw a completed run and the work
 * waited for the next scheduled one. An ordinary backlog is not a failure, so it
 * moves `hasMore` and leaves `degraded` alone — the same split `sweepFiles`
 * already draws.
 */
describe('a bounded pass that leaves work behind', () => {
  beforeAll(async () => {
    await resetTables();
  });

  test('an orphan queue one row deeper than the drain batch reports more to do, not a failure', async () => {
    await db.insert(orphanedObjects).values(
      Array.from({ length: ORPHAN_DRAIN_BATCH + 1 }, (_, index) => ({
        r2Key: `m/2026/09/backlog-${index}.webp`,
        bucketType: 'private' as const,
      }))
    );

    const { swept } = await sweepAndRecord();
    expect(swept.removed.orphanedObjects).toEqual({
      removed: ORPHAN_DRAIN_BATCH,
      failed: 0,
      hasMore: true,
      degraded: false,
    });
    expect(swept.status).toBe('ok');
    expect(swept.hasMore).toBe(true);
    expect(await db.$count(orphanedObjects)).toBe(1);
  });

  // A batch of sequential claim-and-remove sagas, which a loaded parallel run
  // stretches past Bun's default timeout.
  test('a stale-transition backlog one row deeper than its batch reports the same', async () => {
    await resetTables();
    const { userId } = await seedUser();
    await db.insert(files).values(
      Array.from({ length: TRANSITION_RETRY_BATCH + 1 }, (_, index) => ({
        ...IMAGE_ROW,
        r2Key: `m/2026/09/stalled-${index}.webp`,
        displayName: `stalled-${index}.webp`,
        status: 'active' as const,
        uploadedBy: userId,
        transition: 'cleanup' as const,
        transitionId: sql`gen_random_uuid()`,
        updatedAt: sql`now() - interval '11 minutes'`,
      }))
    );

    const { swept } = await sweepAndRecord();
    expect(swept.removed.transitions).toEqual({
      reverted: 0,
      finished: TRANSITION_RETRY_BATCH,
      failed: 0,
      hasMore: true,
      degraded: false,
    });
    expect(swept.status).toBe('ok');
    expect(swept.hasMore).toBe(true);
    expect(await db.$count(files, sql`${files.transition} is not null`)).toBe(
      1
    );
  }, 30_000);
});
