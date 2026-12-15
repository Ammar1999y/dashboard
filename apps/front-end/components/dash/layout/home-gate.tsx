import type { ReactNode } from 'react';

import { useRouter } from 'next/router';
import { useEffect } from 'react';

import { LoadingState } from '@/components/ui/loading-state';
import { offeredNavItems } from '@/components/dash/nav';

import { ForbiddenState, useResourceAccess } from '../shared/access';
import { useDashboardNav } from './use-dashboard-nav';

const LeaveFor = ({ path }: { path: string }) => {
  const { replace } = useRouter();
  useEffect(() => {
    void replace(path);
  }, [path, replace]);
  return <LoadingState />;
};

/**
 * The home page, where sign-in, the logo and the error page lead. A user whose
 * role cannot open it goes on to the first page the menus offer them instead
 * of a refusal.
 */
export function HomeGate({ children }: { children: ReactNode }) {
  const { can } = useResourceAccess('home');
  const nav = useDashboardNav();
  if (can('view')) return children;
  const next = offeredNavItems(nav)[0]?.path;
  return next ? <LeaveFor path={next} /> : <ForbiddenState />;
}
