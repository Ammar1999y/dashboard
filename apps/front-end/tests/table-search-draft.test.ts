import { beforeEach, describe, expect, test } from 'bun:test';

import { DEFAULT_PER_PAGE } from '@app/shared/data-table/parsers';

import { createSearchDraft } from '@/components/ui/data-table/filters/search-draft';
import { useDataTableStore } from '@/components/ui/data-table/store/url-store';

const DELAY = 15;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => wait(DELAY * 3);

const NAME_FILTER = {
  id: 'name',
  value: 'Al',
  variant: 'text',
  operator: 'iLike',
  filterId: 'f1',
} as const;

const state = () => useDataTableStore.getState();

beforeEach(() => {
  useDataTableStore.setState({
    page: 1,
    perPage: DEFAULT_PER_PAGE,
    sort: [],
    filters: [],
    joinOperator: 'and',
    search: '',
    tableKey: '/dash/users',
  });
});

describe('search draft', () => {
  test('applies the term the user stopped on', async () => {
    const draft = createSearchDraft(DELAY);
    for (const value of ['a', 'ab', 'abc']) draft.change(value);
    expect(state().search).toBe('');
    await settle();
    expect(state().search).toBe('abc');
  });

  test('a term typed before filters were applied does not clear them', async () => {
    const draft = createSearchDraft(DELAY);
    draft.change('abc');
    state().actions.applyFilters([NAME_FILTER], 'and');
    await settle();
    expect(state().filters).toEqual([NAME_FILTER]);
    expect(state().search).toBe('');
  });

  test('a term typed on one table is not applied to the next', async () => {
    const draft = createSearchDraft(DELAY);
    draft.change('abc');
    state().actions.initTable('/dash/roles');
    await settle();
    expect(state().search).toBe('');
  });

  test('a term typed after the filters were applied replaces them', async () => {
    state().actions.applyFilters([NAME_FILTER], 'and');
    const draft = createSearchDraft(DELAY);
    draft.change('abc');
    await settle();
    expect(state().search).toBe('abc');
    expect(state().filters).toEqual([]);
  });

  test('a change to the page or order does not drop the term', async () => {
    const draft = createSearchDraft(DELAY);
    draft.change('abc');
    state().actions.setPage(3);
    state().actions.setSorting([{ id: 'name', desc: true }]);
    await settle();
    expect(state().search).toBe('abc');
  });

  test('emptying the box applies at once', () => {
    state().actions.setSearch('abc');
    const draft = createSearchDraft(DELAY);
    draft.change('ab');
    draft.change('');
    expect(state().search).toBe('');
  });

  test('typing back to the applied term applies nothing', async () => {
    state().actions.setSearch('abc');
    state().actions.setPage(4);
    const draft = createSearchDraft(DELAY);
    draft.change('abcd');
    draft.change('abc');
    await settle();
    expect(state()).toMatchObject({ search: 'abc', page: 4 });
  });

  test('emptying the box under applied filters keeps them', async () => {
    state().actions.applyFilters([NAME_FILTER], 'and');
    state().actions.setPage(2);
    const draft = createSearchDraft(DELAY);
    draft.change('a');
    draft.change('');
    await settle();
    expect(state()).toMatchObject({ filters: [NAME_FILTER], page: 2 });
  });

  test('Enter in the empty box under applied filters keeps them', () => {
    state().actions.applyFilters([NAME_FILTER], 'and');
    state().actions.setPage(2);
    createSearchDraft(DELAY).submit('');
    expect(state()).toMatchObject({ filters: [NAME_FILTER], page: 2 });
  });

  test('Enter applies at once and drops the pending term', async () => {
    const draft = createSearchDraft(DELAY);
    draft.change('ab');
    draft.submit('abc');
    expect(state().search).toBe('abc');
    state().actions.setSearch('other');
    await settle();
    expect(state().search).toBe('other');
  });

  test('nothing applies during an IME composition, Enter included', async () => {
    const draft = createSearchDraft(DELAY);
    draft.compositionStart();
    draft.change('م');
    draft.change('مح');
    draft.submit('مح');
    await settle();
    expect(state().search).toBe('');
    draft.compositionEnd('محمد');
    await settle();
    expect(state().search).toBe('محمد');
  });

  test('a cancelled draft never applies', async () => {
    const draft = createSearchDraft(DELAY);
    draft.change('abc');
    draft.cancel();
    await settle();
    expect(state().search).toBe('');
  });
});
