import { createHash } from 'node:crypto';
import type { AuthContext, HookContext } from '../context';

/** Refused tokens by hash, until when; the oldest go first. */
const refused = new Map<string, number>();
const REFUSED_MAX = 5000;
const REFUSED_FOR_MS = 10 * 60 * 1000;

type TokenReader = Pick<AuthContext, 'context' | 'getSignedCookie'>;

const keyOf = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/**
 * The session token a request carries, when this server signed it: a made-up
 * one never verifies, and the check reads no store.
 */
export async function signedSessionToken(
  ctx: TokenReader
): Promise<string | null> {
  const { name } = ctx.context.authCookies.sessionToken;
  return (await ctx.getSignedCookie(name, ctx.context.secret)) || null;
}

/**
 * Called wherever a read finds no live session, so the next request carrying
 * its token is counted as anonymous. In memory: a restart costs such a token
 * one more read.
 */
export async function rememberRefusedSession(ctx: TokenReader): Promise<void> {
  const token = await signedSessionToken(ctx);
  if (!token) return;
  const key = keyOf(token);
  refused.delete(key);
  refused.set(key, Date.now() + REFUSED_FOR_MS);
  const [oldest] = refused.keys();
  if (oldest && refused.size > REFUSED_MAX) refused.delete(oldest);
}

/**
 * `/get-session` over HTTP answers `null` for a session that ended and never
 * passes the reads above.
 */
export async function rememberEndedSession(ctx: HookContext): Promise<void> {
  if (!ctx.request || ctx.path !== '/get-session') return;
  if (ctx.context.returned === null) await rememberRefusedSession(ctx);
}

/**
 * What a limiter counts the session behind `token` by; null for one refused
 * lately. ⚠️ Never an authorisation: the session may have ended since.
 */
export function likelySessionKey(token: string): string | null {
  const key = keyOf(token);
  return (refused.get(key) ?? 0) > Date.now() ? null : key;
}
