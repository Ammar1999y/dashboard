import { describe, expect, test } from 'bun:test';

import { cacheOwnerChange } from '@/components/app/react-query-provider';

// An owner is a sign-in (account and session) with its grants: `a s1 users.view`
// and `a s1 users.viewOwn` are the same sign-in under two grants, `a s2 …` the
// same account signed in again.
describe('the query cache answers for one owner at a time', () => {
  test.each([
    ['session unknown on first read', undefined, undefined, true, 'keep'],
    ['session unknown later', 'a', undefined, false, 'keep'],
    ['first account', undefined, 'a', true, 'claim'],
    ['first read signed out', undefined, null, true, 'claim'],
    ['same account', 'a', 'a', false, 'keep'],
    ['still signed out', null, null, false, 'keep'],
    ['signed out', 'a', null, false, 'clear'],
    ['another account', 'a', 'b', false, 'clear'],
    ['same grants', 'a s1 users.view', 'a s1 users.view', false, 'keep'],
    [
      'narrowed grants',
      'a s1 users.view',
      'a s1 users.viewOwn',
      false,
      'clear',
    ],
    ['widened grants', 'a s1 users.viewOwn', 'a s1 users.view', false, 'clear'],
    [
      'signed in again, same grants',
      'a s1 users.view',
      'a s2 users.view',
      false,
      'clear',
    ],
    ['signed in after signing out', null, 'b', false, 'clear'],
  ] as const)('%s', (_, owner, userId, first, expected) => {
    expect(cacheOwnerChange(owner, userId, first)).toBe(expected);
  });
});
