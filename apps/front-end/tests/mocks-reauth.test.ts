import { describe, expect, test } from 'bun:test';

import { problemBody } from '@app/shared/api/wire';
import {
  CUSTOM_AUTH_CODE,
  REAUTH_REQUIRED_CODE,
} from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_INVALID_CREDENTIALS,
  MSG_LOGIN_REQUIRED,
  MSG_REAUTH_GRANTED,
  MSG_REAUTH_REQUIRED,
} from '@app/shared/messages/auth';
import { MSG_INVALID_INPUT } from '@app/shared/messages/common';
import { otpMsg } from '@app/shared/messages/otp';
import { CUSTOM_ROLE_VALUE } from '@app/shared/permissions/constants';
import { CAPTCHA_HEADER } from '@app/shared/validation/auth';
import { adminUpdateUserBodySchema } from '@app/shared/validation/users';

import { toUserForm } from '@/utils/validation/auth';

import {
  call,
  createdId,
  matrix,
  messageOf,
  newUserBody,
  reauthenticate,
  seededRole,
  seededUser,
  signIn,
  signInUnproven,
  signInWithRole,
  store,
  useMockApi,
} from './mocks-harness';

useMockApi();

const codeOf = ({ json }: { json: unknown }) =>
  typeof json === 'object' && json !== null && 'code' in json
    ? json.code
    : undefined;

const expectRefused = (answer: { status: number; json: unknown }) => {
  expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  expect(codeOf(answer)).toBe(REAUTH_REQUIRED_CODE);
  expect(messageOf(answer)).toBe(MSG_REAUTH_REQUIRED);
};

const roleBody = (extra: Record<string, unknown> = {}) => ({
  roleName: 'دور تجريبي',
  description: null,
  isActive: true,
  permissions: matrix({ home: ['view'] }),
  ...extra,
});

const editBody = (email: string, extra: Record<string, unknown> = {}) => {
  const { password: _, ...form } = adminUpdateUserBodySchema.parse(
    toUserForm(store.toUserClient(seededUser(email)))
  );
  return { ...form, ...extra };
};

describe('GET /api/auth/reauth/methods', () => {
  test('answers the plugin shape, with no message, offering the password', async () => {
    await signInUnproven('admin@gmail.com');

    const answer = await call('GET', '/api/auth/reauth/methods');

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(answer.json).toEqual({ data: { methods: ['password'] } });
  });

  test('is refused without a session, in the auth error shape', async () => {
    const answer = await call('GET', '/api/auth/reauth/methods');

    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(answer.json).toEqual({
      ...problemBody(401, MSG_INVALID_CREDENTIALS, CUSTOM_AUTH_CODE),
      message: MSG_INVALID_CREDENTIALS,
    });
  });
});

describe('POST /api/dash/auth/reauth', () => {
  test('opens the window with the password', async () => {
    await signInUnproven('admin@gmail.com');

    const answer = await reauthenticate();

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(MSG_REAUTH_GRANTED);
    expect(answer.json).toMatchObject({ data: { expiresIn: 900 } });
  });

  test('refuses a password the schema rejects as the server refuses a wrong one', async () => {
    await signInUnproven('admin@gmail.com');

    const answer = await call('POST', '/api/dash/auth/reauth', {
      password: 'x',
    });

    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(messageOf(answer)).toBe(MSG_INVALID_CREDENTIALS);
    expect(codeOf(answer)).toBeUndefined();
    expect(store.reauth.get()).toBeNull();
  });

  test('is a 400 for a body that is not an object, and 401 without a session', async () => {
    expect((await reauthenticate()).status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(messageOf(await reauthenticate())).toBe(MSG_LOGIN_REQUIRED);

    await signInUnproven('admin@gmail.com');
    const answer = await call('POST', '/api/dash/auth/reauth', 'null');
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(answer)).toBe(MSG_INVALID_INPUT);
  });
});

describe('the window on every reauth route', () => {
  const victim = () => seededUser('user2@gmail.com');

  const routes: [string, () => Promise<{ status: number; json: unknown }>][] = [
    [
      'POST /api/dash/users',
      () =>
        call(
          'POST',
          '/api/dash/users',
          newUserBody({ roleId: seededRole('محرر').id })
        ),
    ],
    [
      'DELETE /api/dash/users/:id',
      () => call('DELETE', `/api/dash/users/${victim().id}`),
    ],
    [
      'POST /api/dash/permissions',
      () => call('POST', '/api/dash/permissions', roleBody()),
    ],
    [
      'PUT /api/dash/permissions/:id',
      () =>
        call(
          'PUT',
          `/api/dash/permissions/${seededRole('محرر').id}`,
          roleBody({ roleName: 'محرر' })
        ),
    ],
    [
      'DELETE /api/dash/permissions/:id',
      () => call('DELETE', `/api/dash/permissions/${seededRole('محرر').id}`),
    ],
  ];

  test.each(routes)(
    '%s asks for a proof, then goes through',
    async (_, send) => {
      await signInUnproven('admin@gmail.com');
      expectRefused(await send());

      await reauthenticate();
      const answer = await send();

      expect(answer.status).not.toBe(HTTP_STATUS.UNAUTHORIZED);
      expect(codeOf(answer)).not.toBe(REAUTH_REQUIRED_CODE);
    }
  );

  test('a refused write changes nothing', async () => {
    await signInUnproven('admin@gmail.com');
    const before = store.users.all().length;

    expectRefused(
      await call(
        'POST',
        '/api/dash/users',
        newUserBody({ roleId: seededRole('محرر').id })
      )
    );
    expectRefused(await call('DELETE', `/api/dash/users/${victim().id}`));

    expect(store.users.all()).toHaveLength(before);
  });

  test('one proof covers a batch', async () => {
    await signInUnproven('admin@gmail.com');
    await reauthenticate();
    const editor = seededRole('محرر');

    for (let n = 0; n < 3; n += 1) {
      const answer = await call(
        'POST',
        '/api/dash/users',
        newUserBody({ roleId: editor.id })
      );
      expect(answer.status).toBe(HTTP_STATUS.CREATED);
      createdId(answer);
    }
  });

  test('a caller without the grant is refused 403, never told a proof would help', async () => {
    await signInWithRole({ users: ['view'] }, { reauthenticated: false });

    const answer = await call(
      'POST',
      '/api/dash/users',
      newUserBody({ roleId: seededRole('محرر').id })
    );

    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(codeOf(answer)).not.toBe(REAUTH_REQUIRED_CODE);
  });

  test('the window lapses with its time', async () => {
    await signInUnproven('admin@gmail.com');
    await reauthenticate();
    const granted = store.reauth.get();
    if (!granted) throw new Error('no window opened');

    store.reauth.set({
      ...granted,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    expectRefused(await call('DELETE', `/api/dash/users/${victim().id}`));
  });

  test('belongs to the session: signing in again starts without one', async () => {
    await signIn('admin@gmail.com');
    expect((await call('GET', '/api/dash/users')).status).toBe(HTTP_STATUS.OK);

    await call('POST', '/api/auth/sign-out');
    await signInUnproven('admin@gmail.com');

    expectRefused(await call('DELETE', `/api/dash/users/${victim().id}`));
  });

  test('belongs to its user: another account’s window is no window', async () => {
    await signInUnproven('admin@gmail.com');
    await reauthenticate();
    const granted = store.reauth.get();
    if (!granted) throw new Error('no window opened');

    store.reauth.set({ ...granted, userId: victim().id });

    expectRefused(await call('DELETE', `/api/dash/users/${victim().id}`));
  });
});

describe('PUT /api/dash/users/:id', () => {
  const target = 'user2@gmail.com';

  test('a rename of another user needs no proof', async () => {
    await signInUnproven('admin@gmail.com');

    const answer = await call(
      'PUT',
      `/api/dash/users/${seededUser(target).id}`,
      editBody(target, { name: 'اسم جديد' })
    );

    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('a self rename uses /me without proof and updates the cached record', async () => {
    await signInUnproven('admin@gmail.com');
    const self = seededUser('admin@gmail.com');
    const { QueryClient } = await import('@tanstack/react-query');
    const { entityKeys } = await import('@/lib/api/query-cache');
    const { renameSelf } = await import('@/lib/users/rename');
    const queryClient = new QueryClient();
    const entity = { keys: entityKeys('users') };
    queryClient.setQueryData(
      entity.keys.detail(self.id),
      store.toUserClient(self)
    );

    const answer = await renameSelf(queryClient, entity, self.id, 'اسم جديد');

    expect(store.users.find(self.id)?.name).toBe('اسم جديد');
    expect(store.session.get()?.user.name).toBe('اسم جديد');
    expect(queryClient.getQueryData(entity.keys.detail(self.id))).toMatchObject(
      {
        name: 'اسم جديد',
        updatedAt: answer.data.updatedAt,
      }
    );
  });

  test.each([
    ['a new password', () => ({ password: 'Newpass@123' })],
    ['a new email', () => ({ email: 'changed.user2@gmail.com' })],
    ['a new phone number', () => ({ phoneNumber: '0555555555' })],
    ['a cleared phone number', () => ({ phoneNumber: null })],
    ['another role', () => ({ roleId: seededRole('محرر').id })],
    [
      'a custom role',
      () => ({
        roleId: CUSTOM_ROLE_VALUE,
        permissions: matrix({ home: ['view'] }),
      }),
    ],
    ['the active flag', () => ({ isActive: !seededUser(target).isActive })],
  ])('%s needs the window', async (_, change) => {
    await signInUnproven('admin@gmail.com');
    const url = `/api/dash/users/${seededUser(target).id}`;
    const before = { ...seededUser(target) };

    expectRefused(await call('PUT', url, editBody(target, change())));
    expect(seededUser(target)).toEqual(before);

    await reauthenticate();
    const answer = await call('PUT', url, editBody(target, change()));
    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('a new password asks before it looks for the user', async () => {
    await signInUnproven('admin@gmail.com');

    const answer = await call(
      'PUT',
      '/api/dash/users/01910000-0000-7000-8000-000000000999',
      editBody(target, { password: 'Newpass@123' })
    );

    expectRefused(answer);
  });

  test('restating the same values is a rename, not a change', async () => {
    await signInUnproven('admin@gmail.com');

    const answer = await call(
      'PUT',
      `/api/dash/users/${seededUser(target).id}`,
      editBody(target)
    );

    expect(answer.status).toBe(HTTP_STATUS.OK);
  });
});

describe('a captcha token on a reauth route', () => {
  const NEW_PASSWORD = 'Newpass@123';

  test('is spent by a request the missing proof refused, as the server spends it', async () => {
    await signInUnproven('admin@gmail.com');
    const headers = { [CAPTCHA_HEADER]: 'spent-by-a-refusal' };

    expectRefused(
      await call(
        'POST',
        '/api/dash/users/me/change-password',
        { newPassword: NEW_PASSWORD },
        headers
      )
    );
    await reauthenticate();
    const again = await call(
      'POST',
      '/api/dash/users/me/change-password',
      { newPassword: NEW_PASSWORD },
      headers
    );

    expect(again.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(again)).toBe(otpMsg.captchaFailed);
  });

  test('a new token goes through once the proof is open', async () => {
    await signInUnproven('admin@gmail.com');
    await call(
      'POST',
      '/api/dash/users/me/change-password',
      { newPassword: NEW_PASSWORD },
      { [CAPTCHA_HEADER]: 'first-token' }
    );
    await reauthenticate();

    const answer = await call(
      'POST',
      '/api/dash/users/me/change-password',
      { newPassword: NEW_PASSWORD },
      { [CAPTCHA_HEADER]: 'second-token' }
    );

    expect(answer.status).toBe(HTTP_STATUS.OK);
  });
});
