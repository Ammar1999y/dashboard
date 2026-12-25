/** What `db:migrate` gives the system roles when a release adds a page or an action. */
import { beforeEach, expect, test } from 'bun:test';

import { and, eq, sql } from 'drizzle-orm';

import { app } from '@/app';
import { db } from '@/db';
import { rolePermissions, sessions } from '@/db/schema';

import { HTTP_STATUS } from '@app/shared/http-status';
import { ROLE_SCOPE } from '@app/shared/permissions/constants';

import { fullMatrix, grantSystemRoles } from '@/lib/permissions/system-grants';

import { resetTables } from '../helpers/database';
import { authedRequest, seedUser, signedInUser } from '../helpers/session';

beforeEach(() => resetTables());

const pageOf = (roleId: string) =>
  and(
    eq(rolePermissions.roleId, roleId),
    eq(rolePermissions.pageName, 'media')
  );

async function matrixOf(roleId: string) {
  const rows = await db
    .select()
    .from(rolePermissions)
    .where(eq(rolePermissions.roleId, roleId));
  return Object.fromEntries(
    rows.map(({ pageName, permissions }) => [pageName, permissions])
  );
}

const everything = Object.fromEntries(
  fullMatrix().map(({ name, permissions }) => [name, permissions])
);

test('a database with no system role is left alone', async () => {
  await seedUser({ permissions: {} });
  expect(await grantSystemRoles(db)).toEqual([]);
});

test('a missing page is granted to system roles alone, once', async () => {
  const admin = await seedUser({ roleScope: ROLE_SCOPE.SYSTEM });
  const other = await seedUser({ permissions: { users: { view: true } } });
  await grantSystemRoles(db);
  await db.delete(rolePermissions).where(pageOf(admin.roleId));
  const before = await matrixOf(other.roleId);

  expect(await grantSystemRoles(db)).toEqual(['media']);
  expect(await matrixOf(admin.roleId)).toEqual(everything);
  expect(await matrixOf(other.roleId)).toEqual(before);
  expect(await grantSystemRoles(db)).toEqual([]);
});

test('an action added to a page is granted, and one switched off stays off', async () => {
  const admin = await seedUser({ roleScope: ROLE_SCOPE.SYSTEM });
  await grantSystemRoles(db);
  await db
    .update(rolePermissions)
    .set({
      permissions: sql`${rolePermissions.permissions} - 'publish' || '{"delete": false}'::jsonb`,
    })
    .where(pageOf(admin.roleId));

  expect(await grantSystemRoles(db)).toEqual(['media']);
  expect(await matrixOf(admin.roleId)).toEqual({
    ...everything,
    media: { ...everything.media, delete: false },
  });
});

test('an administrator signed in before the upgrade reaches the page without a new sign-in', async () => {
  const admin = await signedInUser({
    permissions: { users: { view: true } },
    roleScope: ROLE_SCOPE.SYSTEM,
  });
  // The cookie's five-minute copy left out: what the browser sends once it ends.
  const session = {
    ...admin,
    cookie: admin.cookie
      .split('; ')
      .filter((cookie) => !cookie.includes('session_data'))
      .join('; '),
  };
  expect(session.cookie).not.toBe(admin.cookie);
  const open = async () => {
    const response = await app.handle(
      authedRequest(session, '/api/dash/media')
    );
    return response.status;
  };
  expect(await open()).toBe(HTTP_STATUS.FORBIDDEN);

  await grantSystemRoles(db);

  expect(await open()).toBe(HTTP_STATUS.OK);
  const [stored] = await db.select().from(sessions);
  expect(stored?.metadata?.permissions?.media?.view).toBe(true);
});
