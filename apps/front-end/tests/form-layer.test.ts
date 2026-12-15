import { describe, expect, test } from 'bun:test';

import '@/lib/zod-locale';

import * as z from 'zod';
import {
  ISSUE_FALLBACKS,
  MSG_NAME_REQUIRED,
} from '@app/shared/messages/validation';
import { zodIssueMessage } from '@app/shared/validation/rules';
import { createUserSchema } from '@app/shared/validation/users';

import {
  changeEmailFormSchema,
  changePasswordFormSchema,
  changePhoneFormSchema,
} from '@/utils/validation/account';
import { settingsSchema } from '@/utils/validation/settings';

import { flattenErrors } from '@/components/form/form-errors';

const issuePaths = (error: z.ZodError | undefined) =>
  error?.issues.map((issue) => issue.path.join('.')) ?? [];

describe('flattenErrors', () => {
  test('flattens nested react-hook-form errors to field paths', () => {
    const errors = {
      roleName: { type: 'too_small', message: MSG_NAME_REQUIRED },
      navLinks: [
        undefined,
        { title: { type: 'custom', message: 'العنوان مطلوب' } },
      ],
      fonts: { lineHeight: { type: 'custom', message: 'قيمة غير صحيحة' } },
    };

    expect(flattenErrors(errors)).toEqual({
      roleName: MSG_NAME_REQUIRED,
      'navLinks.1.title': 'العنوان مطلوب',
      'fonts.lineHeight': 'قيمة غير صحيحة',
    });
  });

  test('never walks into a field ref', () => {
    const ref = {} as Record<string, unknown>;
    ref.self = ref;
    ref.label = { message: 'from the DOM node' };

    expect(flattenErrors({ picker: { type: 'custom', ref } })).toEqual({});
  });
});

describe('ordered list rows', () => {
  const a = '0199f1d6-3b8a-7c21-9f4e-0f1a2b3c4d5e';
  const b = '0199f1d6-3b8a-7c21-9f4e-0f1a2b3c4d5f';
  const navLink = (id: string, key: string) => ({
    id,
    key,
    title: 'الرئيسية',
    link: '/',
    showInHeader: false,
    showInFooter: false,
  });
  const base = { siteTitle: '' };

  test('order follows the position the rows were moved to', () => {
    const result = settingsSchema.safeParse({
      ...base,
      navLinks: [navLink(b, 'second'), navLink(a, 'first')],
    });

    expect(issuePaths(result.error)).toEqual([]);
    expect(result.data?.navLinks?.map((l) => [l.id, l.order])).toEqual([
      [b, 0],
      [a, 1],
    ]);
  });

  test('an order the client sent is replaced by the position', () => {
    const result = settingsSchema.safeParse({
      ...base,
      navLinks: [{ ...navLink(a, 'first'), order: 'abc' }],
    });

    expect(issuePaths(result.error)).toEqual([]);
    expect(result.data?.navLinks?.[0]?.order).toBe(0);
  });

  test('an empty list is stored as null', () => {
    const result = settingsSchema.safeParse({ ...base, navLinks: [] });
    expect(result.data?.navLinks).toBeNull();
  });

  test('a row added and left blank names each required field', () => {
    const result = settingsSchema.safeParse({
      ...base,
      socialAccounts: [
        { id: a, key: '  ', title: ' ', link: '', isActive: true },
      ],
    });

    expect(issuePaths(result.error)).toEqual([
      'socialAccounts.0.key',
      'socialAccounts.0.title',
      'socialAccounts.0.link',
    ]);
  });

  test('a repeated id or key is refused on the repeating row', () => {
    const result = settingsSchema.safeParse({
      ...base,
      navLinks: [navLink(a, 'home'), navLink(a, 'home'), navLink(b, 'home')],
    });

    expect(issuePaths(result.error)).toEqual([
      'navLinks.1.id',
      'navLinks.1.key',
      'navLinks.2.key',
    ]);
  });
});

describe('zod locale', () => {
  const body = {
    name: 'ab',
    email: 'a@gmail.com',
    password: 'Aa1!aaaa',
    roleId: 'custom',
    isActive: 'yes',
    phoneNumber: null,
    permissions: [{ name: 'users', permissions: { view: true } }],
  };

  test('a message no schema node authored reads as the server words it', () => {
    const inBrowser = createUserSchema.safeParse(body).error;

    const { customError } = z.config();
    z.config({ customError: undefined });
    let onServer: z.ZodError | undefined;
    try {
      onServer = createUserSchema.safeParse(body).error;
    } finally {
      z.config({ customError });
    }

    expect(inBrowser?.issues[0]?.message).toBe(
      `${ISSUE_FALLBACKS['invalid_type']} (isActive)`
    );
    expect(onServer && zodIssueMessage(onServer)).toBe(
      inBrowser && zodIssueMessage(inBrowser)
    );
  });

  test('a message a schema node authored still wins', () => {
    const result = z.string('مطلوب').safeParse(1);
    expect(result.error?.issues[0]?.message).toBe('مطلوب');
  });
});

describe('font settings coercion', () => {
  const withFonts = (fonts: Record<string, unknown>) =>
    settingsSchema.safeParse({
      siteTitle: '',
      fonts: { googleFont: null, ...fonts },
    });

  test.each([
    ['letterSpacing', -10, 50],
    ['lineHeight', 0.5, 5],
    ['fontSizeMultiplier', 0.5, 3],
  ] as const)(
    '%s accepts both bounds and describes them inclusively',
    (field, min, max) => {
      expect(withFonts({ [field]: min }).success).toBe(true);
      expect(withFonts({ [field]: max }).success).toBe(true);

      const below = withFonts({ [field]: min - 0.01 });
      const above = withFonts({ [field]: max + 0.01 });
      expect(below.success).toBe(false);
      expect(above.success).toBe(false);
      expect(below.error?.issues[0]?.message).toEndWith('أو أكثر');
      expect(above.error?.issues[0]?.message).toEndWith('أو أقل');
    }
  );

  test('a cleared number field falls back to its neutral value', () => {
    const result = withFonts({
      letterSpacing: '',
      lineHeight: ' ',
      fontSizeMultiplier: null,
    });

    expect(issuePaths(result.error)).toEqual([]);
    expect(result.data?.fonts).toMatchObject({
      letterSpacing: 0,
      lineHeight: 1,
      fontSizeMultiplier: 1,
    });
  });

  test('a typed number still parses', () => {
    const result = withFonts({
      letterSpacing: '1.5',
      lineHeight: '1.8',
      fontSizeMultiplier: '1.2',
    });

    expect(issuePaths(result.error)).toEqual([]);
    expect(result.data?.fonts).toMatchObject({
      letterSpacing: 1.5,
      lineHeight: 1.8,
      fontSizeMultiplier: 1.2,
    });
  });

  test('anything else fails rather than reading as the neutral value', () => {
    const result = withFonts({
      letterSpacing: 'abc',
      lineHeight: true,
      fontSizeMultiplier: {},
    });

    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'تباعد الأحرف يجب أن يكون رقماً',
      'تباعد الأسطر يجب أن يكون رقماً',
      'مضاعف حجم الخط يجب أن يكون رقماً',
    ]);
  });
});

describe('optional settings text', () => {
  test('absent, null and empty are all accepted', () => {
    for (const value of [undefined, null, '']) {
      const result = settingsSchema.safeParse({
        siteTitle: '',
        siteDescription: value,
        footerDescription: value,
        copyrightText: value,
      });
      expect(issuePaths(result.error)).toEqual([]);
    }
  });

  test('a primary color with alpha is refused', () => {
    const result = settingsSchema.safeParse({
      siteTitle: '',
      primaryColor: '#02CAAF80',
    });
    expect(issuePaths(result.error)).toEqual(['primaryColor']);
  });
});

describe('resolver output shape', () => {
  test('createUserSchema output is what the submit handler receives', () => {
    const result = createUserSchema.safeParse({
      name: '  Ammar  ',
      email: 'USER@gmail.com ',
      password: 'Aa1!aaaa',
      phoneNumber: '0512345678',
      isActive: true,
      roleId: '0199f1d6-3b8a-7c21-9f4e-0f1a2b3c4d5e',
    });

    // Names the offending field instead of reporting a bare `false`.
    expect(issuePaths(result.error)).toEqual([]);
    expect(result.data?.email).toBe('user@gmail.com');
    expect(result.data?.name).toBe('Ammar');
    expect(result.data?.phoneNumber).toBe('966512345678');
  });
});

describe('the current password on the account forms', () => {
  const values = {
    currentPassword: '',
    newPassword: 'Admin@12345',
    captcha: 'token',
  };

  test('left empty, is sent as none: the open window is the proof', () => {
    const parsed = changePasswordFormSchema.parse(values);
    expect(parsed.currentPassword).toBeUndefined();
    expect(JSON.parse(JSON.stringify(parsed))).not.toHaveProperty(
      'currentPassword'
    );
  });

  test('given, is sent as typed, and held to the password rule', () => {
    expect(
      changeEmailFormSchema.parse({
        newEmail: 'new@gmail.com',
        currentPassword: 'Admin@1234',
        captcha: 'token',
      }).currentPassword
    ).toBe('Admin@1234');
    expect(
      changePhoneFormSchema.safeParse({
        newPhoneNumber: '0512345678',
        channel: 'sms',
        currentPassword: 'x',
        captcha: 'token',
      }).success
    ).toBe(false);
  });
});
