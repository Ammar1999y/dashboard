import { describe, expect, test } from 'bun:test';
import type {
  DashboardPage,
  PermissionAction,
  PermissionObject,
} from '@app/shared/permissions/constants';

import { CustomError } from '@app/shared/error-class';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  MSG_CANNOT_GRANT_UNOWNED_PERMISSIONS,
  MSG_INSUFFICIENT_PERMISSIONS,
} from '@app/shared/messages/permissions';
import {
  DASHBOARD_PAGE_NAMES,
  OWN_ACTION_MAP,
  PERMISSION_ACTION_NAMES,
} from '@app/shared/permissions/constants';
import { toPagePermissions } from '@app/shared/permissions/matrix';
import {
  assertRowsWithinScope,
  resolveActionScope,
  validatePermissionScope,
} from '@app/shared/permissions/scope';

import { assertRowsReachable } from '@/lib/permissions/scope';

/**
 * `resolveActionScope` — the two cases its own comment records as previously
 * wrong, plus the hostile-key cases.
 *
 * The highest-value target in the repository: a bug here is an authorization
 * bypass, and the function is pure, so it is exported for unit tests rather
 * than reached through a session and a database round trip per case.
 *
 * **This is not the full matrix.** The `DASHBOARD_PAGE_NAMES × PERMISSION_ACTION_NAMES`
 * walk belongs to its own shard. What is here is the part that cannot wait: the
 * two answers the function's comment says it used to get wrong, and the
 * caller-supplied-key cases, because it indexes a plain object with a key that
 * arrives from a request.
 */

/** Derived from the production map, so a new scoped action joins these tables. */
const SCOPED_PAIRS = Object.entries(OWN_ACTION_MAP) as [
  PermissionAction,
  PermissionAction,
][];

const PAGE = 'users' as DashboardPage;

describe('the two answers this function used to get wrong', () => {
  test.each(SCOPED_PAIRS)(
    'holding %s while asking for %s is allowed with scope "all"',
    (all, own) => {
      // Was DENIED OUTRIGHT: the unrestricted grant supersedes the own variant,
      // so refusing it locked a full-access holder out of a narrower request.
      const result = resolveActionScope({ [PAGE]: { [all]: true } }, PAGE, own);
      expect(result).toEqual({ allowed: true, scope: 'all' });
    }
  );

  test.each(SCOPED_PAIRS)(
    'holding only %2$s while asking for %2$s reports scope "own", not "all"',
    (_all, own) => {
      // Reported `scope: 'all'` — an own-scoped grant presented as unrestricted
      // access, which is the direction that leaks other users' rows.
      const result = resolveActionScope({ [PAGE]: { [own]: true } }, PAGE, own);
      expect(result).toEqual({ allowed: true, scope: 'own' });
    }
  );

  test.each(SCOPED_PAIRS)(
    'holding only %2$s while asking for %1$s reports scope "own"',
    (all, own) => {
      // The direction that already worked, asserted so a fix to the two above
      // cannot break it: the own grant admits the broad request, scoped.
      const result = resolveActionScope({ [PAGE]: { [own]: true } }, PAGE, all);
      expect(result).toEqual({ allowed: true, scope: 'own' });
    }
  );
});

describe('denial is the default', () => {
  test('an empty matrix denies every action on every page', () => {
    for (const page of DASHBOARD_PAGE_NAMES)
      for (const action of PERMISSION_ACTION_NAMES)
        expect(resolveActionScope({}, page, action)).toEqual({
          allowed: false,
          scope: null,
        });
  });

  test.each([
    ['a non-boolean truthy value', 1],
    ['the string "true"', 'true'],
    ['the string "false"', 'false'],
    ['a nested object', { nested: true }],
    ['an array', [true]],
  ])('%s is not a grant', (_label, value) => {
    // The comparison is `=== true` for exactly this reason: a `"false"` string
    // surviving as truthy would BE a grant.
    const result = resolveActionScope(
      { [PAGE]: { view: value } } as unknown as Record<
        string,
        Record<string, boolean>
      >,
      PAGE,
      'view'
    );
    expect(result).toEqual({ allowed: false, scope: null });
  });
});

describe('caller-supplied keys cannot reach the prototype', () => {
  test.each(['__proto__', 'constructor', 'prototype', 'toString'])(
    'resource "%s" denies',
    (resource) => {
      // `resource` arrives from a route, and the lookup indexes a plain object.
      // `Object.prototype.constructor` is truthy, so a lookup that reached the
      // prototype chain would answer `allowed` for a page that does not exist.
      expect(
        resolveActionScope(
          { [PAGE]: { view: true } },
          resource as DashboardPage,
          'view'
        )
      ).toEqual({ allowed: false, scope: null });
    }
  );

  test.each(['__proto__', 'constructor', 'toString'])(
    'action "%s" denies',
    (action) => {
      expect(
        resolveActionScope(
          { [PAGE]: { view: true } },
          PAGE,
          action as PermissionAction
        )
      ).toEqual({ allowed: false, scope: null });
    }
  );

  test('a null matrix denies rather than throwing', () => {
    expect(
      resolveActionScope(
        null as unknown as Record<string, Record<string, boolean>>,
        PAGE,
        'view'
      )
    ).toEqual({ allowed: false, scope: null });
  });
});

describe('the reachability answer both role write paths must give', () => {
  /**
   * A write on a target that outranks the caller grants nothing, so it is
   * refused with the insufficient-permissions message, not the grant one.
   * `assertRowsReachable` is the answer both role write paths share.
   */
  const outranking = [
    {
      name: 'users' as DashboardPage,
      permissions: { view: true, delete: true } as Record<string, boolean>,
    },
  ];
  /**
   * Holds `view` but not `delete`, so the target's matrix outranks it.
   *
   * A PARTIAL page record, which is the real shape: session metadata carries only
   * the actions a role was granted, and `PermissionObject`'s per-page value is a
   * full `Record`, so the cast is what the runtime already passes.
   */
  const actor = { users: { view: true } } as Partial<PermissionObject>;

  function scopeError(): unknown {
    try {
      validatePermissionScope(actor, outranking);
    } catch (error) {
      return error;
    }
    throw new Error('expected validatePermissionScope to reject');
  }

  test('the un-collapsed answer is the 403 grant message', () => {
    const error = scopeError();

    expect(error).toBeInstanceOf(CustomError);
    expect((error as CustomError).status).toBe(HTTP_STATUS.FORBIDDEN);
    expect((error as CustomError).message).toBe(
      MSG_CANNOT_GRANT_UNOWNED_PERMISSIONS
    );
  });

  test('as reachability, it is the 403 insufficient-permissions answer', () => {
    const rows = outranking.map(({ name, permissions }) => ({
      pageName: name,
      permissions,
    }));
    expect(() => assertRowsReachable(actor, rows)).toThrow(
      expect.objectContaining({
        status: HTTP_STATUS.FORBIDDEN,
        message: MSG_INSUFFICIENT_PERMISSIONS,
      })
    );
  });

  test('a non-CustomError is rethrown untouched, not turned into a 403', () => {
    // Converting an unexpected fault would hide a real bug behind a routine
    // refusal.
    const bug = new TypeError('unrelated');
    const rows = [
      {
        pageName: 'users',
        get permissions(): unknown {
          throw bug;
        },
      },
    ];
    expect(() => assertRowsReachable(actor, rows)).toThrow(bug);
  });
});

/**
 * A role row of a page a later release added: after a rollback, this release
 * must not show it, yet still refuses to let it be handed on.
 */
describe('a page this release does not know', () => {
  const later = { pageName: 'later-page', permissions: { view: true } };
  const known = { pageName: 'media', permissions: { view: true } };

  test('is left out of the matrix a client reads', () => {
    expect(toPagePermissions([known, later])).toEqual([
      { name: 'media', permissions: { view: true } },
    ]);
  });

  test('still counts against a viewer, who cannot hold it here', () => {
    // Failing closed: assigning a role whose grant this release cannot judge
    // would hand it on unseen once the later release is back.
    const actor = { media: { view: true } } as Partial<PermissionObject>;
    expect(() => assertRowsWithinScope(actor, [known])).not.toThrow();
    expect(() => assertRowsWithinScope(actor, [known, later])).toThrow(
      MSG_CANNOT_GRANT_UNOWNED_PERMISSIONS
    );
  });
});
