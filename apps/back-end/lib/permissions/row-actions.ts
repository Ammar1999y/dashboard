import type { PermissionRows } from '@app/shared/permissions/matrix';
import type { ActorPermissions } from '@app/shared/permissions/scope';
import type { EntityID } from '@app/shared/types';

import { inArray } from 'drizzle-orm';

import { dataTableDb } from '@/db';
import { rolePermissions } from '@/db/schema';

import { resolveActionScope } from '@app/shared/permissions/scope';

/** Without `edit` or `delete` on the page no row is offered either, so none needs its role read. */
export const writesOn = (
  permissions: ActorPermissions,
  resource: 'users' | 'permissions'
) =>
  resolveActionScope(permissions, resource, 'edit').allowed ||
  resolveActionScope(permissions, resource, 'delete').allowed;

/**
 * The stored matrix of each role in `roleIds`, read once for a page of rows on
 * the list routes' own pool, for `rowActions`; a role with no rows grants
 * nothing.
 */
export async function roleMatrices(
  roleIds: readonly EntityID[]
): Promise<ReadonlyMap<EntityID, PermissionRows>> {
  const matrices = new Map<EntityID, PermissionRows>();
  if (roleIds.length === 0) return matrices;
  const rows = await dataTableDb
    .select({
      roleId: rolePermissions.roleId,
      pageName: rolePermissions.pageName,
      permissions: rolePermissions.permissions,
    })
    .from(rolePermissions)
    .where(inArray(rolePermissions.roleId, [...new Set(roleIds)]));
  for (const { roleId, ...row } of rows)
    matrices.set(roleId, [...(matrices.get(roleId) ?? []), row]);
  return matrices;
}
