import { describe, expect, test } from 'bun:test';

import { problemBody } from '@app/shared/api/wire';
import { CUSTOM_AUTH_CODE } from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_INVALID_CREDENTIALS,
  MSG_LOGIN_REQUIRED,
} from '@app/shared/messages/auth';
import {
  MSG_INSUFFICIENT_PERMISSIONS,
  MSG_ROLE_HAS_USERS,
} from '@app/shared/messages/permissions';

import {
  call,
  messageOf,
  seededRole,
  seededUser,
  signIn,
  signInWithRole,
  store,
  useMockApi,
} from './mocks-harness';

useMockApi();

const refusedSignIn = {
  ...problemBody(401, MSG_INVALID_CREDENTIALS, CUSTOM_AUTH_CODE),
  message: MSG_INVALID_CREDENTIALS,
};

describe('sign-in eligibility (roleAllowsLogin)', () => {
  test('a member of a deactivated role is refused as the server refuses', async () => {
    const member = seededUser('user2@gmail.com');
    expect(member.isActive).toBe(true);
    expect(store.roles.find(member.roleId ?? '')?.isActive).toBe(false);

    const answer = await signIn(member.email);
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(answer.json).toEqual(refusedSignIn);
    expect((await call('GET', '/api/auth/get-session')).json).toBeNull();
  });

  test('a deactivated account is refused', async () => {
    const inactive = seededUser('user5@gmail.com');
    expect(inactive.isActive).toBe(false);
    expect((await signIn(inactive.email)).json).toEqual(refusedSignIn);
  });

  test('an account with no role is refused', async () => {
    const user = seededUser('user1@gmail.com');
    store.users.update(user.id, { roleId: null, role: null });
    expect((await signIn(user.email)).status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });

  test('a role with members is not deleted, and they still sign in', async () => {
    await signIn('admin@gmail.com');
    const editor = seededRole('محرر');
    const answer = await call('DELETE', `/api/dash/permissions/${editor.id}`);
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(answer)).toBe(MSG_ROLE_HAS_USERS);
    expect((await signIn('user1@gmail.com')).status).toBe(HTTP_STATUS.OK);
  });
});

describe('a role deactivated under a signed-in member (liveGrants)', () => {
  test('every gated route answers 403, the self-edit included', async () => {
    const { user, role } = await signInWithRole({
      home: ['view'],
      users: ['view', 'edit'],
    });
    expect((await call('GET', '/api/dash/users')).status).toBe(200);

    store.roles.update(role.id, { isActive: false });

    for (const answer of [
      await call('GET', '/api/dash/users'),
      await call('GET', `/api/dash/users/${user.id}`),
      await call('PUT', `/api/dash/users/${user.id}`, { name: 'اسم جديد' }),
    ]) {
      expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
      expect(messageOf(answer)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
    }
    expect(store.users.find(user.id)?.name).toBe(user.name);
  });

  test('the session ends, as the server revokes it', async () => {
    await signInWithRole({ users: ['view'] }, { roleActive: false });
    expect((await call('GET', '/api/auth/get-session')).json).toBeNull();
    const answer = await call('GET', '/api/dash/users');
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(messageOf(answer)).toBe(MSG_LOGIN_REQUIRED);
  });

  test('an own-scope grant is refused the same way', async () => {
    await signInWithRole(
      { users: ['viewOwn', 'editOwn', 'create'] },
      { roleActive: false }
    );
    expect((await call('GET', '/api/dash/users')).status).toBe(
      HTTP_STATUS.FORBIDDEN
    );
  });

  test('a deactivated account answers 401', async () => {
    const { user } = await signInWithRole({ users: ['view'] });
    store.users.update(user.id, { isActive: false });
    const answer = await call('GET', '/api/dash/users');
    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(messageOf(answer)).toBe(MSG_LOGIN_REQUIRED);
  });
});
