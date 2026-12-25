/**
 * Subprocess body for `rate-limit-off.test.ts`: `RATE_LIMIT` is read at module
 * load. Prints ONE line of JSON.
 */
import * as z from 'zod';

import { MAINTENANCE_TOKEN_HEADER } from '@app/shared/validation/health';

import { installEgressGuard } from '../helpers/egress';
import { requestWithoutClientIp } from '../helpers/rate-limit';

installEgressGuard();
const { app } = await import('@/app');
const { enforceOtpSurfaceSendQuota, enforceRateLimit } =
  await import('@/lib/rate-limit');
const { enforceSignInLimits, SIGN_IN_ADDRESS_LIMIT } =
  await import('@/lib/auth/sign-in-limits');
const { enforcePreAuthIpLimit, SIGNED_IN_ADDRESS_LIMIT } =
  await import('@/lib/http/pre-auth');
const { rateLimit } = await import('@/lib/rate-limit/fixed-window');
const { cacheGet, cacheSet } = await import('@/lib/cache');
const { closeDatabase } = await import('@/db');

let refusals = 0;
for (let charge = 0; charge < 5; charge++)
  try {
    await enforceRateLimit({
      scope: 'rate-limit-off',
      identifier: 'one',
      limit: 1,
      failClosed: true,
    });
  } catch {
    refusals++;
  }

// Past the per-destination hourly cap.
let otpRefusals = 0;
for (let send = 0; send < 10; send++)
  try {
    await enforceOtpSurfaceSendQuota({
      channel: 'email',
      destination: 'rate-limit-off@example.com',
      surface: 'recovery',
    });
  } catch {
    otpRefusals++;
  }

// With no client address either, which only a limiter needs.
let admissionRefusals = 0;
const headers = new Headers();
for (let sent = 0; sent <= SIGNED_IN_ADDRESS_LIMIT; sent++)
  try {
    await enforcePreAuthIpLimit(
      { apiPath: '/api/dash/users', headers },
      { signedIn: true }
    );
    if (sent <= SIGN_IN_ADDRESS_LIMIT)
      await enforceSignInLimits(headers, 'rate-limit-off@example.com');
  } catch {
    admissionRefusals++;
  }

const overBudget = await rateLimit({
  identifier: 'rate-limit-off:cost',
  limit: 1,
  window: 60,
  cost: 5,
});

cacheSet('rate-limit-off', { value: 1 }, 60);
const cached = cacheGet('rate-limit-off', z.object({ value: z.number() }));

const anonymous = await requestWithoutClientIp(app);

const health = await app.handle(
  new Request('http://localhost/api/health/storage?deep=1', {
    headers: {
      [MAINTENANCE_TOKEN_HEADER]: process.env.SQLITE_MAINTENANCE_TOKEN ?? '',
    },
  })
);
const healthBody: unknown = await health.json();

await closeDatabase();
console.log(
  JSON.stringify({
    refusals,
    otpRefusals,
    admissionRefusals,
    overBudget: overBudget.success,
    cached,
    anonymousStatus: anonymous.status,
    health: { status: health.status, body: healthBody },
  })
);
