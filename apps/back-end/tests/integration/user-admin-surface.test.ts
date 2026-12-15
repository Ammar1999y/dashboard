import { beforeAll, describe, expect, test } from 'bun:test';
import type { SeededUser, SignedInSession } from '../helpers/session';

import { eq, inArray, sql } from 'drizzle-orm';

import { app } from '@/app';
import { db, withTransaction } from '@/db';
import { rolePermissions, roles, users } from '@/db/schema';

import { REAUTH_REQUIRED_CODE } from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import { ROLE_SCOPE } from '@app/shared/permissions/constants';

import { auditLog } from '@/lib/audit';
import { generateUuidV7 } from '@/lib/id';
import { rewriteCustomRoleMatrix } from '@/lib/permissions/roles';

import { resetTables } from '../helpers/database';
import {
  authedRequest,
  baseHeaders,
  seedUser,
  signedInUser,
  signIn,
} from '../helpers/session';
import { recordStatements } from '../helpers/statements';

interface Fixture {
  admin: SignedInSession;
  /** Every grant, signed in with the re-authentication window left closed. */
  unproven: SignedInSession;
  noCreateGrant: SignedInSession;
  /** A role with no grants, assignable by anyone. */
  emptyRole: SeededUser;
}

const state: { fixture: Fixture | null } = { fixture: null };

function fx(): Fixture {
  if (!state.fixture) throw new Error('fixture not seeded');
  return state.fixture;
}

beforeAll(async () => {
  await resetTables();
  state.fixture = {
    admin: await signedInUser(),
    unproven: await signIn(await seedUser()),
    noCreateGrant: await signIn(
      await seedUser({ permissions: { users: { view: true } } })
    ),
    emptyRole: await seedUser({ permissions: {} }),
  };
}, 30_000);

function uniqueEmail(): string {
  return `harness.admin.${generateUuidV7().replaceAll('-', '').slice(0, 16)}@gmail.com`;
}

function postUser(session: SignedInSession, email: string): Promise<Response> {
  return app.handle(
    authedRequest(session, '/api/dash/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Created By Harness',
        email,
        password: 'Harness!Created1',
        roleId: fx().emptyRole.roleId,
        isActive: true,
      }),
    })
  );
}

function putUser(
  session: SignedInSession,
  target: { userId: string; email: string },
  body: Record<string, unknown>
): Promise<Response> {
  return app.handle(
    authedRequest(session, `/api/dash/users/${target.userId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Renamed By Harness',
        email: target.email,
        isActive: true,
        ...body,
      }),
    })
  );
}

async function userCountByEmail(email: string): Promise<number> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email));
  return rows.length;
}

describe('POST /api/dash/users requires the re-authentication window', () => {
  test('refused 401 REAUTH_REQUIRED without one, and nothing is created', async () => {
    const email = uniqueEmail();
    const response = await postUser(fx().unproven, email);
    const body = (await response.json()) as { code?: string };

    expect(response.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(body.code).toBe(REAUTH_REQUIRED_CODE);
    expect(await userCountByEmail(email)).toBe(0);
  });

  test('a caller without the grant is refused 403, not 401', async () => {
    const response = await postUser(fx().noCreateGrant, uniqueEmail());
    expect(response.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  test('the same request succeeds once the window is open', async () => {
    const email = uniqueEmail();
    const response = await postUser(fx().admin, email);

    expect(response.status).toBe(HTTP_STATUS.CREATED);
    expect(await userCountByEmail(email)).toBe(1);
  });
});

describe('editing a user whose role was deactivated', () => {
  const inactive: { target: SeededUser | null } = { target: null };

  beforeAll(async () => {
    inactive.target = await seedUser({ permissions: {}, roleActive: false });
  });

  function target(): SeededUser {
    if (!inactive.target) throw new Error('fixture not seeded');
    return inactive.target;
  }

  test('a rename that restates the current role succeeds', async () => {
    const response = await putUser(fx().admin, target(), {
      roleId: target().roleId,
    });
    expect(response.status).toBe(HTTP_STATUS.OK);

    const [row] = await db
      .select({ name: users.name, roleId: users.roleId })
      .from(users)
      .where(eq(users.id, target().userId));
    expect(row).toEqual({
      name: 'Renamed By Harness',
      roleId: target().roleId,
    });
  });

  test('so does a suspension', async () => {
    const response = await putUser(fx().admin, target(), {
      roleId: target().roleId,
      isActive: false,
    });
    expect(response.status).toBe(HTTP_STATUS.OK);
  });

  test('moving another user ONTO the inactive role is still refused', async () => {
    const other = await seedUser({ permissions: {} });
    const response = await putUser(fx().admin, other, {
      roleId: target().roleId,
    });
    expect(response.status).toBe(HTTP_STATUS.NOT_FOUND);

    const [row] = await db
      .select({ roleId: users.roleId })
      .from(users)
      .where(eq(users.id, other.userId));
    expect(row?.roleId).toBe(other.roleId);
  });
});

describe('the administrative 2FA reset with a malformed id', () => {
  const path = '/api/dash/users/not-a-uuid/two-factor/reset';

  test('answers an anonymous caller 401, like every sibling', async () => {
    const response = await app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: baseHeaders(),
      })
    );
    expect(response.status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });

  test('answers an authorised caller 422, like every sibling', async () => {
    const response = await app.handle(
      authedRequest(fx().admin, path, { method: 'POST' })
    );
    expect(response.status).toBe(HTTP_STATUS.UNPROCESSABLE);
  });
});

describe('the administrative 2FA reset audit row', () => {
  test('names the admin as the actor and the target as the record', async () => {
    const target = await seedUser({ permissions: {} });
    await db
      .update(users)
      .set({ twoFactorEnabled: true })
      .where(eq(users.id, target.userId));

    const response = await app.handle(
      authedRequest(
        fx().admin,
        `/api/dash/users/${target.userId}/two-factor/reset`,
        { method: 'POST' }
      )
    );
    expect(response.status).toBe(HTTP_STATUS.OK);

    const rows = await db.execute<{
      user_id: string | null;
      user_email: string;
      record_id: string;
      new_data: Record<string, unknown>;
      changed_fields: string[];
    }>(sql`
      select user_id::text as user_id, user_email, record_id, new_data, changed_fields
        from audit_logs
       where table_name = 'users'
         and action = 'UPDATE'
         and record_id = ${target.userId}
    `);

    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row?.user_id).toBe(fx().admin.user.userId);
    expect(row?.user_email).toBe(fx().admin.user.email);
    expect(row?.record_id).toBe(target.userId);
    expect(row?.new_data).not.toHaveProperty('resetBy');
    expect(row?.changed_fields).toEqual(['twoFactorEnabled', 'twoFactorReset']);
  });
});

test("a custom role is addressed as 'custom', not by its id", async () => {
  const owner = await seedUser({
    roleScope: ROLE_SCOPE.CUSTOM,
    permissions: { users: { view: true } },
  });
  const response = await putUser(fx().admin, owner, { roleId: owner.roleId });
  expect(response.status).toBe(HTTP_STATUS.NOT_FOUND);

  const [row] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, owner.userId));
  expect(row?.name).not.toBe('Renamed By Harness');
});

describe('rewriting a custom role with its unchanged matrix', () => {
  test('keeps every row and its created_at', async () => {
    const owner = await seedUser({
      roleScope: ROLE_SCOPE.CUSTOM,
      permissions: { users: { view: true }, media: { view: true } },
    });

    const readRows = () =>
      db
        .select({
          id: rolePermissions.id,
          pageName: rolePermissions.pageName,
          createdAt: rolePermissions.createdAt,
        })
        .from(rolePermissions)
        .where(eq(rolePermissions.roleId, owner.roleId))
        .orderBy(rolePermissions.pageName);

    const before = await readRows();
    expect(before).toHaveLength(2);

    await withTransaction((tx) =>
      rewriteCustomRoleMatrix(tx, owner.roleId, [
        { name: 'media', permissions: { view: true } },
        { name: 'users', permissions: { view: true } },
      ])
    );

    expect(await readRows()).toEqual(before);
  });
});

describe('PUT /api/dash/permissions/:id with a matrix', () => {
  test('reads the stored matrix once, for the scope check, the diff and the audit', async () => {
    const member = await seedUser({ permissions: { users: { view: true } } });
    const [role] = await db
      .select({ roleName: roles.roleName })
      .from(roles)
      .where(eq(roles.id, member.roleId));
    if (!role) throw new Error('no role seeded');

    const recorder = recordStatements();
    const response = await app
      .handle(
        authedRequest(fx().admin, `/api/dash/permissions/${member.roleId}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            roleName: role.roleName,
            isActive: true,
            permissions: [
              { name: 'users', permissions: { view: true, edit: true } },
            ],
          }),
        })
      )
      .finally(recorder.stop);

    expect(response.status).toBe(HTTP_STATUS.OK);
    expect(
      recorder.matching(/^select .* from "role_permissions"/)
    ).toHaveLength(1);
    const [audit] = await db.execute<{ old_data: unknown; new_data: unknown }>(
      sql`select old_data, new_data from audit_logs
        where record_id = ${member.roleId} and action = 'UPDATE'`
    );
    expect(audit?.old_data).toMatchObject({
      permissions: [{ pageName: 'users', permissions: { view: true } }],
    });
    expect(audit?.new_data).toMatchObject({
      permissions: [
        { pageName: 'users', permissions: { view: true, edit: true } },
      ],
    });
  });
});

describe('GET /api/dash/permissions', () => {
  test("counts each role's live members, not its soft-deleted ones", async () => {
    const holder = await seedUser({ permissions: { users: { view: true } } });
    const joining = [await seedUser(), await seedUser()];
    const departed = await seedUser();
    await db
      .update(users)
      .set({ roleId: holder.roleId })
      .where(
        inArray(
          users.id,
          [...joining, departed].map(({ userId }) => userId)
        )
      );
    await db
      .update(users)
      .set({ deletedAt: new Date(), isActive: false })
      .where(eq(users.id, departed.userId));

    const response = await app.handle(
      authedRequest(fx().admin, '/api/dash/permissions?perPage=100')
    );
    expect(response.status).toBe(HTTP_STATUS.OK);
    const { data } = (await response.json()) as {
      data: { id: string; usersCount: number }[];
    };
    const countOf = (roleId: string) =>
      data.find(({ id }) => id === roleId)?.usersCount;
    expect(countOf(holder.roleId)).toBe(3);
    expect(countOf(departed.roleId)).toBe(0);
  });
});

describe('GET /api/dash/roles', () => {
  test('lists only the roles a user create or edit by the caller accepts', async () => {
    const lister = await signedInUser({
      permissions: {
        permissions: { view: true },
        users: { view: true, edit: true },
      },
    });
    const within = await seedUser({ permissions: { users: { view: true } } });
    // `users.delete` is a grant the lister lacks, so assigning it is a 403.
    const above = await seedUser({
      permissions: { users: { view: true, delete: true } },
    });

    const response = await app.handle(authedRequest(lister, '/api/dash/roles'));
    expect(response.status).toBe(HTTP_STATUS.OK);
    const { data } = (await response.json()) as { data: { id: string }[] };
    const listed = data.map(({ id }) => id);
    expect(listed).toContain(lister.user.roleId);
    expect(listed).toContain(within.roleId);
    expect(listed).not.toContain(above.roleId);

    // What the list leaves out is what the write refuses.
    const assigned = await app.handle(
      authedRequest(lister, `/api/dash/users/${within.userId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Harness User',
          email: within.email,
          isActive: true,
          roleId: above.roleId,
        }),
      })
    );
    expect(assigned.status).toBe(HTTP_STATUS.FORBIDDEN);
    const [stored] = await db
      .select({ roleId: users.roleId })
      .from(users)
      .where(eq(users.id, within.userId));
    expect(stored?.roleId).toBe(within.roleId);
  });
});

interface ListedRow {
  id: string;
  canEdit: boolean;
  canDelete: boolean;
  usersCount?: number;
}

async function listed(
  session: SignedInSession,
  path: '/api/dash/users' | '/api/dash/permissions'
): Promise<Map<string, ListedRow>> {
  const response = await app.handle(
    authedRequest(session, `${path}?perPage=100`)
  );
  expect(response.status).toBe(HTTP_STATUS.OK);
  const { data } = (await response.json()) as { data: ListedRow[] };
  return new Map(data.map((row) => [row.id, row]));
}

const flags = (row: ListedRow | undefined) =>
  row && { canEdit: row.canEdit, canDelete: row.canDelete };

describe('what each listed user offers', () => {
  test('own-scope writes, coverage per role, custom roles apart, never yourself', async () => {
    const actor = await signedInUser({
      permissions: {
        users: { view: true, editOwn: true, deleteOwn: true },
      },
    });
    const covered = { users: { view: true } };
    // `users.delete` is a grant the actor lacks.
    const uncovered = { users: { view: true, delete: true } };
    const mine = await seedUser({ permissions: covered });
    const theirs = await seedUser({ permissions: covered });
    const mineAbove = await seedUser({ permissions: uncovered });
    const customWithin = await seedUser({
      roleScope: ROLE_SCOPE.CUSTOM,
      permissions: covered,
    });
    const customAbove = await seedUser({
      roleScope: ROLE_SCOPE.CUSTOM,
      permissions: uncovered,
    });
    await db
      .update(users)
      .set({ createdBy: actor.user.userId })
      .where(
        inArray(
          users.id,
          [mine, mineAbove, customWithin, customAbove].map((u) => u.userId)
        )
      );
    await db
      .update(users)
      .set({ createdBy: fx().admin.user.userId })
      .where(eq(users.id, theirs.userId));

    const rows = await listed(actor, '/api/dash/users');
    const both = { canEdit: true, canDelete: true };
    const neither = { canEdit: false, canDelete: false };
    expect(flags(rows.get(mine.userId))).toEqual(both);
    expect(flags(rows.get(theirs.userId))).toEqual(neither);
    expect(flags(rows.get(mineAbove.userId))).toEqual(neither);
    expect(flags(rows.get(customWithin.userId))).toEqual(both);
    expect(flags(rows.get(customAbove.userId))).toEqual(neither);
    expect(flags(rows.get(actor.user.userId))).toEqual(neither);

    // A row flagged off is one the write refuses, and one flagged on it accepts.
    const remove = (userId: string) =>
      app.handle(
        authedRequest(actor, `/api/dash/users/${userId}`, { method: 'DELETE' })
      );
    const refused = await remove(theirs.userId);
    // Out of an own-scoped write, the record answers as absent.
    expect(refused.status).toBe(HTTP_STATUS.NOT_FOUND);
    const accepted = await remove(mine.userId);
    expect(accepted.ok).toBe(true);
    const kept = await db
      .select({ id: users.id, deletedAt: users.deletedAt })
      .from(users)
      .where(inArray(users.id, [theirs.userId, mine.userId]));
    const deletedAt = new Map(kept.map((row) => [row.id, row.deletedAt]));
    expect(deletedAt.get(theirs.userId)).toBeNull();
    expect(deletedAt.get(mine.userId)).toBeInstanceOf(Date);
  });

  test('edit and delete are judged apart, and your own account is never offered', async () => {
    const actor = await signedInUser({
      permissions: { users: { view: true, edit: true, deleteOwn: true } },
    });
    const covered = { users: { view: true } };
    const mine = await seedUser({ permissions: covered });
    const theirs = await seedUser({ permissions: covered });
    await db
      .update(users)
      .set({ createdBy: actor.user.userId })
      .where(inArray(users.id, [mine.userId, actor.user.userId]));
    await db
      .update(users)
      .set({ createdBy: fx().admin.user.userId })
      .where(eq(users.id, theirs.userId));

    const rows = await listed(actor, '/api/dash/users');
    expect(flags(rows.get(mine.userId))).toEqual({
      canEdit: true,
      canDelete: true,
    });
    expect(flags(rows.get(theirs.userId))).toEqual({
      canEdit: true,
      canDelete: false,
    });
    // Created by the actor and within its grants: only being its own excludes it.
    expect(flags(rows.get(actor.user.userId))).toEqual({
      canEdit: false,
      canDelete: false,
    });
  });
});

describe('what each listed role offers', () => {
  test('a covered role with members stays deletable; an uncovered one and your own are not', async () => {
    const actor = await signedInUser({
      permissions: {
        users: { view: true },
        permissions: { view: true, edit: true, delete: true },
      },
    });
    const within = await seedUser({ permissions: { users: { view: true } } });
    const above = await seedUser({
      permissions: { users: { view: true, delete: true } },
    });

    const rows = await listed(actor, '/api/dash/permissions');
    expect(rows.get(within.roleId)).toMatchObject({
      canEdit: true,
      canDelete: true,
      usersCount: 1,
    });
    expect(flags(rows.get(above.roleId))).toEqual({
      canEdit: false,
      canDelete: false,
    });
    expect(flags(rows.get(actor.user.roleId))).toEqual({
      canEdit: false,
      canDelete: false,
    });
  });

  test('a viewer is offered no write on any row', async () => {
    const viewer = await signedInUser({
      permissions: { users: { view: true }, permissions: { view: true } },
    });
    for (const path of ['/api/dash/users', '/api/dash/permissions'] as const) {
      const byId = await listed(viewer, path);
      const rows = byId.values().toArray();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.some((row) => row.canEdit || row.canDelete)).toBe(false);
    }
  });
});

/** Resolves once `count` other backends wait on a row lock. */
async function waitForLockWaiters(count: number): Promise<void> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const rows = await db.execute(sql`select pid from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and wait_event_type = 'Lock' and cardinality(pg_blocking_pids(pid)) > 0`);
    if (rows.length >= count) return;
    await Bun.sleep(10);
  }
  throw new Error(`fewer than ${count} requests reached a row lock`);
}

/** `answer`'s status, or `'waiting'` while it is still pending after `ms`. */
async function statusWithin(
  answer: Promise<Response>,
  ms = 2000
): Promise<number | 'waiting'> {
  const settled = await Promise.race([
    answer,
    Bun.sleep(ms).then(() => 'waiting' as const),
  ]);
  return settled === 'waiting' ? settled : settled.status;
}

describe("a role DELETE while a member's row is locked", () => {
  // A live member is refused on an unlocked read, so the DELETE never queues
  // on the member: the user DELETE queued there commits after it, and the role
  // can then go.
  test('refuses the occupied role at once, and both commit in turn', async () => {
    const target = await seedUser({ permissions: { users: { view: true } } });
    const gate: { release?: () => void; locked?: () => void } = {};
    const locked = new Promise<void>((resolve) => {
      gate.locked = resolve;
    });
    const held = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const holder = withTransaction(async (tx) => {
      await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, target.userId))
        .for('update');
      gate.locked?.();
      await held;
    });
    await locked;

    const userDelete = app.handle(
      authedRequest(fx().admin, `/api/dash/users/${target.userId}`, {
        method: 'DELETE',
      })
    );
    await waitForLockWaiters(1);
    const deleteRole = () =>
      app.handle(
        authedRequest(fx().admin, `/api/dash/permissions/${target.roleId}`, {
          method: 'DELETE',
        })
      );
    const early = await statusWithin(deleteRole());
    gate.release?.();
    await holder;

    expect(early).toBe(HTTP_STATUS.BAD_REQUEST);
    const userAnswer = await userDelete;
    expect(userAnswer.status).toBe(HTTP_STATUS.OK);
    const emptied = await deleteRole();
    expect(emptied.status).toBe(HTTP_STATUS.OK);
  }, 30_000);
});

describe('a role DELETE while a write holds the role', () => {
  test('refuses the occupied role without waiting, and the write commits', async () => {
    const member = await seedUser({ permissions: { users: { view: true } } });
    const gate: { locked?: () => void; release?: () => void } = {};
    const locked = new Promise<void>((resolve) => {
      gate.locked = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const write = withTransaction(async (tx) => {
      await tx
        .select({ id: roles.id })
        .from(roles)
        .where(eq(roles.id, member.roleId))
        .for('update');
      gate.locked?.();
      await released;
      await auditLog(tx, {
        userId: member.userId,
        userEmail: member.email,
        action: 'UPDATE',
        tableName: 'roles',
        recordId: member.roleId,
        oldData: {},
        newData: { probe: true },
        meta: { ip: null, userAgent: null, apiPath: '/test/role-write' },
      });
    });
    await locked;

    const early = await statusWithin(
      app.handle(
        authedRequest(fx().admin, `/api/dash/permissions/${member.roleId}`, {
          method: 'DELETE',
        })
      )
    );
    gate.release?.();
    await write;

    expect(early).toBe(HTTP_STATUS.BAD_REQUEST);
  }, 30_000);
});

/**
 * Holds every audit insert on `table` for `ms` BEFORE it runs, so the writer
 * sits on its locks while a second request queues behind them. The foreign
 * key's `KEY SHARE` on the actor is taken after this, as the insert proceeds.
 */
async function withDelayedAudit<T>(
  table: string,
  ms: number,
  run: () => Promise<T>
): Promise<T> {
  await db.execute(
    sql.raw(
      `create function _audit_delay() returns trigger language plpgsql as $$ begin if new.table_name = '${table}' then perform pg_sleep(${ms / 1000}); end if; return new; end $$`
    )
  );
  await db.execute(
    sql`create trigger _audit_delay before insert on audit_logs for each row execute function _audit_delay()`
  );
  try {
    return await run();
  } finally {
    await db.execute(sql`drop trigger _audit_delay on audit_logs`);
    await db.execute(sql`drop function _audit_delay()`);
  }
}

describe('administrative writes audited as a user another request locks', () => {
  // Each writer audits as its actor, and the audit row's foreign key takes a
  // key-share lock on that actor. Taken last, it waited on a request that held
  // the actor's row and was itself waiting on the writer's locks.
  test('a role edit and an edit assigning that role to the role editor both commit', async () => {
    const editor = await signedInUser();
    const member = await seedUser({ permissions: { users: { view: true } } });
    const [role] = await db
      .select({ roleName: roles.roleName })
      .from(roles)
      .where(eq(roles.id, member.roleId));
    if (!role) throw new Error('no role seeded');

    const [roleAnswer, userAnswer] = await withDelayedAudit(
      'roles',
      1500,
      async () => {
        const roleEdit = app.handle(
          authedRequest(editor, `/api/dash/permissions/${member.roleId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ roleName: role.roleName, isActive: true }),
          })
        );
        await Bun.sleep(500);
        const assignment = putUser(fx().admin, editor.user, {
          roleId: member.roleId,
        });
        return Promise.all([roleEdit, assignment]);
      }
    );
    expect(roleAnswer.status).toBe(HTTP_STATUS.OK);
    expect(userAnswer.status).toBe(HTTP_STATUS.OK);
  }, 30_000);

  test('a role DELETE and an edit assigning that role to the deleter do not deadlock', async () => {
    const deleter = await signedInUser();
    const emptied = await seedUser({ permissions: { users: { view: true } } });
    // No live member left, so the DELETE goes through to its audit row.
    await db
      .update(users)
      .set({ roleId: fx().emptyRole.roleId })
      .where(eq(users.id, emptied.userId));

    const [roleAnswer, userAnswer] = await withDelayedAudit(
      'roles',
      1500,
      async () => {
        const roleDelete = app.handle(
          authedRequest(deleter, `/api/dash/permissions/${emptied.roleId}`, {
            method: 'DELETE',
          })
        );
        await Bun.sleep(500);
        const assignment = putUser(fx().admin, deleter.user, {
          roleId: emptied.roleId,
        });
        return Promise.all([roleDelete, assignment]);
      }
    );
    expect(roleAnswer.status).toBe(HTTP_STATUS.OK);
    // It queued behind the DELETE, so the role it names is gone.
    expect(userAnswer.status).toBe(HTTP_STATUS.NOT_FOUND);
  }, 30_000);

  test('two administrators renaming each other both commit', async () => {
    const first = await signedInUser();
    const second = await signedInUser();

    const answers = await withDelayedAudit('users', 1500, async () => {
      const one = putUser(first, second.user, { roleId: second.user.roleId });
      await Bun.sleep(500);
      const two = putUser(second, first.user, { roleId: first.user.roleId });
      return Promise.all([one, two]);
    });
    expect(answers.map((answer) => answer.status)).toEqual([
      HTTP_STATUS.OK,
      HTTP_STATUS.OK,
    ]);
  }, 30_000);
});
