import { describe, expect, test } from 'bun:test';

import { QueryClient } from '@tanstack/react-query';

// The harness first: it sets the flag `@/lib/env` reads when it loads.
import { call, seededUser, signIn, useMockApi } from './mocks-harness';

const { clearCachedSessions, revokeSessions, sessionsKey } =
  await import('@/lib/users/security');
const { sessionsPageSchema } = await import('@app/shared/responses/users');

useMockApi();

type Page = ReturnType<typeof sessionsPageSchema.parse>;

const dataOf = (json: unknown) =>
  typeof json === 'object' && json !== null && 'data' in json
    ? json.data
    : undefined;

async function fetchPage(userId: string, cursor: string | null) {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  const answer = await call(
    'GET',
    `/api/dash/users/${userId}/sessions${query}`
  );
  return sessionsPageSchema.parse(dataOf(answer.json));
}

/** What the sessions list holds after it loaded its first page, and its second when there is one. */
async function loadedList(userId: string) {
  const queryClient = new QueryClient();
  const first = await fetchPage(userId, null);
  const second = first.nextCursor
    ? await fetchPage(userId, first.nextCursor)
    : undefined;
  queryClient.setQueryData(sessionsKey(userId), {
    pages: second ? [first, second] : [first],
    pageParams: second ? [null, first.nextCursor] : [null],
  });
  return { queryClient, first, second };
}

const cached = (queryClient: QueryClient, userId: string) =>
  queryClient.getQueryData<{ pages: Page[]; pageParams: (string | null)[] }>(
    sessionsKey(userId)
  );

describe('the sessions list after a write', () => {
  test('drops the named sessions from the pages that held them, keeping the cursors', async () => {
    await signIn('admin@gmail.com');
    const { id } = seededUser('user1@gmail.com');
    const { queryClient, first, second } = await loadedList(id);
    if (!second) throw new Error('the seeded list has one page');
    const named = [first.sessions[3]?.id, second.sessions[0]?.id].filter(
      (value): value is string => !!value
    );

    const { data } = await revokeSessions(queryClient, id, {
      sessionIds: named,
    });

    expect(data.revoked.toSorted()).toEqual(named.toSorted());
    const after = cached(queryClient, id);
    expect(after?.pages.map((page) => page.sessions.length)).toEqual([
      first.sessions.length - 1,
      second.sessions.length - 1,
    ]);
    expect(after?.pages.map((page) => page.nextCursor)).toEqual([
      first.nextCursor,
      second.nextCursor,
    ]);
    expect(after?.pageParams).toEqual([null, first.nextCursor]);
  });

  test('revokeAll leaves the acting session alone, on one page with no cursor', async () => {
    await signIn('admin@gmail.com');
    const { id } = seededUser('admin@gmail.com');
    const { queryClient, first } = await loadedList(id);
    expect(first.sessions.some((s) => s.isCurrent)).toBe(true);

    await revokeSessions(queryClient, id, { revokeAll: true });

    const after = cached(queryClient, id);
    expect(after?.pages).toHaveLength(1);
    expect(after?.pages[0]?.nextCursor).toBeNull();
    expect(after?.pages[0]?.sessions.map((s) => s.isCurrent)).toEqual([true]);
  });

  test('is emptied for a user left with none', async () => {
    await signIn('admin@gmail.com');
    const { id } = seededUser('user1@gmail.com');
    const { queryClient } = await loadedList(id);

    clearCachedSessions(queryClient, id);

    expect(cached(queryClient, id)?.pages).toEqual([
      { sessions: [], nextCursor: null },
    ]);
  });

  test('is not created for a user whose list was never loaded', async () => {
    await signIn('admin@gmail.com');
    const { id } = seededUser('user1@gmail.com');
    const queryClient = new QueryClient();

    clearCachedSessions(queryClient, id);
    await revokeSessions(queryClient, id, { revokeAll: true });

    expect(cached(queryClient, id)).toBeUndefined();
  });
});
