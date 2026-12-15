import type { NavGrant, NavItemData, NavSection } from './types';

const NONE: readonly NavItemData[] = [];

export function isNavItemActive(item: NavItemData, pathname: string): boolean {
  if (
    pathname === item.path ||
    (!item.exactMatch &&
      !!item.children?.length &&
      pathname.startsWith(`${item.path}/`))
  ) {
    return true;
  }
  return (
    item.children?.some((child) => isNavItemActive(child, pathname)) ?? false
  );
}

export const visibleNavItems = (
  items: readonly NavItemData[]
): readonly NavItemData[] => items.filter((item) => !item.hidden);

/** Whether a user for whom `holds` answers may open `item`; an item without grants is open to all. */
export const navItemHeld = (
  item: NavItemData,
  holds: (grant: NavGrant) => boolean
): boolean => !item.grants || item.grants.some(holds);

/** The sections with every item `holds` refuses marked hidden, children included. */
export function navForGrants(
  sections: readonly NavSection[],
  holds: (grant: NavGrant) => boolean
): NavSection[] {
  const visit = (item: NavItemData): NavItemData => ({
    ...item,
    hidden: item.hidden || !navItemHeld(item, holds),
    children: item.children?.map(visit),
  });
  return sections.map((section) => ({
    ...section,
    items: section.items.map(visit),
  }));
}

/** The top-level items the menus show, every section in order. */
export const offeredNavItems = (
  sections: readonly NavSection[]
): readonly NavItemData[] =>
  visibleNavItems(sections.flatMap((section) => section.items));

/** What opens under an item in a menu or a breadcrumb; a disabled item never opens. */
export const menuChildren = (item: NavItemData): readonly NavItemData[] =>
  item.disabled || !item.children ? NONE : visibleNavItems(item.children);

/** Each path the sections name, mapped to the first item naming it, depth first. */
export function indexNavPaths(
  sections: readonly NavSection[]
): ReadonlyMap<string, NavItemData> {
  const index = new Map<string, NavItemData>();
  const visit = (items: readonly NavItemData[]) => {
    for (const item of items) {
      if (!index.has(item.path)) index.set(item.path, item);
      if (item.children) visit(item.children);
    }
  };
  for (const section of sections) visit(section.items);
  return index;
}

/** The items named by each prefix of `pathname`, outermost first: `/a/b` looks up `/a`, then `/a/b`. */
export function navTrail(
  index: ReadonlyMap<string, NavItemData>,
  pathname: string
): NavItemData[] {
  const trail: NavItemData[] = [];
  let prefix = '';
  for (const segment of pathname.split('/')) {
    if (!segment) continue;
    prefix += `/${segment}`;
    const item = index.get(prefix);
    if (item) trail.push(item);
  }
  return trail;
}
