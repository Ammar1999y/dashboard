import { describe, expect, test } from 'bun:test';
import type { PermissionClient as Permission } from '@/types/permission';
import type { SettingsClient as Settings } from '@/types/settings';
import type { UserClient as User } from '@/types/user';
import type * as z from 'zod';

import '@/lib/zod-locale';

import { adminUpdatePermissionBodySchema } from '@app/shared/validation/permissions';
import { adminUpdateUserBodySchema } from '@app/shared/validation/users';
import { MSG_COLOR_INVALID } from '@/constants/messages';

import { DEFAULT_USER, toUserForm } from '@/utils/validation/auth';
import {
  DEFAULT_PERMISSION,
  toPermissionForm,
} from '@/utils/validation/permissions';
import { getColorSchema, slugSchema } from '@/utils/validation/rules';
import { settingsSchema, toSettingsForm } from '@/utils/validation/settings';

const ID = '0199f1d6-3b8a-7c21-9f4e-0f1a2b3c4d5e';
const ITEM_ID = '0199f1d6-3b8a-7c21-9f4e-0f1a2b3c4d5f';
const STORED = {
  id: ID,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

const issuePaths = (error: z.ZodError | undefined) =>
  error?.issues.map((issue) => issue.path.join('.')) ?? [];

// Every optional field left out, as the API may send them.
const permission: Permission = {
  id: ID,
  roleName: 'Editors',
  description: null,
  isActive: true,
  permissions: [{ name: 'users', permissions: { view: true } }],
};

/**
 * The mapper has to give every optional field a value: an input that starts
 * `undefined` is uncontrolled, and React switches it to controlled on the
 * first keystroke.
 */
describe('a sparse record still fills every field', () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    [
      'user',
      DEFAULT_USER,
      toUserForm({
        ...STORED,
        name: 'x',
        email: 'ammar@gmail.com',
        isActive: true,
        roleId: null,
        role: null,
      }),
    ],
    ['permission', DEFAULT_PERMISSION, toPermissionForm(permission)],
  ];

  for (const [name, defaults, mapped] of cases) {
    test(`${name}: every default key is present`, () => {
      const missing = Object.keys(defaults).filter((key) => !(key in mapped));
      expect(missing).toEqual([]);
    });

    test(`${name}: no field is left undefined`, () => {
      const undefinedKeys = Object.keys(defaults).filter(
        (key) => mapped[key] === undefined
      );
      // `permissions` is carried only for a custom role, and `description` is
      // the rich-text document, which starts empty.
      expect(
        undefinedKeys.every((k) => k === 'permissions' || k === 'description')
      ).toBe(true);
    });
  }
});

/** The update bodies are strict: a form seeded with anything else cannot submit. */
describe('an edit form submits as seeded', () => {
  const cases: [string, z.ZodType, unknown][] = [
    [
      'permission',
      adminUpdatePermissionBodySchema,
      toPermissionForm(permission),
    ],
  ];

  for (const [name, schema, form] of cases) {
    test(name, () => {
      expect(issuePaths(schema.safeParse(form).error)).toEqual([]);
    });
  }

  test('an update without isActive is refused, not read as active', () => {
    const { isActive: _, ...withoutStatus } = toPermissionForm(permission);
    expect(
      issuePaths(adminUpdatePermissionBodySchema.safeParse(withoutStatus).error)
    ).toEqual(['isActive']);
  });

  test('an update carrying the id is refused', () => {
    const result = adminUpdatePermissionBodySchema.safeParse({
      ...toPermissionForm(permission),
      id: ID,
    });
    expect(result.error?.issues[0]?.code).toBe('unrecognized_keys');
  });
});

describe('toSettingsForm', () => {
  test('a site with no settings row yet still gets a full form', () => {
    const form = toSettingsForm(null);
    expect(form).not.toHaveProperty('id');
    expect(form.siteTitle).toBe('');
    expect(form.socialAccounts).toEqual([]);
    expect(form.fonts).toMatchObject({ lineHeight: 1 });
  });

  test('a stored row submits as seeded', () => {
    const settings: Settings = {
      ...STORED,
      siteTitle: 'البيت التقني',
      siteDescription: null,
      primaryColor: '#02B199',
      navLinks: [
        {
          id: ITEM_ID,
          key: 'home',
          title: 'الرئيسية',
          link: '/',
          showInHeader: true,
          showInFooter: false,
          order: 0,
        },
      ],
    };
    const result = settingsSchema.safeParse(toSettingsForm(settings));
    expect(issuePaths(result.error)).toEqual([]);
  });
});

describe('toUserForm', () => {
  const user: User = {
    ...STORED,
    name: 'Ammar',
    email: 'ammar@gmail.com',
    isActive: true,
    roleId: ID,
    role: null,
  };

  test('never seeds a password — an empty one means "leave it alone"', () => {
    const form = toUserForm(user);

    expect(form.password).toBe('');
    // The update schema reads the empty password as "unchanged", not as a
    // policy violation.
    const parsed = adminUpdateUserBodySchema.safeParse({
      ...form,
      phoneNumber: null,
    });
    expect(issuePaths(parsed.error)).toEqual([]);
  });

  test('permissions of a standard role stay out of the form', () => {
    const form = toUserForm({
      ...user,
      role: { id: ID, roleName: 'Editors' },
      permissions: [{ name: 'home', permissions: { view: true } }],
    });

    expect(form.permissions).toBeUndefined();
    const parsed = adminUpdateUserBodySchema.safeParse({
      ...form,
      phoneNumber: null,
    });
    expect(issuePaths(parsed.error)).toEqual([]);
  });

  test('a user whose role was deleted lands on the placeholder', () => {
    const form = toUserForm({ ...user, roleId: null });

    expect(form.roleId).toBe('');
    const parsed = adminUpdateUserBodySchema.safeParse({
      ...form,
      phoneNumber: null,
    });
    expect(parsed.success).toBe(false);
  });
});

describe('the client-only field rules', () => {
  test('a slug normalises a string and refuses a non-string', () => {
    expect(slugSchema.safeParse(123).success).toBe(false);
    expect(slugSchema.parse('My  Slug ')).toBe('my-slug');
  });

  test('a colour is upper-cased, and anything else is refused', () => {
    const schema = getColorSchema();
    expect(schema.parse(' #a1b2c3 ')).toBe('#A1B2C3');
    const refused = schema.safeParse('red');
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.message).toBe(MSG_COLOR_INVALID);
  });
});
