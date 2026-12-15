import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { TableQuery } from '@/lib/data-table/query';

import { listMedia } from '@app/shared/api/media';
import { listUsers } from '@app/shared/api/users';
import {
  DATA_TABLE_PARAMS,
  DEFAULT_PER_PAGE,
} from '@app/shared/data-table/parsers';
import { endpointPageQuery } from '@/lib/api/query';
import { readTableQuery, writeTableQuery } from '@/lib/data-table/url';

import { useDataTableStore } from '@/components/ui/data-table/store/url-store';

const NAME_FILTER = {
  id: 'name',
  value: 'Al',
  variant: 'text',
  operator: 'iLike',
  filterId: 'f1',
} as const;
const ROLE_FILTER = {
  id: 'role',
  value: ['admin', 'editor'],
  variant: 'multiSelect' as const,
  operator: 'inArray' as const,
  filterId: 'f2',
};
const DEFAULT_SORT = [{ id: 'createdAt', desc: true }];

const DEFAULTS: TableQuery = {
  page: 1,
  perPage: DEFAULT_PER_PAGE,
  sort: [],
  filters: [],
  joinOperator: 'and',
  search: '',
};

const QUERIES: TableQuery[] = [
  DEFAULTS,
  { ...DEFAULTS, page: 3 },
  { ...DEFAULTS, perPage: 50, sort: [{ id: 'name', desc: false }] },
  {
    ...DEFAULTS,
    page: 2,
    sort: [
      { id: 'name', desc: false },
      { id: 'createdAt', desc: true },
    ],
    filters: [NAME_FILTER, ROLE_FILTER],
    joinOperator: 'or',
  },
  { ...DEFAULTS, search: 'محمد علي' },
  { ...DEFAULTS, search: 'a&b=c?#' },
];

const written = (
  query: TableQuery,
  base = '',
  defaultSort?: typeof DEFAULT_SORT
) => {
  const params = new URLSearchParams(base);
  writeTableQuery(params, query, defaultSort);
  return params;
};

describe('table query in the address', () => {
  test('a query at its defaults writes no key', () => {
    expect(written(DEFAULTS).toString()).toBe('');
  });

  test('every key, in order, after the keys it does not own', () => {
    const params = written(
      {
        page: 2,
        perPage: 20,
        sort: [{ id: 'name', desc: false }],
        filters: [NAME_FILTER],
        joinOperator: 'or',
        search: '',
      },
      'module=theme-customizer&page=9&folder=x'
    );
    expect([...params.keys()]).toEqual([
      'module',
      'folder',
      'page',
      'perPage',
      'sort',
      'filters',
      'joinOperator',
    ]);
    expect(params.get('sort')).toBe('[{"id":"name","desc":false}]');
    expect(params.get('filters')).toBe(JSON.stringify([NAME_FILTER]));
  });

  test('a stale table key is removed when its value returns to the default', () => {
    expect(written(DEFAULTS, 'page=4&search=x&module=m').toString()).toBe(
      'module=m'
    );
  });

  test.each(QUERIES)('reads back what it wrote: %j', (query) => {
    expect(readTableQuery(written(query))).toEqual(query);
  });

  test('the default sort is left out of the address and read back from it', () => {
    const query = { ...DEFAULTS, sort: DEFAULT_SORT };
    const params = written(query, '', DEFAULT_SORT);
    expect(params.has(DATA_TABLE_PARAMS.sort)).toBe(false);
    expect(readTableQuery(params, DEFAULT_SORT)).toEqual(query);
    // Another order is kept.
    const other = { ...DEFAULTS, sort: [{ id: 'createdAt', desc: false }] };
    expect(
      readTableQuery(written(other, '', DEFAULT_SORT), DEFAULT_SORT)
    ).toEqual(other);
  });

  test('writes back a canonical address unchanged', () => {
    for (const query of QUERIES) {
      const canonical = written(query).toString();
      expect(
        written(readTableQuery(new URLSearchParams(canonical))).toString()
      ).toBe(canonical);
    }
  });

  test('reads what it cannot parse as the default, and filters over search', () => {
    expect(
      readTableQuery(
        new URLSearchParams(
          'page=abc&perPage=999999&sort=nope&filters=[1]&joinOperator=xor'
        )
      )
    ).toEqual(DEFAULTS);
    expect(
      readTableQuery(
        new URLSearchParams({
          filters: JSON.stringify([NAME_FILTER]),
          search: 'dropped',
        })
      ).search
    ).toBe('');
  });
});

describe('the request a server table sends', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const META = { page: 1, perPage: 10, total: 0, pageCount: 1 };

  /** Where `run` sent its request, answered with `data`. */
  async function requested(data: unknown, run: () => Promise<unknown>) {
    let url = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      url = input instanceof Request ? input.url : String(input);
      return Response.json({ message: '', data, meta: META });
    }) as unknown as typeof fetch;
    await run();
    return new URL(url);
  }

  const signal = new AbortController().signal;
  const requestedUrl = (state: TableQuery) =>
    requested([], () =>
      endpointPageQuery(listUsers, undefined, {
        queryKey: ['t'],
        state,
        toPage: (data) => data,
      }).queryFn({ signal })
    );

  test('names its sort, and sends only a search the server acts on', async () => {
    const url = await requestedUrl({
      ...DEFAULTS,
      page: 2,
      sort: DEFAULT_SORT,
      search: 'a',
    });
    expect(url.pathname).toBe('/api/dash/users');
    expect(url.search).toBe(
      `?page=2&sort=${encodeURIComponent(JSON.stringify(DEFAULT_SORT))}`
    );
    const searched = await requestedUrl({ ...DEFAULTS, search: '  محمد  ' });
    expect(searched.searchParams.get('search')).toBe('محمد');
  });

  test('follows the entry’s own query', async () => {
    const folder = '01910000-0000-7000-8000-000000000001';
    const listing = {
      visibilities: ['private'],
      canPublish: false,
      files: [],
      breadcrumbs: [],
      folders: [],
    };
    const url = await requested(listing, () =>
      endpointPageQuery(
        listMedia,
        { query: { scope: 'folder', folder } },
        {
          queryKey: ['t'],
          state: { ...DEFAULTS, page: 3 },
          toPage: (data) => data,
        }
      ).queryFn({ signal })
    );
    expect(url.search).toBe(`?scope=folder&folder=${folder}&page=3`);
  });
});

describe('table store', () => {
  beforeEach(() => {
    useDataTableStore.setState({ ...DEFAULTS, tableKey: null });
  });
  const state = () => useDataTableStore.getState();
  const actions = () => state().actions;

  test('applying the search again keeps the empty filters list', () => {
    const filters = state().filters;
    actions().setPage(4);
    actions().setSearch('');
    expect(state().filters).toBe(filters);
    expect(state().page).toBe(1);
  });

  test('clearing filters that are already empty keeps their list and the search', () => {
    actions().setSearch('abc');
    const filters = state().filters;
    actions().setFilters([]);
    expect(state().filters).toBe(filters);
    expect(state().search).toBe('abc');
  });

  test('applying the order already shown keeps it, and still returns to page one', () => {
    actions().setSorting([{ id: 'name', desc: true }]);
    const sort = state().sort;
    actions().setPage(5);
    actions().setSorting([{ id: 'name', desc: true }]);
    expect(state().sort).toBe(sort);
    expect(state().page).toBe(1);
    actions().setSorting([{ id: 'name', desc: false }]);
    expect(state().sort).not.toBe(sort);
  });

  test('applying filters is one change, and replaces the search', () => {
    actions().setSearch('abc');
    actions().setPage(3);
    let changes = 0;
    const unsubscribe = useDataTableStore.subscribe(() => {
      changes += 1;
    });
    actions().applyFilters([NAME_FILTER], 'or');
    unsubscribe();
    expect(changes).toBe(1);
    expect(state()).toMatchObject({
      filters: [NAME_FILTER],
      joinOperator: 'or',
      search: '',
      page: 1,
    });
  });

  test('applying no filters keeps the search', () => {
    actions().setSearch('abc');
    actions().applyFilters([], 'or');
    expect(state()).toMatchObject({
      filters: [],
      joinOperator: 'or',
      search: 'abc',
      page: 1,
    });
  });
});
