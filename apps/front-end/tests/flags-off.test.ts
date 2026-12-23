import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import * as z from 'zod';

const FIXTURE = path.join(import.meta.dir, 'fixtures', '_flags-off-child.ts');

const offered = z.object({
  twoFactorEnabled: z.boolean(),
  otpEnabled: z.boolean(),
  passwordless: z.boolean(),
  canVerifyEmail: z.boolean(),
  canVerifyPhone: z.boolean(),
  accountTabs: z.array(z.string()),
  menu: z.array(z.string()),
  served: z.record(z.string(), z.number()),
});

function load(env: Record<string, string>) {
  const child = Bun.spawnSync({
    cmd: [process.execPath, FIXTURE],
    cwd: path.join(import.meta.dir, '..'),
    env: { ...process.env, ...env },
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const lines = child.stdout.toString().trim().split('\n');
  return offered.parse(JSON.parse(lines.at(-1) ?? ''));
}

describe('a deployment with two-factor and OTP switched off', () => {
  const result = load({
    NEXT_PUBLIC_ENABLED_2FA_METHODS: '',
    NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: '',
    NEXT_PUBLIC_ENABLED_OTP_CHANNELS: '',
  });

  test('offers none of what needs them', () => {
    expect(result.twoFactorEnabled).toBe(false);
    expect(result.otpEnabled).toBe(false);
    expect(result.passwordless).toBe(false);
    expect(result.canVerifyEmail).toBe(false);
    expect(result.canVerifyPhone).toBe(false);
    expect(result.accountTabs).toEqual(['profile', 'password', 'sessions']);
  });

  test('answers every route of them 404', () => {
    expect(result.served).toEqual({
      otpSend: 404,
      passwordlessSend: 404,
      forgotPasswordSend: 404,
      twoFactorMethods: 404,
      twoFactorOtpSend: 404,
      trustedDevices: 404,
    });
  });
});

describe('the deployment the other tests run on', () => {
  const result = load({
    NEXT_PUBLIC_ENABLED_2FA_METHODS: 'totp,otp,backup_code,passkey',
    NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: 'email,sms',
    NEXT_PUBLIC_ENABLED_OTP_CHANNELS: 'email,sms',
  });

  test('offers the second-factor tab and the code routes', () => {
    expect(result.accountTabs).toEqual([
      'profile',
      'password',
      'twoFactor',
      'sessions',
    ]);
    expect(result.passwordless).toBe(true);
    expect(result.served.twoFactorMethods).toBe(401);
  });

  // `nav.test.ts` covers a build without the mocks; the child has them on.
  test('offers the settings page in a mock build, in its menu place', () => {
    expect(result.menu).toEqual([
      '/dash',
      '/dash/media',
      '/dash/settings',
      '/dash/users',
      '/dash/permissions',
    ]);
  });
});
