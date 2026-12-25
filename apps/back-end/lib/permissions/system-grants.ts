/**
 * ⚠️ `scripts/migrate.ts` imports this and runs with nothing but `DATABASE_URL`
 * set: nothing here may reach `@/db` or `@/lib/env.server`.
 */
import type { Tx } from '@/db/transaction';
import type { PagePermissions } from '@app/shared/permissions/matrix';

import { eq, sql } from 'drizzle-orm';

import { rolePermissions, roles } from '@/db/schema';

import {
  DEFAULT_PAGE_PERMISSIONS,
  ROLE_SCOPE,
} from '@app/shared/permissions/constants';

/** Every action of every page: what a system role holds. */
export const fullMatrix = (): PagePermissions =>
  DEFAULT_PAGE_PERMISSIONS.map(({ name, availablePermissions }) => ({
    name,
    permissions: Object.fromEntries(
      availablePermissions.map((action) => [action, true])
    ),
  }));

/**
 * Gives every system role the pages and actions a release added. Nobody else
 * can: such a role is not editable from the dashboard, the permission checker
 * has no bypass for it, and an administrator confers only what they hold, so
 * without this a new page is out of everybody's reach.
 *
 * An action already stored stays as it is, `false` included. A signed-in
 * administrator needs no new sign-in: the next live read finds the session's
 * copy behind and rewrites it (`liveGrants` in `./checker.ts`).
 *
 * Returns the pages written, one for each role that lacked something.
 */
export async function grantSystemRoles(
  executor: Pick<Tx, 'insert' | 'select'>
): Promise<string[]> {
  const systemRoles = await executor
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.scope, ROLE_SCOPE.SYSTEM));
  if (systemRoles.length === 0) return [];

  const merged = sql`excluded.permissions || ${rolePermissions.permissions}`;
  const written = await executor
    .insert(rolePermissions)
    .values(
      systemRoles.flatMap(({ id }) =>
        fullMatrix().map(({ name, permissions }) => ({
          roleId: id,
          pageName: name,
          permissions,
        }))
      )
    )
    .onConflictDoUpdate({
      target: [rolePermissions.roleId, rolePermissions.pageName],
      set: { permissions: merged },
      setWhere: sql`${merged} <> ${rolePermissions.permissions}`,
    })
    .returning({ pageName: rolePermissions.pageName });
  return written.map(({ pageName }) => pageName);
}
