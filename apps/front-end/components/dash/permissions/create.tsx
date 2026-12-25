import type { PermissionClient } from '@/types/permission';
import type {
  CreatePermissionInput,
  CreatePermissionOutput,
} from '@/utils/validation/permissions';

import { useCallback } from 'react';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { createPermissionSchema } from '@app/shared/validation/permissions';

import { DEFAULT_PERMISSION } from '@/utils/validation/permissions';

import { Form } from '@/components/form/form';

import { wholeMatrix } from '../permission-matrix/matrix';
import { RequireGrant, useResourceAccess } from '../shared/access';
import { FormHeader } from '../shared/form-header';
import { createdRowActions } from '../shared/row-actions';
import { UnsavedGuard } from '../shared/unsaved-guard';
import { useEntityMutations } from '../shared/use-entity-mutations';
import { cacheRoleOption } from './cache';
import { permissionEntity, ROLE_OPTIONS_KEY } from './entity';
import { PermissionFields } from './fields';

const NEW_ROLE = { ...DEFAULT_PERMISSION, permissions: wholeMatrix([]) };

export default function CreatePermission() {
  return (
    <RequireGrant resource='permissions' action='create'>
      <CreatePermissionForm />
    </RequireGrant>
  );
}

function CreatePermissionForm() {
  const queryClient = useQueryClient();
  const methods = useForm<
    CreatePermissionInput,
    unknown,
    CreatePermissionOutput
  >({
    resolver: zodResolver(createPermissionSchema),
    defaultValues: NEW_ROLE,
  });
  const { create } = useEntityMutations<PermissionClient>(permissionEntity);
  const { can } = useResourceAccess(permissionEntity.resource);

  const onSubmit = useCallback(
    (data: CreatePermissionOutput) =>
      create(
        data,
        (created) => ({
          ...data,
          ...created,
          description: data.description ?? null,
          usersCount: 0,
          ...createdRowActions(can),
        }),
        (row) => cacheRoleOption(queryClient, row),
        () => void queryClient.invalidateQueries({ queryKey: ROLE_OPTIONS_KEY })
      ),
    [can, create, queryClient]
  );

  return (
    <Form methods={methods} onSubmit={onSubmit}>
      <UnsavedGuard />
      <FormHeader
        title='إنشاء صلاحية جديدة'
        cancelHref={permissionEntity.route}
      />
      <PermissionFields />
    </Form>
  );
}
