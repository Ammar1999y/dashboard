import type { ComboboxOption } from '@/components/form/form-combobox';
import type { RoleSummary } from '@/types/permission';

import { memo, useMemo } from 'react';

import { CUSTOM_ROLE_VALUE } from '@app/shared/permissions/constants';
import { MSG_NO_ASSIGNABLE_ROLES } from '@/constants/messages';

import FormCombobox from '@/components/form/form-combobox';

import { ROLE_OPTIONS, ROLE_OPTIONS_KEY } from '../permissions/entity';
import { useResourceAccess } from '../shared/access';

const toOption = (role: RoleSummary): ComboboxOption => ({
  id: role.id,
  label: role.roleName,
});

// Not a role row: picking it grants the user their own permission matrix.
export const CUSTOM_OPTION: ComboboxOption = {
  id: CUSTOM_ROLE_VALUE,
  label: 'مخصص',
};

interface RoleComboboxProps {
  /**
   * The edited user's role, which stays on offer: the server accepts it
   * restated even when the list leaves it out (inactive, or out of reach, or
   * custom without the grant to create one), and a user who may not read the
   * list has nothing else to pick. Taken from the record, not the field, so
   * picking something else never takes it away.
   */
  current?: ComboboxOption;
}

/**
 * The options offered besides the role list: the edited user's role, and a
 * new custom role, which takes the grant to create one.
 */
export const roleExtras = (
  current: ComboboxOption | undefined,
  canCreateCustom: boolean
): ComboboxOption[] => [
  ...(current ? [current] : []),
  ...(canCreateCustom && current?.id !== CUSTOM_ROLE_VALUE
    ? [CUSTOM_OPTION]
    : []),
];

export const RoleCombobox = memo(({ current }: RoleComboboxProps) => {
  const { can } = useResourceAccess('permissions');
  const canCreateCustom = can('create');
  const extraOptions = useMemo(
    () => roleExtras(current, canCreateCustom),
    [current, canCreateCustom]
  );

  return (
    <FormCombobox
      name='roleId'
      label='الصلاحية'
      required
      placeholder='اختر الصلاحية'
      searchPlaceholder='ابحث عن الصلاحية...'
      queryKey={ROLE_OPTIONS_KEY}
      endpoint={ROLE_OPTIONS}
      toOption={toOption}
      extraOptions={extraOptions}
      remote={can('view')}
      emptyText={MSG_NO_ASSIGNABLE_ROLES}
    />
  );
});

RoleCombobox.displayName = 'RoleCombobox';
