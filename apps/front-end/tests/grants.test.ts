import { describe, expect, test } from 'bun:test';

import { readGrants, readRoleId } from '@/lib/grants';

const ROLE_ID = '01910000-0000-7000-8000-000000000002';

describe('readRoleId', () => {
  test('reads the role the session was signed in under', () => {
    expect(readRoleId({ metadata: { roleId: ROLE_ID, permissions: {} } })).toBe(
      ROLE_ID
    );
  });

  // The own-role rule compares this id with a role's: anything unreadable
  // must match no role, so no form is locked or unlocked by a guess.
  test('is null for a session without a role or with an unreadable one', () => {
    expect(readRoleId({ metadata: {} })).toBeNull();
    expect(readRoleId({ metadata: { roleId: null } })).toBeNull();
    expect(readRoleId({ metadata: { roleId: 7 } })).toBeNull();
    expect(readRoleId({})).toBeNull();
    expect(readRoleId(null)).toBeNull();
    expect(readRoleId(undefined)).toBeNull();
  });

  test('is read apart from the grants, which stay as they were', () => {
    const session = {
      metadata: {
        roleId: ROLE_ID,
        permissions: { home: { view: true } },
      },
    };
    expect(readRoleId(session)).toBe(ROLE_ID);
    expect(readGrants(session).home?.view).toBe(true);
  });
});
