/**
 * When true: users MUST have an active role to login (dashboard-only apps).
 * When false: users CAN login without a role (public website + dashboard).
 *
 * Toggling this requires a new DB migration (`bun drizzle-kit generate`)
 * because it controls the `chk_active_user_has_role` CHECK constraint
 * and the `roleId` foreign key ON DELETE behavior in the users table.
 */
export const REQUIRE_ROLE_FOR_LOGIN = true as boolean;

/**
 * Value used in the form when a user selects custom permissions.
 * Not an actual role ID - triggers creation of a role with scope='custom'.
 */
export const CUSTOM_ROLE_VALUE = 'custom' as const;

export const ROLE_SCOPE = {
  SYSTEM: 'system',
  STANDARD: 'standard',
  CUSTOM: CUSTOM_ROLE_VALUE,
} as const;

/**
 * The dashboard pages, IN ORDER, and the single place that order is written.
 *
 * A tuple, because this list is also the `page_name` PostgreSQL enum and its
 * value order is part of the database schema. Display labels live in
 * `DASHBOARD_PAGE_LABELS` (`messages/permissions.ts`), typed as a total `Record`
 * over this tuple.
 *
 * ⚠️ Adding an entry requires a generated migration — `bun run db:generate`,
 * gated by `bun run check:schema-drift`. Without it the first permission write
 * for the new page fails with PostgreSQL `22P02`. `db:migrate` then gives the
 * page to the system roles; every other role gets it on the permissions page.
 */
export const DASHBOARD_PAGE_NAMES = [
  'home',
  'users',
  'permissions',
  'media',
] as const;

export type DashboardPage = (typeof DASHBOARD_PAGE_NAMES)[number];

/**
 * Permissions available on each page. Display labels live in
 * `PERMISSION_ACTION_LABELS` (`messages/permissions.ts`), typed as a total
 * `Record` over this tuple.
 * - view/edit/delete apply to every record.
 * - viewOwn/editOwn/deleteOwn apply only to records the user created.
 * - create permits a new record.
 *
 * Broader actions supersede their own-record variants: view supersedes viewOwn,
 * as edit supersedes editOwn and delete supersedes deleteOwn.
 */
export const PERMISSION_ACTION_NAMES = [
  'view',
  'viewOwn',
  'edit',
  'editOwn',
  'delete',
  'deleteOwn',
  'create',
  /**
   * Page-scoped to `users`, so `sanitizePermissions` resolves it to `false`
   * everywhere else. Its own action rather than part of `edit`: an admin who may
   * correct a name should not thereby be able to disarm someone's 2FA.
   */
  'resetTwoFactor',
  /**
   * Page-scoped to `media`. Moving a file between the private and the public
   * bucket changes who on the internet can read it, which `edit` (a rename, a
   * move between folders) never does — so it is its own grant, like
   * `resetTwoFactor`, and `validatePermissionScope` refuses to confer it to a
   * role whose creator does not hold it. Every path into the public bucket
   * takes it, including a link or an upload to a public purpose.
   */
  'publish',
] as const;

export type PermissionAction = (typeof PERMISSION_ACTION_NAMES)[number];
export type PermissionObject = Record<
  DashboardPage,
  Record<PermissionAction, boolean>
>;

/**
 * Maps each broad action to its own-record variant for scope resolution.
 */
export const OWN_ACTION_MAP = {
  view: 'viewOwn',
  edit: 'editOwn',
  delete: 'deleteOwn',
} as const satisfies Partial<Record<PermissionAction, PermissionAction>>;

export type AllScopedAction = keyof typeof OWN_ACTION_MAP;

/**
 * Own-scoped action → the all-scoped action that supersedes it. Derived from
 * `OWN_ACTION_MAP` and declared beside it: the permission checker and the
 * grant-scope validator both need this rule, and two copies would be one edit
 * away from disagreeing about who may grant what.
 */
export const SUPERSEDING_ACTION = Object.fromEntries(
  Object.entries(OWN_ACTION_MAP).map(([all, own]) => [own, all])
) as Record<string, AllScopedAction | undefined>;

/**
 * Access scope resolved from a user's permissions for a given action:
 * - 'all': user has the unrestricted action (e.g. `view`).
 * - 'own': user has only the own-scoped variant (e.g. `viewOwn`) — must filter by created_by.
 */
export type AccessScope = 'all' | 'own';

export interface SessionMetadata {
  roleId?: string | null;
  roleName?: string | null;
  roleScope?: string | null;
  permissions?: Partial<PermissionObject>;
}

export const DEFAULT_PAGE_PERMISSIONS: Array<{
  name: DashboardPage;
  availablePermissions: PermissionAction[];
}> = [
  {
    name: 'home',
    availablePermissions: ['view'],
  },
  {
    name: 'users',
    availablePermissions: [
      'view',
      'viewOwn',
      'edit',
      'editOwn',
      'delete',
      'deleteOwn',
      'create',
      'resetTwoFactor',
    ],
  },
  {
    name: 'permissions',
    availablePermissions: [
      'view',
      'viewOwn',
      'edit',
      'editOwn',
      'delete',
      'deleteOwn',
      'create',
    ],
  },
  // No `viewOwn`: a library that shows each user only their own uploads is not
  // a shared library, and a folder view that hides other people's files reads
  // as an empty folder. `editOwn`/`deleteOwn` resolve against `files.uploaded_by`
  // and `folders.created_by`.
  {
    name: 'media',
    availablePermissions: [
      'view',
      'edit',
      'editOwn',
      'delete',
      'deleteOwn',
      'create',
      'publish',
    ],
  },
];

export interface PageAction {
  page: DashboardPage;
  action: PermissionAction;
}

/**
 * A grant that is no use without one on another page: a role is refused the
 * first without the second. `users.create`'s form must pick a role, and the
 * role list (`GET /api/dash/roles`) takes `permissions.view`. The all-scope
 * grant, not `viewOwn`: a role list of only the roles one created is empty for
 * a user who may not create roles.
 */
export const PAGE_PREREQUISITES: readonly {
  grant: PageAction;
  requires: PageAction;
}[] = [
  {
    grant: { page: 'users', action: 'create' },
    requires: { page: 'permissions', action: 'view' },
  },
];

export function getAvailablePermissions(
  pageName: DashboardPage
): PermissionAction[] {
  const page = DEFAULT_PAGE_PERMISSIONS.find((p) => p.name === pageName);
  return page?.availablePermissions || [];
}
