import type { NavSection } from '@/components/dash/nav';

import { DASHBOARD_PAGE_LABELS } from '@app/shared/messages/permissions';
import { MSG_ACCOUNT_PAGE } from '@/constants/messages';

import { ACCOUNT_PATH } from '../auth/paths';

// Settings has no back-end route yet: only the mocks answer it.
const SETTINGS_SERVED = process.env.NEXT_PUBLIC_API_MOCKING === 'enabled';

export const dashboardNav: readonly NavSection[] = [
  {
    name: 'الأساسي',
    items: [
      {
        title: DASHBOARD_PAGE_LABELS.home,
        path: '/dash',
        grants: [{ resource: 'home', action: 'view' }],
        icon: 'solar:home-2-bold-duotone',
      },

      {
        title: DASHBOARD_PAGE_LABELS.media,
        path: '/dash/media',
        grants: [{ resource: 'media', action: 'view' }],
        icon: 'solar:folder-bold-duotone',
      },
    ],
  },
  {
    name: 'الاعدادات',
    items: [
      {
        title: 'الاعدادات',
        path: '/dash/settings',
        hidden: !SETTINGS_SERVED,
        icon: 'solar:settings-bold-duotone',
      },
      {
        title: MSG_ACCOUNT_PAGE,
        hidden: true,
        path: ACCOUNT_PATH,
      },
    ],
  },
  {
    name: 'الإدارة',
    items: [
      {
        title: DASHBOARD_PAGE_LABELS.users,
        path: '/dash/users',
        // One who may only add reaches the form from the list.
        grants: [
          { resource: 'users', action: 'view' },
          { resource: 'users', action: 'create' },
        ],
        icon: 'solar:user-bold-duotone',
        children: [
          {
            title: 'إضافة مستخدم',
            hidden: true,
            path: '/dash/users/new',
          },
          {
            title: 'تعديل المستخدم',
            hidden: true,
            path: '/dash/users/[id]/edit',
          },
        ],
      },
      {
        title: DASHBOARD_PAGE_LABELS.permissions,
        path: '/dash/permissions',
        // One who may only add reaches the form from the list.
        grants: [
          { resource: 'permissions', action: 'view' },
          { resource: 'permissions', action: 'create' },
        ],
        icon: 'solar:key-square-2-bold-duotone',
        children: [
          {
            title: 'إضافة صلاحية',
            hidden: true,
            path: '/dash/permissions/new',
          },
          {
            title: 'تعديل الصلاحية',
            hidden: true,
            path: '/dash/permissions/[id]/edit',
          },
        ],
      },
    ],
  },
];
