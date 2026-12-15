import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DataTableFeatures } from '@/components/ui/data-table';
import type { ColumnDef } from '@tanstack/react-table';
import type { ComponentProps } from 'react';

import { createElement } from 'react';

import { renderToStaticMarkup } from 'react-dom/server';
import { MSG_FETCH_ERROR } from '@app/shared/messages/common';
import { MSG_LOADING, MSG_NO_RESULTS } from '@/constants/messages';

import { DataTableView, textColumn } from '@/components/ui/data-table';
import { useDataTableStore } from '@/components/ui/data-table/store/url-store';

interface Person {
  id: string;
  name: string;
  email: string;
}

const COLUMNS: ColumnDef<DataTableFeatures, Person>[] = [
  textColumn<Person>('name', 'الاسم'),
  textColumn<Person>('email', 'البريد', { dir: 'ltr' }),
];
const PEOPLE: Person[] = [
  { id: 'a', name: 'سارة', email: 'sara@example.com' },
  { id: 'b', name: 'علي', email: 'ali@example.com' },
];

type ViewProps = ComponentProps<typeof DataTableView<Person>>;

const render = (props: Partial<ViewProps> = {}) =>
  renderToStaticMarkup(
    createElement(DataTableView<Person>, {
      columns: COLUMNS,
      data: PEOPLE,
      pageCount: 3,
      isLoading: false,
      error: null,
      refetch: () => {},
      storageKey: 'a11y-test-table',
      defaultSort: [],
      ...props,
    })
  );

type Attributes = Partial<Record<string, string>>;

// React escapes `>` inside attribute values, so an opening tag ends at the
// first `>`.
const elementsWithRole = (html: string, role: string): Attributes[] =>
  [...html.matchAll(/<[a-z]+\s([^>]*)>/g)]
    .map(([, attributes = '']) =>
      Object.fromEntries(
        [...attributes.matchAll(/([\w:-]+)="([^"]*)"/g)].map(
          ([, name = '', value = '']) => [name, value]
        )
      )
    )
    .filter((attributes) => attributes.role === role);

const statusOf = (html: string) =>
  /<p role="status" class="sr-only">([^<]*)<\/p>/.exec(html)?.[1];

// The server renderer reads a store's initial state (its server snapshot),
// not the current one, so the sort is set there for one render.
const renderSorted = (sort: { id: string; desc: boolean }[]) => {
  const initial = useDataTableStore.getInitialState();
  const before = initial.sort;
  initial.sort = sort;
  try {
    return render();
  } finally {
    initial.sort = before;
  }
};

beforeEach(() => {
  Object.assign(globalThis, {
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('data table semantics', () => {
  test('a named table of row groups, rows, column headers and cells', () => {
    const html = render({ label: 'الأشخاص', rowCount: 25, rowOffset: 10 });

    const [table, ...otherTables] = elementsWithRole(html, 'table');
    expect(otherTables).toHaveLength(0);
    expect(table?.['aria-label']).toBe('الأشخاص');
    expect(table?.['aria-busy']).toBe('false');
    expect(elementsWithRole(html, 'rowgroup')).toHaveLength(2);
    expect(elementsWithRole(html, 'row')).toHaveLength(3);
    expect(
      elementsWithRole(html, 'columnheader').map((h) => h['aria-label'])
    ).toEqual(['الاسم', 'البريد']);
    expect(elementsWithRole(html, 'cell')).toHaveLength(4);
  });

  test('counts and positions cover every page, the header row included', () => {
    const html = render({ rowCount: 25, rowOffset: 10 });

    expect(elementsWithRole(html, 'table')[0]?.['aria-rowcount']).toBe('26');
    expect(
      elementsWithRole(html, 'row').map((row) => row['aria-rowindex'])
    ).toEqual(['1', '12', '13']);
  });

  test('without the page’s place the body rows carry no position', () => {
    const html = render();

    expect(elementsWithRole(html, 'table')[0]?.['aria-rowcount']).toBe(
      undefined
    );
    expect(
      elementsWithRole(html, 'row').map((row) => row['aria-rowindex'])
    ).toEqual(['1', undefined, undefined]);
  });

  test('only the first sort’s header carries aria-sort', () => {
    const html = renderSorted([
      { id: 'email', desc: true },
      { id: 'name', desc: false },
    ]);

    const headers = elementsWithRole(html, 'columnheader');
    expect(headers.map((h) => h['aria-sort'])).toEqual([
      undefined,
      'descending',
    ]);
    // The second sort still shows on its button.
    expect(html).toContain('data-sort="asc"');
    expect(html).toContain('data-sort="desc"');
  });

  test('an unsorted table has no aria-sort', () => {
    const html = render();

    expect(html).not.toContain('aria-sort');
  });

  test('a draggable header stays a column header, not a "sortable" button', () => {
    const html = render();

    for (const header of elementsWithRole(html, 'columnheader')) {
      expect(header['aria-roledescription']).toBe(undefined);
      expect(header['aria-pressed']).toBe(undefined);
      expect(header.tabindex).toBe('0');
      expect(header['aria-describedby']).toBeTruthy();
    }
    expect(elementsWithRole(html, 'button')).toHaveLength(0);
  });

  test('loading: busy, skeleton rows hidden, and said outside the inert frame', () => {
    const html = render({ data: undefined, isLoading: true, rowCount: 0 });

    const [table] = elementsWithRole(html, 'table');
    expect(table?.['aria-busy']).toBe('true');
    expect(table?.['aria-rowcount']).toBe(undefined);
    const bodyRows = elementsWithRole(html, 'row').slice(1);
    expect(bodyRows.length).toBeGreaterThan(0);
    for (const row of bodyRows) expect(row['aria-hidden']).toBe('true');
    expect(statusOf(html)).toBe(MSG_LOADING);
    // The frame is the first element and inert; the status follows it.
    expect(html).toMatch(/^<div [^>]*inert=""/);
    expect(html).toMatch(/<\/div><p role="status" class="sr-only">[^<]*<\/p>$/);
  });

  test('the previous page kept on screen is busy and stays readable', () => {
    const html = render({
      isPlaceholderData: true,
      rowCount: 25,
      rowOffset: 10,
    });

    expect(elementsWithRole(html, 'table')[0]?.['aria-busy']).toBe('true');
    expect(html).not.toContain('inert');
    expect(elementsWithRole(html, 'cell')).toHaveLength(4);
    expect(statusOf(html)).toBe('');
  });

  test('an empty result spans the columns and is announced', () => {
    const html = render({ data: [], rowCount: 0, rowOffset: 0 });

    expect(elementsWithRole(html, 'table')[0]?.['aria-rowcount']).toBe(
      undefined
    );
    expect(
      elementsWithRole(html, 'cell').map((c) => c['aria-colspan'])
    ).toEqual(['2']);
    expect(statusOf(html)).toBe(MSG_NO_RESULTS);
  });

  test('a failed load spans the columns and is announced', () => {
    const html = render({ data: undefined, error: new Error('network') });

    expect(
      elementsWithRole(html, 'cell').map((c) => c['aria-colspan'])
    ).toEqual(['2']);
    expect(statusOf(html)).toBe(MSG_FETCH_ERROR);
  });

  test('rows on screen announce nothing', () => {
    expect(statusOf(render())).toBe('');
  });
});
