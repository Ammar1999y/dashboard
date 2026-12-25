import type { HandlerRequestMeta } from './contract';

import { requestSessionKey } from '@/lib/auth/session/read';
import { RATE_LIMIT_ENABLED } from '@/lib/env.server';
import { enforceIpRateLimit, enforceRateLimit } from '@/lib/rate-limit';

/** One address with no session, or one session: what a surface takes a minute. */
export const PRE_AUTH_LIMIT = 120;
/**
 * Every session behind one address together, a surface a minute. For an office
 * of 150 people behind one address: 150 × 20 = 3000, each of them asking one
 * surface every three seconds in the same minute. A session is held to its own
 * limit first, so no fewer than 25 can spend this.
 */
export const SIGNED_IN_ADDRESS_LIMIT = 3000;
const PRE_AUTH_WINDOW_S = 60;
const PRE_AUTH_SURFACE_SEGMENTS = 2;
const PRE_AUTH_SEGMENT_MAX = 40;

/**
 * The limiter scope for a binding: two segments after `/api`
 * (`/api/dash/users/<id>` → `preauth.dash.users`), so unrelated surfaces
 * behind one NAT do not throttle each other while dynamic ids cannot explode
 * the keyspace.
 */
export function preAuthScope(pathname: string): string {
  return scopeFrom(pathname, PRE_AUTH_SURFACE_SEGMENTS);
}

/** How deep `allowlistedPathScope` may go; a bound on the key, not a policy. */
const PRE_AUTH_PATH_SEGMENTS = 8;

/**
 * The scope for ONE path on a wildcard prefix's allowlist — the whole path, so
 * a budget declared per path in `lib/auth/allowed-paths.ts` is also counted
 * per path.
 *
 * Only safe because the caller has matched the path against that compile-time
 * list, so no client input can widen the keyspace. Everything outside it shares
 * `UNKNOWN_PREFIX_SCOPE`.
 */
export function allowlistedPathScope(pathname: string): string {
  return scopeFrom(pathname, PRE_AUTH_PATH_SEGMENTS);
}

function scopeFrom(pathname: string, maxSegments: number): string {
  const segments = pathname
    .split('/')
    .filter(Boolean)
    .filter((segment) => segment !== 'api')
    .slice(0, maxSegments)
    .map((segment) => segment.slice(0, PRE_AUTH_SEGMENT_MAX));
  return segments.length > 0 ? `preauth.${segments.join('.')}` : 'preauth.root';
}

interface PreAuthLimitOptions {
  /**
   * Overrides `PRE_AUTH_LIMIT` for one path — the Better Auth prefix's
   * per-path budgets (`RoutePrefixPath.preAuthLimit`), routed through here so
   * auth admission stays in one place.
   */
  limit?: number;
  /**
   * Replaces the path-derived scope with a FIXED one. A caller serving a
   * wildcard must pass one for everything outside its allowlist: a scope built
   * from an unbounded path mints a new limiter key, and a `rate_limit` row,
   * per invented path.
   */
  scope?: string;
  /**
   * ⚠️ Only where the session is what the route answers to. On a public route,
   * sign-in above all, one session would buy its holder everybody's budget.
   */
  signedIn?: boolean;
}

/**
 * Coarse admission, run before the handler so unauthenticated traffic cannot
 * hammer session lookup: per address, except that a request with a session is
 * held to `limit` by its session and counted apart from the others, so neither
 * a colleague nor a stranger behind one address spends anybody's budget.
 *
 * Fail-closed: letting requests through on a degraded limiter store would strip
 * the protection it exists for. Takes only the request head, so it runs before
 * the body is parsed.
 */
export async function enforcePreAuthIpLimit(
  { apiPath, headers }: Pick<HandlerRequestMeta, 'apiPath' | 'headers'>,
  {
    limit = PRE_AUTH_LIMIT,
    scope = preAuthScope(apiPath),
    signedIn = false,
  }: PreAuthLimitOptions = {}
): Promise<void> {
  if (!RATE_LIMIT_ENABLED) return;
  const common = { window: PRE_AUTH_WINDOW_S, failClosed: true };
  const session = signedIn ? await requestSessionKey(headers) : null;
  if (!session) return enforceIpRateLimit({ ...common, scope, headers, limit });
  // First, so a session past its own limit spends nothing of the address's.
  await enforceRateLimit({
    ...common,
    scope: `session.${scope}`,
    identifier: session,
    limit,
  });
  await enforceIpRateLimit({
    ...common,
    scope: `signed-in.${scope}`,
    headers,
    limit: SIGNED_IN_ADDRESS_LIMIT,
  });
}

/**
 * The single bucket every unrecognised path under a wildcard prefix shares, so
 * path rotation multiplies neither the budget nor the keyspace.
 */
export const UNKNOWN_PREFIX_SCOPE = 'preauth.auth.unknown';
