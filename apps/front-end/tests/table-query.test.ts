import { describe, expect, test } from 'bun:test';
import type { TableQuery } from '@/lib/data-table/query';
import type { FilterColumnSpecs } from '@app/shared/data-table/column-specs';
import type { FilterItemSchema } from '@app/shared/data-table/parsers';

import { searchBudgetRefusal } from '@app/shared/data-table/filter-rules';
import {
  MEDIA_FILTER_COLUMNS,
  USERS_FILTER_COLUMNS,
} from '@app/shared/data-table/filterable-columns';
import {
  effectiveSearchTerm,
  MAX_SEARCH_FILTERS,
  MAX_SEARCH_LENGTH,
  MIN_SEARCH_LENGTH,
} from '@app/shared/data-table/parsers';
import { CustomError } from '@app/shared/error-class';
import {
  MSG_INVALID_FILTER,
  MSG_OR_SEARCH_UNINDEXED,
  MSG_SEARCH_FILTERS_TOO_LONG,
  MSG_SHORT_SEARCH,
  MSG_TOO_MANY_SEARCH_FILTERS,
} from '@app/shared/messages/data-table';
import { queryRows } from '@/lib/data-table/query';

// `mocks/lib/http` reads `lib/env` at load, which needs an API origin or mock mode.
const mockingBefore = process.env.NEXT_PUBLIC_API_MOCKING;
process.env.NEXT_PUBLIC_API_MOCKING = 'enabled';
const { queryTable } = await import('@/mocks/lib/data-table');
if (mockingBefore === undefined) delete process.env.NEXT_PUBLIC_API_MOCKING;
else process.env.NEXT_PUBLIC_API_MOCKING = mockingBefore;

interface Row {
  id: string;
  name: string | null;
  email: string | null;
  score: number | null;
  isActive: boolean | null;
  createdAt: string | null;
}

// Noon UTC keeps each row on its calendar day in any business timezone.
const ROWS: Row[] = [
  {
    id: 'a',
    name: 'Alpha',
    email: 'a@x.io',
    score: 5,
    isActive: true,
    createdAt: '2026-01-10T12:00:00.000Z',
  },
  {
    id: 'b',
    name: 'beta',
    email: null,
    score: null,
    isActive: false,
    createdAt: '2026-01-20T12:00:00.000Z',
  },
  {
    id: 'c',
    name: 'Gamma',
    email: '',
    score: 1,
    isActive: true,
    createdAt: '2026-01-25T12:00:00.000Z',
  },
  {
    id: 'd',
    name: null,
    email: 'd@x.io',
    score: 0,
    isActive: null,
    createdAt: null,
  },
];

const BASE: TableQuery = {
  page: 1,
  perPage: 10,
  sort: [{ id: 'id', desc: false }],
  filters: [],
  joinOperator: 'and',
  search: '',
};

const filter = (
  id: string,
  variant: FilterItemSchema['variant'],
  operator: FilterItemSchema['operator'],
  value: string | string[]
): FilterItemSchema => ({ id, variant, operator, value, filterId: id });

const ids = (query: Partial<TableQuery>) =>
  queryRows(
    ROWS,
    { ...BASE, ...query },
    { searchableColumns: ['name', 'email'] }
  )
    .data.map((row) => row.id)
    .join(',');

const where = (...filters: FilterItemSchema[]) => ids({ filters });

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof CustomError ? [error.status, error.message] : error;
  }
  return 'accepted';
};

describe('isBetween follows the server: ordered bounds, an empty slot is an open side', () => {
  test('a one-sided date range bounds only its own side', () => {
    expect(
      where(filter('createdAt', 'date', 'isBetween', ['2026-01-15', '']))
    ).toBe('b,c');
    expect(
      where(filter('createdAt', 'date', 'isBetween', ['', '2026-01-15']))
    ).toBe('a');
  });

  test('a reversed date range is the range the user meant, whole days included', () => {
    expect(
      where(
        filter('createdAt', 'date', 'isBetween', ['2026-01-25', '2026-01-20'])
      )
    ).toBe('b,c');
  });

  test('a one-sided or reversed number range, with NULL outside every range', () => {
    expect(where(filter('score', 'range', 'isBetween', ['2', '']))).toBe('a');
    expect(where(filter('score', 'range', 'isBetween', ['', '2']))).toBe('c,d');
    expect(where(filter('score', 'range', 'isBetween', ['5', '1']))).toBe(
      'a,c'
    );
  });

  test('an all-empty range is no condition, not an empty result', () => {
    expect(where(filter('createdAt', 'date', 'isBetween', ['', '']))).toBe(
      'a,b,c,d'
    );
    expect(where(filter('score', 'range', 'isBetween', ['', '']))).toBe(
      'a,b,c,d'
    );
  });

  test('an uncoercible bound is the server 422, not an open side', () => {
    expect(
      refusal(() => where(filter('score', 'range', 'isBetween', ['abc', ''])))
    ).toEqual([422, MSG_INVALID_FILTER]);
    expect(
      refusal(() =>
        where(filter('createdAt', 'date', 'isBetween', ['2026-02-30', '']))
      )
    ).toEqual([422, MSG_INVALID_FILTER]);
  });
});

describe('an empty cell is SQL NULL', () => {
  test('comparisons are false on NULL', () => {
    expect(where(filter('score', 'number', 'lte', '2'))).toBe('c,d');
    expect(where(filter('score', 'number', 'gte', '0'))).toBe('a,c,d');
    expect(where(filter('score', 'number', 'eq', '0'))).toBe('d');
    expect(where(filter('createdAt', 'date', 'lt', '2026-01-21'))).toBe('a,b');
    expect(where(filter('createdAt', 'date', 'gte', '2026-01-01'))).toBe(
      'a,b,c'
    );
    expect(where(filter('email', 'text', 'iLike', 'x.io'))).toBe('a,d');
  });

  test('the negated forms include NULL, as the server adds `or is null`', () => {
    expect(where(filter('score', 'number', 'ne', '5'))).toBe('b,c,d');
    expect(where(filter('createdAt', 'date', 'ne', '2026-01-10'))).toBe(
      'b,c,d'
    );
    expect(where(filter('email', 'text', 'notILike', 'x.io'))).toBe('b,c');
    expect(where(filter('name', 'multiSelect', 'notInArray', ['Alpha']))).toBe(
      'b,c,d'
    );
  });

  test('emptiness is NULL or blank for text, NULL alone otherwise', () => {
    expect(where(filter('email', 'text', 'isEmpty', ''))).toBe('b,c');
    expect(where(filter('email', 'text', 'isNotEmpty', ''))).toBe('a,d');
    expect(where(filter('score', 'number', 'isEmpty', ''))).toBe('b');
  });
});

describe('text equality is exact; only the substring operators fold case', () => {
  test('eq, ne and inArray compare exactly', () => {
    expect(where(filter('name', 'text', 'eq', 'alpha'))).toBe('');
    expect(where(filter('name', 'text', 'eq', 'Alpha'))).toBe('a');
    expect(where(filter('name', 'text', 'ne', 'alpha'))).toBe('a,b,c,d');
    expect(
      where(filter('name', 'multiSelect', 'inArray', ['alpha', 'beta']))
    ).toBe('b');
  });

  test('iLike, startsWith and endsWith are case-insensitive', () => {
    expect(where(filter('name', 'text', 'iLike', 'ALP'))).toBe('a');
    expect(where(filter('name', 'text', 'startsWith', 'GAM'))).toBe('c');
    expect(where(filter('name', 'text', 'endsWith', 'TA'))).toBe('b');
  });
});

describe('sort orders as PostgreSQL does, with the id tie-breaker', () => {
  const order = (id: string, desc: boolean) => ids({ sort: [{ id, desc }] });

  test('NULLS LAST ascending, NULLS FIRST descending', () => {
    expect(order('score', false)).toBe('d,c,a,b');
    expect(order('score', true)).toBe('b,a,c,d');
    expect(order('createdAt', true)).toBe('d,c,b,a');
  });

  test('rows sharing a value fall back to id descending', () => {
    expect(order('isActive', false)).toBe('b,c,a,d');
  });
});

describe('quick search is the term the server applies', () => {
  test('control characters are stripped and the result trimmed', () => {
    expect(effectiveSearchTerm('\u0007 alp\u0000 ')).toBe('alp');
    expect(ids({ search: '\u0007alp\u0007' })).toBe('a');
  });

  test('a term below the floor, above the cap or without trigrams is ignored', () => {
    expect(effectiveSearchTerm('al')).toBe('');
    expect(effectiveSearchTerm('a'.repeat(201))).toBe('');
    expect(effectiveSearchTerm('!!!')).toBe('');
    expect(ids({ search: 'al' })).toBe('a,b,c,d');
  });

  test('the floor counts the folded term, and the term stays as typed', () => {
    expect(effectiveSearchTerm('ـــ')).toBe('');
    expect(effectiveSearchTerm(' أحمد ')).toBe('أحمد');
  });
});

describe('search and the text filters compare folded text, as the server does', () => {
  const PEOPLE = [
    { id: 'p1', name: 'أحمد علي' },
    { id: 'p2', name: 'مدرسة النور' },
    { id: 'p3', name: 'مُحَمَّد' },
  ];
  const found = (query: Partial<TableQuery>) =>
    queryRows(
      PEOPLE,
      { ...BASE, ...query },
      { searchableColumns: ['name'], filterableColumns: USERS_FILTER_COLUMNS }
    ).data;

  test('quick search', () => {
    expect(found({ search: 'احمد' })).toEqual([PEOPLE[0]]);
    expect(found({ search: 'مدرسه' })).toEqual([PEOPLE[1]]);
    expect(found({ search: 'محمد' })).toEqual([PEOPLE[2]]);
  });

  test.each([
    ['startsWith', 'احمد', ['p1']],
    ['endsWith', 'مدرسه النور', ['p2']],
    ['iLike', 'مُحمّد', ['p3']],
    ['notILike', 'محمد', ['p1', 'p2']],
  ] as const)('%s %s', (operator, value, expected) => {
    expect(
      found({ filters: [filter('name', 'text', operator, value)] }).map(
        (row) => row.id
      )
    ).toEqual([...expected]);
  });
});

describe('the search filters of one request are bounded as the server bounds them', () => {
  const FILES = [{ id: 'f1', displayName: 'report', sizeBytes: 10 }];
  const run = (
    filterableColumns: FilterColumnSpecs,
    joinOperator: TableQuery['joinOperator'],
    ...filters: FilterItemSchema[]
  ) =>
    refusal(() =>
      queryRows(
        FILES,
        { ...BASE, filters, joinOperator },
        { searchableColumns: [], filterableColumns }
      )
    );
  const name = (operator: FilterItemSchema['operator'], value: string) =>
    filter('name', 'text', operator, value);

  test(`more than ${MAX_SEARCH_FILTERS} search filters is the server 422`, () => {
    const three = [
      name('iLike', 'abc'),
      name('notILike', 'xyz'),
      name('startsWith', 'abd'),
    ];
    expect(run(USERS_FILTER_COLUMNS, 'and', ...three)).toBe('accepted');
    expect(
      run(USERS_FILTER_COLUMNS, 'and', ...three, name('endsWith', 'abe'))
    ).toEqual([422, MSG_TOO_MANY_SEARCH_FILTERS(MAX_SEARCH_FILTERS)]);
  });

  test(`folded terms over ${MAX_SEARCH_LENGTH} characters together is the server 422`, () => {
    const half = 'a'.repeat(MAX_SEARCH_LENGTH / 2);
    expect(
      run(USERS_FILTER_COLUMNS, 'and', name('iLike', half), name('iLike', half))
    ).toBe('accepted');
    expect(
      run(
        USERS_FILTER_COLUMNS,
        'and',
        name('iLike', half),
        name('iLike', `${half}b`)
      )
    ).toEqual([422, MSG_SEARCH_FILTERS_TOO_LONG(MAX_SEARCH_LENGTH)]);
  });

  test('the filter list counts only search filters that hold a term', () => {
    const three = ['abc', 'abd', 'abe'].map((term) => name('iLike', term));
    expect(searchBudgetRefusal(three)).toBeUndefined();
    expect(
      searchBudgetRefusal([
        ...three,
        name('iLike', ''),
        name('iLike', '   '),
        filter('isActive', 'boolean', 'eq', 'true'),
      ])
    ).toBeUndefined();
    expect(searchBudgetRefusal([...three, name('notILike', 'xyz')])).toBe(
      MSG_TOO_MANY_SEARCH_FILTERS(MAX_SEARCH_FILTERS)
    );
  });

  test('`or` refuses an indexed search beside a filter no index serves', () => {
    const displayName = filter('displayName', 'text', 'iLike', 'rep');
    const size = filter('sizeBytes', 'number', 'gt', '1');
    expect(run(MEDIA_FILTER_COLUMNS, 'or', displayName, size)).toEqual([
      422,
      MSG_OR_SEARCH_UNINDEXED,
    ]);
    expect(run(MEDIA_FILTER_COLUMNS, 'and', displayName, size)).toBe(
      'accepted'
    );
    expect(
      run(
        MEDIA_FILTER_COLUMNS,
        'or',
        displayName,
        filter('displayName', 'text', 'endsWith', 'ort')
      )
    ).toBe('accepted');
  });

  test('`or` over a column that allows the scan is not refused', () => {
    expect(
      run(
        USERS_FILTER_COLUMNS,
        'or',
        name('iLike', 'abc'),
        filter('isActive', 'boolean', 'eq', 'true')
      )
    ).toBe('accepted');
  });
});

describe('the mock list answers as `parseDataTableParams` does', () => {
  const OPTIONS = {
    filterableColumns: USERS_FILTER_COLUMNS,
    searchableColumns: ['name', 'email'],
    defaultSort: { id: 'createdAt', desc: true },
  };
  const filtersParam = (...filters: FilterItemSchema[]) =>
    `filters=${encodeURIComponent(JSON.stringify(filters))}`;

  const answer = async (query: string) => {
    try {
      const { data } = queryTable(
        ROWS,
        new URL(`https://api.mock.invalid/api/dash/users?${query}`),
        OPTIONS
      );
      return data.map((row) => row.id).join(',');
    } catch (thrown) {
      if (!(thrown instanceof CustomError)) throw thrown;
      return [thrown.status, thrown.message];
    }
  };
  const refused = (message: string) => [422, message];

  test.each([
    ['an unknown key', 'serach=abc'],
    ['an unreadable page', 'page=abc'],
    ['a repeated key', 'page=1&page=2'],
    [
      'an unknown filter column',
      filtersParam(filter('score', 'number', 'eq', '1')),
    ],
    [
      'an operator the column type refuses',
      filtersParam(filter('createdAt', 'text', 'iLike', 'abc')),
    ],
  ])('%s is the server 422', async (_, query) => {
    expect(await answer(query)).toEqual(refused(MSG_INVALID_FILTER));
  });

  test('a two-character substring filter is the trigram-floor 422', async () => {
    expect(
      await answer(filtersParam(filter('name', 'text', 'iLike', 'al')))
    ).toEqual(refused(MSG_SHORT_SEARCH(MIN_SEARCH_LENGTH)));
  });

  test('a valid query is one page in the default order', async () => {
    expect(await answer('')).toBe('d,c,b,a');
    expect(
      await answer(
        filtersParam(
          filter('createdAt', 'date', 'isBetween', ['2026-01-15', ''])
        )
      )
    ).toBe('c,b');
    expect(
      await answer(
        filtersParam(filter('isActive', 'multiSelect', 'inArray', ['true']))
      )
    ).toBe('c,a');
  });
});
