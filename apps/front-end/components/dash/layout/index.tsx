import type { HeaderStart } from './header';

import { useRouter } from 'next/router';
import { useEffect, useMemo } from 'react';

import { sessionIdentity } from '@/lib/auth/session-scope';
import { useSession } from '@/lib/auth/use-session';
import { grantsKey, readGrants } from '@/lib/grants';
import { cn } from '@/lib/utils';

import { down, useMediaQuery } from '@/hooks/use-media-query';
import { ErrorState } from '@/components/ui/error-state';
import { useSessionScope } from '@/components/app/react-query-provider';
import {
  ThemeLayout,
  useThemeLayout,
} from '@/components/theme-customizer/layout-store';

import { SIGN_IN_PATH } from '../auth/paths';
import { saveRedirectPath } from '../auth/redirect-path';
import { Header } from './header';
import { DashboardSidebar } from './sidebar';
import { DashboardTopNav } from './top-nav';

const MOBILE_QUERY = down('md2');

export default function DashboardLayout({
  children,
  fullBleed = false,
}: {
  children: React.ReactNode;
  /** `Page.fullBleed`: the page takes the whole of `<main>`. */
  fullBleed?: boolean;
}) {
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const themeLayout = useThemeLayout();
  const { replace, asPath } = useRouter();
  const { data: session, isPending, error, refetch } = useSession();
  const userId = session?.user.id;
  const grants = useMemo(
    () => grantsKey(readGrants(session?.session)),
    [session]
  );
  const identity = session ? sessionIdentity(session) : null;
  const cacheReady = useSessionScope(
    isPending || error ? undefined : identity,
    grants
  );

  useEffect(() => {
    if (isPending || userId || error) return;
    saveRedirectPath(asPath);
    void replace(SIGN_IN_PATH);
  }, [isPending, userId, error, asPath, replace]);

  if (isPending) return null;
  if (error)
    return <ErrorState error={error} refetch={refetch} className='m-6' />;
  if (!userId || !cacheReady) return null;

  const horizontal = !isMobile && themeLayout === ThemeLayout.Horizontal;
  const sidebar = !isMobile && !horizontal;
  const mini = themeLayout === ThemeLayout.Mini;
  let headerStart: HeaderStart | undefined;
  if (isMobile) headerStart = 'menu';
  else if (horizontal) headerStart = 'logo';

  // Only the chrome around `<main>` varies, never its place in the tree:
  // crossing the breakpoint or switching layout must not remount the page.
  return (
    <div
      data-slot='slash-layout-root'
      className='min-h-screen w-full bg-background'
    >
      {sidebar && <DashboardSidebar mini={mini} />}
      <div
        className={cn(
          'relative flex w-full flex-col transition-[padding] duration-300 ease-in-out',
          fullBleed ? 'overflow-hidden dh-100' : 'min-h-screen',
          sidebar &&
            (mini ? 'ps-[--layout-nav-width-mini]' : 'ps-[--layout-nav-width]')
        )}
      >
        <Header start={headerStart} />
        {horizontal && <DashboardTopNav />}
        <main
          // Where `restoreFocus` in `@/lib/dialogs` lands.
          tabIndex={-1}
          className={cn(
            'outline-none',
            fullBleed
              ? 'flex min-h-0 flex-1 flex-col'
              : 'container-padding container rounded-lg pb-6 pt-8 transition-[max-width] duration-300 ease-in-out'
          )}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
