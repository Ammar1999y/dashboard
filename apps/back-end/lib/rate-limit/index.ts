import type { EntityID } from '@app/shared/types';
import type { OtpChannel } from '@app/shared/validation/enums';

import { CustomError } from '@app/shared/error-class';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_MISSING_CLIENT_IP,
  MSG_TOO_MANY_REQUESTS,
} from '@app/shared/messages/common';
import { contactKindOf } from '@app/shared/validation/enums';

import { RATE_LIMIT_ENABLED } from '@/lib/env.server';
import { getClientIp } from '@/lib/http/client-ip';
import { serviceBusy } from '@/lib/http/response';

import { rateLimit } from './fixed-window';

const DOTTED_TAIL = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/;

/**
 * The /96 prefixes that carry a whole IPv4 host, by their parsed hextets:
 * mapped `::ffff:0:0/96` and NAT64's `64:ff9b::/96`.
 */
const IPV4_HOST_PREFIXES = new Map([
  ['0:0:0:0:0:ffff', '::ffff:'],
  ['64:ff9b:0:0:0:0', '64:ff9b::'],
]);

/**
 * IPv6 collapses to its /64: ISPs hand a whole /64 to one customer, so keying
 * on the full address lets one host rotate past per-IP caps. IPv4, and an
 * IPv4 host in IPv6 form, keep the whole host.
 *
 * Inputs already passed `getClientIp`'s ipv4/ipv6 validator, which accepts
 * every spelling of an address; the key is built from the parsed hextets, so
 * leading zeros, case and a dotted or hex tail cannot mint a second budget.
 */
function ipBucket(ip: string): string {
  const hextets = ipv6Hextets(ip);
  if (!hextets) return ip;
  return ipv4HostKey(hextets) ?? `${hextets.slice(0, 4).join(':')}::/64`;
}

/** The canonical dotted spelling of an IPv4 host in IPv6 form, else `null`. */
function ipv4HostKey(hextets: readonly string[]): string | null {
  const label = IPV4_HOST_PREFIXES.get(hextets.slice(0, 6).join(':'));
  if (!label) return null;
  const [high, low] = hextets
    .slice(6)
    .map((hextet) => Number.parseInt(hextet, 16));
  if (high === undefined || low === undefined) return null;
  return `${label}${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/**
 * All eight hextets of an IPv6 address, each in its shortest lower-case form so
 * `0DB8` and `db8` key one bucket; `null` for IPv4.
 */
function ipv6Hextets(ip: string): string[] | null {
  const raw = rawIpv6Hextets(ip);
  return raw?.map((hextet) => Number.parseInt(hextet, 16).toString(16)) ?? null;
}

function rawIpv6Hextets(address: string): string[] | null {
  if (!address.includes(':')) return null;

  // A dotted tail is the last two hextets, legal on any prefix: read as IPv4
  // it would make each host of a /64 its own budget.
  const ip = address.replace(
    DOTTED_TAIL,
    (_, a: string, b: string, c: string, d: string) =>
      [Number(a) * 256 + Number(b), Number(c) * 256 + Number(d)]
        .map((hextet) => hextet.toString(16))
        .join(':')
  );

  // Expand "::" so the prefix hextets are taken from a compressed address.
  const segments = ip.split(':');
  if (!ip.includes('::')) return segments;
  const filled: string[] = [];
  let used = false;
  for (const seg of segments) {
    if (seg === '' && !used) {
      used = true;
      const missing = 8 - segments.filter((s) => s !== '').length;
      for (let i = 0; i < missing; i++) filled.push('0');
      continue;
    }
    if (seg === '') continue;
    filled.push(seg);
  }
  while (filled.length < 8) filled.push('0');
  return filled;
}

/**
 * Fails closed with 503 when no client IP resolves, instead of pooling traffic
 * into a shared `ip:unknown` bucket. Behind Cloudflare that means a
 * misconfigured edge or direct origin access, not a client error, and a 400
 * would let the privacy-collapsing OTP catches mistake it for one and return a
 * fake success. Development never gets here: `getClientIp` falls back to
 * loopback there.
 */
// TODO(proxy-trust): the resolved header is trusted on syntax alone; see the
// note on TRUSTED_IP_HEADERS in lib/http/client-ip.ts.
export function ipIdentifier(headers: Headers): string {
  const ip = getClientIp(headers);
  if (!ip) {
    // Not logged here: every caller answers through `handleApiError`, which
    // logs the 503 with this cause.
    const refusal = new CustomError(
      MSG_MISSING_CLIENT_IP,
      HTTP_STATUS.SERVICE_UNAVAILABLE
    );
    refusal.cause = {
      msg: 'missing client ip headers',
      cf: headers.get('cf-connecting-ip'),
      forwarded: headers.get('x-forwarded-for'),
      host: headers.get('host'),
      ua: headers.get('user-agent'),
    };
    throw refusal;
  }
  return `ip:${ipBucket(ip)}`;
}

/**
 * How many /64 budgets one IPv6 /48 shares. A host can be routed a /48, which
 * is 65 536 separate /64 budgets, so each per-IP limit is also charged on the
 * /48 at this multiple; a site's many /64s rarely all spend at once.
 */
export const IPV6_PREFIX_LIMIT_MULTIPLIER = 8;

/**
 * A per-IP limit: the client's own bucket (`ipIdentifier`) and, for IPv6,
 * also the /48 it sits in, so prefix rotation multiplies no budget.
 */
export async function enforceIpRateLimit(
  opts: Omit<Parameters<typeof enforceRateLimit>[0], 'identifier'> & {
    headers: Headers;
  }
): Promise<void> {
  // Before `ipIdentifier`: with nothing to key, a missing client IP is no
  // reason to refuse.
  if (!RATE_LIMIT_ENABLED) return;
  const { headers, ...limit } = opts;
  const identifier = ipIdentifier(headers);
  await enforceRateLimit({ ...limit, identifier });
  const hextets = ipv6Hextets(getClientIp(headers) ?? '');
  if (!hextets || ipv4HostKey(hextets)) return;
  await enforceRateLimit({
    ...limit,
    identifier: `ip48:${hextets.slice(0, 3).join(':')}::/48`,
    limit: limit.limit * IPV6_PREFIX_LIMIT_MULTIPLIER,
  });
}

export function userIdentifier(userId: EntityID): string {
  return `user:${userId}`;
}

/**
 * Independent OTP budgets, so one surface cannot starve another.
 *
 * The global breaker bounds total provider spend; the surface quota bounds
 * messages to ONE destination from ONE surface; per-IP limits at the call
 * sites bound a single caller.
 *
 * There is deliberately no per-destination budget SHARED across surfaces.
 * Charged pre-lookup, requests naming a victim would spend the victim's
 * allowance on every other surface for free; charged post-lookup, whether it
 * was spent is visible from another surface, an account-existence oracle.
 */
export type OtpSendSurface =
  | 'verify_contact'
  | 'recovery'
  | 'passwordless'
  | 'contact_change'
  | 'two_factor'
  // The second factor asked for DURING a password reset: the only channel a
  // locked-out user has left, so the anonymous surfaces must not be able to
  // exhaust it.
  | 'recovery_second_factor';

/** Aggregate outbound send ATTEMPTS per contact kind per day. */
const OTP_GLOBAL_SEND_CAP_PER_DAY = 2000;
/** Per destination per surface per hour; below ~5 a real user's resend hits it. */
const OTP_SURFACE_SEND_CAP_PER_HOUR = 5;
const OTP_DESTINATION_VERIFY_CAP = 10;
const OTP_DESTINATION_VERIFY_WINDOW_S = 600;

const ONE_HOUR_S = 3600;
const ONE_DAY_S = 86_400;

/**
 * The send quota, charged pre-lookup on every request from every surface.
 *
 * Pre-lookup because charging after the account lookup would cap real accounts
 * and not fake ones, an existence oracle. Keyed by destination and surface, so
 * naming addresses nobody owns only exhausts those addresses on that surface.
 *
 * Fails closed: losing the limiter on a paid-delivery path is a cost event.
 */
export async function enforceOtpSurfaceSendQuota(opts: {
  channel: OtpChannel;
  /** Normalized destination (email address / phone number). */
  destination: string;
  surface: OtpSendSurface;
}): Promise<void> {
  await enforceRateLimit({
    scope: `otp.send.surface.${opts.surface}.${contactKindOf(opts.channel)}`,
    identifier: opts.destination.toLowerCase(),
    limit: OTP_SURFACE_SEND_CAP_PER_HOUR,
    window: ONE_HOUR_S,
    failClosed: true,
  });
}

/**
 * The app-wide delivery breaker, charged by `processOtpSend` immediately
 * before dispatch and NOT with the pre-lookup chain: it is the one quota every
 * user shares, so requests naming nonexistent addresses must not be able to
 * spend it. A rejection surfaces as the handlers' usual generic success.
 * Charged before dispatch rather than after, so a provider that is timing out
 * still trips it.
 *
 * The one limiter call made after an account lookup, so it never blocks the
 * thread (`yieldWhenBusy`): a held writer lock would otherwise stall every
 * request, and whether the lookup found an account would show in how late
 * they answer.
 */
export async function enforceOtpGlobalSendBudget(opts: {
  channel: OtpChannel;
}): Promise<void> {
  await enforceRateLimit({
    scope: 'otp.send.global',
    identifier: contactKindOf(opts.channel),
    limit: OTP_GLOBAL_SEND_CAP_PER_DAY,
    window: ONE_DAY_S,
    failClosed: true,
    yieldWhenBusy: true,
  });
}

/**
 * Verify-side quota against one destination, keyed per surface, for the
 * signed-in and grant-holding verifies only. On an anonymous verify it is a
 * lever anyone naming the contact pulls on its owner; those are bounded per
 * requester's code instead (`lib/otp/challenge.ts`).
 *
 * Splitting by surface costs no brute-force resistance: the authority on that
 * is the per-proof `OTP_MAX_VERIFY_ATTEMPTS` plus
 * `verification_sessions.verifyAttemptDaily`, both per user, transactional,
 * and reached after this. The 24h verify-FAILURE budget likewise lives only
 * there, enforced in `processOtpVerify`; a second copy here would need a
 * refund protocol.
 *
 * `surface` is required: a new verify entry point must choose its budget.
 */
export async function enforceOtpVerifyQuota(opts: {
  channel: OtpChannel;
  identifier: string;
  surface: Exclude<
    OtpSendSurface,
    'verify_contact' | 'recovery' | 'passwordless'
  >;
}): Promise<void> {
  const kind = contactKindOf(opts.channel);
  await enforceRateLimit({
    scope: `otp.verify.dest.${opts.surface}.${kind}`,
    identifier: opts.identifier.toLowerCase(),
    limit: OTP_DESTINATION_VERIFY_CAP,
    window: OTP_DESTINATION_VERIFY_WINDOW_S,
    failClosed: true,
  });
}

/**
 * Throws `CustomError(429)` carrying `Retry-After` and `X-RateLimit-*` when
 * over the limit. `scope` keeps per-endpoint counters apart when two endpoints
 * share an identifier.
 */
const LIMITER_STORE_RETRY_AFTER_S = 30;

export async function enforceRateLimit(opts: {
  scope: string;
  identifier: string;
  limit: number;
  /** Window duration in seconds. Defaults to 60. */
  window?: number;
  /**
   * Units this request spends against `limit`. Defaults to 1. For work that
   * varies by orders of magnitude per request, so budget and capacity are
   * sized against each other; see `chargeUploadBudget` in
   * `lib/media/upload.ts`.
   */
  cost?: number;
  /**
   * Reject with 503 when the store is unreachable instead of letting the
   * request through. For auth/OTP paths, where losing the limiter is a
   * security event.
   */
  failClosed?: boolean;
  /** See `rateLimit`. */
  yieldWhenBusy?: boolean;
}): Promise<void> {
  const window = opts.window ?? 60;
  const result = await rateLimit({
    identifier: `${opts.scope}:${opts.identifier}`,
    limit: opts.limit,
    window,
    cost: opts.cost,
    yieldWhenBusy: opts.yieldWhenBusy,
    failClosed: opts.failClosed,
  });

  if (result.storeFailure && opts.failClosed) {
    const error = serviceBusy(LIMITER_STORE_RETRY_AFTER_S);
    error.cause = result.storeFailure;
    throw error;
  }

  if (result.success) return;

  const error = new CustomError(
    MSG_TOO_MANY_REQUESTS,
    HTTP_STATUS.TOO_MANY_REQUESTS
  );
  error.responseHeaders = {
    'Retry-After': String(result.retryAfter),
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
  };
  throw error;
}
