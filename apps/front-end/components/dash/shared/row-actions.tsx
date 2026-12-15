import type { Entity } from './entity';
import type { RowAction, RowActionSpec } from './row-action-bar';
import type { DataTableFeatures } from '@/components/ui/data-table';
import type { RowActions as RowFlags } from '@app/shared/responses/permissions';
import type { EntityID } from '@app/shared/types';
import type { QueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';

import { useRouter } from 'next/router';
import { memo, useCallback, useMemo } from 'react';

import { useQueryClient } from '@tanstack/react-query';
import {
  MSG_CONFIRM_DELETE,
  MSG_ROW_DELETE,
  MSG_ROW_DELETE_CONFIRM,
  MSG_ROW_DELETE_PENDING,
  MSG_ROW_EDIT,
  MSG_ROW_VIEW,
} from '@/constants/messages';
import { api } from '@/lib/api/client';
import { cacheRemoved } from '@/lib/api/query-cache';

import { useResourceAccess } from './access';
import { RowActionBar, rowActionBarColumn } from './row-action-bar';

type AfterDelete = (queryClient: QueryClient, id: EntityID) => void;

const ENTITY_ACTIONS = {
  edit: { id: 'edit', priority: 'primary' },
  delete: { id: 'delete', priority: 'primary' },
} as const satisfies Record<string, RowActionSpec>;

interface EntityActionsInput {
  noun: string;
  /** The row's own name, shown in the delete confirmation. */
  name: string;
  canEdit: boolean;
  canDelete: boolean;
  /** The edit link opens the record read only. */
  readOnly: boolean;
  editHref: string;
  remove: () => Promise<void | { message?: string }>;
}

/** An entity row's actions: edit (or view) and a confirmed delete, each when granted. */
export function entityRowActions({
  noun,
  name,
  canEdit,
  canDelete,
  readOnly,
  editHref,
  remove,
}: EntityActionsInput): RowAction[] {
  const actions: RowAction[] = [];
  if (canEdit)
    actions.push({
      ...ENTITY_ACTIONS.edit,
      kind: 'link',
      label: (readOnly ? MSG_ROW_VIEW : MSG_ROW_EDIT)(noun),
      icon: readOnly ? 'solar:eye-linear' : 'solar:pen-new-square-linear',
      href: editHref,
    });
  if (canDelete)
    actions.push({
      ...ENTITY_ACTIONS.delete,
      kind: 'confirm',
      label: MSG_ROW_DELETE(noun),
      icon: 'solar:trash-bin-trash-linear',
      destructive: true,
      confirm: {
        title: MSG_ROW_DELETE(noun),
        description: MSG_CONFIRM_DELETE(noun, name),
        confirmLabel: MSG_ROW_DELETE_CONFIRM,
        pendingLabel: MSG_ROW_DELETE_PENDING,
        destructive: true,
        run: remove,
      },
    });
  return actions;
}

interface RowActionsProps {
  entity: Entity;
  id: EntityID;
  /** The row's own name, shown in the delete confirmation. */
  name: string;
  /** Other caches that hold the row. Module-level, so the memo holds. */
  afterDelete?: AfterDelete;
  /** From the column: the buttons it has room for. */
  slots: number;
}

/**
 * The flags of a row this client just created, as the server would answer
 * them: the caller made it, so an `own` grant reaches it, and the server let
 * them give it no grant they lack.
 */
export const createdRowActions = (
  can: (action: 'edit' | 'delete') => boolean
): RowFlags => ({ canEdit: can('edit'), canDelete: can('delete') });

interface Offered {
  canEdit: boolean;
  canDelete: boolean;
  /** The edit link opens the record read only. */
  readOnly: boolean;
}

/**
 * What a row offers. Every row but two takes the server's per-row answer, and a
 * row without one (written by this client before a refetch) offers nothing:
 * falling back to the page's grant would offer what the server refuses. The
 * caller's own account links to its own page, and their own role opens read
 * only to a holder of the edit grant; neither is ever deleted here.
 */
function offeredActions({
  row,
  ownAccount,
  ownRole,
  editsPage,
}: {
  row: Partial<RowFlags>;
  ownAccount: boolean;
  ownRole: boolean;
  editsPage: boolean;
}): Offered {
  if (ownAccount) return { canEdit: true, canDelete: false, readOnly: false };
  if (ownRole) return { canEdit: editsPage, canDelete: false, readOnly: true };
  return {
    canEdit: row.canEdit === true,
    canDelete: row.canDelete === true,
    readOnly: false,
  };
}

interface RowActionsOptions {
  /**
   * The rows are user accounts. The signed-in user's own row is editable
   * without the edit grant, and never deletable: the server refuses both.
   * Its edit link goes to the page this builds from the list's own URL, where
   * an account is edited by its owner and which returns to the list.
   */
  ownAccountHref?: (from: string) => string;
  /**
   * The rows are roles. The signed-in user's own role opens read only and is
   * never deletable: the server refuses an edit, and a delete while the role
   * has users, which it always has.
   */
  ownRole?: boolean;
}

/**
 * The actions column of an entity's table: edit link and confirmed delete,
 * each shown to a user who holds the grant. `getName` and `afterDelete` are
 * module-level, like the columns themselves.
 */
export function rowActionsColumn<
  TRow extends { id: EntityID } & Partial<RowFlags>,
>(
  entity: Entity,
  getName: (row: TRow) => string,
  {
    afterDelete,
    ownAccountHref,
    ownRole,
    deletable,
  }: RowActionsOptions &
    Pick<RowActionsProps, 'afterDelete'> & {
      /**
       * What a delete needs from the row besides the caller's grants, which the
       * server refuses otherwise. Module-level, like `getName`.
       */
      deletable?: (row: TRow) => boolean;
    } = {}
): ColumnDef<DataTableFeatures, TRow> {
  return rowActionBarColumn<TRow>(
    Object.values(ENTITY_ACTIONS),
    (row, slots) => (
      <RowActions
        entity={entity}
        id={row.id}
        name={getName(row)}
        afterDelete={afterDelete}
        slots={slots}
        ownAccountHref={ownAccountHref}
        ownRole={ownRole}
        rowCanEdit={row.canEdit === true}
        rowCanDelete={row.canDelete === true && (deletable?.(row) ?? true)}
      />
    )
  );
}

interface EntityActionsProps extends RowActionsProps {
  canEdit: boolean;
  canDelete: boolean;
  readOnly: boolean;
  editHref: string;
}

const EntityActions = memo(
  ({
    entity,
    id,
    name,
    afterDelete,
    slots,
    canEdit,
    canDelete,
    readOnly,
    editHref,
  }: EntityActionsProps) => {
    const queryClient = useQueryClient();
    const remove = useCallback(() => {
      // `afterDelete` may read the row, so it runs before the row leaves.
      const write = () => {
        afterDelete?.(queryClient, id);
        cacheRemoved(queryClient, entity.keys, id);
      };
      return api(
        entity.endpoints.remove,
        { params: { id } },
        { onSuccess: write, onUnreadAnswer: write }
      );
    }, [entity, id, queryClient, afterDelete]);

    const actions = useMemo(
      () =>
        entityRowActions({
          noun: entity.noun,
          name,
          canEdit,
          canDelete,
          readOnly,
          editHref,
          remove,
        }),
      [entity.noun, name, canEdit, canDelete, readOnly, editHref, remove]
    );
    return <RowActionBar actions={actions} slots={slots} />;
  }
);

EntityActions.displayName = 'EntityActions';

interface OwnAccountActionsProps extends Omit<EntityActionsProps, 'editHref'> {
  toAccount: (from: string) => string;
}

/** The one row that reads the list's URL, so no other row renders when it changes. */
const OwnAccountActions = memo(
  ({ toAccount, ...props }: OwnAccountActionsProps) => {
    const { asPath } = useRouter();
    return <EntityActions {...props} editHref={toAccount(asPath)} />;
  }
);

OwnAccountActions.displayName = 'OwnAccountActions';

interface RowActionsPropsWithRow extends RowActionsProps, RowActionsOptions {
  rowCanEdit: boolean;
  rowCanDelete: boolean;
}

const RowActions = memo(
  ({
    ownAccountHref,
    ownRole = false,
    rowCanEdit,
    rowCanDelete,
    ...props
  }: RowActionsPropsWithRow) => {
    const { entity, id } = props;
    const { userId, roleId, can } = useResourceAccess(entity.resource);
    const isOwnAccount = ownAccountHref !== undefined && id === userId;
    const { canEdit, canDelete, readOnly } = offeredActions({
      row: { canEdit: rowCanEdit, canDelete: rowCanDelete },
      ownAccount: isOwnAccount,
      ownRole: ownRole && id === roleId,
      editsPage: can('edit'),
    });
    if (!canEdit && !canDelete) return null;

    return isOwnAccount ? (
      <OwnAccountActions
        {...props}
        toAccount={ownAccountHref}
        canEdit={canEdit}
        canDelete={canDelete}
        readOnly={readOnly}
      />
    ) : (
      <EntityActions
        {...props}
        canEdit={canEdit}
        canDelete={canDelete}
        readOnly={readOnly}
        editHref={entity.editRoute(id)}
      />
    );
  }
);

RowActions.displayName = 'RowActions';
