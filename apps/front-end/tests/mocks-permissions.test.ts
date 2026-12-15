import { describe, expect, test } from 'bun:test';

import * as z from 'zod';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_CANNOT_EDIT_OWN_ROLE,
  MSG_CANNOT_GRANT_UNOWNED_PERMISSIONS,
  MSG_CUSTOM_ROLE_PREFIX_FORBIDDEN,
  MSG_INSUFFICIENT_PERMISSIONS,
  MSG_ROLE_HAS_USERS,
  MSG_ROLE_NAME_EXISTS,
} from '@app/shared/messages/permissions';
import { CUSTOM_ROLE_NAME_PREFIX } from '@app/shared/permissions/roles';
import { permissionRowsSchema } from '@app/shared/responses/permissions';

import {
  call,
  createdId,
  listedIds,
  matrix,
  messageOf,
  seededRole,
  signIn,
  signInWithRole,
  store,
  useMockApi,
} from './mocks-harness';

useMockApi();

const roleBody = (extra: Record<string, unknown> = {}) => ({
  roleName: 'دور تجريبي',
  description: null,
  isActive: true,
  permissions: matrix({ home: ['view'] }),
  ...extra,
});

const PERMISSIONS_ADMIN = {
  home: ['view'],
  permissions: ['view', 'edit', 'create'],
} as const;

describe('role writes', () => {
  test('a name in the custom prefix is a 400', async () => {
    await signIn('admin@gmail.com');
    const answer = await call(
      'POST',
      '/api/dash/permissions',
      roleBody({ roleName: `${CUSTOM_ROLE_NAME_PREFIX}x` })
    );
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(answer)).toBe(
      MSG_CUSTOM_ROLE_PREFIX_FORBIDDEN(CUSTOM_ROLE_NAME_PREFIX)
    );
  });

  test('a matrix beyond the actor’s is a 403', async () => {
    await signInWithRole({ ...PERMISSIONS_ADMIN });
    const answer = await call(
      'POST',
      '/api/dash/permissions',
      roleBody({ permissions: matrix({ users: ['view'] }) })
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_CANNOT_GRANT_UNOWNED_PERMISSIONS);
  });

  test('names are unique exactly, as the index compares them', async () => {
    await signIn('admin@gmail.com');
    const taken = await call(
      'POST',
      '/api/dash/permissions',
      roleBody({ roleName: 'محرر' })
    );
    expect(taken.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(taken)).toBe(MSG_ROLE_NAME_EXISTS);

    expect(
      (
        await call(
          'POST',
          '/api/dash/permissions',
          roleBody({ roleName: 'Role' })
        )
      ).status
    ).toBe(HTTP_STATUS.CREATED);
    expect(
      (
        await call(
          'POST',
          '/api/dash/permissions',
          roleBody({ roleName: 'role' })
        )
      ).status
    ).toBe(HTTP_STATUS.CREATED);
  });

  test('your own role cannot be edited', async () => {
    const { role } = await signInWithRole({ ...PERMISSIONS_ADMIN });
    const answer = await call(
      'PUT',
      `/api/dash/permissions/${role.id}`,
      roleBody({ roleName: role.roleName })
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_CANNOT_EDIT_OWN_ROLE);
  });

  // The list hides this action: the role always has a user, its holder.
  test('your own role cannot be deleted', async () => {
    const { role } = await signInWithRole({
      ...PERMISSIONS_ADMIN,
      permissions: ['view', 'edit', 'create', 'delete'],
    });
    const answer = await call('DELETE', `/api/dash/permissions/${role.id}`);
    expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    expect(messageOf(answer)).toBe(MSG_ROLE_HAS_USERS);
  });

  test('deactivating a role needs permissions.delete', async () => {
    await signIn('admin@gmail.com');
    const created = await call('POST', '/api/dash/permissions', roleBody());
    const roleId = createdId(created);

    await signInWithRole({ ...PERMISSIONS_ADMIN });
    const answer = await call(
      'PUT',
      `/api/dash/permissions/${roleId}`,
      roleBody({ isActive: false })
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
    expect(store.roles.find(roleId)?.isActive).toBe(true);
  });

  test('a role outranking the actor is refused, and kept', async () => {
    await signInWithRole({
      ...PERMISSIONS_ADMIN,
      permissions: ['view', 'edit', 'delete'],
    });
    const editor = seededRole('محرر');
    for (const answer of [
      await call(
        'PUT',
        `/api/dash/permissions/${editor.id}`,
        roleBody({ roleName: editor.roleName, permissions: undefined })
      ),
      await call('DELETE', `/api/dash/permissions/${editor.id}`),
    ]) {
      expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
      expect(messageOf(answer)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
    }
    expect(store.roles.find(editor.id)).toMatchObject({
      roleName: editor.roleName,
      isActive: editor.isActive,
    });
  });

  test('an omitted matrix or description is kept', async () => {
    await signIn('admin@gmail.com');
    const roleId = createdId(
      await call(
        'POST',
        '/api/dash/permissions',
        roleBody({ description: 'وصف' })
      )
    );
    const {
      permissions: _,
      description: __,
      ...rest
    } = roleBody({
      roleName: 'اسم جديد',
    });
    expect(
      (await call('PUT', `/api/dash/permissions/${roleId}`, rest)).status
    ).toBe(HTTP_STATUS.OK);
    expect(store.roles.find(roleId)).toMatchObject({
      roleName: 'اسم جديد',
      description: 'وصف',
      permissions: matrix({ home: ['view'] }),
    });
  });
});

describe('own-record scope on roles', () => {
  test('lists and opens only the roles the actor created', async () => {
    const { user } = await signInWithRole({
      home: ['view'],
      permissions: ['viewOwn', 'editOwn', 'create'],
    });
    const ownId = createdId(
      await call('POST', '/api/dash/permissions', roleBody())
    );
    expect(store.roles.find(ownId)?.createdBy).toBe(user.id);

    expect(listedIds(await call('GET', '/api/dash/permissions'))).toEqual([
      ownId,
    ]);
    expect(listedIds(await call('GET', '/api/dash/roles'))).toEqual([ownId]);

    const editor = seededRole('محرر');
    expect(
      (await call('GET', `/api/dash/permissions/${editor.id}`)).status
    ).toBe(HTTP_STATUS.NOT_FOUND);
    expect((await call('GET', `/api/dash/permissions/${ownId}`)).status).toBe(
      HTTP_STATUS.OK
    );
  });
});

describe('the server’s input order', () => {
  test('a role PUT parses its body before looking the role up', async () => {
    await signIn('admin@gmail.com');
    const missing = '01900000-0000-7000-8000-0000000fffff';
    expect(
      (await call('PUT', `/api/dash/permissions/${missing}`, { nope: 1 }))
        .status
    ).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(
      (await call('PUT', `/api/dash/permissions/${missing}`, roleBody())).status
    ).toBe(HTTP_STATUS.NOT_FOUND);
    expect(
      (await call('PUT', '/api/dash/permissions/not-an-id', roleBody())).status
    ).toBe(HTTP_STATUS.UNPROCESSABLE);
  });
});

describe('what each listed role offers', () => {
  const listed = async () =>
    z
      .object({ data: permissionRowsSchema })
      .parse((await call('GET', '/api/dash/permissions?perPage=50')).json).data;

  test('the server answers per row: grants, reach and one’s own role', async () => {
    const editor = seededRole('محرر');

    await signIn('admin@gmail.com');
    // Authorization alone: the role's users refuse its delete besides.
    expect((await listed()).find(({ id }) => id === editor.id)).toMatchObject({
      canEdit: true,
      canDelete: true,
    });

    const { role } = await signInWithRole({
      ...PERMISSIONS_ADMIN,
      permissions: ['view', 'edit', 'delete'],
    });
    const rows = await listed();
    expect(rows.find(({ id }) => id === editor.id)).toMatchObject({
      canEdit: false,
      canDelete: false,
    });
    expect(rows.find(({ id }) => id === role.id)).toMatchObject({
      canEdit: false,
      canDelete: false,
    });
  });
});
