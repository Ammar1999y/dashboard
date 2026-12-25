// drizzle-kit loads this file without the server's environment: nothing it
// imports may read a server-only variable.
//
// Unique indexes follow `ux_<table>_<column>`. Violation resolvers match the
// full index name, so keep names unique across tables.
//
// ⚠️ A column searchable via ILIKE in the data-table UI needs a stored
// `<column>_folded` column generated from `search_fold(column)`, a trigram (GIN)
// index on it, and an entry in `FOLDED_COLUMNS`
// (`lib/data-table/filter-columns.ts`), or every search is a full scan.
//
// ⚠️ Index changes on an existing table, and anything that calls a function
// from `db/migrations/`, take this path, because `db:migrate` applies all of
// `db/drizzle/` in one transaction BEFORE `db/migrations/`:
//   1. Declare the change here when Drizzle can express it, so the snapshot
//      stays the schema; note it beside the table when it cannot.
//   2. `bun run db:generate`, then replace the generated file's body with a
//      comment naming the hand-written files. Keep the file: the journal and
//      snapshot entry are what stop the next `db:generate` from repeating it.
//   3. Write the statements in `db/migrations/`. `CREATE`/`DROP INDEX
//      CONCURRENTLY` take a file each, with `IF [NOT] EXISTS`; a failed build
//      leaves an INVALID index the ledger refuses until it is dropped
//      concurrently. A concurrent statement in `db/drizzle/` fails at deploy.
//      ANALYZE an added column: its indexes bring the planner no statistics.
//   4. An index a constraint error is mapped by (`lib/http/constraint-errors.ts`)
//      keeps its name: build the replacement under a temporary name, drop the
//      old one, then rename (`013`–`015`), so uniqueness never lapses. Between
//      the drop and the rename a violation names the temporary index, which
//      the serving release answers with a 500; under live traffic, first ship
//      a release that maps that name too.
//
// ⚠️ Every imported constant is DDL — enum labels, widths, OTP budgets,
// `PHONE_NUMBER_MODE`, `REQUIRE_ROLE_FOR_LOGIN` — so changing one requires a new
// migration; `bun run check:schema-drift` catches a missed one.
import type {
  PermissionAction,
  SessionMetadata,
} from '@app/shared/permissions/constants';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { relations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

import {
  CREDENTIAL_ID_MAX,
  OTP_IDENTIFIER_MAX,
  URL_MAX,
  VERIFICATION_IDENTIFIER_MAX,
} from '@/db/limits';

import { PHONE_NUMBER_MODE, PHONE_REQUIRED } from '@app/shared/config';
import {
  CUSTOM_ROLE_VALUE,
  DASHBOARD_PAGE_NAMES,
  REQUIRE_ROLE_FOR_LOGIN,
  ROLE_SCOPE,
} from '@app/shared/permissions/constants';
import {
  EMAIL_MAX,
  FOLDER_NAME_MAX,
  MEDIA_DISPLAY_NAME_MAX,
  NAME_MAX,
  PHONE_NUMBER_MAX,
  ROLE_DESCRIPTION_MAX,
  ROLE_NAME_MAX,
} from '@app/shared/validation/constants';
import {
  BUCKET_TYPES,
  FILE_KINDS,
  FILE_TRANSITIONS,
  OTP_CHANNELS,
  OTP_PURPOSES,
  TWO_FACTOR_METHODS,
} from '@app/shared/validation/enums';

import {
  API_PATH_MAX,
  IP_ADDRESS_MAX,
  USER_AGENT_MAX,
} from '@/lib/audit/constants';
import { CREDENTIAL_ISSUER } from '@/lib/auth/credential';
import { generateUuidV7 as generateId } from '@/lib/id';
import {
  OTP_MAX_ATTEMPTS,
  OTP_MAX_CHALLENGE_GUESSES,
  OTP_MAX_DAILY_VERIFY_ATTEMPTS,
  OTP_MAX_VERIFY_ATTEMPTS,
} from '@/lib/otp/limits';

/**
 * Shadows `drizzle-orm/pg-core`'s `jsonb`, whose `JSON.stringify` in
 * `mapToDriverValue` `bun:sql` encodes a second time under `prepare: true`: the
 * column then holds a jsonb string scalar, on which SQL-level `||` concatenates
 * instead of merging. `fromDriver` passes through by decision — these columns
 * trust their writers, and a read-time throw would turn one bad row into an
 * outage; a write-time invariant belongs in a CHECK constraint.
 */
const jsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => 'jsonb',
  toDriver: (value) => value,
  fromDriver: (value) => value,
});

/**
 * PARTIAL by contract: `normalizeActionsForPage` keeps only the actions a page
 * offers, so a stored matrix names a subset of the actions and an absent key
 * means "not granted". Readers go through `sanitizePermissions`, which fills the
 * total shape; nothing may treat a row as total before that.
 */
type PermissionActions = Partial<Record<PermissionAction, boolean>>;

// `bun:sql` returns `timestamptz` as a Date; string mode would reapply the host
// offset.
function timestamptz<TName extends string>(name: TName) {
  return timestamp(name, { withTimezone: true, precision: 2 });
}

const createdAt = () => timestamptz('created_at').defaultNow().notNull();

/**
 * `search_fold(source)`, stored for the trigram index on it. Its values are
 * what the function computed when each row was written, which is why migration
 * 004 forbids changing `search_fold`: a new fold is a new column.
 */
function foldedText<TName extends string>(name: TName, source: string) {
  return text(name).generatedAlwaysAs(sql.raw(`search_fold(${source})`));
}

const timestamps = {
  createdAt: createdAt(),
  updatedAt: timestamptz('updated_at')
    .defaultNow()
    .$onUpdate(() => sql`now()`)
    .notNull(),
};

export const bucketType = pgEnum('bucket_type', BUCKET_TYPES);
export const auditLogAction = pgEnum('audit_log_action', [
  'INSERT',
  'UPDATE',
  'DELETE',
]);
export const pageName = pgEnum('page_name', DASHBOARD_PAGE_NAMES);
/**
 * - `system`: created by the developer (e.g. superAdmin); never modified or
 *   deleted through the dashboard.
 * - `standard`: created and edited on the permissions page.
 * - `custom`: one user's own role, visible only while editing that user.
 */
export const roleScope = pgEnum('role_scope', [
  ROLE_SCOPE.SYSTEM,
  ROLE_SCOPE.STANDARD,
  ROLE_SCOPE.CUSTOM,
]);
export const otpChannel = pgEnum('otp_channel', OTP_CHANNELS);
export const otpPurpose = pgEnum('otp_purpose', OTP_PURPOSES);
// The full method set, not the env-enabled subset: a deployment turning a method
// off must not make existing rows unreadable.
export const twoFactorMethod = pgEnum('two_factor_method', TWO_FACTOR_METHODS);
// The providers the code handles, so a direct write cannot introduce one it
// does not. A new OAuth provider is added here.
export const providerId = pgEnum('provider_id', ['credential', 'google']);
/**
 * The upload saga's durable step marker (see `lib/media/lifecycle.ts`):
 * `pending` between the row insert and the activation that follows the object
 * write, `active` once listable and linkable, `deleting` once a delete has
 * committed to removing the object. Referrers may point only at `active` rows —
 * enforced by the composite unique below, not by application code.
 */
export const fileStatus = pgEnum('file_status', [
  'pending',
  'active',
  'deleting',
]);
export const fileKind = pgEnum('file_kind', FILE_KINDS);
/**
 * A visibility change in flight: the object is being copied to the other
 * bucket (`to_public`/`to_private`), or the copy is done and the stale one
 * awaits deletion (`cleanup`). `NULL` is the settled state.
 */
export const fileTransition = pgEnum('file_transition', FILE_TRANSITIONS);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    name: varchar('name', { length: NAME_MAX }).notNull(),
    email: varchar('email', { length: EMAIL_MAX }).notNull(),
    phoneNumber: PHONE_REQUIRED
      ? varchar('phone_number', { length: PHONE_NUMBER_MAX }).notNull()
      : varchar('phone_number', { length: PHONE_NUMBER_MAX }),
    emailVerified: boolean('email_verified').default(false).notNull(),
    // Milliseconds, unlike every other timestamp here: compared against
    // millisecond proof start times.
    authRevokedAt: timestamp('auth_revoked_at', {
      withTimezone: true,
      precision: 3,
    }),
    phoneNumberVerified: boolean('phone_number_verified')
      .default(false)
      .notNull(),
    // The property name is what Better Auth reads (not the SQL column), so it
    // must stay `twoFactorEnabled`. "The user turned 2FA on", not "the user has
    // a usable second factor" — see the downgrade path in
    // lib/auth/two-factor/issue.ts.
    twoFactorEnabled: boolean('two_factor_enabled').default(false).notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    roleId: uuid('role_id').references(() => roles.id, {
      onDelete: REQUIRE_ROLE_FOR_LOGIN ? 'restrict' : 'set null',
    }),
    createdBy: uuid('created_by').references((): AnyPgColumn => users.id, {
      onDelete: 'set null',
    }),
    // TODO: move failedLoginAttempts and lockedUntil to a KV store.
    failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
    lockedUntil: timestamptz('locked_until'),
    // Soft delete, deliberately with NO purge sweep: `auditLogs.userId` is
    // `onDelete: 'restrict'`, so a purge would fail for exactly the users who
    // did anything. `softDeleteUser` rewrites the email and the partial phone
    // index skips the row, which releases both for reuse. Erasing a user for
    // real is a data-subject request that has to decide the fate of their
    // audit trail, not a cron job.
    deletedAt: timestamptz('deleted_at'),
    nameFolded: foldedText('name_folded', 'name'),
    emailFolded: foldedText('email_folded', 'email'),
    ...timestamps,
  },
  (t) => [
    // Not partial, unlike the phone index: Better Auth looks a user up by email
    // alone, which a partial index cannot serve. Soft delete rewrites the
    // email to a unique `…_del_<uuid>`, so deleted rows never collide.
    uniqueIndex('ux_users_email').on(t.email),
    uniqueIndex('ux_users_phone_number')
      .on(t.phoneNumber)
      .where(sql`deleted_at IS NULL AND phone_number IS NOT NULL`),
    // Not partial: the `users_role_id_roles_id_fk` check on a role delete and
    // the role-member lock read every member, deleted or not.
    index('idx_users_role_id').on(t.roleId),
    // The live-member counts per role (permissions list, users list), index-only:
    // 132 ms to about 15 ms for a page of 100 roles at 200k users.
    index('idx_users_role_id_live')
      .on(t.roleId)
      .where(sql`deleted_at IS NULL`),
    index('idx_users_name_folded_trgm')
      .using('gin', t.nameFolded.op('gin_trgm_ops'))
      .where(sql`deleted_at IS NULL`),
    index('idx_users_email_folded_trgm')
      .using('gin', t.emailFolded.op('gin_trgm_ops'))
      .where(sql`deleted_at IS NULL`),
    index('idx_users_created_at')
      .on(t.createdAt)
      .where(sql`deleted_at IS NULL`),
    index('idx_users_created_by')
      .on(t.createdBy)
      .where(sql`deleted_at IS NULL AND created_by IS NOT NULL`),
    check('chk_email_lowercase', sql`email = LOWER(email)`),
    check(
      'chk_failed_login_attempts_non_negative',
      sql`failed_login_attempts >= 0`
    ),
    check(
      'chk_deleted_user_inactive',
      sql`deleted_at IS NULL OR is_active = false`
    ),
    check(
      'chk_phone_number_format',
      sql`phone_number IS NULL OR phone_number ~ '^9665[0-9]{8}$'`
    ),
    // Phone-mode invariants:
    // - disabled: phone must never be set or verified.
    // - optional/required: a verified flag requires a present number.
    // eslint-disable-next-line unicorn/prefer-minimal-ternary -- two different constraints, not one constraint with a varying part
    ...(PHONE_NUMBER_MODE === 'disabled'
      ? [
          check(
            'chk_phone_disabled',
            sql`phone_number IS NULL AND phone_number_verified = false`
          ),
        ]
      : [
          check(
            'chk_phone_verified_requires_phone',
            sql`phone_number_verified = false OR phone_number IS NOT NULL`
          ),
        ]),
    ...(REQUIRE_ROLE_FOR_LOGIN
      ? [
          check(
            'chk_active_user_has_role',
            sql`deleted_at IS NOT NULL OR role_id IS NOT NULL`
          ),
        ]
      : []),
  ]
);

// Retention: `lib/maintenance/database.ts` deletes rows a grace period past
// `expiresAt`. Not a correctness boundary — every read filters on `expiresAt`.
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    expiresAt: timestamptz('expires_at').notNull(),
    token: varchar('token', { length: 500 }).notNull(),
    ipAddress: varchar('ip_address', { length: IP_ADDRESS_MAX }),
    userAgent: varchar('user_agent', { length: USER_AGENT_MAX }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // The permission cache `refreshRoleSessions` merges into.
    metadata: jsonb('metadata').$type<SessionMetadata>(),
    ...timestamps,
  },
  (t) => [
    index('idx_sessions_user_expires_created').on(
      t.userId,
      t.expiresAt,
      t.createdAt
    ),
    uniqueIndex('ux_sessions_token').on(t.token),
  ]
);

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    accountId: varchar('account_id', { length: 255 }).notNull(),
    // Project-owned: the Google identity path writes and checks it. Better
    // Auth never writes or reads it (it finds a credential account by
    // `provider_id` and user id), so the default is what lets the library's
    // own account inserts pass NOT NULL and `chk_credential_issuer`.
    issuer: varchar('issuer', { length: 255 })
      .notNull()
      .default(CREDENTIAL_ISSUER),
    providerId: providerId('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    password: varchar('password', { length: 255 }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('ux_accounts_provider_user').on(t.providerId, t.userId),
    uniqueIndex('ux_accounts_provider_account').on(t.providerId, t.accountId),
    index('idx_accounts_user_id').on(t.userId),
    check(
      'chk_password_hash_length',
      sql`password IS NULL OR char_length(password) >= 50`
    ),
    // Credential-provider records must have a password hash
    check(
      'chk_credential_password',
      sql`provider_id <> 'credential' OR password IS NOT NULL`
    ),
    // One issuer per provider, so `ux_accounts_provider_account` is also unique
    // over (issuer, account_id).
    //
    // Literals, not CREDENTIAL_PROVIDER_ID / CREDENTIAL_ISSUER: drizzle-kit
    // DROPS interpolated params from a check constraint, generating invalid DDL
    // that fails only when the migration is applied. Same reason the sibling
    // constraints above spell 'credential' out.
    check(
      'chk_credential_issuer',
      sql`provider_id <> 'credential' OR issuer = 'local:credential'`
    ),
    // Text comparison allows this check in the same migration transaction that adds the enum value.
    check(
      'chk_google_account',
      sql`provider_id::text <> 'google' OR (issuer = 'https://accounts.google.com' AND password IS NULL)`
    ),
  ]
);

/**
 * Better Auth's generic single-use key/value store, reached only through
 * `internalAdapter.{create,find,consume,delete}VerificationValue`.
 *
 * Carries three unrelated lifetimes keyed by `identifier`: `2fa-<random>` (the
 * pending challenge, value = user id), `2fa-attempts-<key>` (that challenge's
 * failure counter), and the passkey plugin's WebAuthn ceremonies. Trusted
 * devices are NOT here — they are ours, in `trusted_devices`.
 *
 * ⚠️ `identifier` is indexed but NOT unique. `consumeVerificationValue` returns
 * the latest row for an identifier, and the attempt counter is re-armed by
 * INSERTING a fresh row, so a unique index turns a concurrent 2FA retry into a
 * constraint violation.
 *
 * `value` is `text` because the passkey ceremony stores a JSON document whose
 * length the library decides.
 */
export const verifications = pgTable(
  'verifications',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    identifier: varchar('identifier', {
      length: VERIFICATION_IDENTIFIER_MAX,
    }).notNull(),
    value: text('value').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    ...timestamps,
  },
  (t) => [
    index('idx_verifications_identifier').on(t.identifier),
    index('idx_verifications_expires_at').on(t.expiresAt),
  ]
);

/**
 * The TOTP secret and the encrypted backup-code set, one row per user, written
 * only by the plugin's own endpoints.
 *
 * Both secrets are encrypted under `BETTER_AUTH_SECRET`, so rotating that key
 * strands every row here — the reason it has no rotation story in
 * `lib/env.server.ts`.
 *
 * ⚠️ The export name must match `TWO_FACTOR_TABLE` in
 * `lib/auth/two-factor/plugin.ts`: the adapter resolves the plugin's model as
 * `schema[modelName]`, and renaming one without the other makes every 2FA read
 * throw.
 *
 * ⚠️ A row here does NOT mean 2FA is on, and its absence does NOT mean it is
 * off: enabling OTP-only creates no row, which is why the plugin's lockout
 * columns below never engage for an OTP-only user.
 */
export const twoFactorCredentials = pgTable(
  'two_factor_credentials',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    secret: text('secret').notNull(),
    backupCodes: text('backup_codes').notNull(),
    // `false` until an enrolment code proves the authenticator, so an
    // unconfirmed secret is never a usable factor.
    verified: boolean('verified').default(false).notNull(),
    failedVerificationCount: integer('failed_verification_count')
      .default(0)
      .notNull(),
    lockedUntil: timestamptz('locked_until'),
    // Ours: when the user confirmed storing the current set. Until then the set
    // is never the factor a removal may leave (`removalStrandsTwoFactor`).
    backupCodesAcknowledgedAt: timestamptz('backup_codes_acknowledged_at'),
    /**
     * ⚠️ `backupCodesAcknowledgedSetId` names the set offered at sign-in. A first
     * set is offered only once acknowledged; a set replacing an offered one is
     * offered at once (`generateBackupCodes`). Every generation mints a new id,
     * so an acknowledgement naming an earlier set no longer matches.
     *
     * An id rather than a per-row counter: `/two-factor/disable` deletes this
     * row and the next generation recreates it, so a restarted counter would let
     * a stale tab's acknowledgement land on a set the user never saw. NULL until
     * the first generation.
     */
    backupCodesSetId: uuid('backup_codes_set_id'),
    backupCodesAcknowledgedSetId: uuid('backup_codes_acknowledged_set_id'),
    // How many of that set are unspent. An exhausted set is not recovery
    // material, and the encrypted blob cannot be counted without the key, so the
    // count is kept here. See `lib/auth/two-factor/backup-codes.ts` for who
    // writes it and which direction it fails in.
    backupCodesRemaining: integer('backup_codes_remaining')
      .default(0)
      .notNull(),
    /**
     * The highest TOTP time step this credential has ever accepted.
     *
     * RFC 6238 §5.2: a one-time password must be usable once, and a code stays
     * arithmetically valid for its whole period plus the ±1 window either side.
     * Advanced under a guarded UPDATE, so two requests holding the same code
     * cannot both claim it.
     *
     * `bigint` because a step is `floor(unixSeconds / 30)`; `number` mode is
     * safe because that value stays inside `Number.MAX_SAFE_INTEGER`.
     */
    lastTotpStep: bigint('last_totp_step', { mode: 'number' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('ux_two_factor_credentials_user').on(t.userId),
    check(
      'chk_two_factor_failed_count_non_negative',
      sql`failed_verification_count >= 0`
    ),
    check(
      'chk_two_factor_backup_codes_remaining_non_negative',
      sql`backup_codes_remaining >= 0`
    ),
  ]
);

/**
 * Which second factors a user has TURNED ON. Ours entirely: the plugin models
 * one boolean and re-derives the method list from server configuration, so
 * enabling OTP server-side would otherwise add an email/SMS fallback to every
 * user who deliberately enrolled only TOTP.
 *
 * **A row is INTENT, not capability.** A challenge offers the intersection of
 * three independent terms: server-enabled (`NEXT_PUBLIC_ENABLED_2FA_METHODS`),
 * user intent (this table), and capability (a verified TOTP secret, an
 * acknowledged backup-code set, a registered passkey, a verified contact).
 *
 * Keeping them separate is what makes a stale row harmless, and it is what the
 * "cannot remove your last method" rule counts — a transient capability loss
 * must not silently un-enrol anyone.
 *
 * `channel` carries where the user chose to receive codes, which is what lets a
 * passwordless sign-in compare possessions.
 */
export const twoFactorMethods = pgTable(
  'two_factor_methods',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    method: twoFactorMethod('method').notNull(),
    channel: otpChannel('channel'),
    // What an OTP row actually proves, derived from its transport exactly as
    // `verification_sessions.contact_kind` is. `sms` and `whatsapp` reach one
    // phone, so they are ONE enrolment with a delivery preference, while email
    // is a second, independent one. Generated, so no insert can contradict it.
    contactKind: text('contact_kind').generatedAlwaysAs(
      sql`CASE WHEN channel IS NULL THEN NULL WHEN channel = 'email' THEN 'email' ELSE 'phone' END`
    ),
    // The method the challenge routes to first. At most one row per user, and
    // only ever a reorder WITHIN what the user has enrolled.
    isDefault: boolean('is_default').default(false).notNull(),
    ...timestamps,
  },
  (t) => [
    // ⚠️ Two partial indexes, not one over `(user_id, method)`: a user may hold
    // an OTP enrolment per CONTACT KIND — email and phone are different
    // possessions — but only one row of every other method. Both conflict
    // targets in `recordMethodIntent`'s upsert must stay in step with these two
    // predicates.
    //
    // ⚠️ None of the three serves `WHERE user_id = $1`, which every sign-in
    // runs (`readEnrolment`); `idx_two_factor_methods_user` does.
    index('idx_two_factor_methods_user').on(t.userId),
    uniqueIndex('ux_two_factor_methods_user_otp_contact')
      .on(t.userId, t.contactKind)
      .where(sql`method = 'otp'`),
    uniqueIndex('ux_two_factor_methods_user_method')
      .on(t.userId, t.method)
      .where(sql`method <> 'otp'`),
    uniqueIndex('ux_two_factor_methods_default')
      .on(t.userId)
      .where(sql`is_default`),
    // An equivalence so neither direction can drift: no channel on a TOTP row,
    // and no OTP row without a destination to send to.
    check(
      'chk_two_factor_method_channel',
      sql`(method = 'otp') = (channel IS NOT NULL)`
    ),
  ]
);

/**
 * WebAuthn credentials, used in this deployment ONLY as a second factor.
 *
 * ⚠️ The plugin's own authentication endpoints
 * (`/passkey/generate-authenticate-options`, `/passkey/verify-authentication`)
 * must stay absent from `BETTER_AUTH_ENDPOINTS`: they resolve a credential by
 * `credentialID` alone and issue a session to whoever owns it. The second factor
 * is proven through `/two-factor/passkey/*`, which binds the assertion to the
 * pending challenge's user.
 *
 * `aaguid` identifies the authenticator MODEL, not the device or the user.
 */
export const passkeys = pgTable(
  'passkeys',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: NAME_MAX }),
    publicKey: text('public_key').notNull(),
    credentialID: varchar('credential_id', {
      length: CREDENTIAL_ID_MAX,
    }).notNull(),
    counter: integer('counter').default(0).notNull(),
    deviceType: varchar('device_type', { length: 32 }).notNull(),
    backedUp: boolean('backed_up').default(false).notNull(),
    transports: varchar('transports', { length: 255 }),
    aaguid: varchar('aaguid', { length: 64 }),
    ...timestamps,
  },
  (t) => [
    // Unique, not indexed: a duplicate would make which account an assertion
    // proves depend on row order.
    uniqueIndex('ux_passkeys_credential_id').on(t.credentialID),
    index('idx_passkeys_user_id').on(t.userId),
    check('chk_passkeys_counter_non_negative', sql`counter >= 0`),
  ]
);

/**
 * Devices allowed to skip the second factor, and the ONLY mechanism in this
 * application that does so. Entirely ours — see `lib/auth/two-factor/trusted-device.ts`.
 *
 * `trustIdentifier` is the random half of the signed cookie, whose other half is
 * an HMAC over `<userId>!<trustIdentifier>`, so the cookie alone does not let a
 * holder name a different user's row.
 *
 * Revoked by the user from settings, and by every credential rotation
 * (`lib/auth/session/rotation.ts`).
 */
export const trustedDevices = pgTable(
  'trusted_devices',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    trustIdentifier: varchar('trust_identifier', {
      length: VERIFICATION_IDENTIFIER_MAX,
    }).notNull(),
    userAgent: varchar('user_agent', { length: USER_AGENT_MAX }),
    ipAddress: varchar('ip_address', { length: IP_ADDRESS_MAX }),
    lastUsedAt: timestamptz('last_used_at').defaultNow().notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('ux_trusted_devices_identifier').on(t.trustIdentifier),
    index('idx_trusted_devices_user').on(t.userId, t.expiresAt),
    // Leading `expires_at`, for the retention sweep, which filters on it alone.
    // `idx_trusted_devices_user` cannot serve that scan: its leading column is
    // `user_id`.
    index('idx_trusted_devices_expires_at').on(t.expiresAt),
  ]
);

/**
 * The media library's tree. Pure organisation: a folder carries no visibility
 * and no object-store counterpart, so renaming or moving one is a single
 * `UPDATE` and no URL changes.
 *
 * Depth (≤ `FOLDER_MAX_DEPTH`) and fan-out (≤ `FOLDER_MAX_CHILDREN`) are
 * enforced in `lib/media/folders.ts` under `lockTree`, the transaction advisory
 * lock every structural writer takes — a CHECK cannot see other rows, and the
 * root has no parent row to lock.
 */
export const folders = pgTable(
  'folders',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    parentId: uuid('parent_id').references((): AnyPgColumn => folders.id),
    name: varchar('name', { length: FOLDER_NAME_MAX }).notNull(),
    createdBy: uuid('created_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    nameFolded: foldedText('name_folded', 'name'),
    ...timestamps,
  },
  (t) => [
    index('idx_folders_name_folded_trgm').using(
      'gin',
      t.nameFolded.op('gin_trgm_ops')
    ),
    // Case-insensitive within a parent; two partial indexes because NULLs are
    // distinct to a unique index, so one over `(parent_id, lower(name))` would
    // admit any number of root folders with the same name.
    uniqueIndex('ux_folders_parent_name')
      .on(t.parentId, sql`lower(${t.name})`)
      .where(sql`parent_id IS NOT NULL`),
    uniqueIndex('ux_folders_root_name')
      .on(sql`lower(${t.name})`)
      .where(sql`parent_id IS NULL`),
    index('idx_folders_parent').on(t.parentId),
    check(
      'chk_folders_name',
      sql`name = btrim(name) AND name <> '' AND position('/' in name) = 0`
    ),
    check('chk_folders_not_self', sql`parent_id IS NULL OR parent_id <> id`),
  ]
);

/**
 * One row per stored object, in whichever bucket `bucket_type` names, under the
 * key `m/<yyyy>/<mm>/<id>.<ext>` — the same key in both buckets, so a
 * visibility change never changes the path component of a URL.
 *
 * `(id, status)` is UNIQUE so that a referencing table can declare
 * `foreign key (file_id, file_status) references files (id, status)` with a
 * `file_status` column fixed to `'active'`. That composite FK is what makes
 * deletion safe without a transaction open across the object store: marking a
 * row `deleting` fails while any referrer exists, and a referrer cannot be
 * created against a row that is not `active`. Every referrer in a project MUST
 * use that shape and be listed in `lib/media/usage-sources.ts`.
 *
 * A `pending` row past its TTL is swept by `lib/maintenance/database.ts` together with its
 * object. A row is `pending` between the insert and the object write's
 * confirmation (library uploads), or until an entity form claims it
 * (`claimFiles`). A `deleting` row is one whose delete has committed to going
 * ahead; the sweep finishes it if the request that started it did not.
 */
export const files = pgTable(
  'files',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    r2Key: varchar('r2_key', { length: URL_MAX }).notNull(),
    bucketType: bucketType('bucket_type').notNull(),
    status: fileStatus('status').notNull().default('pending'),
    kind: fileKind('kind').notNull(),
    transition: fileTransition('transition'),
    /**
     * Which ATTEMPT owns the transition above.
     *
     * The marker alone is a value, not an identity, and two actors legitimately
     * write the same value: the request performing a publish, and the sweep
     * recovering one it believes was abandoned. Re-reading the marker before an
     * external delete is a check, not a fence — the flip can land while that
     * delete is in flight, leaving an active row with neither object. Every
     * destructive step is guarded on still holding this token, so exactly one of
     * the two proceeds.
     *
     * NULL exactly when `transition` is NULL (`chk_files_transition_owner`).
     */
    transitionId: uuid('transition_id'),
    /**
     * How many times a caller that could NOT claim the row has asked whoever
     * owns it to delete the copy in the bucket the row does not name.
     *
     * A losing caller has a copy to remove and no marker to hand it to. Bumping
     * this in the same statement that fails to claim is what makes the demand
     * durable: the owner reads the counter before it issues its delete and may
     * only clear its marker while the value is unchanged, so a copy that landed
     * during that delete cannot be forgotten by the clear that follows it.
     * Monotonic — the value itself means nothing, only that it moved.
     */
    cleanupRequests: integer('cleanup_requests').notNull().default(0),
    folderId: uuid('folder_id').references(() => folders.id),
    displayName: varchar('display_name', {
      length: MEDIA_DISPLAY_NAME_MAX,
    }).notNull(),
    mimeType: varchar('mime_type', { length: 100 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    // Hex. Verifies a cross-bucket copy (an R2 ETag is not a content hash for a
    // multipart object) and is the hook for any future duplicate detection.
    sha256: varchar('sha256', { length: 64 }),
    width: integer('width'),
    height: integer('height'),
    blurhash: varchar('blurhash', { length: 100 }),
    uploadedBy: uuid('uploaded_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    // Stamped by the retention sweep when the file is active, in no folder and
    // referenced by no registered owner; cleared when it is filed or linked.
    // `UNFILED_RETENTION_DAYS` (`lib/media/lifecycle.ts`) after the stamp the
    // sweep deletes the file.
    unfiledAt: timestamptz('unfiled_at'),
    displayNameFolded: foldedText('display_name_folded', 'display_name'),
    ...timestamps,
  },
  (t) => [
    // Partial: the library lists active files only.
    index('idx_files_display_name_active_folded_trgm')
      .using('gin', t.displayNameFolded.op('gin_trgm_ops'))
      .where(sql`status = 'active'`),
    // A folder's active-file count and bytes, index-only (`FOLDER_FIGURES`,
    // `subtreeTotals` in `lib/media/folders.ts`).
    index('idx_files_folder_active')
      .on(t.folderId, t.sizeBytes)
      .where(sql`status = 'active'`),
    index('idx_files_uploaded_by').on(t.uploadedBy),
    uniqueIndex('ux_files_r2_key').on(t.r2Key),
    unique('ux_files_id_status').on(t.id, t.status),
    index('idx_files_unfiled')
      .on(t.unfiledAt)
      .where(sql`unfiled_at IS NOT NULL`),
    index('idx_files_folder_created').on(t.folderId, t.createdAt, t.id),
    // The whole library's default order (`scope=all`), which the per-folder
    // index cannot serve: without it every page read the whole table.
    index('idx_files_active_created')
      .on(t.createdAt, t.id)
      .where(sql`status = 'active' AND folder_id IS NOT NULL`),
    // The sweep's two predicates: pending rows by age, deleting rows by age.
    index('idx_files_status_created')
      .on(t.status, t.createdAt)
      .where(sql`status <> 'active'`),
    index('idx_files_transition')
      .on(t.transition, t.updatedAt)
      .where(sql`transition IS NOT NULL`),
    // The token exists exactly while a transition does, so neither an
    // unowned saga nor an orphaned token can be written by any path.
    check(
      'chk_files_transition_owner',
      sql`(transition IS NULL) = (transition_id IS NULL)`
    ),
    check('chk_size_bytes_positive', sql`size_bytes >= 0`),
    check('chk_width_positive', sql`width IS NULL OR width > 0`),
    check('chk_height_positive', sql`height IS NULL OR height > 0`),
    check(
      'chk_files_sha256_hex',
      sql`sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'`
    ),
  ]
);

/**
 * Objects that must leave the store, and have no `files` row left to carry the
 * demand.
 *
 * One situation reaches this, and it is the one the transition token cannot
 * cover. A publish whose saga `retryTransitions` took over lands its copy AFTER
 * an ordinary delete has swept that bucket and removed the row. The writer
 * notices and deletes what it wrote (`removeStaleCopy` in
 * `lib/media/visibility.ts`) — but a refused delete, or a public URL the edge
 * cache would not drop, then has nowhere to go: the transition marker, the
 * cleanup counter and the `deleting` status all lived on the row that is gone.
 * `ux_files_r2_key` proves the key belongs to nobody; it does not remember that
 * removing it is still owed.
 *
 * Deliberately NOT a `files` row. A row there asserts a display name, a kind, a
 * size and an uploader, none of which is true of anything any more, and it would
 * resurrect a primary key the audit trail has already recorded a DELETE for.
 *
 * Written BEFORE the delete is attempted and removed only once it has succeeded,
 * so a crash in between leaves the demand rather than losing the object. Drained
 * by `sweepOrphanedObjects`: an attempt that fails reports the retention sweep
 * `degraded`, and rows a bounded pass never reached report `hasMore`.
 *
 * `updated_at` doubles as the drain's queue position — it takes the least
 * recently touched rows and restamps whatever it could not finish, so a failing
 * prefix cannot hold the batch against the work behind it.
 */
export const orphanedObjects = pgTable(
  'orphaned_objects',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    r2Key: varchar('r2_key', { length: URL_MAX }).notNull(),
    bucketType: bucketType('bucket_type').notNull(),
    /**
     * How many writers have recorded this same leftover.
     *
     * The unique index identifies the OBJECT; it does not identify which write
     * a successful delete covered. Two abandoned writers can hold a copy of the
     * same key in the same bucket, and the second one's demand arrives while
     * the first one's delete is already in flight — so the first one's clear
     * would remove the retry the second was promised and the object would be
     * owed to nobody. Every enqueue advances this, and every clear is refused
     * unless the value is still the one its own enqueue saw. Monotonic — the
     * value itself means nothing, only that it moved. Same fence as
     * `files.cleanupRequests`, for the same reason.
     */
    cleanupRequests: integer('cleanup_requests').notNull().default(0),
    ...timestamps,
  },
  (t) => [
    // One ROW per object, however many writers demand it; `cleanup_requests`
    // is what counts the demands on it.
    uniqueIndex('ux_orphaned_objects_key_bucket').on(t.r2Key, t.bucketType),
  ]
);

/**
 * Retention: NOTHING deletes from this table, and that is a decision, not a gap.
 * Either reason alone is sufficient:
 *
 * 1. **It is the trail everything else is measured against.** The
 *    `verification_sessions` sweep is only safe because every flow that consumes
 *    a proof writes its row here — contact change, password reset, passwordless
 *    sign-in.
 * 2. **`userId` is `onDelete: 'restrict'`**, so these rows also pin a
 *    soft-deleted user's identity in place. See `users.deletedAt`.
 *
 * If volume ever forces the issue, partition with `pg_partman` and detach cold
 * partitions, or archive to R2 before deletion — never a bare `DELETE`.
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    userId: uuid('user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    userEmail: varchar('user_email', { length: EMAIL_MAX }).notNull(),
    tableName: varchar('table_name', { length: 50 }).notNull(),
    recordId: varchar('record_id', { length: 100 }).notNull(),
    action: auditLogAction('action').notNull(),
    oldData: jsonb('old_data'),
    newData: jsonb('new_data'),
    changedFields: jsonb('changed_fields'),
    ipAddress: varchar('ip_address', { length: IP_ADDRESS_MAX }),
    userAgent: varchar('user_agent', { length: USER_AGENT_MAX }),
    apiPath: varchar('api_path', { length: API_PATH_MAX }),
    createdAt: createdAt(),
  },
  (t) => [index('idx_audit_logs_table_record').on(t.tableName, t.recordId)]
);

/** How a run ended; `degraded` returned, but left undone what it was asked to do. */
export type JobRunStatus = 'ok' | 'degraded' | 'failed';

/**
 * The last run of each scheduled job, one row a name, written only while
 * `OPERATIONS_MONITOR` is on: `lib/maintenance/runs.ts` tells from it what
 * failed or never came. Part of the schema either way, because `db:migrate`
 * knows nothing of a deployment's switches.
 */
export const jobRuns = pgTable(
  'job_runs',
  {
    name: varchar('name', { length: 64 }).primaryKey(),
    /** When it was first scheduled, for one that has not run yet. */
    registeredAt: timestamptz('registered_at').defaultNow().notNull(),
    lastRunAt: timestamptz('last_run_at'),
    lastOkAt: timestamptz('last_ok_at'),
    lastStatus: varchar('last_status', { length: 10 }).$type<JobRunStatus>(),
    errorClass: varchar('error_class', { length: 100 }),
    durationMs: integer('duration_ms'),
  },
  () => [
    check(
      'chk_job_runs_status',
      sql`last_status IN ('ok', 'degraded', 'failed')`
    ),
  ]
);

export const roles = pgTable(
  'roles',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    roleName: varchar('role_name', { length: ROLE_NAME_MAX })
      .notNull()
      .unique('ux_roles_role_name'),
    description: varchar('description', { length: ROLE_DESCRIPTION_MAX }),
    isActive: boolean('is_active').default(true).notNull(),
    scope: roleScope('scope').notNull().default(ROLE_SCOPE.STANDARD),
    createdBy: uuid('created_by').references((): AnyPgColumn => users.id, {
      onDelete: 'set null',
    }),
    roleNameFolded: foldedText('role_name_folded', 'role_name'),
    descriptionFolded: foldedText('description_folded', 'description'),
    ...timestamps,
  },
  (t) => [
    index('idx_roles_role_name_folded_trgm').using(
      'gin',
      t.roleNameFolded.op('gin_trgm_ops')
    ),
    index('idx_roles_description_folded_trgm')
      .using('gin', t.descriptionFolded.op('gin_trgm_ops'))
      .where(sql`description_folded IS NOT NULL`),
    index('idx_roles_scope_active_created').on(
      t.scope,
      t.isActive,
      t.createdAt
    ),
    index('idx_roles_created_by')
      .on(t.createdBy)
      .where(sql`created_by IS NOT NULL`),
    check(
      'chk_custom_prefix_scope',
      sql.raw(
        `(role_name ILIKE '${CUSTOM_ROLE_VALUE}-%' AND scope = '${CUSTOM_ROLE_VALUE}') OR (role_name NOT ILIKE '${CUSTOM_ROLE_VALUE}-%' AND scope <> '${CUSTOM_ROLE_VALUE}')`
      )
    ),
  ]
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    pageName: pageName('page_name').notNull(),
    permissions: jsonb('permissions').$type<PermissionActions>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    // No `(role_id)` index: it is a strict PREFIX of the unique index below,
    // which serves every role-keyed read and the per-page upsert's conflict
    // target alike, so a second one only costs a write and the storage.
    uniqueIndex('ux_role_permissions_role_page').on(t.roleId, t.pageName),
  ]
);

export const verificationSessions = pgTable(
  'verification_sessions',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Delivery transport of the most recent code. Informational after the fact:
    // nothing reads it to decide behaviour, and it is NOT part of the key.
    channel: otpChannel('channel').notNull(),
    // What is actually being proven. sms and whatsapp reach the same phone, so
    // they must share one send cycle, verify budget and block; switching
    // transport must reset none of them. Generated, so no INSERT can produce a
    // row whose kind contradicts its channel.
    contactKind: text('contact_kind')
      .notNull()
      .generatedAlwaysAs(
        sql`CASE WHEN channel = 'email' THEN 'email' ELSE 'phone' END`
      ),
    identifier: varchar('identifier', { length: OTP_IDENTIFIER_MAX }).notNull(),
    // Binds the session to a single reason so a code proven for one purpose can
    // never authorize a different sensitive action.
    purpose: otpPurpose('purpose').notNull().default('verify_contact'),
    // For change_email / change_phone: the NEW contact whose ownership is being
    // proven and which is committed to the user on success. NULL for every
    // other purpose (the target is the user's existing contact in `identifier`).
    targetIdentifier: varchar('target_identifier', {
      length: OTP_IDENTIFIER_MAX,
    }),
    attemptNumber: integer('attempt_number').notNull().default(0),
    verifyAttemptNumber: integer('verify_attempt_number').notNull().default(0),
    // Failed verifies in a 24h window ANCHORED at verifyAttemptWindowStart —
    // a fixed window, not a rolling one: every failure on this row ages out
    // together when the anchor passes 24h. Unlike verifyAttemptNumber it is
    // NOT reset on resend, which closes the send-cycle-reset bypass. It lives
    // on the proof row, so it is also lost when the row is deleted (a
    // verify_contact success, or a credential rotation).
    verifyAttemptDaily: integer('verify_attempt_daily').notNull().default(0),
    verifyAttemptWindowStart: timestamptz('verify_attempt_window_start')
      .notNull()
      .defaultNow(),
    lastSentAt: timestamptz('last_sent_at'),
    nextAllowedAt: timestamptz('next_allowed_at'),
    isBlocked: boolean('is_blocked').notNull().default(false),
    blockedUntil: timestamptz('blocked_until'),
    // Single-use proof lifecycle for sensitive-action OTPs (change_email/phone).
    // `verifiedAt` is stamped when the code matches; `consumedAt` when the proof
    // is spent to commit the action. Both are written in the SAME transaction as
    // the action, so there is no verify→action replay window.
    verifiedAt: timestamptz('verified_at'),
    consumedAt: timestamptz('consumed_at'),
    ...timestamps,
  },
  (t) => [
    // One in-flight session per (user, CONTACT KIND, purpose). Keyed on the
    // contact kind, not the transport, so sms and whatsapp for one phone share
    // a single cycle, block and verify budget. `purpose` stays in the key or a
    // change_email send would clobber an in-flight verify_contact code. The
    // send upsert's onConflict target MUST match this key.
    uniqueIndex('ux_verification_sessions_user_contact_purpose').on(
      t.userId,
      t.contactKind,
      t.purpose
    ),
    check('chk_attempt_number_non_negative', sql`attempt_number >= 0`),
    check(
      'chk_attempt_number_max',
      sql.raw(`attempt_number <= ${OTP_MAX_ATTEMPTS}`)
    ),
    check(
      'chk_verify_attempt_number_max',
      sql.raw(`verify_attempt_number <= ${OTP_MAX_VERIFY_ATTEMPTS}`)
    ),
    check(
      'chk_verify_attempt_daily_max',
      sql.raw(`verify_attempt_daily <= ${OTP_MAX_DAILY_VERIFY_ATTEMPTS}`)
    ),
    check(
      'chk_verify_attempt_number_non_negative',
      sql`verify_attempt_number >= 0`
    ),
    check(
      'chk_verify_attempt_daily_non_negative',
      sql`verify_attempt_daily >= 0`
    ),
    check(
      'chk_blocked_has_until',
      sql`is_blocked = false OR blocked_until IS NOT NULL`
    ),
    check(
      'chk_unblocked_no_until',
      sql`is_blocked = true OR blocked_until IS NULL`
    ),
    // A target identifier exists iff the purpose is a contact-change. Keeps the
    // "new contact to commit" coherent with the reason it was collected.
    check(
      'chk_change_purpose_has_target',
      sql`(purpose IN ('change_email', 'change_phone')) = (target_identifier IS NOT NULL)`
    ),
    // consumedAt cannot precede verifiedAt existing — a proof must be verified
    // before it can be spent.
    check(
      'chk_consumed_requires_verified',
      sql`consumed_at IS NULL OR verified_at IS NOT NULL`
    ),
  ]
);

export const verificationCodes = pgTable(
  'verification_codes',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => verificationSessions.id, { onDelete: 'cascade' }),
    // Stored as a keyed HMAC envelope via hashOtpCode, never plaintext.
    code: varchar('code', { length: 255 }).notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('ux_verification_codes_session').on(t.sessionId)]
);

/**
 * The anonymous purposes' codes (`ANONYMOUS_PURPOSES`, `lib/otp/challenge.ts`),
 * one per proof row and requesting browser, so a stranger's sends and guesses
 * spend their own code and never the owner's. The proof row stays the record of
 * what was proven; `verification_codes` keeps the other purposes.
 */
export const otpChallenges = pgTable(
  'otp_challenges',
  {
    id: uuid('id').primaryKey().$defaultFn(generateId),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => verificationSessions.id, { onDelete: 'cascade' }),
    // SHA-256 of the requester cookie, so a read of this table cannot be
    // replayed as a browser's binding.
    requester: varchar('requester', { length: 64 }).notNull(),
    // Stored as a keyed HMAC envelope via hashOtpCode, never plaintext.
    code: varchar('code', { length: 255 }).notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    guesses: integer('guesses').notNull().default(0),
    nextAllowedAt: timestamptz('next_allowed_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('ux_otp_challenges_session_requester').on(
      t.sessionId,
      t.requester
    ),
    index('idx_otp_challenges_expires_at').on(t.expiresAt),
    check('chk_otp_challenges_guesses_non_negative', sql`guesses >= 0`),
    check(
      'chk_otp_challenges_guesses_max',
      sql.raw(`guesses <= ${OTP_MAX_CHALLENGE_GUESSES}`)
    ),
  ]
);

// `users` (on sessions and accounts) and `accountss` are the keys Better Auth's
// Drizzle adapter derives for its native joins; renaming one fails every
// sign-in and session read.
export const usersRelations = relations(users, ({ one, many }) => ({
  role: one(roles, {
    fields: [users.roleId],
    references: [roles.id],
  }),
  accountss: many(accounts),
}));

export const rolesRelations = relations(roles, ({ many }) => ({
  rolePermissions: many(rolePermissions),
}));

export const rolePermissionsRelations = relations(
  rolePermissions,
  ({ one }) => ({
    role: one(roles, {
      fields: [rolePermissions.roleId],
      references: [roles.id],
    }),
  })
);

export const sessionsRelations = relations(sessions, ({ one }) => ({
  users: one(users, {
    fields: [sessions.userId],
    references: [users.id],
  }),
}));

export const accountsRelations = relations(accounts, ({ one }) => ({
  users: one(users, {
    fields: [accounts.userId],
    references: [users.id],
  }),
}));

export type AuditAction = (typeof auditLogAction.enumValues)[number];
export type File = typeof files.$inferSelect;
