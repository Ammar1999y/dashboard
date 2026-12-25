import { enforceIpRateLimit, enforceRateLimit } from '@/lib/rate-limit';

import { LOCK_DURATION_SECONDS, MAX_FAILED_ATTEMPTS } from './login-guard';

/**
 * Attempts at one name, whoever makes them and whether or not it has an
 * account. ⚠️ The window is no longer than the account lock, so a stranger who
 * spends it keeps its owner out no longer than five wrong passwords do.
 */
export const SIGN_IN_NAME_LIMIT = 4 * MAX_FAILED_ATTEMPTS;
const SIGN_IN_NAME_WINDOW_S = LOCK_DURATION_SECONDS;

/**
 * Attempts from one address, at any names, so a password tried on many of them
 * runs out: 20 a minute on average, let through at `SIGN_IN_PEAK` a minute.
 * An office of 150 people signing in at once, one in five after a mistake,
 * makes 180.
 */
export const SIGN_IN_ADDRESS_LIMIT = 300;
const SIGN_IN_ADDRESS_WINDOW_S = 15 * 60;

/**
 * Charged before the account lookup, so a refusal says nothing about the name.
 * The name first: hammering one spends little of the address's budget.
 */
export async function enforceSignInLimits(
  headers: Headers,
  email: string
): Promise<void> {
  await enforceRateLimit({
    scope: 'sign-in.name',
    identifier: email,
    limit: SIGN_IN_NAME_LIMIT,
    window: SIGN_IN_NAME_WINDOW_S,
    failClosed: true,
  });
  await enforceIpRateLimit({
    scope: 'sign-in.address',
    headers,
    limit: SIGN_IN_ADDRESS_LIMIT,
    window: SIGN_IN_ADDRESS_WINDOW_S,
    failClosed: true,
  });
}
