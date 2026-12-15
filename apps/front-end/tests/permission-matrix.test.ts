import { describe, expect, test } from 'bun:test';
import type {
  Level,
  Levels,
  Verb,
} from '@/components/dash/permission-matrix/matrix';
import type { PagePermission } from '@/types/permission';
import type {
  DashboardPage,
  PermissionAction,
} from '@app/shared/permissions/constants';
import type { ActorPermissions } from '@app/shared/permissions/scope';

import {
  DASHBOARD_PAGE_NAMES,
  getAvailablePermissions,
  PAGE_PREREQUISITES,
  PERMISSION_ACTION_NAMES,
} from '@app/shared/permissions/constants';
import {
  createPermissionSchema,
  permissionsArraySchema,
} from '@app/shared/validation/permissions';
import { createUserSchema } from '@app/shared/validation/users';

import {
  applyColumn,
  applyRow,
  canGrant,
  cellDef,
  cellLabel,
  columnState,
  CROSS_PAGE,
  cycleLevel,
  emptyLevels,
  grantedCount,
  levelOf,
  PAGES,
  prerequisiteText,
  relations,
  relationTo,
  requiredView,
  rowState,
  samePermissions,
  setCell,
  specialActionsOf,
  summarizePage,
  toLevels,
  toPagePermissions,
  VERBS,
  verbsOf,
} from '@/components/dash/permission-matrix/matrix';

/** Every offered action, less the `page.action` pairs named. */
function grantsWithout(...denied: string[]): ActorPermissions {
  const grants: ActorPermissions = {};
  for (const page of DASHBOARD_PAGE_NAMES) {
    const offered = getAvailablePermissions(page);
    grants[page] = Object.fromEntries(
      PERMISSION_ACTION_NAMES.map((action) => [
        action,
        offered.includes(action) && !denied.includes(`${page}.${action}`),
      ])
    ) as Record<PermissionAction, boolean>;
  }
  return grants;
}

const ADMIN = grantsWithout();

const USERS_CREATE_RAISED =
  'فُعِّل «عرض الكل» في «الصلاحيات» لأن «إنشاء» في «المستخدمين» يتطلبه';
const USERS_CREATE_REVOKED =
  'أُلغي «إنشاء» في «المستخدمين» لأنه يتطلب «عرض الكل» في «الصلاحيات»';
const MODERATOR = grantsWithout(
  'media.publish',
  'users.resetTwoFactor',
  'permissions.delete',
  'permissions.deleteOwn',
  'users.delete'
);

const set = (
  levels: Levels,
  page: DashboardPage,
  verb: Verb,
  level: Level,
  grants = ADMIN
) => setCell(levels, page, verb, level, grants);

const withLevels = (
  page: DashboardPage,
  values: Partial<Record<Verb, Level>>
): Levels => {
  const levels = emptyLevels();
  return { ...levels, [page]: { ...levels[page], ...values } };
};

/** `{ users: ['view', 'edit'] }` as the API's page list. */
const pagesFromGrants = (
  grants: Partial<Record<DashboardPage, PermissionAction[]>>
): PagePermission[] =>
  DASHBOARD_PAGE_NAMES.map((name) => ({
    name,
    permissions: Object.fromEntries(
      getAvailablePermissions(name).map((action) => [
        action,
        grants[name]?.includes(action) ?? false,
      ])
    ),
  }));

const randomLevels = (): Levels => {
  const levels = emptyLevels();
  const next: Record<string, Record<string, Level>> = {};
  for (const page of PAGES) {
    next[page] = {};
    for (const verb of verbsOf(page)) {
      const options = cellDef(page, verb)?.levels ?? [0];
      next[page][verb] =
        options[Math.floor(Math.random() * options.length)] ?? 0;
    }
  }
  return { ...levels, ...next };
};

describe('mapping', () => {
  test('every page, each with exactly its offered actions, all false when empty', () => {
    const pages = toPagePermissions(emptyLevels());
    expect(pages.map((p) => p.name)).toEqual([...DASHBOARD_PAGE_NAMES]);
    for (const { name, permissions } of pages) {
      expect(Object.keys(permissions)).toEqual(getAvailablePermissions(name));
      expect(Object.values(permissions).every((v) => v === false)).toBe(true);
    }
  });

  test('levels map to the all and own actions', () => {
    const users = (levels: Levels) =>
      toPagePermissions(levels).find((p) => p.name === 'users')?.permissions;
    expect(users(withLevels('users', { view: 2, edit: 1 }))).toMatchObject({
      view: true,
      viewOwn: false,
      edit: false,
      editOwn: true,
    });
    expect(users(withLevels('users', { view: 1 }))?.viewOwn).toBe(true);
  });

  test('media view is on or off, with no viewOwn key', () => {
    const media = toPagePermissions(withLevels('media', { view: 2 })).find(
      (p) => p.name === 'media'
    )?.permissions;
    expect(media?.view).toBe(true);
    expect(media).not.toHaveProperty('viewOwn');
  });

  test('round trip, levels to pages to levels (300 random matrices)', () => {
    for (let i = 0; i < 300; i += 1) {
      const levels = randomLevels();
      expect(toLevels(toPagePermissions(levels))).toEqual(levels);
    }
  });

  test('pages are matched by name; one left out grants nothing', () => {
    const levels = toLevels([
      { name: 'media', permissions: { view: true, publish: true } },
      { name: 'users', permissions: { view: true } },
    ]);
    expect(levels.home).toEqual({ view: 0 });
    expect(levels.media).toMatchObject({ view: 2, special: 2 });
    expect(levels.users.view).toBe(2);
  });

  test('supersession: view with viewOwn loads as all', () => {
    expect(
      toLevels([{ name: 'users', permissions: { view: true, viewOwn: true } }])
        .users.view
    ).toBe(2);
  });

  test('a stored role loads into its levels', () => {
    const levels = toLevels(
      pagesFromGrants({
        home: ['view'],
        users: ['view', 'edit', 'create'],
        media: ['view', 'create', 'editOwn', 'deleteOwn'],
      })
    );
    expect(levels.users).toEqual({
      view: 2,
      edit: 2,
      delete: 0,
      create: 2,
      special: 0,
    });
    expect(levels.media).toEqual({
      view: 2,
      edit: 1,
      delete: 1,
      create: 2,
      special: 0,
    });
    expect(levels.permissions).toEqual({
      view: 0,
      edit: 0,
      delete: 0,
      create: 0,
    });
  });

  test('cells each page offers', () => {
    expect(Object.keys(emptyLevels().home)).toEqual(['view']);
    expect(cellDef('permissions', 'special')).toBeNull();
    expect(cellDef('home', 'edit')).toBeNull();
    expect(cellDef('media', 'view')?.kind).toBe('binary');
    expect(cellDef('home', 'view')?.kind).toBe('binary');
    expect(cellDef('users', 'view')?.kind).toBe('scope');
    expect(cellDef('media', 'special')?.action).toBe('publish');
    expect(cellDef('users', 'special')?.action).toBe('resetTwoFactor');
  });

  // The matrix has one column for page-scoped actions; a second one on a page
  // would never be shown or granted.
  test('no page offers more than one special action', () => {
    for (const page of PAGES)
      expect(specialActionsOf(page).length).toBeLessThanOrEqual(1);
  });
});

describe('the server accepts what the matrix writes', () => {
  test('a new role starts empty and still passes the create schemas', () => {
    const permissions = toPagePermissions(emptyLevels());
    expect(permissionsArraySchema.safeParse(permissions).success).toBe(true);
    expect(
      createPermissionSchema.safeParse({
        roleName: 'محرر',
        isActive: true,
        permissions,
      }).success
    ).toBe(true);
    const customUser = {
      name: 'مستخدم',
      email: 'user@gmail.com',
      password: 'Str0ng!Passw0rd#2026',
      phoneNumber: '0512345678',
      isActive: true,
      roleId: 'custom',
    };
    expect(
      createUserSchema.safeParse({ ...customUser, permissions }).success
    ).toBe(true);
    // The schema does refuse a custom role with no page list at all.
    expect(
      createUserSchema.safeParse({ ...customUser, permissions: [] }).success
    ).toBe(false);
  });

  test('every matrix reached by setting cells passes the shared schema', () => {
    let levels = emptyLevels();
    for (let i = 0; i < 3000; i += 1) {
      const page = PAGES[Math.floor(Math.random() * PAGES.length)] ?? 'home';
      const verbs = verbsOf(page);
      const verb = verbs[Math.floor(Math.random() * verbs.length)] ?? 'view';
      const options = cellDef(page, verb)?.levels ?? [0];
      const level = options[Math.floor(Math.random() * options.length)] ?? 0;
      const grants = Math.random() < 0.5 ? ADMIN : MODERATOR;
      levels = setCell(levels, page, verb, level, grants).levels;
      for (const p of PAGES) {
        for (const dependent of ['edit', 'delete', 'special'] as const) {
          const l = levelOf(levels, p, dependent);
          expect(levelOf(levels, p, 'view')).toBeGreaterThanOrEqual(
            requiredView(p, dependent, l)
          );
        }
      }
    }
    expect(
      permissionsArraySchema.safeParse(toPagePermissions(levels)).success
    ).toBe(true);
  });

  test('bulk results pass the shared schema', () => {
    const results = [
      applyRow(emptyLevels(), 'users', 'grant', ADMIN).levels,
      applyRow(emptyLevels(), 'media', 'grant', MODERATOR).levels,
      applyColumn(emptyLevels(), 'edit', 2, ADMIN).levels,
      applyColumn(emptyLevels(), 'delete', 1, ADMIN).levels,
      applyColumn(emptyLevels(), 'special', 2, ADMIN).levels,
    ];
    for (const levels of results)
      expect(
        permissionsArraySchema.safeParse(toPagePermissions(levels)).success
      ).toBe(true);
  });
});

describe('prerequisites and auto-adjust', () => {
  test('raising edit to all raises view to all, and says so', () => {
    const result = set(emptyLevels(), 'users', 'edit', 2);
    expect(result.levels.users).toMatchObject({ view: 2, edit: 2 });
    expect(result.notes).toEqual([
      'فُعِّل «عرض الكل» لأن التعديل على الكل يتطلبه — المستخدمين',
    ]);
  });

  test('editOwn with no view raises view to own', () => {
    const result = set(emptyLevels(), 'users', 'edit', 1);
    expect(result.levels.users.view).toBe(1);
    expect(result.notes).toEqual([
      'فُعِّل «عرض الخاص» لأن تعديل الخاص يتطلبه — المستخدمين',
    ]);
  });

  test('editOwn under view all leaves view as it is, silently', () => {
    const result = set(withLevels('users', { view: 2 }), 'users', 'edit', 1);
    expect(result.levels.users.view).toBe(2);
    expect(result.notes).toEqual([]);
  });

  test('edit all under view own raises view to all', () => {
    const result = set(withLevels('users', { view: 1 }), 'users', 'edit', 2);
    expect(result.levels.users.view).toBe(2);
    expect(result.notes).toHaveLength(1);
  });

  test('media editOwn turns its on-or-off view on', () => {
    expect(set(emptyLevels(), 'media', 'edit', 1).levels.media.view).toBe(2);
  });

  test('publish needs view and raises it', () => {
    const result = set(emptyLevels(), 'media', 'special', 2);
    expect(result.levels.media.view).toBe(2);
    expect(result.notes[0]).toContain('النشر');
  });

  test('create needs no view on its page, nor does resetTwoFactor', () => {
    for (const verb of ['create', 'special'] as const) {
      const result = set(emptyLevels(), 'users', verb, 2);
      expect(result.levels.users.view).toBe(0);
      expect(result.notes).toEqual(
        verb === 'create' ? [USERS_CREATE_RAISED] : []
      );
    }
  });

  test('lowering view to none lowers the writes and publish, in one report', () => {
    const result = set(
      withLevels('media', { view: 2, edit: 2, delete: 1, special: 2 }),
      'media',
      'view',
      0
    );
    expect(result.levels.media).toEqual({
      view: 0,
      edit: 0,
      delete: 0,
      create: 0,
      special: 0,
    });
    expect(result.notes).toEqual([
      'بعد تخفيض «عرض الكل» في الملفات عُدِّلت الصلاحيات المعتمدة عليه: أُلغي «تعديل الكل»، أُلغي «حذف الخاص»، أُلغي «نشر».',
    ]);
  });

  test('lowering view from all to own lowers all-record writes to own', () => {
    const result = set(
      withLevels('users', { view: 2, edit: 2, delete: 1 }),
      'users',
      'view',
      1
    );
    expect(result.levels.users).toMatchObject({ edit: 1, delete: 1 });
    expect(result.notes[0]).toContain('خُفِّض «تعديل الكل» إلى «تعديل الخاص»');
  });

  test('lowering view leaves create alone', () => {
    const result = set(
      withLevels('users', { view: 2, create: 2 }),
      'users',
      'view',
      0
    );
    expect(result.levels.users.create).toBe(2);
    expect(result.notes).toEqual([]);
  });

  test('a binary cell takes any raise as on', () => {
    expect(set(emptyLevels(), 'users', 'create', 1).levels.users.create).toBe(
      2
    );
  });
});

describe('locks: you cannot grant what you do not hold', () => {
  test('the moderator cannot grant the options they lack', () => {
    expect(canGrant(MODERATOR, 'media', 'special', 2)).toBe(false);
    expect(canGrant(MODERATOR, 'users', 'special', 2)).toBe(false);
    expect(canGrant(MODERATOR, 'permissions', 'delete', 1)).toBe(false);
    expect(canGrant(MODERATOR, 'permissions', 'delete', 2)).toBe(false);
    expect(canGrant(MODERATOR, 'users', 'delete', 2)).toBe(false);
    expect(canGrant(MODERATOR, 'users', 'delete', 1)).toBe(true);
    expect(canGrant(MODERATOR, 'media', 'delete', 2)).toBe(true);
    expect(canGrant(ADMIN, 'media', 'special', 2)).toBe(true);

    const result = set(emptyLevels(), 'media', 'special', 2, MODERATOR);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(
      '«نشر» غير متاح: لا تملك هذه الصلاحية، فلا يمكنك منحها'
    );
  });

  test('holding edit lets you grant editOwn (supersession)', () => {
    expect(canGrant(grantsWithout('users.editOwn'), 'users', 'edit', 1)).toBe(
      true
    );
    const editOwnOnly = grantsWithout('users.edit');
    expect(canGrant(editOwnOnly, 'users', 'edit', 2)).toBe(false);
    expect(canGrant(editOwnOnly, 'users', 'edit', 1)).toBe(true);
  });

  test('no grants at all locks every raise', () => {
    for (const page of PAGES)
      for (const verb of verbsOf(page))
        expect(canGrant({}, page, verb, 2)).toBe(false);
  });

  test('a raise whose view the user cannot grant is refused whole', () => {
    const noView = grantsWithout('users.view', 'users.viewOwn');
    const result = set(emptyLevels(), 'users', 'edit', 2, noView);
    expect(result.ok).toBe(false);
    expect(result.levels).toEqual(emptyLevels());
    expect(result.reason).toBe(
      'تعذّر منح «تعديل الكل» لأنه يتطلب «عرض الكل» وهو غير متاح لك'
    );
  });

  test('lowering a locked grant is always allowed', () => {
    const result = set(
      withLevels('media', { view: 2, special: 2 }),
      'media',
      'special',
      0,
      MODERATOR
    );
    expect(result.ok).toBe(true);
    expect(result.levels.media.special).toBe(0);
  });

  test('cycling: forward, backward, locked levels skipped, stuck is null', () => {
    const view = cellDef('users', 'view');
    const remove = cellDef('users', 'delete');
    const publish = cellDef('media', 'special');
    const mediaView = cellDef('media', 'view');
    if (!view || !remove || !publish || !mediaView) throw new Error('cell');
    expect(cycleLevel(view, 0, 1, ADMIN)).toBe(1);
    expect(cycleLevel(view, 1, 1, ADMIN)).toBe(2);
    expect(cycleLevel(view, 2, 1, ADMIN)).toBe(0);
    expect(cycleLevel(view, 0, -1, ADMIN)).toBe(2);
    expect(cycleLevel(view, 2, -1, ADMIN)).toBe(1);
    expect(cycleLevel(view, 1, -1, ADMIN)).toBe(0);
    expect(cycleLevel(remove, 1, 1, MODERATOR)).toBe(0);
    expect(cycleLevel(remove, 0, -1, MODERATOR)).toBe(1);
    expect(cycleLevel(publish, 0, 1, MODERATOR)).toBeNull();
    expect(cycleLevel(mediaView, 0, 1, ADMIN)).toBe(2);
    expect(cycleLevel(mediaView, 2, -1, ADMIN)).toBe(0);
  });
});

describe('row and column tri-state', () => {
  test('a row reads none, mixed, then all; grant and clear', () => {
    expect(rowState(emptyLevels(), 'users', ADMIN)).toBe('none');
    const viewed = withLevels('users', { view: 2 });
    expect(rowState(viewed, 'users', ADMIN)).toBe('mixed');

    const granted = applyRow(viewed, 'users', 'grant', ADMIN);
    expect(rowState(granted.levels, 'users', ADMIN)).toBe('all');
    expect(grantedCount(granted.levels, 'users')).toBe(5);
    expect(granted.notes).toEqual([
      'منح الكل في «المستخدمين»: تغيّر 4 من الخيارات.',
      USERS_CREATE_RAISED,
    ]);

    const cleared = applyRow(granted.levels, 'users', 'clear', ADMIN);
    expect(rowState(cleared.levels, 'users', ADMIN)).toBe('none');
    expect(cleared.notes).toEqual([
      'إزالة الكل من «المستخدمين»: أُزيل 5 من الخيارات.',
    ]);
  });

  test('a row granted as far as the user may reads as all', () => {
    const users = applyRow(emptyLevels(), 'users', 'grant', MODERATOR);
    expect(users.levels.users).toMatchObject({ delete: 1, special: 0 });
    expect(rowState(users.levels, 'users', MODERATOR)).toBe('all');
    expect(users.notes).toContain(
      'لم يُمنح لأنك لا تملكه: حذف الكل، إعادة تعيين التحقق بخطوتين.'
    );

    const permissions = applyRow(
      emptyLevels(),
      'permissions',
      'grant',
      MODERATOR
    );
    expect(permissions.levels.permissions).toMatchObject({
      delete: 0,
      view: 2,
    });

    expect(
      applyRow(emptyLevels(), 'media', 'grant', ADMIN).levels.media
    ).toEqual({
      view: 2,
      edit: 2,
      delete: 2,
      create: 2,
      special: 2,
    });
  });

  test('columns: own skips on-or-off pages, all reaches every page', () => {
    const own = applyColumn(emptyLevels(), 'view', 1, ADMIN);
    expect(PAGES.map((p) => levelOf(own.levels, p, 'view'))).toEqual([
      0, 1, 1, 0,
    ]);
    expect(own.notes).toEqual([
      'تطبيق «عرض: الخاص» على كل الصفحات: تغيّرت خليتان.',
      'تخطّي «الرئيسية»: لا يوجد فيها نطاق «الخاص».',
      'تخطّي «الملفات»: لا يوجد فيها نطاق «الخاص».',
    ]);

    const all = applyColumn(emptyLevels(), 'view', 2, ADMIN);
    expect(PAGES.map((p) => levelOf(all.levels, p, 'view'))).toEqual([
      2, 2, 2, 2,
    ]);
    expect(all.notes[0]).toBe(
      'تطبيق «عرض: الكل» على كل الصفحات: تغيّرت 4 خلايا.'
    );
    expect(columnState(all.levels, 'view', ADMIN)).toBe('all');
    expect(columnState(emptyLevels(), 'view', ADMIN)).toBe('none');
  });

  test('a column grant stops at what the user holds', () => {
    const result = applyColumn(emptyLevels(), 'delete', 2, MODERATOR);
    expect(
      ['users', 'permissions', 'media'].map((p) =>
        levelOf(result.levels, p as DashboardPage, 'delete')
      )
    ).toEqual([1, 0, 2]);
    expect(result.levels.users.view).toBe(1);
    expect(result.levels.media.view).toBe(2);
  });

  test('clearing a column of views reports the writes it took along', () => {
    const edited = applyColumn(emptyLevels(), 'edit', 2, ADMIN).levels;
    const result = applyColumn(edited, 'view', 0, ADMIN);
    expect(result.levels.users.edit).toBe(0);
    expect(result.levels.media.edit).toBe(0);
    expect(result.notes.length).toBeGreaterThan(1);
  });

  test('binary columns read as grant or remove; nothing grantable changes nothing', () => {
    const special = applyColumn(emptyLevels(), 'special', 2, ADMIN);
    expect([
      special.levels.users.special,
      special.levels.media.special,
    ]).toEqual([2, 2]);
    expect(special.notes[0]).toBe(
      // Publish brought media's view along.
      'تطبيق «إجراءات خاصة: منح» على كل الصفحات: تغيّرت 3 خلايا.'
    );
    expect(applyColumn(emptyLevels(), 'special', 2, MODERATOR).changed).toBe(
      false
    );
  });
});

describe('dependency highlighting', () => {
  test('relations', () => {
    expect(relations('users', 'edit')).toEqual({
      requires: ['view'],
      neededBy: [],
    });
    expect(relations('users', 'view').neededBy).toEqual(['edit', 'delete']);
    expect(relations('media', 'view').neededBy).toEqual([
      'edit',
      'delete',
      'special',
    ]);
    expect(relations('home', 'view').neededBy).toEqual([]);
    expect(relations('users', 'create')).toEqual({
      requires: [],
      neededBy: [],
    });
  });

  test('relationTo names the active cell, its prerequisite and its dependents', () => {
    const active = { page: 'users', verb: 'edit' } as const;
    expect(relationTo(active, 'users', 'edit')).toBe('self');
    expect(relationTo(active, 'users', 'view')).toBe('prerequisite');
    expect(relationTo(active, 'users', 'create')).toBeNull();
    expect(relationTo(active, 'media', 'view')).toBeNull();
    expect(
      relationTo({ page: 'media', verb: 'view' }, 'media', 'special')
    ).toBe('dependent');
  });
});

describe('summary sentences', () => {
  test('an empty page', () => {
    for (const page of PAGES)
      expect(summarizePage(emptyLevels(), page)).toBe(
        'لا يملك أي صلاحية على هذه الصفحة'
      );
  });

  test('the owner’s examples', () => {
    const levels = toLevels(
      pagesFromGrants({
        home: ['view'],
        users: ['view', 'edit', 'create'],
        media: ['view', 'create', 'editOwn', 'deleteOwn'],
      })
    );
    expect(summarizePage(levels, 'home')).toBe('يعرض الرئيسية');
    expect(summarizePage(levels, 'users')).toBe(
      'يعرض كل المستخدمين ويعدّلهم ويُنشئهم، دون حذف'
    );
    expect(summarizePage(levels, 'media')).toBe(
      'يعرض الملفات، ويرفع ملفات جديدة، ويعدّل ويحذف ما رفعه فقط'
    );
  });

  test('own records, create without view, and specials', () => {
    expect(
      summarizePage(withLevels('users', { view: 1, edit: 1 }), 'users')
    ).toBe('يعرض ويعدّل ما أنشأه من المستخدمين فقط، دون حذف');
    expect(
      summarizePage(withLevels('permissions', { create: 2 }), 'permissions')
    ).toBe('يُنشئ صلاحيات جديدة، دون أن يعرض الصلاحيات');
    expect(
      summarizePage(
        withLevels('users', { view: 2, edit: 2, delete: 2, special: 2 }),
        'users'
      )
    ).toBe('يعرض كل المستخدمين ويعدّلهم ويحذفهم، ويعيد تعيين التحقق بخطوتين');
    expect(
      summarizePage(withLevels('media', { view: 2, special: 2 }), 'media')
    ).toBe('يعرض الملفات، وينشر الملفات، دون حذف');
  });
});

describe('cell labels', () => {
  test('name page, action and level', () => {
    const edit = cellDef('users', 'edit');
    const view = cellDef('users', 'view');
    const create = cellDef('users', 'create');
    const reset = cellDef('users', 'special');
    if (!edit || !view || !create || !reset) throw new Error('cell');
    expect(cellLabel(edit, 0)).toBe('تعديل المستخدمين: لا شيء');
    expect(cellLabel(view, 1)).toBe('عرض المستخدمين: الخاص فقط');
    expect(cellLabel(view, 2)).toBe('عرض المستخدمين: الكل');
    expect(cellLabel(create, 2)).toBe('إنشاء المستخدمين: مسموح');
    expect(cellLabel(reset, 2)).toBe(
      'إعادة تعيين التحقق بخطوتين — المستخدمين: مفعّل'
    );
  });

  test('every offered cell has a label', () => {
    for (const page of PAGES)
      for (const verb of VERBS) {
        const def = cellDef(page, verb);
        if (def) expect(cellLabel(def, 0).length).toBeGreaterThan(4);
      }
  });
});

describe('samePermissions', () => {
  test('ignores order and omitted false actions', () => {
    expect(
      samePermissions(
        [
          { name: 'users', permissions: { view: true } },
          { name: 'home', permissions: { view: true } },
        ],
        toPagePermissions(
          toLevels([
            { name: 'home', permissions: { view: true } },
            { name: 'users', permissions: { view: true, edit: false } },
          ])
        )
      )
    ).toBe(true);
  });

  test('a stored view with viewOwn is what the matrix writes back unchanged', () => {
    const stored: PagePermission[] = [
      { name: 'users', permissions: { view: true, viewOwn: true } },
    ];
    expect(samePermissions(stored, toPagePermissions(toLevels(stored)))).toBe(
      true
    );
  });

  test('sees a real change', () => {
    expect(
      samePermissions(
        [{ name: 'users', permissions: { view: true } }],
        [{ name: 'users', permissions: { view: false } }]
      )
    ).toBe(false);
  });
});

describe('a prerequisite on another page', () => {
  test('every shared prerequisite is a pair of cells', () => {
    expect(CROSS_PAGE).toHaveLength(PAGE_PREREQUISITES.length);
  });

  test('lowering permissions view below all revokes users create', () => {
    const start = set(emptyLevels(), 'users', 'create', 2).levels;
    for (const level of [1, 0] as const) {
      const result = set(start, 'permissions', 'view', level);
      expect(result.levels.users.create).toBe(0);
      expect(result.notes).toContain(USERS_CREATE_REVOKED);
      expect(result.elsewhere).toEqual([USERS_CREATE_REVOKED]);
    }
  });

  test('clearing the permissions row says what it took from users', () => {
    const start = set(emptyLevels(), 'users', 'create', 2).levels;
    const cleared = applyRow(start, 'permissions', 'clear', ADMIN);
    expect(cleared.levels.users.create).toBe(0);
    expect(cleared.notes).toEqual([
      'إزالة الكل من «الصلاحيات»: أُزيل 1 من الخيارات.',
      USERS_CREATE_REVOKED,
    ]);
  });

  test('the view column set to own takes users create along', () => {
    const start = set(emptyLevels(), 'users', 'create', 2).levels;
    const result = applyColumn(start, 'view', 1, ADMIN);
    expect(result.levels.users.create).toBe(0);
    expect(result.notes).toContain(USERS_CREATE_REVOKED);
  });

  test('an actor who cannot grant permissions view cannot grant users create', () => {
    const legacy = grantsWithout('permissions.view');
    expect(canGrant(legacy, 'users', 'create', 2)).toBe(false);
    const result = set(emptyLevels(), 'users', 'create', 2, legacy);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(
      'تعذّر منح «إنشاء» لأنه يتطلب «عرض الكل» في «الصلاحيات» وهو غير متاح لك'
    );
    // A row grant leaves it out instead of sticking at mixed.
    const row = applyRow(emptyLevels(), 'users', 'grant', legacy);
    expect(row.levels.users.create).toBe(0);
    expect(rowState(row.levels, 'users', legacy)).toBe('all');
  });

  test('every matrix it produces is one the server accepts', () => {
    const levels = applyRow(emptyLevels(), 'users', 'grant', ADMIN).levels;
    expect(
      permissionsArraySchema.safeParse(toPagePermissions(levels)).success
    ).toBe(true);
  });

  test('highlighting and the cell text name the other page', () => {
    const create = { page: 'users', verb: 'create' } as const;
    const view = { page: 'permissions', verb: 'view' } as const;
    expect(relationTo(create, 'permissions', 'view')).toBe('prerequisite');
    expect(relationTo(view, 'users', 'create')).toBe('dependent');
    expect(relationTo(create, 'permissions', 'edit')).toBeNull();
    expect(prerequisiteText('users', 'create')).toContain(
      'يتطلب «عرض الكل» في «الصلاحيات».'
    );
    expect(prerequisiteText('permissions', 'view')).toContain(
      '«إنشاء» في «المستخدمين» يعتمد على هذا الخيار'
    );
  });
});
