import { describe, expect, test } from 'bun:test';

import { validateRedirectPath } from '@/utils/validate-redirect-path';

const BACKSLASH = String.fromCodePoint(92);

const encodeTimes = (value: string, times: number) =>
  Array.from({ length: times }).reduce<string>(
    (encoded) => encodeURIComponent(encoded),
    value
  );

describe('validateRedirectPath', () => {
  test.each([
    '//evil.com',
    `/${BACKSLASH}evil.com`,
    `${BACKSLASH}${BACKSLASH}evil.com`,
    '/%2F%2Fevil.com',
    '/%252F%252Fevil.com',
    '/%5Cevil.com',
    '/..//evil.com',
    '/%2e%2e//evil.com',
    'https://evil.com',
    '/x#javascript:alert(1)',
    '/x#//evil',
    '/%ZZ%2F%2Fevil.com',
    '/a@evil.com',
    '/%40evil',
    // A control character behind an escape that will not decode.
    '/dash?q=%0A%ZZ',
    '/x#%2F%2Fevil.com',
    '/x#javascript%3Aalert(1)',
    // Encoded deeper than the decoder follows.
    `/${encodeTimes('//', 6)}evil.com`,
  ])('refuses %s', (path) => {
    expect(validateRedirectPath(path)).toBe('/dash');
  });

  test.each([
    '/dash/users?page=2',
    '/dash?email=a@gmail.com',
    '/dash/users?q=%40',
    '/dash/users?q=50%25+off',
    '/dash/users?q=%25',
    '/dash/users?filters=%5B%7B%22id%22%3A%22name%22%2C%22value%22%3A%22100%25%22%7D%5D',
  ])('keeps %s', (path) => {
    expect(validateRedirectPath(path)).toBe(path);
  });
});

describe('the account page’s return path', () => {
  const queryOf = (href: string) =>
    Object.fromEntries(new URL(href, 'http://n').searchParams);

  test('carries the page it was opened from, query and all', async () => {
    const { accountPath, accountReturnPath } =
      await import('@/components/dash/auth/paths');
    const from = '/dash/users?page=2&search=محمد';

    expect(accountReturnPath(queryOf(accountPath(from)))).toBe(from);
  });

  test('is none without one, or for one that leaves the site', async () => {
    const { accountReturnPath } = await import('@/components/dash/auth/paths');

    expect(accountReturnPath({})).toBeNull();
    expect(accountReturnPath({ from: '//evil.com' })).toBeNull();
    expect(accountReturnPath({ from: 'https://evil.com' })).toBeNull();
    expect(accountReturnPath({ from: ['/dash', '/dash/users'] })).toBeNull();
  });
});
