import type { NavGrant, NavSection } from '@/components/dash/nav';

import { useCallback, useMemo } from 'react';

import { resolveActionScope } from '@app/shared/permissions/scope';
import { useGrants } from '@/lib/grants';

import { navForGrants } from '@/components/dash/nav';

import { dashboardNav } from './nav-data';

/** Whether the signed-in user holds a nav item's grant, in any scope. */
export function useHoldsNavGrant(): (grant: NavGrant) => boolean {
  const { permissions } = useGrants();
  return useCallback(
    ({ resource, action }) =>
      resolveActionScope(permissions, resource, action).allowed,
    [permissions]
  );
}

/** The dashboard's menus as the signed-in user may use them. */
export function useDashboardNav(): readonly NavSection[] {
  const holds = useHoldsNavGrant();
  return useMemo(() => navForGrants(dashboardNav, holds), [holds]);
}
