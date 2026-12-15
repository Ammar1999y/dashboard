import { describe, expect, test } from 'bun:test';
import type { EnrolledMethod, TrustedDevice } from '@/lib/account/schemas';

import { QueryClient } from '@tanstack/react-query';
import {
  accountKeys,
  cachePhoneChanged,
  totpSecretOf,
  withDefault,
  withMethod,
  withoutMethod,
} from '@/lib/account/two-factor';

type Methods = Parameters<typeof withMethod>[0];

const totp = {
  method: 'totp',
  channel: null,
  contactKind: null,
  isDefault: true,
} as const;
const emailCode = {
  method: 'otp',
  channel: 'email',
  contactKind: 'email',
  isDefault: false,
} as const;
const phoneCode = {
  method: 'otp',
  channel: 'sms',
  contactKind: 'phone',
  isDefault: false,
} as const;

describe('the enrolled methods, patched from what was sent', () => {
  test('a new method joins in the server’s order and is never the default', () => {
    const methods: Methods = [phoneCode, totp];

    const next = withMethod(methods, {
      method: 'otp',
      channel: 'email',
      contactKind: 'email',
    });

    expect(
      next.map(({ method, contactKind }) => [method, contactKind])
    ).toEqual([
      ['totp', null],
      ['otp', 'email'],
      ['otp', 'phone'],
    ]);
    expect(
      next.find(({ contactKind }) => contactKind === 'email')?.isDefault
    ).toBe(false);
  });

  test('a code method already there keeps its default and takes the new channel', () => {
    const methods: Methods = [{ ...phoneCode, isDefault: true }];

    const next = withMethod(methods, {
      method: 'otp',
      channel: 'whatsapp',
      contactKind: 'phone',
    });

    expect(next).toEqual([
      { ...phoneCode, channel: 'whatsapp', isDefault: true },
    ]);
  });

  test('the email and the phone code are two methods, and one is removed alone', () => {
    const methods: Methods = [totp, emailCode, phoneCode];

    expect(withoutMethod(methods, emailCode)).toEqual([totp, phoneCode]);
    expect(withoutMethod(methods, totp)).toEqual([emailCode, phoneCode]);
  });

  test('exactly one method is the default', () => {
    const methods: Methods = [totp, emailCode];

    const next = withDefault(methods, emailCode);

    expect(next.map(({ isDefault }) => isDefault)).toEqual([false, true]);
  });
});

describe('a phone change', () => {
  test('drops the phone code method and the trusted devices from what is cached', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(accountKeys.methods, [totp, emailCode, phoneCode]);
    queryClient.setQueryData(accountKeys.devices, [{ id: 'device' }]);

    cachePhoneChanged(queryClient);

    expect(
      queryClient.getQueryData<EnrolledMethod[]>(accountKeys.methods)
    ).toEqual([totp, emailCode]);
    expect(
      queryClient.getQueryData<TrustedDevice[]>(accountKeys.devices)
    ).toEqual([]);
  });

  test('leaves alone what was never loaded', () => {
    const queryClient = new QueryClient();

    cachePhoneChanged(queryClient);

    expect(
      queryClient.getQueryData<EnrolledMethod[]>(accountKeys.methods)
    ).toBeUndefined();
    expect(
      queryClient.getQueryData<TrustedDevice[]>(accountKeys.devices)
    ).toBeUndefined();
  });
});

describe('totpSecretOf', () => {
  test('reads the key an authenticator is given by hand', () => {
    expect(
      totpSecretOf(
        'otpauth://totp/Dashboard:a%40b.co?secret=JBSWY3DPEHPK3PXP&issuer=Dashboard'
      )
    ).toBe('JBSWY3DPEHPK3PXP');
  });

  test('is null for a URI without one, and for text that is no URI', () => {
    expect(totpSecretOf('otpauth://totp/Dashboard:a')).toBeNull();
    expect(totpSecretOf('not a uri')).toBeNull();
  });
});
