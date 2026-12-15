import type { NavGrant, NavItemData } from '@/components/dash/nav';

import Link from 'next/link';
import { useRouter } from 'next/router';
import { Fragment, memo, useMemo } from 'react';

import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import {
  indexNavPaths,
  menuChildren,
  navItemHeld,
  navTrail,
} from '@/components/dash/nav';

import { dashboardNav } from '../nav-data';
import { useHoldsNavGrant } from '../use-dashboard-nav';

type Holds = (grant: NavGrant) => boolean;

const NAV_PATHS = indexNavPaths(dashboardNav);
// Past this, the crumbs between the first and the last two fold into a menu.
const MAX_CRUMBS = 3;

// A page the user cannot open is named, not linked: in the trail, and in the
// folded part of it. A menu of an item's children leaves such pages out.
const CrumbMenu = memo(
  ({
    items,
    holds,
    title,
    label,
  }: {
    items: readonly NavItemData[];
    holds: Holds;
    title?: string;
    label?: string;
  }) => (
    <DropdownMenu>
      <DropdownMenuTrigger
        className='flex items-center gap-1 rounded'
        aria-label={label}
      >
        {title ? (
          <>
            <span>{title}</span>
            <Icon icon='solar:alt-arrow-down-linear' className='size-4' />
          </>
        ) : (
          <BreadcrumbEllipsis />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align='start'>
        {items.map((item) =>
          navItemHeld(item, holds) ? (
            <DropdownMenuItem key={item.path} asChild>
              <Link href={item.path}>{item.title}</Link>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem key={item.path} disabled>
              {item.title}
            </DropdownMenuItem>
          )
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
);
CrumbMenu.displayName = 'CrumbMenu';

const Crumb = memo(
  ({
    item,
    current,
    holds,
  }: {
    item: NavItemData;
    current: boolean;
    holds: Holds;
  }) => {
    const children = useMemo(
      () => menuChildren(item).filter((child) => navItemHeld(child, holds)),
      [item, holds]
    );
    if (children.length > 0)
      return <CrumbMenu items={children} holds={holds} title={item.title} />;
    if (current) return <BreadcrumbPage>{item.title}</BreadcrumbPage>;
    if (!navItemHeld(item, holds)) return <span>{item.title}</span>;
    return <BreadcrumbLink href={item.path}>{item.title}</BreadcrumbLink>;
  }
);
Crumb.displayName = 'Crumb';

export const Breadcrumbs = memo(() => {
  const holds = useHoldsNavGrant();
  const trail = navTrail(NAV_PATHS, useRouter().pathname);
  const current = trail[trail.length - 1];
  const folded =
    trail.length > MAX_CRUMBS ? trail.slice(1, 1 - MAX_CRUMBS) : [];
  const shown =
    folded.length > 0 ? [trail[0], ...trail.slice(1 - MAX_CRUMBS)] : trail;

  return (
    <Breadcrumb>
      <BreadcrumbList>
        {shown.map((item, index) => (
          <Fragment key={item.path}>
            {index > 0 && <BreadcrumbSeparator />}
            {index === 1 && folded.length > 0 && (
              <>
                <BreadcrumbItem>
                  <CrumbMenu
                    items={folded}
                    holds={holds}
                    label='عرض المسار كاملا'
                  />
                </BreadcrumbItem>
                <BreadcrumbSeparator />
              </>
            )}
            <BreadcrumbItem>
              <Crumb item={item} current={item === current} holds={holds} />
            </BreadcrumbItem>
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
});
Breadcrumbs.displayName = 'Breadcrumbs';
