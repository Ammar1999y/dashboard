// Run by `tests/flags-off.test.ts` in a process of its own: `@app/shared` reads
// the deployment switches once, when it loads, and every other test file shares
// one module cache with them on. Prints what the app offers and what the mocks
// serve with two-factor and OTP both off.

import { mockNetwork } from '../mock-network';

process.env.NEXT_PUBLIC_API_MOCKING = 'enabled';

const { handlers } = await import('@/mocks/handlers');
const { api } = await import('@/mocks/lib/http');
const { PASSWORDLESS_AVAILABLE, canVerifyContact } =
  await import('@/components/dash/auth/features');
const { ACCOUNT_TABS } = await import('@/components/dash/account/tabs');
const { dashboardNav } = await import('@/components/dash/layout/nav-data');
const { offeredNavItems } = await import('@/components/dash/nav/utils');
const { TWO_FACTOR_ENABLED } =
  await import('@app/shared/validation/two-factor');
const { OTP_ENABLED } = await import('@app/shared/validation/otp');

const server = mockNetwork(handlers);
await server.enable();

const statusOf = async (method: string, path: string) =>
  (
    await fetch(api(path), {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : '{}',
    })
  ).status;

const served = {
  otpSend: await statusOf('POST', '/api/auth/otp/send'),
  passwordlessSend: await statusOf('POST', '/api/auth/passwordless/send'),
  forgotPasswordSend: await statusOf('POST', '/api/auth/forgot-password/send'),
  twoFactorMethods: await statusOf('GET', '/api/auth/two-factor/methods'),
  twoFactorOtpSend: await statusOf('POST', '/api/auth/two-factor/otp/send'),
  trustedDevices: await statusOf('GET', '/api/auth/two-factor/trusted-devices'),
};

await server.disable();

console.log(
  JSON.stringify({
    twoFactorEnabled: TWO_FACTOR_ENABLED,
    otpEnabled: OTP_ENABLED,
    passwordless: PASSWORDLESS_AVAILABLE,
    canVerifyEmail: canVerifyContact('email'),
    canVerifyPhone: canVerifyContact('phone'),
    accountTabs: ACCOUNT_TABS.map(({ id }) => id),
    menu: offeredNavItems(dashboardNav).map(({ path }) => path),
    served,
  })
);
process.exit(0);
