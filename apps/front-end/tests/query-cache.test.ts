import { beforeEach, describe, expect, test } from 'bun:test';

import { QueryClient, QueryObserver } from '@tanstack/react-query';
import {
  cacheCreated,
  cacheRemoved,
  cacheUpdated,
  cacheUpdatedEach,
  entityKeys,
  findCached,
  markDetailStale,
} from '@/lib/api/query-cache';

import {
  cachedRoleMatrix,
  cacheRoleChanged,
  cacheRoleOption,
  cacheRoleUsersCount,
  resolveUserRole,
} from '@/components/dash/permissions/cache';
import {
  permissionEntity,
  ROLE_OPTIONS_KEY,
} from '@/components/dash/permissions/entity';
import { userEntity } from '@/components/dash/users/entity';

interface Row {
  id: string;
  title: string;
  slug?: string;
  updatedAt?: string;
}

const keys = entityKeys('things');
const pageKey = [...keys.list, 1, 10, [], [], 'and', ''];
const meta = { page: 1, perPage: 2, total: 3, pageCount: 2 };

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient();
});

describe('cacheCreated', () => {
  test('heads a full list and seeds the detail', () => {
    client.setQueryData<Row[]>(keys.list, [{ id: 'a', title: 'A' }]);

    cacheCreated<Row>(client, keys, { id: 'b', title: 'B' });

    expect(client.getQueryData<Row[]>(keys.list)!.map((r) => r.id)).toEqual([
      'b',
      'a',
    ]);
    expect(client.getQueryData<Row>(keys.detail('b'))).toEqual({
      id: 'b',
      title: 'B',
    });
  });

  test('heads page one of a server table and counts the row on every page, without a fetch', async () => {
    const otherKey = [...keys.list, 2, 2, [], [], 'and', ''];
    let fetches = 0;
    const queryFn = () => {
      fetches += 1;
      return {
        data: [
          { id: 'a', title: 'A' },
          { id: 'c', title: 'C' },
        ],
        meta,
      };
    };
    await client.prefetchQuery({
      queryKey: pageKey,
      queryFn,
      staleTime: 60_000,
    });
    client.setQueryData(otherKey, {
      data: [{ id: 'd', title: 'D' }],
      meta: { ...meta, page: 2 },
    });

    cacheCreated<Row>(client, keys, { id: 'b', title: 'B' });
    await Promise.resolve();

    expect(fetches).toBe(1);
    expect(client.getQueryData<unknown>(pageKey)).toEqual({
      data: [
        { id: 'b', title: 'B' },
        { id: 'a', title: 'A' },
      ],
      meta: { page: 1, perPage: 2, total: 4, pageCount: 2 },
    });
    expect(client.getQueryData<unknown>(otherKey)).toEqual({
      data: [{ id: 'd', title: 'D' }],
      meta: { page: 2, perPage: 2, total: 4, pageCount: 2 },
    });
    const invalidated = client
      .getQueryCache()
      .findAll()
      .some((query) => query.state.isInvalidated);
    expect(invalidated).toBe(false);
  });
});

describe('cacheUpdated', () => {
  test('merges into the detail, full lists and server pages', () => {
    const row = { id: 'a', title: 'A', slug: 'a-slug' };
    client.setQueryData(keys.detail('a'), row);
    client.setQueryData<Row[]>(keys.list, [row]);
    client.setQueryData(pageKey, { data: [row], meta });

    cacheUpdated<Row>(client, keys, 'a', {
      title: 'A2',
      slug: undefined,
      updatedAt: 't',
    });

    const expected = { id: 'a', title: 'A2', slug: 'a-slug', updatedAt: 't' };
    expect(client.getQueryData<Row>(keys.detail('a'))).toEqual(expected);
    expect(client.getQueryData<Row[]>(keys.list)).toEqual([expected]);
    expect(client.getQueryData<{ data: Row[] }>(pageKey)!.data).toEqual([
      expected,
    ]);
  });

  test('never writes a list shape into a detail entry', () => {
    client.setQueryData(keys.detail('a'), { id: 'a', title: 'A' });
    client.setQueryData<Row[]>(keys.list, [{ id: 'b', title: 'B' }]);

    cacheUpdated<Row>(client, keys, 'b', { title: 'B2' });

    expect(client.getQueryData<Row>(keys.detail('a'))).toEqual({
      id: 'a',
      title: 'A',
    });
  });

  test('invalidates nothing', () => {
    client.setQueryData<Row[]>(keys.list, [{ id: 'a', title: 'A' }]);
    client.setQueryData(pageKey, { data: [{ id: 'a', title: 'A' }], meta });

    cacheUpdated<Row>(client, keys, 'a', { title: 'A2' });

    const invalidated = client
      .getQueryCache()
      .findAll()
      .some((query) => query.state.isInvalidated);
    expect(invalidated).toBe(false);
  });
});

describe('cacheUpdatedEach', () => {
  test('invalidates nothing', () => {
    client.setQueryData(pageKey, { data: [{ id: 'a', title: 'x' }], meta });

    cacheUpdatedEach<Row>(client, keys, (row) => row);

    const invalidated = client
      .getQueryCache()
      .findAll()
      .some((query) => query.state.isInvalidated);
    expect(invalidated).toBe(false);
  });

  test('rewrites every detail and list row', () => {
    client.setQueryData(keys.detail('a'), { id: 'a', title: 'x' });
    client.setQueryData(pageKey, {
      data: [
        { id: 'a', title: 'x' },
        { id: 'b', title: 'y' },
      ],
      meta,
    });

    cacheUpdatedEach<Row>(client, keys, (row) =>
      row.title === 'x' ? { ...row, title: 'z' } : row
    );

    expect(client.getQueryData<Row>(keys.detail('a'))!.title).toBe('z');
    expect(
      client.getQueryData<{ data: Row[] }>(pageKey)!.data.map((r) => r.title)
    ).toEqual(['z', 'y']);
  });
});

describe('cacheRemoved', () => {
  test('drops the row everywhere and keeps page totals true', () => {
    client.setQueryData(keys.detail('a'), { id: 'a', title: 'A' });
    client.setQueryData<Row[]>(keys.list, [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' },
    ]);
    client.setQueryData(pageKey, {
      data: [
        { id: 'a', title: 'A' },
        { id: 'b', title: 'B' },
      ],
      meta,
    });

    cacheRemoved<Row>(client, keys, 'a');

    expect(client.getQueryData<Row>(keys.detail('a'))).toBeUndefined();
    expect(client.getQueryData<Row[]>(keys.list)!.map((r) => r.id)).toEqual([
      'b',
    ]);
    expect(client.getQueryData<unknown>(pageKey)).toEqual({
      data: [{ id: 'b', title: 'B' }],
      meta: { page: 1, perPage: 2, total: 2, pageCount: 1 },
    });
  });

  test('never fetches, not even the page on screen', async () => {
    let fetches = 0;
    const queryFn = () => {
      fetches += 1;
      return { data: [{ id: 'b', title: 'B' }], meta };
    };
    client.setQueryData(pageKey, {
      data: [
        { id: 'a', title: 'A' },
        { id: 'b', title: 'B' },
      ],
      meta,
    });
    const observer = new QueryObserver(client, {
      queryKey: pageKey,
      queryFn,
      staleTime: 60_000,
    });
    const unsubscribe = observer.subscribe(() => {});

    cacheRemoved<Row>(client, keys, 'a');
    await Promise.resolve();
    unsubscribe();

    expect(fetches).toBe(0);
    const invalidated = client
      .getQueryCache()
      .findAll()
      .some((query) => query.state.isInvalidated);
    expect(invalidated).toBe(false);
  });
});

describe('findCached', () => {
  test('reads the detail first, then any list', () => {
    client.setQueryData(pageKey, { data: [{ id: 'a', title: 'A' }], meta });
    expect(findCached<Row>(client, keys, 'a')?.title).toBe('A');

    client.setQueryData(keys.detail('a'), { id: 'a', title: 'Detail' });
    expect(findCached<Row>(client, keys, 'a')?.title).toBe('Detail');
    expect(findCached<Row>(client, keys, 'z')).toBeUndefined();
  });
});

describe('markDetailStale', () => {
  test('marks that detail only, and fetches nothing', () => {
    client.setQueryData(keys.detail('a'), { id: 'a', title: 'A' });
    client.setQueryData(pageKey, { data: [{ id: 'a', title: 'A' }], meta });

    markDetailStale(client, keys, 'a');

    const detail = client.getQueryCache().find({ queryKey: keys.detail('a') })!;
    expect(detail.state.isInvalidated).toBe(true);
    expect(detail.state.fetchStatus).toBe('idle');
    const page = client.getQueryCache().find({ queryKey: pageKey })!;
    expect(page.state.isInvalidated).toBe(false);
  });
});

describe('role cache', () => {
  const roleA = { id: 'r1', roleName: 'Editors' };

  test('a user keeps a role the picker cannot see when it did not change', () => {
    const user = {
      id: 'u',
      name: 'n',
      email: 'e',
      isActive: true,
      roleId: 'r9',
      role: { id: 'r9', roleName: 'Hidden' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(resolveUserRole(client, 'r9', user)).toEqual(user.role);
    expect(resolveUserRole(client, 'r2', user)).toBeUndefined();
  });

  test('saving a permission lists, renames and unlists its role', () => {
    client.setQueryData(ROLE_OPTIONS_KEY, [roleA]);

    cacheRoleOption(client, { id: 'r2', roleName: 'New', isActive: true });
    cacheRoleOption(client, { id: 'r1', roleName: 'Eds', isActive: true });
    expect(client.getQueryData<unknown>(ROLE_OPTIONS_KEY)).toEqual([
      { id: 'r1', roleName: 'Eds' },
      { id: 'r2', roleName: 'New' },
    ]);

    cacheRoleOption(client, { id: 'r1', roleName: 'Eds', isActive: false });
    expect(client.getQueryData<unknown>(ROLE_OPTIONS_KEY)).toEqual([
      { id: 'r2', roleName: 'New' },
    ]);
  });

  test('a user joining or leaving a role moves its count; a custom role has none', () => {
    const rolesPage = [...permissionEntity.keys.list, 1, 10, [], [], 'and', ''];
    client.setQueryData(rolesPage, {
      data: [
        { id: 'r1', roleName: 'A', usersCount: 2 },
        { id: 'r2', roleName: 'B', usersCount: 0 },
      ],
      meta,
    });
    client.setQueryData(permissionEntity.keys.detail('r1'), {
      id: 'r1',
      roleName: 'A',
    });

    cacheRoleUsersCount(client, 'r1', -1);
    cacheRoleUsersCount(client, 'r2', 1);
    cacheRoleUsersCount(client, 'custom', 1);

    expect(
      client
        .getQueryData<{ data: { usersCount: number }[] }>(rolesPage)!
        .data.map((r) => r.usersCount)
    ).toEqual([1, 1]);
    expect(
      client.getQueryData<object>(permissionEntity.keys.detail('r1'))
    ).toEqual({ id: 'r1', roleName: 'A' });
  });

  test("a standard role's matrix comes from its cached detail only", () => {
    const matrix = [{ pageName: 'users', permissions: ['view'] }];
    client.setQueryData(permissionEntity.keys.detail('r1'), {
      id: 'r1',
      roleName: 'A',
      permissions: matrix,
    });

    expect(cachedRoleMatrix(client, 'r1')).toEqual(matrix as never);
    expect(cachedRoleMatrix(client, 'r2')).toBeUndefined();
    expect(cachedRoleMatrix(client, 'custom')).toBeUndefined();
  });

  test('a saved role renames its users and regrants their details only', () => {
    const matrix = [{ pageName: 'users', permissions: ['edit'] }] as never;
    const user = { id: 'u', roleId: 'r1', role: { id: 'r1', roleName: 'A' } };
    client.setQueryData(userEntity.keys.detail('u'), {
      ...user,
      permissions: [],
    });
    client.setQueryData(userEntity.keys.list, [user]);

    cacheRoleChanged(client, 'r1', { roleName: 'A2', permissions: matrix });

    const renamed = { ...user, role: { id: 'r1', roleName: 'A2' } };
    expect(client.getQueryData<unknown>(userEntity.keys.list)).toEqual([
      renamed,
    ]);
    expect(client.getQueryData<unknown>(userEntity.keys.detail('u'))).toEqual({
      ...renamed,
      permissions: matrix,
    });
  });
});

describe('a cache write is not a fetch', () => {
  const OLD = 1_000;
  const state = (key: readonly unknown[]) => client.getQueryState(key);
  const seed = (key: readonly unknown[], data: unknown) =>
    client.setQueryData(key, data, { updatedAt: OLD });

  test('a list the write does not change is not written: its age and stale mark stay', () => {
    const other = [...keys.list, 'other'];
    seed(keys.list, [{ id: 'a', title: 'A' }]);
    seed(other, [{ id: 'z', title: 'Z' }]);
    void client.invalidateQueries({
      queryKey: other,
      exact: true,
      refetchType: 'none',
    });

    cacheUpdated<Row>(client, keys, 'a', { title: 'A2' });
    cacheRemoved<Row>(client, keys, 'nobody');
    cacheUpdatedEach<Row>(client, keys, (row) => row);

    expect(state(other)?.dataUpdatedAt).toBe(OLD);
    expect(state(other)?.isInvalidated).toBe(true);
  });

  test('a detail the write does not change keeps its age too', () => {
    seed(keys.detail('a'), { id: 'a', title: 'A' });

    cacheUpdated<Row>(client, keys, 'a', { title: 'A' });
    cacheUpdatedEach<Row>(client, keys, (row) => row);

    expect(state(keys.detail('a'))?.dataUpdatedAt).toBe(OLD);
  });

  test('a changed entry keeps its age and its stale mark', () => {
    seed(keys.list, [{ id: 'a', title: 'A' }]);
    seed(pageKey, { data: [{ id: 'a', title: 'A' }], meta });
    seed(keys.detail('a'), { id: 'a', title: 'A' });
    for (const queryKey of [keys.list, pageKey, keys.detail('a')])
      void client.invalidateQueries({
        queryKey,
        exact: true,
        refetchType: 'none',
      });

    cacheUpdated<Row>(client, keys, 'a', { title: 'A2' });

    expect(client.getQueryData<Row[]>(keys.list)![0]!.title).toBe('A2');
    expect(client.getQueryData<Row>(keys.detail('a'))!.title).toBe('A2');
    for (const queryKey of [keys.list, pageKey, keys.detail('a')]) {
      expect(state(queryKey)?.dataUpdatedAt).toBe(OLD);
      expect(state(queryKey)?.isInvalidated).toBe(true);
    }
  });

  test('a removal and a creation keep the age of the lists they change', () => {
    seed(keys.list, [{ id: 'a', title: 'A' }]);
    seed(pageKey, { data: [{ id: 'a', title: 'A' }], meta });

    cacheCreated<Row>(client, keys, { id: 'b', title: 'B' });
    cacheRemoved<Row>(client, keys, 'a');

    expect(state(keys.list)?.dataUpdatedAt).toBe(OLD);
    expect(state(pageKey)?.dataUpdatedAt).toBe(OLD);
  });
});
