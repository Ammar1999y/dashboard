import { describe, expect, test } from 'bun:test';

import { OAUTH_STATE_LOST_PAGE } from '@app/shared/validation/oauth';

import {
  EMAIL_CHANGED_SIGN_IN_PATH,
  isEmailChanged,
  isOAuthStateLost,
  SIGN_IN_PATH,
} from '@/components/dash/auth/paths';

const queryOf = (path: string) =>
  Object.fromEntries(new URL(path, 'http://n').searchParams);

describe('the sign-in page notices', () => {
  test('the server’s lost-state page is answered, and nothing else is', () => {
    expect(isOAuthStateLost(queryOf(OAUTH_STATE_LOST_PAGE))).toBe(true);
    expect(isOAuthStateLost({})).toBe(false);
    expect(isOAuthStateLost({ oauth: 'denied' })).toBe(false);
  });

  test('an email change returns to sign-in with its own reason', () => {
    expect(new URL(EMAIL_CHANGED_SIGN_IN_PATH, 'http://n').pathname).toBe(
      SIGN_IN_PATH
    );
    expect(isEmailChanged(queryOf(EMAIL_CHANGED_SIGN_IN_PATH))).toBe(true);
    expect(isEmailChanged(queryOf(OAUTH_STATE_LOST_PAGE))).toBe(false);
    expect(isEmailChanged({})).toBe(false);
  });
});
