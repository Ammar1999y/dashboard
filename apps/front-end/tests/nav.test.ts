import { describe, expect, test } from 'bun:test';
import type { NavGrant, NavItemData, NavSection } from '@/components/dash/nav';

import { resolveActionScope } from '@app/shared/permissions/scope';

import { dashboardNav } from '@/components/dash/layout/nav-data';
import {
  indexNavPaths,
  isNavItemActive,
  menuChildren,
  navForGrants,
  navItemHeld,
  navTrail,
  offeredNavItems,
} from '@/components/dash/nav/utils';

const index = indexNavPaths(dashboardNav);
const flatten = (items: readonly NavItemData[]): NavItemData[] =>
  items.flatMap((item) => [item, ...flatten(item.children ?? [])]);
const allItems = flatten(dashboardNav.flatMap((section) => section.items));
const byTitle = (title: string): NavItemData => {
  const item = allItems.find((entry) => entry.title === title);
  if (!item) throw new Error(`no nav item titled ${title}`);
  return item;
};
const home = byTitle('الرئيسية');

// The live nav has no visible nested group, so the group cases run on this one.
const sub: NavItemData = {
  title: 'الفرعي',
  path: '/dash/group/sub',
  children: [
    { title: 'إضافة فرعي', hidden: true, path: '/dash/group/sub/new' },
    { title: 'تعديل فرعي', hidden: true, path: '/dash/group/sub/[id]/edit' },
  ],
};
const items: NavItemData = {
  title: 'العناصر',
  path: '/dash/group',
  exactMatch: true,
  children: [
    { title: 'إضافة عنصر', hidden: true, path: '/dash/group/new' },
    { title: 'تعديل عنصر', hidden: true, path: '/dash/group/[id]/edit' },
  ],
};
const group: NavItemData = {
  title: 'المجموعة',
  path: '/dash/group',
  children: [sub, items],
};
const groupIndex = indexNavPaths([{ items: [home, group] }]);

describe('isNavItemActive', () => {
  test('a leaf is active on its own path only', () => {
    expect(isNavItemActive(home, '/dash')).toBe(true);
    expect(isNavItemActive(home, '/dash/users')).toBe(false);
  });

  test('a parent is active anywhere below its path', () => {
    expect(isNavItemActive(group, '/dash/group/sub/new')).toBe(true);
    expect(isNavItemActive(sub, '/dash/group/sub/[id]/edit')).toBe(true);
  });

  test('an exact-match item is active on its hidden children, not on siblings', () => {
    expect(isNavItemActive(items, '/dash/group')).toBe(true);
    expect(isNavItemActive(items, '/dash/group/new')).toBe(true);
    expect(isNavItemActive(items, '/dash/group/[id]/edit')).toBe(true);
    expect(isNavItemActive(items, '/dash/group/sub')).toBe(false);
  });

  test('a path that only shares a prefix is not below it', () => {
    expect(isNavItemActive(group, '/dash/groupx')).toBe(false);
  });
});

describe('menuChildren', () => {
  test('hides hidden children', () => {
    expect(menuChildren(byTitle('المستخدمين'))).toEqual([]);
    expect(menuChildren(group).map((item) => item.title)).toEqual([
      'الفرعي',
      'العناصر',
    ]);
  });

  test('a disabled item never opens', () => {
    expect(menuChildren({ ...group, disabled: true })).toEqual([]);
  });
});

describe('navTrail', () => {
  test('the first item naming a path wins', () => {
    expect(groupIndex.get('/dash/group')).toBe(group);
  });

  test('names each prefix that the nav knows, dynamic segments as templates', () => {
    expect(
      navTrail(groupIndex, '/dash/group/sub/new').map((i) => i.title)
    ).toEqual(['الرئيسية', 'المجموعة', 'الفرعي', 'إضافة فرعي']);
    expect(
      navTrail(index, '/dash/users/[id]/edit').map((i) => i.title)
    ).toEqual(['الرئيسية', 'المستخدمين', 'تعديل المستخدم']);
  });

  test('skips prefixes the nav does not name', () => {
    expect(navTrail(index, '/nowhere/dash').map((i) => i.path)).toEqual([]);
    expect(navTrail(index, '/')).toEqual([]);
  });
});

type Grants = Record<string, Record<string, boolean>>;

// What `useHoldsNavGrant` answers for a session holding `permissions`.
const holdsFor =
  (permissions: Grants) =>
  ({ resource, action }: NavGrant) =>
    resolveActionScope(permissions, resource, action).allowed;
const offeredPaths = (sections: readonly NavSection[]) =>
  offeredNavItems(sections).map((item) => item.path);
const ALL_PAGES: Grants = {
  home: { view: true },
  media: { view: true },
  users: { view: true },
  permissions: { view: true },
};
const settingsOffered = process.env.NEXT_PUBLIC_API_MOCKING === 'enabled';
const MENU_ORDER = [
  '/dash',
  '/dash/media',
  '/dash/settings',
  '/dash/users',
  '/dash/permissions',
];
// `paths`, and the settings page where it is offered, in menu order.
const withSettings = (paths: string[]) =>
  MENU_ORDER.filter(
    (path) =>
      paths.includes(path) || (path === '/dash/settings' && settingsOffered)
  );

describe('navItemHeld', () => {
  const users = byTitle('المستخدمين');

  test('an item without grants is open to everyone', () => {
    expect(navItemHeld(byTitle('الاعدادات'), () => false)).toBe(true);
  });

  test('any one of its grants opens an item', () => {
    expect(navItemHeld(users, holdsFor({ users: { create: true } }))).toBe(
      true
    );
    expect(navItemHeld(users, holdsFor({ users: { view: true } }))).toBe(true);
    expect(navItemHeld(users, holdsFor({ users: { edit: true } }))).toBe(false);
  });

  test('an own-scoped grant counts', () => {
    expect(navItemHeld(users, holdsFor({ users: { viewOwn: true } }))).toBe(
      true
    );
  });
});

describe('navForGrants', () => {
  test('every page a full role holds is offered, in order', () => {
    expect(
      offeredPaths(navForGrants(dashboardNav, holdsFor(ALL_PAGES)))
    ).toEqual(
      withSettings(['/dash', '/dash/media', '/dash/users', '/dash/permissions'])
    );
  });

  test('a page the role lacks leaves every menu', () => {
    const nav = navForGrants(
      dashboardNav,
      holdsFor({ media: { view: true }, permissions: { create: true } })
    );
    expect(offeredPaths(nav)).toEqual(
      withSettings(['/dash/media', '/dash/permissions'])
    );
  });

  test('a role without grants is offered only the pages that need none', () => {
    expect(offeredPaths(navForGrants(dashboardNav, holdsFor({})))).toEqual(
      withSettings([])
    );
  });

  test('a grant on another page does not open one', () => {
    const nav = navForGrants(
      dashboardNav,
      holdsFor({ users: { delete: true } })
    );
    expect(offeredPaths(nav)).toEqual(withSettings([]));
  });

  test('an item kept hidden stays hidden however much the role holds', () => {
    const nav = navForGrants(dashboardNav, holdsFor(ALL_PAGES));
    const account = nav
      .flatMap((section) => section.items)
      .find((item) => item.path === '/dash/account');
    expect(account).toBeDefined();
    expect(account?.hidden).toBe(true);
  });

  test('children are filtered too, and the source nav is left as it was', () => {
    const guarded: NavItemData = {
      title: 'محمي',
      path: '/dash/group/guarded',
      grants: [{ resource: 'media', action: 'edit' }],
    };
    const source: NavSection[] = [
      { items: [{ ...group, children: [sub, guarded] }] },
    ];
    const nav = navForGrants(source, holdsFor({ media: { view: true } }));
    const parent = nav[0]?.items[0];
    if (!parent) throw new Error('no parent item');
    expect(menuChildren(parent).map((item) => item.title)).toEqual(['الفرعي']);
    expect(guarded.hidden).toBeUndefined();
    const held = navForGrants(source, holdsFor({ media: { edit: true } }))[0]
      ?.items[0];
    if (!held) throw new Error('no parent item');
    expect(menuChildren(held).map((item) => item.title)).toEqual([
      'الفرعي',
      'محمي',
    ]);
  });

  test('a filtered item is still in the trail, for the breadcrumb to name', () => {
    const nav = navForGrants(dashboardNav, holdsFor({}));
    expect(
      navTrail(indexNavPaths(nav), '/dash/users/new').map((i) => i.title)
    ).toEqual(['الرئيسية', 'المستخدمين', 'إضافة مستخدم']);
  });
});

describe('the settings page', () => {
  // It has no back-end route: only a mock build can open it.
  test('is offered only where the mocks answer it', () => {
    expect(byTitle('الاعدادات').hidden).toBe(!settingsOffered);
  });
});
