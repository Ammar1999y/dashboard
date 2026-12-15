import { useMemo } from 'react';

import { DataTable, DataTablePageHeader } from '@/components/ui/data-table';

import { ForbiddenState, useResourceAccess } from '../shared/access';
import { columns } from './columns';
import { permissionEntity } from './entity';

export default function PermissionsList() {
  const { can } = useResourceAccess(permissionEntity.resource);
  const canCreate = can('create');
  const cta = useMemo(
    () =>
      canCreate
        ? { href: permissionEntity.newRoute, label: 'إضافة صلاحية جديدة' }
        : undefined,
    [canCreate]
  );

  if (!can('view'))
    // `create` is granted without `view`: the page is the way to the form.
    return cta ? (
      <DataTablePageHeader title='إدارة الصلاحيات' cta={cta} />
    ) : (
      <ForbiddenState />
    );
  return (
    <DataTable
      title='إدارة الصلاحيات'
      cta={cta}
      columns={columns}
      queryKey={permissionEntity.keys.list}
      endpoint={permissionEntity.endpoints.list}
      storageKey='permissions-table'
    />
  );
}
