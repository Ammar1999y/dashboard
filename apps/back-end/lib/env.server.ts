import path from 'node:path';

import { validatePasswordPepperConfiguration } from '@/lib/auth/password/pepper';
import {
  isPlaceholderSecret,
  MIN_DISTINCT_SECRET_SYMBOLS,
} from '@/lib/crypto/keyring';
import { validateOtpKeyConfiguration } from '@/lib/otp/key';
import { R2_PRIVATE_BUCKET, R2_PUBLIC_BUCKET } from '@/lib/r2/buckets';
import { R2_ENDPOINT } from '@/lib/r2/endpoint';
import { R2_PUBLIC_URL } from '@/lib/r2/public-url';
import { operationsMonitorVerdict, rateLimitVerdict } from '@/lib/startup';

import { logLine } from '@/utils/log';
import { missingServerEnvMessage } from '@/utils/missing-env';

/**
 * Throws at load, so any graph that reaches this module refuses to start on a
 * misconfigured deployment instead of failing on the first request that reads
 * an unset variable.
 *
 * ⚠️ `tests/unit/env-secret.test.ts` extracts every single-quoted string from
 * this array and `REQUIRED_IN_PRODUCTION`, comments included.
 */
const REQUIRED_SERVER_ENV = [
  'DATABASE_URL',
  'PASSWORD_PEPPER_ACTIVE_ID',
  'PASSWORD_PEPPER_KEYRING',
  // The OTP MAC key. Required unconditionally, like the pepper: without it every
  // OTP send throws at hash time, so a "start now, configure later" deployment
  // is a silently broken one.
  'OTP_HMAC_ACTIVE_ID',
  'OTP_HMAC_KEYRING',
] as const;

/**
 * Production only. Turnstile falls back to Cloudflare's published test secret
 * in development, so contributors can run without every credential.
 * `SQLITE_MAINTENANCE_TOKEN` gates the readiness probe, so without it a
 * production container never becomes healthy; failing at boot says so once
 * instead of through a restart loop.
 */
const REQUIRED_IN_PRODUCTION = [
  'TURNSTILE_SECRET_KEY',
  'SQLITE_MAINTENANCE_TOKEN',
] as const;

const R2_CREDENTIALS = [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
] as const;

/** The other R2 variables are trimmed where they are read. */
const R2_SENT_VERBATIM = [
  ...R2_CREDENTIALS,
  'CLOUDFLARE_ZONE_ID',
  'CLOUDFLARE_CACHE_PURGE_TOKEN',
] as const;

/**
 * The object-store contract, as rules rather than a flat required list.
 *
 * Each bucket is optional on its own — a deployment may hold only public media
 * or only private files — but the combinations that cannot work are refused at
 * boot rather than on the first upload, which is failing in front of a user:
 *
 * - a bucket named with no credentials to reach it;
 * - a public bucket with no `R2_PUBLIC_URL`, whose objects nobody could load;
 * - no bucket at all in production, where every upload path would 422;
 * - one half of the cache-purge pair, which would look configured and do nothing;
 * - one bucket under both names, where a publish would copy an object onto
 *   itself and then delete the only copy;
 * - an `R2_PUBLIC_URL` that is not an https origin (`lib/r2/public-url.ts`);
 * - whitespace around a value sent verbatim, which R2 answers with a signature
 *   or authentication error that names neither the variable nor the cause;
 * - an `R2_ENDPOINT` that is not an origin, or any `R2_ENDPOINT` in production
 *   (`lib/r2/endpoint.ts`).
 *
 * Only the presence rules are production-gated. The shape rules run in every
 * environment, because a malformed value is wrong everywhere.
 */
function r2ConfigurationErrors(production: boolean): string[] {
  const errors: string[] = [];
  const publicBucket = R2_PUBLIC_BUCKET;
  const privateBucket = R2_PRIVATE_BUCKET;
  const publicUrl = R2_PUBLIC_URL.state !== 'unset';

  if (R2_PUBLIC_URL.state === 'invalid')
    errors.push(
      'R2_PUBLIC_URL must be an https origin with no path, query, fragment or credentials, e.g. "https://media.example.com"'
    );
  else if (
    production &&
    R2_PUBLIC_URL.state === 'valid' &&
    R2_PUBLIC_URL.hostname.endsWith('.r2.dev')
  )
    // A warning, not a refusal: the URL works, Cloudflare only documents it as
    // rate-limited and for development. Refusing would block a deploy over a
    // capacity concern; saying nothing would hide it.
    logLine('warn', {
      msg: 'r2.public-url is an r2.dev development URL',
      detail:
        'Cloudflare rate-limits r2.dev and documents it as non-production. Attach a custom domain to the public bucket.',
    });

  const zoneId = process.env.CLOUDFLARE_ZONE_ID;
  const purgeToken = process.env.CLOUDFLARE_CACHE_PURGE_TOKEN;
  if (Boolean(zoneId) !== Boolean(purgeToken))
    errors.push(
      'CLOUDFLARE_ZONE_ID and CLOUDFLARE_CACHE_PURGE_TOKEN must be set together, or both left unset'
    );
  else if (production && publicUrl && !zoneId)
    // A warning, not a refusal: an uncached public origin needs no purge, and
    // this cannot tell one from a cached custom domain. On a cached one,
    // unpublish answers 200 while the edge keeps serving the immutable bytes for
    // up to a year. Production only, because several tests assert the exact set
    // of diagnostics a boot produces.
    logLine('warn', {
      msg: 'media.cache-purge is not configured',
      detail:
        'R2_PUBLIC_URL is set without CLOUDFLARE_ZONE_ID and CLOUDFLARE_CACHE_PURGE_TOKEN. Unpublishing or deleting a public file removes the origin object only; a cached edge copy stays readable for its full max-age (one year). Set the purge pair, or confirm this origin is uncached.',
    });

  for (const key of R2_SENT_VERBATIM) {
    const value = process.env[key];
    if (value !== value?.trim())
      errors.push(`${key} has leading or trailing whitespace; remove it`);
  }

  if (publicBucket && privateBucket && publicBucket === privateBucket)
    errors.push(
      'R2_PUBLIC_BUCKET and R2_PRIVATE_BUCKET must name different buckets'
    );

  if (R2_ENDPOINT.state === 'invalid')
    errors.push(
      'R2_ENDPOINT must be an http or https origin with no path, query, fragment or credentials'
    );

  if (!production) return errors;

  if (R2_ENDPOINT.state !== 'unset')
    errors.push(
      'R2_ENDPOINT is a development and test override; unset it in production'
    );

  if (!publicBucket && !privateBucket)
    errors.push(
      'At least one of R2_PUBLIC_BUCKET or R2_PRIVATE_BUCKET is required'
    );
  if (publicBucket && !publicUrl)
    errors.push('R2_PUBLIC_URL is required when R2_PUBLIC_BUCKET is set');
  if (publicBucket || privateBucket)
    for (const key of R2_CREDENTIALS)
      if (!process.env[key])
        errors.push(`${key} is required when an R2 bucket is configured`);

  return errors;
}

/** The value Better Auth falls back to when no secret is configured. */
const BETTER_AUTH_DEFAULT_SECRET = 'better-auth-secret-12345678901234567890';

/**
 * Better Auth only WARNS below 32 characters and continues, so a one-character
 * secret would sign real sessions. This and the placeholder check are floors,
 * not a strength test: nothing can prove randomness.
 */
const BETTER_AUTH_SECRET_MIN_LENGTH = 32;

/**
 * This project's signing-secret contract: `BETTER_AUTH_SECRET`, and only that.
 *
 * Evaluated only in production.
 *
 * Better Auth's `BETTER_AUTH_SECRETS` keyring and `AUTH_SECRET` fallback are
 * unsupported until rotation has its own design and tests. The keyring is
 * REJECTED rather than ignored because Better Auth gives it precedence, so a
 * stray value would silently take over signing from the validated variable.
 *
 * Better Auth rejects a missing or default secret only where it is
 * constructed, and a build that evaluates the module graph prints that and
 * still exits 0; this makes it fatal.
 *
 * No environment value, or any slice of one, may appear in these messages:
 * build logs are widely readable. `lib/auth/index.ts` passes no
 * `betterAuth({ secret })`; if it ever does, this check has to move.
 */
function betterAuthSecretError(): string | null {
  if (process.env.BETTER_AUTH_SECRETS !== undefined)
    return 'BETTER_AUTH_SECRETS is not supported by this project (it would take precedence over BETTER_AUTH_SECRET). Unset it and use BETTER_AUTH_SECRET.';

  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret?.trim()) return missingServerEnvMessage(['BETTER_AUTH_SECRET']);

  // Rejected, not trimmed. Better Auth signs with the value verbatim, so padding
  // silently becomes part of the key — and comparing the untrimmed value against
  // the known default let a padded copy of it through.
  // eslint-disable-next-line security/detect-possible-timing-attacks -- compares the value against its own trimmed form at startup; no second party and no request path, so there is nothing to observe
  if (secret !== secret.trim())
    return 'BETTER_AUTH_SECRET has leading or trailing whitespace; remove it (the value is used verbatim as the signing key)';

  // eslint-disable-next-line security/detect-possible-timing-attacks -- not a credential comparison: both sides are public (the value is a published library placeholder), it runs once at startup, and it is never reached by a request, so there is no observable oracle
  if (secret === BETTER_AUTH_DEFAULT_SECRET)
    return 'BETTER_AUTH_SECRET is set to the Better Auth default value and must be replaced';

  if (secret.length < BETTER_AUTH_SECRET_MIN_LENGTH)
    return `BETTER_AUTH_SECRET must be at least ${BETTER_AUTH_SECRET_MIN_LENGTH} characters; generate one with "openssl rand -base64 32"`;

  if (isPlaceholderSecret(secret))
    return `BETTER_AUTH_SECRET is a placeholder, not a random secret: it has fewer than ${MIN_DISTINCT_SECRET_SYMBOLS} distinct characters; generate one with "openssl rand -base64 32"`;

  return null;
}

/** `TURNSTILE_SITEVERIFY_URL`, the stand-in `lib/captcha.ts` posts to. */
function siteverifyOverrideError(production: boolean): string | null {
  const value = process.env.TURNSTILE_SITEVERIFY_URL;
  if (!value) return null;
  if (production)
    return 'TURNSTILE_SITEVERIFY_URL is a development and test override; unset it in production';
  const url = URL.parse(value);
  return url && (url.protocol === 'http:' || url.protocol === 'https:')
    ? null
    : 'TURNSTILE_SITEVERIFY_URL must be an http or https URL';
}

function assertEnv(): void {
  const missing: string[] = [];

  for (const key of REQUIRED_SERVER_ENV)
    if (!process.env[key]) missing.push(key);

  const production = process.env.NODE_ENV === 'production';
  if (production) {
    for (const key of REQUIRED_IN_PRODUCTION)
      if (!process.env[key]) missing.push(key);

    const secretError = betterAuthSecretError();
    if (secretError) throw new Error(secretError);
  }

  if (missing.length > 0) throw new Error(missingServerEnvMessage(missing));

  const siteverifyError = siteverifyOverrideError(production);
  if (siteverifyError) throw new Error(siteverifyError);

  const r2Errors = r2ConfigurationErrors(production);
  if (r2Errors.length > 0)
    throw new Error(`Object store configuration: ${r2Errors.join('; ')}`);
}

assertEnv();
// Presence is not validity: `assertEnv` only proves the variables are set, and a
// keyring is a JSON document with rules. Both parses are forced here so a bad
// keyring crashes the boot rather than the first login or the first OTP send.
validatePasswordPepperConfiguration();
validateOtpKeyConfiguration();

/**
 * Re-reads a variable `assertEnv` has already proven present. The throw is
 * unreachable once this module has evaluated; it is what makes the `string`
 * return type honest, so consumers need no non-null assertion.
 */
function requireEnv(key: (typeof REQUIRED_SERVER_ENV)[number]): string {
  const value = process.env[key];
  if (!value) throw new Error(missingServerEnvMessage([key]));
  return value;
}

export const DATABASE_URL = requireEnv('DATABASE_URL');

function resolveRateLimit(): boolean {
  const verdict = rateLimitVerdict(process.env.RATE_LIMIT);
  if (!verdict.ok) throw new Error(verdict.reason);
  return verdict.enabled;
}

/**
 * `RATE_LIMIT=off`: every limiter admits and nothing opens a SQLite file
 * (`lazyStore` refuses to). `server.ts` reads the same verdict before this
 * module loads, to skip the SQLite probe, the writer lock and the SQLite sweep.
 */
export const RATE_LIMIT_ENABLED = resolveRateLimit();

function resolveOperationsMonitor(): boolean {
  const verdict = operationsMonitorVerdict(process.env.OPERATIONS_MONITOR);
  if (!verdict.ok) throw new Error(verdict.reason);
  return verdict.enabled;
}

/**
 * `OPERATIONS_MONITOR=on`: `GET /api/health/operations` is served, each
 * scheduled run is recorded in `job_runs` and answers are counted. Off, none of
 * the three happens.
 */
export const OPERATIONS_MONITOR_ENABLED = resolveOperationsMonitor();

/**
 * Directory holding the local SQLite databases.
 *
 * MUST be a Coolify persistent volume on real local disk. A container's writable
 * layer is not deployment persistence, and SQLite's WAL requires the `-shm` file,
 * which needs real mmap on a local filesystem. Never NFS or CIFS — file locking
 * there is unreliable and the failure mode is silent corruption, not an error.
 *
 * Required and absolute in production, with no fallback. A default would let a
 * missing variable or an unmounted volume boot successfully and write to the
 * container layer, where every redeploy silently resets the auth, API and daily
 * OTP counters — and the OTP one is a money cap. Failing to boot is the correct
 * response to that misconfiguration. With `RATE_LIMIT=off` nothing opens it, so
 * it is not required.
 *
 * NOTE the limit of this check: it proves the path is configured and absolute, not
 * that a volume is mounted there. SQLite will happily create the same path inside
 * the container. Only surviving a real redeploy proves persistence — see the
 * verification step in reports/coolify-deployment.md.
 */
function resolveSqliteDir(): string {
  const configured = process.env.SQLITE_DIR?.trim();

  if (!configured) {
    if (RATE_LIMIT_ENABLED && process.env.NODE_ENV === 'production')
      throw new Error(
        `${missingServerEnvMessage(['SQLITE_DIR'])}. It must be an absolute path ` +
          'to a persistent volume; see reports/coolify-deployment.md.'
      );
    return './data';
  }

  if (process.env.NODE_ENV === 'production' && !path.isAbsolute(configured))
    throw new Error(
      `SQLITE_DIR must be an absolute path in production, got: ${configured}`
    );

  return configured;
}

/** `server.ts` elects the sweep owner per DIRECTORY with `tryAcquireWriterLock`. */
export const SQLITE_DIR = resolveSqliteDir();

/** Rate-limit state: process-crash-safe, must survive deploys (the OTP cap). */
export const RATE_LIMIT_DB_PATH = path.join(SQLITE_DIR, 'rate-limit.db');

/** Response cache: disposable, so safe to delete. */
export const CACHE_DB_PATH = path.join(SQLITE_DIR, 'cache.db');

/**
 * A floor, on the same reasoning as `BETTER_AUTH_SECRET_MIN_LENGTH` and for a
 * sharper reason: `maintenanceTokenMatches` short-circuits on length before the
 * constant-time compare (it must — `timingSafeEqual` throws on a length
 * mismatch), so the token's exact LENGTH is recoverable before any content
 * guessing begins. A short token is therefore not merely weak, it is weak in a
 * measurable way.
 *
 * The LENGTH rule lives here and the PRESENCE rule in `REQUIRED_IN_PRODUCTION`,
 * because they hold over different environments: a development or test process
 * may run without the variable, and neither may run with a weak one.
 */
const MAINTENANCE_TOKEN_MIN_LENGTH = 32;

function resolveMaintenanceToken(): string {
  const configured = process.env.SQLITE_MAINTENANCE_TOKEN ?? '';
  if (configured && configured.length < MAINTENANCE_TOKEN_MIN_LENGTH)
    throw new Error(
      `SQLITE_MAINTENANCE_TOKEN must be at least ${MAINTENANCE_TOKEN_MIN_LENGTH} characters ` +
        'when set; generate one with "openssl rand -base64 32". Leave it unset to disable ' +
        'the maintenance surface entirely.'
    );
  if (
    configured &&
    process.env.NODE_ENV === 'production' &&
    isPlaceholderSecret(configured)
  )
    throw new Error(
      `SQLITE_MAINTENANCE_TOKEN is a placeholder, not a random token: it has fewer than ${MIN_DISTINCT_SECRET_SYMBOLS} distinct characters; generate one with "openssl rand -base64 32".`
    );
  return configured;
}

/**
 * Shared secret for `GET /api/health/storage`, cheap probe and `?deep=1` alike.
 *
 * Unset never means "no auth required" — `maintenanceTokenMatches` refuses an
 * empty configured value, so a development process that omits it simply has no
 * readiness surface. In production it is required at boot (see
 * `REQUIRED_IN_PRODUCTION`), because there the route IS the readiness surface.
 */
export const SQLITE_MAINTENANCE_TOKEN = resolveMaintenanceToken();

/**
 * Cloudflare's per-call ceiling for purge-by-URL, by plan
 * (developers.cloudflare.com/cache/how-to/purge-cache/, "Availability and
 * limits"): the default is Free's, Pro's and Business's, the maximum
 * Enterprise's. Nothing here can see the zone's plan, so a value above it
 * passes this check and fails every purge as a 4xx (`media.cache-purge failed`).
 */
const PURGE_BATCH_SIZE_DEFAULT = 100;
const PURGE_BATCH_SIZE_MAX = 500;

function resolvePurgeBatchSize(): number {
  const configured = process.env.CLOUDFLARE_PURGE_BATCH_SIZE?.trim();
  if (!configured) return PURGE_BATCH_SIZE_DEFAULT;
  if (!/^\d+$/.test(configured))
    throw new Error(
      `CLOUDFLARE_PURGE_BATCH_SIZE must be a decimal integer. Received: "${configured}".`
    );
  const size = Number(configured);
  if (size < 1 || size > PURGE_BATCH_SIZE_MAX)
    throw new Error(
      `CLOUDFLARE_PURGE_BATCH_SIZE must be between 1 and ${PURGE_BATCH_SIZE_MAX} ` +
        `(${PURGE_BATCH_SIZE_DEFAULT} on Free, Pro and Business; ${PURGE_BATCH_SIZE_MAX} on Enterprise). Received: ${size}.`
    );
  return size;
}

/** URLs per Cloudflare purge call (`lib/cloudflare/purge.ts`). */
export const CLOUDFLARE_PURGE_BATCH_SIZE = resolvePurgeBatchSize();
