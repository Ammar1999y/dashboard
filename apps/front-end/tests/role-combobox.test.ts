import { describe, expect, test } from 'bun:test';

import {
  CUSTOM_OPTION,
  roleExtras,
} from '@/components/dash/users/role-combobox';

const STANDARD = { id: 'role-1', label: 'Editors' };

describe('the roles offered besides the list', () => {
  test('a user on a custom role keeps it, once, with or without the grant to create one', () => {
    expect(roleExtras(CUSTOM_OPTION, true)).toEqual([CUSTOM_OPTION]);
    expect(roleExtras(CUSTOM_OPTION, false)).toEqual([CUSTOM_OPTION]);
  });

  test('a user on a standard role keeps it, and custom needs the grant', () => {
    expect(roleExtras(STANDARD, true)).toEqual([STANDARD, CUSTOM_OPTION]);
    expect(roleExtras(STANDARD, false)).toEqual([STANDARD]);
  });

  test('a new user is offered custom only with the grant', () => {
    expect(roleExtras(undefined, true)).toEqual([CUSTOM_OPTION]);
    expect(roleExtras(undefined, false)).toEqual([]);
  });
});
