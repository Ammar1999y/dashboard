import { describe, expect, test } from 'bun:test';

import * as z from 'zod';
import { HTTP_STATUS } from '@app/shared/http-status';
import { MSG_INVALID_INPUT } from '@app/shared/messages/common';
import {
  MSG_CANNOT_GRANT_UNOWNED_PERMISSIONS,
  MSG_INSUFFICIENT_PERMISSIONS,
} from '@app/shared/messages/permissions';
import {
  MSG_CUSTOM_ROLE_NEEDS_PERMISSIONS,
  MSG_PHONE_EXISTS,
} from '@app/shared/messages/users';
import { idRequired } from '@app/shared/messages/validation';
import { CUSTOM_ROLE_VALUE } from '@app/shared/permissions/constants';
import { userRowsSchema } from '@app/shared/responses/users';
import { adminUpdateUserBodySchema } from '@app/shared/validation/users';

import { toUserForm } from '@/utils/validation/auth';

import {
  call,
  createdId,
  listedIds,
  matrix,
  messageOf,
  newUserBody,
  seededRole,
  seededUser,
  signIn,
  signInUnproven,
  signInWithRole,
  store,
  useMockApi,
} from './mocks-harness';

useMockApi();

const editBody = (email: string, extra: Record<string, unknown> = {}) => {
  const { password: _, ...form } = adminUpdateUserBodySchema.parse(
    toUserForm(store.toUserClient(seededUser(email)))
  );
  return { ...form, ...extra };
};

describe('self renaming', () => {
  test('requires a session on /me', async () => {
    const answer = await call('PUT', '/api/dash/users/me', {
      name: 'اسم جديد',
    });

    expect(answer.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });

  test('needs no edit grant and refuses extra fields', async () => {
    const { user } = await signInWithRole({});
    store.reauth.set(null);

    const renamed = await call('PUT', '/api/dash/users/me', {
      name: 'اسم جديد',
    });
    expect(renamed.status).toBe(HTTP_STATUS.OK);
    expect(store.users.find(user.id)?.name).toBe('اسم جديد');

    const refused = await call('PUT', '/api/dash/users/me', {
      name: 'اسم آخر',
      isActive: false,
    });
    expect(refused.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(store.users.find(user.id)).toMatchObject({
      name: 'اسم جديد',
      isActive: true,
    });
  });

  test('refuses the caller’s own id on the admin endpoint', async () => {
    await signInUnproven('admin@gmail.com');
    const user = seededUser('admin@gmail.com');

    const answer = await call('PUT', `/api/dash/users/${user.id}`, {
      name: 'اسم جديد',
    });

    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(store.users.find(user.id)?.name).toBe(user.name);
  });
});

describe('seeded phones', () => {
  test('are stored as the shared schema stores them, once each', () => {
    const phones = store.users
      .all()
      .map((u) => u.phoneNumber)
      .filter(Boolean);
    expect(phones.length).toBeGreaterThan(0);
    for (const phone of phones) expect(phone).toMatch(/^9665\d{8}$/);
    expect(new Set(phones).size).toBe(phones.length);
  });

  test('survive an edit form round trip, so a rename keeps them verified', async () => {
    await signIn('admin@gmail.com');
    const user = seededUser('user2@gmail.com');
    expect(user.phoneNumberVerified).toBe(true);

    const answer = await call(
      'PUT',
      `/api/dash/users/${user.id}`,
      editBody(user.email, { name: 'سارة محمد علي' })
    );
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(store.users.find(user.id)).toMatchObject({
      name: 'سارة محمد علي',
      phoneNumber: user.phoneNumber,
      phoneNumberVerified: true,
    });
  });
});

describe('ux_users_phone_number', () => {
  test('refuses a create repeating a number, in any spelling', async () => {
    await signIn('admin@gmail.com');
    const taken = seededUser('user2@gmail.com').phoneNumber;
    const editor = seededRole('محرر');
    const answer = await call(
      'POST',
      '/api/dash/users',
      newUserBody({ roleId: editor.id, phoneNumber: `0${taken?.slice(3)}` })
    );
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(answer)).toBe(MSG_PHONE_EXISTS);
  });

  test('refuses an update to another user’s number', async () => {
    await signIn('admin@gmail.com');
    const taken = seededUser('user2@gmail.com').phoneNumber;
    const answer = await call(
      'PUT',
      `/api/dash/users/${seededUser('user4@gmail.com').id}`,
      editBody('user4@gmail.com', { phoneNumber: taken })
    );
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(answer)).toBe(MSG_PHONE_EXISTS);
  });

  test('ignores users with no number', async () => {
    await signIn('admin@gmail.com');
    const editor = seededRole('محرر');
    for (let i = 0; i < 2; i += 1)
      expect(
        (
          await call(
            'POST',
            '/api/dash/users',
            newUserBody({ roleId: editor.id })
          )
        ).status
      ).toBe(HTTP_STATUS.CREATED);
  });
});

describe('role authority on user writes', () => {
  test('a custom role needs permissions.create', async () => {
    await signIn('user1@gmail.com');
    const answer = await call(
      'POST',
      '/api/dash/users',
      newUserBody({
        roleId: CUSTOM_ROLE_VALUE,
        permissions: matrix({ home: ['view'] }),
      })
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
  });

  test('a custom role cannot grant more than the actor holds', async () => {
    await signInWithRole({
      users: ['view', 'create'],
      permissions: ['create'],
      media: ['view'],
    });
    const answer = await call(
      'POST',
      '/api/dash/users',
      newUserBody({
        roleId: CUSTOM_ROLE_VALUE,
        permissions: matrix({ media: ['view', 'publish'] }),
      })
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_CANNOT_GRANT_UNOWNED_PERMISSIONS);
  });

  test('a standard role cannot grant more than the actor holds', async () => {
    await signInWithRole({ users: ['view', 'create'] });
    const answer = await call(
      'POST',
      '/api/dash/users',
      newUserBody({ roleId: seededRole('محرر').id })
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_CANNOT_GRANT_UNOWNED_PERMISSIONS);
  });

  test('a target whose role outranks the actor is refused, unchanged', async () => {
    await signInWithRole({ users: ['view', 'edit'] });
    const target = seededUser('user1@gmail.com');
    const answer = await call(
      'PUT',
      `/api/dash/users/${target.id}`,
      editBody(target.email, { name: 'اسم آخر' })
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
    expect(store.users.find(target.id)?.name).toBe(target.name);
  });

  test('an unknown or inactive role is not found', async () => {
    await signIn('admin@gmail.com');
    for (const roleId of [
      '01900000-0000-7000-8000-0000000fffff',
      seededRole('مشاهد').id,
    ]) {
      const answer = await call(
        'POST',
        '/api/dash/users',
        newUserBody({ roleId })
      );
      expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    }
  });

  test('restating a member’s deactivated role still saves', async () => {
    await signIn('admin@gmail.com');
    const member = seededUser('user2@gmail.com');
    const answer = await call(
      'PUT',
      `/api/dash/users/${member.id}`,
      editBody(member.email, { name: 'اسم معدل' })
    );
    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('switching to a custom role needs a matrix', async () => {
    await signIn('admin@gmail.com');
    const member = seededUser('user1@gmail.com');
    const answer = await call(
      'PUT',
      `/api/dash/users/${member.id}`,
      editBody(member.email, { roleId: CUSTOM_ROLE_VALUE })
    );
    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(answer)).toBe(MSG_CUSTOM_ROLE_NEEDS_PERMISSIONS);
  });

  test('changing a custom matrix needs permissions.edit, a rename does not', async () => {
    await signInWithRole({
      home: ['view'],
      users: ['view', 'edit'],
      permissions: ['create'],
    });
    const custom = seededUser('user3@gmail.com');
    expect(custom.roleId).toBe(CUSTOM_ROLE_VALUE);

    const renamed = await call(
      'PUT',
      `/api/dash/users/${custom.id}`,
      editBody(custom.email, { name: 'اسم مخصص' })
    );
    expect(renamed.status).toBe(HTTP_STATUS.OK);

    const regranted = await call(
      'PUT',
      `/api/dash/users/${custom.id}`,
      editBody(custom.email, {
        permissions: matrix({ home: ['view'], users: ['view'] }),
      })
    );
    expect(regranted.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(regranted)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
  });
});

describe('own-record scope (viewOwn / editOwn / deleteOwn)', () => {
  test('reaches only the users the actor created', async () => {
    const { user: actor, role } = await signInWithRole({
      home: ['view'],
      users: ['viewOwn', 'editOwn', 'deleteOwn', 'create'],
    });
    const created = await call(
      'POST',
      '/api/dash/users',
      newUserBody({ roleId: role.id })
    );
    expect(created.status).toBe(HTTP_STATUS.CREATED);
    const ownId = createdId(created);
    expect(store.users.find(ownId)?.createdBy).toBe(actor.id);

    expect(listedIds(await call('GET', '/api/dash/users'))).toEqual([ownId]);

    const other = seededUser('user1@gmail.com');
    for (const answer of [
      await call('GET', `/api/dash/users/${other.id}`),
      await call(
        'PUT',
        `/api/dash/users/${other.id}`,
        editBody(other.email, { name: 'ليس لي' })
      ),
      await call('DELETE', `/api/dash/users/${other.id}`),
    ])
      expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);

    expect((await call('GET', `/api/dash/users/${ownId}`)).status).toBe(200);
    expect(
      (
        await call('PUT', `/api/dash/users/${ownId}`, {
          ...editBody(store.users.find(ownId)?.email ?? ''),
          name: 'لي',
        })
      ).status
    ).toBe(HTTP_STATUS.OK);
    expect((await call('DELETE', `/api/dash/users/${ownId}`)).status).toBe(
      HTTP_STATUS.OK
    );
  });
});

describe('the server’s input order', () => {
  test('a malformed id is a 422', async () => {
    await signIn('admin@gmail.com');
    const answer = await call('GET', '/api/dash/users/not-an-id');
    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(answer)).toBe(idRequired);
  });

  test('a body that is not an object is a 400, ahead of the id', async () => {
    await signIn('admin@gmail.com');
    for (const body of ['null', '[]', '{nope']) {
      const answer = await call('PUT', '/api/dash/users/not-an-id', body);
      expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
      expect(messageOf(answer)).toBe(MSG_INVALID_INPUT);
    }
    expect((await call('POST', '/api/dash/users', 'null')).status).toBe(
      HTTP_STATUS.BAD_REQUEST
    );
  });

  test('your own account reads without users.view', async () => {
    const { user } = await signInWithRole({ home: ['view'] });
    expect((await call('GET', `/api/dash/users/${user.id}`)).status).toBe(
      HTTP_STATUS.OK
    );
    expect((await call('GET', '/api/dash/users')).status).toBe(
      HTTP_STATUS.FORBIDDEN
    );
  });
});

describe('what each listed user offers', () => {
  const listed = async (search: string) =>
    z
      .object({ data: userRowsSchema })
      .parse(
        (
          await call(
            'GET',
            `/api/dash/users?search=${encodeURIComponent(search)}`
          )
        ).json
      ).data;

  test('the server answers per row, and the write agrees', async () => {
    const target = seededUser('user1@gmail.com');

    await signIn('admin@gmail.com');
    expect((await listed(target.email))[0]).toMatchObject({
      id: target.id,
      canEdit: true,
      canDelete: true,
    });

    // Holds every users grant, but not what the target's role confers.
    const { user } = await signInWithRole({
      users: ['view', 'edit', 'delete'],
    });
    expect((await listed(target.email))[0]).toMatchObject({
      id: target.id,
      canEdit: false,
      canDelete: false,
    });
    const answer = await call(
      'PUT',
      `/api/dash/users/${target.id}`,
      editBody(target.email, { name: 'اسم آخر' })
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);

    // One's own row is the account page's, and never deleted.
    expect((await listed(user.email))[0]).toMatchObject({
      id: user.id,
      canEdit: false,
      canDelete: false,
    });
  });
});
