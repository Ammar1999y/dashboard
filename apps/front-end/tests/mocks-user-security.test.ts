import { describe, expect, test } from 'bun:test';

import { REAUTH_REQUIRED_CODE } from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import { twoFactorMsg } from '@app/shared/messages/auth';
import { MSG_DELETED } from '@app/shared/messages/common';
import { MSG_INSUFFICIENT_PERMISSIONS } from '@app/shared/messages/permissions';
import { userMsg } from '@app/shared/messages/users';
import { DEFAULT_PAGE_PERMISSIONS } from '@app/shared/permissions/constants';
import {
  revokedSessionsSchema,
  sessionsPageSchema,
  userDetailSchema,
} from '@app/shared/responses/users';
import {
  SESSIONS_MAX_PAGE_SIZE,
  SESSIONS_PAGE_SIZE,
} from '@app/shared/validation/sessions';
import { adminUpdateUserBodySchema } from '@app/shared/validation/users';

import { toUserForm } from '@/utils/validation/auth';

import {
  call,
  messageOf,
  reauthenticate,
  seededUser,
  signIn,
  signInWithRole,
  store,
  useMockApi,
} from './mocks-harness';

useMockApi();

const dataOf = ({ json }: { json: unknown }) =>
  typeof json === 'object' && json !== null && 'data' in json
    ? json.data
    : undefined;

const codeOf = ({ json }: { json: unknown }) =>
  typeof json === 'object' && json !== null && 'code' in json
    ? json.code
    : undefined;

const sessionsPath = (id: string, query = '') =>
  `/api/dash/users/${id}/sessions${query}`;

const listSessions = async (id: string, query = '') => {
  const answer = await call('GET', sessionsPath(id, query));
  return { answer, page: sessionsPageSchema.safeParse(dataOf(answer)) };
};

/** Every action of every page: it covers any role, so the target is in reach. */
const EVERYTHING = Object.fromEntries(
  DEFAULT_PAGE_PERMISSIONS.map(({ name, availablePermissions }) => [
    name,
    availablePermissions,
  ])
);

/** Gives the user one trusted device, whatever second-factor state the seed gave them. */
function trustADevice(userId: string) {
  const at = new Date().toISOString();
  const trustedDevices = [
    {
      id: '01900000-0000-7000-8000-00000000aaaa',
      userAgent: null,
      ipAddress: null,
      lastUsedAt: at,
      expiresAt: at,
      createdAt: at,
    },
  ];
  if (store.twoFactor.find(userId))
    store.twoFactor.update(userId, { trustedDevices });
  else
    store.twoFactor.insert({
      id: userId,
      enabled: false,
      methods: [],
      totp: null,
      backupCodes: null,
      passkeys: [],
      trustedDevices,
    });
}

/** A seeded user who holds a passkey. */
function passkeyHolder() {
  const row = store.twoFactor.all().find((r) => r.passkeys.length > 0);
  const user = row && store.users.find(row.id);
  if (!user) throw new Error('no seeded passkey holder');
  return user;
}

// The seed gives this editor more than two pages of sessions.
const BUSY_USER = 'user1@gmail.com';
const BUSY_SESSIONS = 120;

describe('GET /api/dash/users/:id/sessions', () => {
  test('pages by cursor, newest first, without a repeat or a gap', async () => {
    await signIn('admin@gmail.com');
    const { id } = seededUser(BUSY_USER);

    const seen: { id: string; createdAt: string }[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor
        ? `?cursor=${encodeURIComponent(cursor)}`
        : '';
      const { answer, page } = await listSessions(id, query);
      expect(answer.status).toBe(HTTP_STATUS.OK);
      if (!page.success) throw new Error('the page breaks the contract');
      expect(page.data.sessions.length).toBeLessThanOrEqual(SESSIONS_PAGE_SIZE);
      seen.push(...page.data.sessions);
      cursor = page.data.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);

    expect(pages).toBe(Math.ceil(BUSY_SESSIONS / SESSIONS_PAGE_SIZE));
    expect(seen).toHaveLength(BUSY_SESSIONS);
    expect(new Set(seen.map((s) => s.id)).size).toBe(BUSY_SESSIONS);
    const newestFirst = seen
      .map((s) => s.createdAt)
      .toSorted()
      .toReversed();
    expect(seen.map((s) => s.createdAt)).toEqual(newestFirst);
  });

  test('honours limit, and refuses one out of range rather than clamping it', async () => {
    await signIn('admin@gmail.com');
    const { id } = seededUser(BUSY_USER);

    const { page } = await listSessions(id, '?limit=7');
    expect(page.success && page.data.sessions).toHaveLength(7);

    for (const limit of [
      '0',
      '-1',
      'abc',
      String(SESSIONS_MAX_PAGE_SIZE + 1),
    ]) {
      const answer = await call('GET', sessionsPath(id, `?limit=${limit}`));
      expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
      expect(messageOf(answer)).toBe(
        userMsg.invalidSessionsLimit(SESSIONS_MAX_PAGE_SIZE)
      );
    }
  });

  test('refuses a malformed cursor instead of restarting at page one', async () => {
    await signIn('admin@gmail.com');
    const { id } = seededUser(BUSY_USER);
    const uuid = '01900000-0000-7000-8000-000000000001';

    for (const cursor of [
      'nope',
      `2026-01-01T00:00:00Z|${uuid}`,
      `2026-02-30T00:00:00.000Z|${uuid}`,
      '2026-01-01T00:00:00.000Z|not-an-id',
    ]) {
      const answer = await call(
        'GET',
        sessionsPath(id, `?cursor=${encodeURIComponent(cursor)}`)
      );
      expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
      expect(messageOf(answer)).toBe(userMsg.invalidSessionsCursor);
    }
  });

  test('lists the signed-in session as the current one, on the owner’s own list only', async () => {
    await signIn('admin@gmail.com');
    const admin = seededUser('admin@gmail.com');

    const own = await listSessions(admin.id);
    if (!own.page.success) throw new Error('the page breaks the contract');
    expect(own.page.data.sessions.filter((s) => s.isCurrent)).toHaveLength(1);

    const other = await listSessions(seededUser(BUSY_USER).id);
    if (!other.page.success) throw new Error('the page breaks the contract');
    expect(other.page.data.sessions.some((s) => s.isCurrent)).toBe(false);
  });

  test('is the owner’s without users.edit, and another user’s only with it', async () => {
    const { user } = await signInWithRole({ users: ['view'] });

    expect((await listSessions(user.id)).answer.status).toBe(HTTP_STATUS.OK);

    const other = await call('GET', sessionsPath(seededUser(BUSY_USER).id));
    expect(other.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(other)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
  });

  test('is refused when the target’s role outranks the actor', async () => {
    await signInWithRole({ users: ['view', 'edit'] });

    const answer = await call('GET', sessionsPath(seededUser(BUSY_USER).id));

    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
  });
});

describe('the user detail’s sessions', () => {
  test('are the first page, for a viewer who may edit the user', async () => {
    await signIn('admin@gmail.com');

    const answer = await call(
      'GET',
      `/api/dash/users/${seededUser(BUSY_USER).id}`
    );
    const detail = userDetailSchema.parse(dataOf(answer));

    expect(detail.sessions).toHaveLength(SESSIONS_PAGE_SIZE);
  });

  test('are left out for a viewer who may only view', async () => {
    await signInWithRole({ users: ['view'] });

    const answer = await call(
      'GET',
      `/api/dash/users/${seededUser(BUSY_USER).id}`
    );
    const detail = userDetailSchema.parse(dataOf(answer));

    expect(detail.sessions).toBeUndefined();
  });
});

describe('DELETE /api/dash/users/:id/sessions', () => {
  const liveSessions = (userId: string) =>
    store.userSessions.all().filter((s) => s.userId === userId);

  test('ends the named sessions and answers which', async () => {
    await signIn('admin@gmail.com');
    const { id } = seededUser(BUSY_USER);
    const [first, second] = liveSessions(id);
    if (!first || !second) throw new Error('no seeded sessions');

    const answer = await call('DELETE', sessionsPath(id), {
      sessionIds: [first.id, second.id],
    });

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(MSG_DELETED);
    const { revoked } = revokedSessionsSchema.parse(dataOf(answer));
    expect(revoked.toSorted()).toEqual([first.id, second.id].toSorted());
    expect(liveSessions(id)).toHaveLength(BUSY_SESSIONS - 2);
  });

  test('answers an empty list for ids that are not live, or are the acting session', async () => {
    await signIn('admin@gmail.com');
    const admin = seededUser('admin@gmail.com');
    const current = (await listSessions(admin.id)).page;
    if (!current.success) throw new Error('the page breaks the contract');
    const currentId = current.data.sessions.find((s) => s.isCurrent)?.id;
    if (!currentId) throw new Error('no current session');

    const answer = await call('DELETE', sessionsPath(admin.id), {
      sessionIds: [currentId, '01900000-0000-7000-8000-00000000ffff'],
    });

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(revokedSessionsSchema.parse(dataOf(answer)).revoked).toEqual([]);
    expect(liveSessions(admin.id)).toHaveLength(3);
  });

  test('revokeAll ends every session but the acting one, and the trusted devices', async () => {
    await signIn('admin@gmail.com');
    const admin = seededUser('admin@gmail.com');
    const busy = seededUser(BUSY_USER);
    trustADevice(busy.id);

    const others = await call('DELETE', sessionsPath(busy.id), {
      revokeAll: true,
    });
    expect(revokedSessionsSchema.parse(dataOf(others)).revoked).toHaveLength(
      BUSY_SESSIONS
    );
    expect(liveSessions(busy.id)).toEqual([]);
    expect(store.twoFactor.find(busy.id)?.trustedDevices).toEqual([]);

    const own = await call('DELETE', sessionsPath(admin.id), {
      revokeAll: true,
    });
    expect(revokedSessionsSchema.parse(dataOf(own)).revoked).toHaveLength(3);
    const after = await listSessions(admin.id);
    expect(after.page.success && after.page.data.sessions).toHaveLength(1);
  });

  test('naming sessions leaves the trusted devices', async () => {
    await signIn('admin@gmail.com');
    const busy = seededUser(BUSY_USER);
    const [first] = liveSessions(busy.id);
    if (!first) throw new Error('no seeded sessions');
    trustADevice(busy.id);

    await call('DELETE', sessionsPath(busy.id), { sessionIds: [first.id] });

    expect(store.twoFactor.find(busy.id)?.trustedDevices).toHaveLength(1);
  });

  test('parses the body before it looks for the target, as the server does', async () => {
    await signIn('admin@gmail.com');
    const missing = '01900000-0000-7000-8000-00000000ffff';

    const shape = await call('DELETE', sessionsPath(missing), {
      revokeAll: false,
    });
    expect(shape.status).toBe(HTTP_STATUS.UNPROCESSABLE);

    const notObject = await call('DELETE', sessionsPath(missing), '[]');
    expect(notObject.status).toBe(HTTP_STATUS.BAD_REQUEST);

    const valid = await call('DELETE', sessionsPath(missing), {
      revokeAll: true,
    });
    expect(valid.status).toBe(HTTP_STATUS.NOT_FOUND);
  });
});

describe('POST /api/dash/users/:id/two-factor/reset', () => {
  const resetPath = (id: string) => `/api/dash/users/${id}/two-factor/reset`;

  test('is refused without its grant, ahead of the re-authentication', async () => {
    await signInWithRole(
      { users: ['view', 'edit'] },
      { reauthenticated: false }
    );

    const answer = await call('POST', resetPath(seededUser(BUSY_USER).id));

    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(answer)).toBe(MSG_INSUFFICIENT_PERMISSIONS);
  });

  test('asks for the window, then clears the factor, the passkeys and every session', async () => {
    await signInWithRole(EVERYTHING, { reauthenticated: false });
    const target = passkeyHolder();
    trustADevice(target.id);

    const refused = await call('POST', resetPath(target.id));
    expect(refused.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(codeOf(refused)).toBe(REAUTH_REQUIRED_CODE);
    expect(store.twoFactor.find(target.id)?.enabled).toBe(true);

    await reauthenticate();
    const answer = await call('POST', resetPath(target.id));

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(messageOf(answer)).toBe(twoFactorMsg.disabled);
    expect(dataOf(answer)).toBeNull();
    expect(store.twoFactor.find(target.id)).toMatchObject({
      enabled: false,
      methods: [],
      totp: null,
      backupCodes: null,
      passkeys: [],
      trustedDevices: [],
    });
    expect(
      store.userSessions.all().filter((s) => s.userId === target.id)
    ).toEqual([]);
  });

  test('a malformed or unknown id is a 404, not the 422 its neighbours answer', async () => {
    await signIn('admin@gmail.com');

    const malformed = await call('POST', resetPath('abc'));
    const unknown = await call(
      'POST',
      resetPath('01900000-0000-7000-8000-00000000ffff')
    );

    expect(malformed.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(unknown.status).toBe(HTTP_STATUS.NOT_FOUND);
  });

  test('resetting your own account ends the session doing it', async () => {
    await signIn('admin@gmail.com');
    const admin = seededUser('admin@gmail.com');

    const answer = await call('POST', resetPath(admin.id));

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(store.session.get()).toBeNull();
  });
});

describe('an administrator’s edit of a user', () => {
  const editBody = (email: string, extra: Record<string, unknown> = {}) => {
    const { password: _, ...form } = adminUpdateUserBodySchema.parse(
      toUserForm(store.toUserClient(seededUser(email)))
    );
    return { ...form, ...extra };
  };
  const sessionCount = (userId: string) =>
    store.userSessions.all().filter((s) => s.userId === userId).length;

  test('leaves the sessions after a rename', async () => {
    await signIn('admin@gmail.com');
    const busy = seededUser(BUSY_USER);

    const answer = await call(
      'PUT',
      `/api/dash/users/${busy.id}`,
      editBody(BUSY_USER, { name: 'اسم جديد' })
    );

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(sessionCount(busy.id)).toBe(BUSY_SESSIONS);
  });

  test('ends every session after a new password, a new address or a deactivation', async () => {
    await signIn('admin@gmail.com');

    const changes: [string, Record<string, unknown>][] = [
      [BUSY_USER, { password: 'Abcd@1234' }],
      ['user2@gmail.com', { email: 'someone.else@gmail.com' }],
      ['user3@gmail.com', { isActive: false }],
    ];
    for (const [email, extra] of changes) {
      const user = seededUser(email);
      expect(sessionCount(user.id)).toBeGreaterThan(0);

      const answer = await call(
        'PUT',
        `/api/dash/users/${user.id}`,
        editBody(email, extra)
      );

      expect(answer.status).toBe(HTTP_STATUS.OK);
      expect(sessionCount(user.id)).toBe(0);
    }
  });
});
