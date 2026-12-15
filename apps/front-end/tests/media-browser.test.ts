import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ItemKey } from '@/lib/media/keys';
import type { Selection } from '@/lib/media/selection';

import { decode } from 'blurhash';
import { PROBLEM_MEDIA_TYPE, problemBody } from '@app/shared/api/wire';
import { CustomError } from '@app/shared/error-class';
import { FILE_BUSY_CODE } from '@app/shared/error-codes';
import { mediaMsg } from '@app/shared/messages/media';
import { mediaValidationMsg } from '@app/shared/messages/validation';
import {
  MSG_ALREADY_HERE,
  MSG_PASTE_FILES_NEED_FOLDER,
  MSG_PASTE_NOTHING,
  MSG_PASTE_OPEN_FOLDER,
} from '@/constants/messages';

process.env.NEXT_PUBLIC_API_URL ??= 'https://api.test.invalid';
process.env.NEXT_PUBLIC_URL ??= 'http://localhost:3000';

const { decodeBlurhash } = await import('@/lib/media/blurhash');
const { retryWhileBusy } = await import('@/lib/media/busy');
const { fileKey, folderKey, idOfKey, isFolderKey, isItemKey } =
  await import('@/lib/media/keys');
const { filterCount, listingState, recentFrom, toTableFilters } =
  await import('@/lib/media/listing');
const {
  EMPTY_SELECTION,
  cleared,
  clickSelect,
  keepHeld,
  only,
  selectEvery,
  stepSelect,
} = await import('@/lib/media/selection');
const { makeClip, moveVerdict, withoutGone } =
  await import('@/components/dash/media/clip');
const { getBrowser, isResults, useBrowser, setPath } =
  await import('@/components/dash/media/store');
const { clearSearch, setFilters, setMode, setQuery, setSearchScope } =
  await import('@/components/dash/media/navigation');
const { flattenPages, resultsSource } =
  await import('@/components/dash/media/use-listing');
const { api } = await import('@/lib/api/client');
const { getMediaStats } = await import('@app/shared/api/media');

const f = (id: string) => folderKey(id);
const d = (id: string) => fileKey(id);
const order: ItemKey[] = [f('a'), f('b'), d('1'), d('2'), d('3')];

describe('keys', () => {
  test('carry the kind with the id', () => {
    expect(isFolderKey(f('x'))).toBe(true);
    expect(isFolderKey(d('x'))).toBe(false);
    expect(idOfKey(f('a:b'))).toBe('a:b');
    expect(isItemKey('folder:1')).toBe(true);
    expect(isItemKey('row:1')).toBe(false);
    expect(isItemKey(undefined)).toBe(false);
  });
});

describe('selection', () => {
  const none = { toggle: false, range: false };

  test('a plain click selects one and anchors there', () => {
    const next = clickSelect(EMPTY_SELECTION, d('2'), 0, order, none);
    expect([...next.keys]).toEqual([d('2')]);
    expect(next.cursor).toEqual({ key: d('2'), col: 0 });
    expect(next.anchor).toBe(d('2'));
  });

  test('a toggle adds and removes inside the column', () => {
    let state = only(d('1'), 0);
    state = clickSelect(state, d('3'), 0, order, {
      toggle: true,
      range: false,
    });
    expect([...state.keys].sort()).toEqual([d('1'), d('3')].sort());
    state = clickSelect(state, d('1'), 0, order, {
      toggle: true,
      range: false,
    });
    expect([...state.keys]).toEqual([d('3')]);
  });

  test('a toggle from another column starts over unless nothing is selected', () => {
    const state = only(d('1'), 0);
    const next = clickSelect(state, f('x'), 1, [f('x')], {
      toggle: true,
      range: false,
    });
    expect([...next.keys]).toEqual([f('x')]);
    const fromEmpty = clickSelect(cleared(state, 1), f('x'), 0, order, {
      toggle: true,
      range: false,
    });
    expect([...fromEmpty.keys]).toEqual([f('x')]);
  });

  test('a range runs from the anchor either way, and adds with a toggle', () => {
    const state = only(d('3'), 0);
    const range = clickSelect(state, f('b'), 0, order, {
      toggle: false,
      range: true,
    });
    expect([...range.keys]).toEqual([f('b'), d('1'), d('2'), d('3')]);
    expect(range.anchor).toBe(d('3'));
    const added = clickSelect(only(f('a'), 0), d('2'), 0, order, {
      toggle: true,
      range: true,
    });
    expect([...added.keys]).toEqual([f('a'), f('b'), d('1'), d('2')]);
  });

  test('the cursor enters a list at its end and stops at its edges', () => {
    const down = stepSelect(EMPTY_SELECTION, 0, order, 1, false);
    expect(down.cursor.key).toBe(f('a'));
    const up = stepSelect(EMPTY_SELECTION, 0, order, -1, false);
    expect(up.cursor.key).toBe(d('3'));
    const past = stepSelect(only(d('3'), 0), 0, order, 5, false);
    expect(past.cursor.key).toBe(d('3'));
    expect(stepSelect(EMPTY_SELECTION, 0, [], 1, false)).toBe(EMPTY_SELECTION);
  });

  test('shift with the arrows extends from the anchor', () => {
    let state: Selection = only(d('1'), 0);
    state = stepSelect(state, 0, order, 1, true);
    state = stepSelect(state, 0, order, 1, true);
    expect([...state.keys]).toEqual([d('1'), d('2'), d('3')]);
    state = stepSelect(state, 0, order, -3, true);
    expect([...state.keys]).toEqual([f('b'), d('1')]);
    expect(state.anchor).toBe(d('1'));
  });

  test('select all keeps the cursor on its item', () => {
    const all = selectEvery(only(d('2'), 0), 0, order);
    expect(all.keys.size).toBe(order.length);
    expect(all.cursor.key).toBe(d('2'));
    expect(selectEvery(EMPTY_SELECTION, 0, [])).toBe(EMPTY_SELECTION);
  });

  test('what is no longer held leaves, and an unchanged selection is kept', () => {
    const state: Selection = {
      keys: new Set([d('1'), d('2')]),
      cursor: { key: d('2'), col: 0 },
      anchor: d('1'),
    };
    expect(keepHeld(state, () => true)).toBe(state);
    const pruned = keepHeld(state, (key) => key !== d('2'));
    expect([...pruned.keys]).toEqual([d('1')]);
    expect(pruned.cursor.key).toBeNull();
    expect(pruned.anchor).toBe(d('1'));
  });
});

describe('cut and paste', () => {
  const entry = (key: ItemKey, parent: string | null) => ({
    key,
    parent,
    name: key,
  });

  test('a clip names the folder it came from, or none when it came from several', () => {
    const one = makeClip([entry(d('1'), 'a'), entry(d('2'), 'a')], () => 'A');
    expect(one?.source).toBe('a');
    expect(one?.sourceName).toBe('A');
    const many = makeClip([entry(d('1'), 'a'), entry(d('2'), 'b')], () => 'X');
    expect(many?.source).toBeUndefined();
    expect(many?.sourceName).toBeUndefined();
    expect(makeClip([], () => 'A')).toBeNull();
  });

  test('a paste needs something cut and a folder to go into', () => {
    expect(moveVerdict([], 'a', [], { partialAtRoot: true })).toEqual({
      ok: false,
      reason: MSG_PASTE_NOTHING,
    });
    expect(
      moveVerdict([entry(d('1'), 'a')], undefined, undefined, {
        partialAtRoot: true,
      })
    ).toEqual({ ok: false, reason: MSG_PASTE_OPEN_FOLDER });
  });

  test('a folder cannot go inside itself or a folder under it', () => {
    const verdict = moveVerdict([entry(f('a'), null)], 'c', ['a', 'b', 'c'], {
      partialAtRoot: true,
    });
    expect(verdict).toEqual({ ok: false, reason: mediaMsg.folderCycle });
  });

  test('items already there do not move, and alone are a soft refusal', () => {
    const verdict = moveVerdict(
      [entry(d('1'), 'a'), entry(d('2'), 'b')],
      'a',
      ['a'],
      { partialAtRoot: true }
    );
    expect(verdict.ok && verdict.move.map(({ key }) => key)).toEqual([d('2')]);
    expect(
      moveVerdict([entry(d('1'), 'a')], 'a', ['a'], { partialAtRoot: true })
    ).toEqual({ ok: false, reason: MSG_ALREADY_HERE, soft: true });
  });

  test('a paste at the root moves the folders and keeps the files cut', () => {
    const verdict = moveVerdict(
      [entry(f('x'), 'a'), entry(d('1'), 'a')],
      null,
      [],
      { partialAtRoot: true }
    );
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.move.map(({ key }) => key)).toEqual([f('x')]);
    expect(verdict.rest.map(({ key }) => key)).toEqual([d('1')]);
    expect(
      moveVerdict([entry(d('1'), 'a')], null, [], { partialAtRoot: true })
    ).toEqual({ ok: false, reason: MSG_PASTE_FILES_NEED_FOLDER });
  });

  test('a drop at the root takes folders only, all or nothing', () => {
    expect(
      moveVerdict([entry(f('x'), 'a'), entry(d('1'), 'a')], null, [], {
        partialAtRoot: false,
      })
    ).toEqual({ ok: false, reason: mediaValidationMsg.filesToRoot });
    const folders = moveVerdict([entry(f('x'), 'a')], null, [], {
      partialAtRoot: false,
    });
    expect(folders.ok).toBe(true);
  });

  test('gone items, and items inside a gone folder, leave the clip', () => {
    const clip = makeClip(
      [entry(d('1'), 'a'), entry(d('2'), 'b'), entry(f('c'), 'b')],
      () => undefined
    );
    const kept = withoutGone(
      clip,
      new Set([d('1')]),
      ({ parent }) => parent === 'b'
    );
    expect(kept).toBeNull();
    const same = withoutGone(clip, new Set(), () => false);
    expect(same).toBe(clip);
  });
});

describe('filters', () => {
  test('each group becomes the filter the server reads', () => {
    const filters = toTableFilters({
      kind: 'image',
      bucketType: 'private',
      mimeType: 'image/webp',
      size: 'gt1m',
      since: { days: 7, from: '2026-10-01' },
    });
    expect(filters).toEqual([
      {
        id: 'kind',
        value: 'image',
        variant: 'select',
        operator: 'eq',
        filterId: 'kind',
      },
      {
        id: 'bucketType',
        value: 'private',
        variant: 'select',
        operator: 'eq',
        filterId: 'bucketType',
      },
      {
        id: 'mimeType',
        value: 'image/webp',
        variant: 'select',
        operator: 'eq',
        filterId: 'mimeType',
      },
      {
        id: 'sizeBytes',
        value: String(1024 * 1024),
        variant: 'number',
        operator: 'gt',
        filterId: 'sizeBytes',
      },
      {
        id: 'createdAt',
        value: '2026-10-01',
        variant: 'date',
        operator: 'gte',
        filterId: 'createdAt',
      },
    ]);
    expect(filterCount({ kind: 'document', size: 'lt100k' })).toBe(2);
    expect(toTableFilters({})).toEqual([]);
  });

  test('a recent period starts on a calendar day', () => {
    expect(recentFrom(7, Date.parse('2026-10-08T12:00:00Z'))).toMatch(
      /^2026-10-0[01]$/
    );
  });

  test('the listing query carries the sort, filters and search', () => {
    const state = listingState(
      { id: 'sizeBytes', desc: true },
      { kind: 'image' },
      'abc'
    );
    expect(state.sort).toEqual([{ id: 'sizeBytes', desc: true }]);
    expect(state.filters).toHaveLength(1);
    expect(state.search).toBe('abc');
    expect(state.joinOperator).toBe('and');
  });
});

describe('search scope and results', () => {
  beforeEach(() => {
    useBrowser.setState({
      path: [null],
      history: [[null]],
      historyIndex: 0,
      mode: 'folders',
      query: '',
      searchText: '',
      queryFolder: null,
      searchScope: 'all',
      filters: {},
    });
  });

  test('a short term is no search', () => {
    setQuery('ab');
    expect(getBrowser().query).toBe('');
    expect(isResults(getBrowser())).toBe(false);
  });

  test('inside a folder the search looks where the scope says', () => {
    setPath([null, 'a']);
    setQuery('logo');
    expect(getBrowser()).toMatchObject({ query: 'logo', queryFolder: null });
    expect(resultsSource(getBrowser())).toEqual({
      scope: 'all',
      folder: null,
      search: 'logo',
    });
    setSearchScope('folder');
    expect(getBrowser().queryFolder).toBe('a');
    expect(resultsSource(getBrowser())).toEqual({
      scope: 'folder',
      folder: 'a',
      search: 'logo',
    });
    setSearchScope('all');
    expect(getBrowser().queryFolder).toBeNull();
  });

  test('at the root the folder scope has no folder to look in', () => {
    useBrowser.setState({ searchScope: 'folder' });
    setQuery('logo');
    expect(getBrowser().queryFolder).toBeNull();
  });

  test('clearing the search leaves the results', () => {
    setPath([null, 'a']);
    setQuery('logo');
    clearSearch();
    expect(getBrowser()).toMatchObject({ query: '', searchText: '' });
    expect(isResults(getBrowser())).toBe(false);
  });

  test('a filter chosen at the root shows every file', () => {
    setFilters({ kind: 'image' });
    expect(getBrowser().mode).toBe('all');
    expect(resultsSource(getBrowser()).scope).toBe('all');
  });

  test('a filter inside a folder keeps the folder', () => {
    setPath([null, 'a']);
    setFilters({ kind: 'image' });
    expect(getBrowser().mode).toBe('folders');
  });

  test('the unfiled files are a scope of their own', () => {
    setMode('unfiled');
    expect(resultsSource(getBrowser())).toEqual({
      scope: 'unfiled',
      folder: null,
      search: '',
    });
  });
});

describe('scrolled pages', () => {
  const file = (id: string) => ({ id }) as never;
  const page = (ids: string[], total: number) =>
    ({
      data: ids.map(file),
      meta: { page: 1, perPage: 2, total, pageCount: 2 },
      visibilities: [],
      canPublish: false,
      context: { scope: 'folder', breadcrumbs: [], folders: [] },
    }) as never;

  test('a file repeated by a later page is listed once, at its first place', () => {
    const listing = flattenPages([page(['n', 'a'], 3), page(['a', 'b'], 3)]);
    expect(listing.files.map(({ id }) => id)).toEqual(['n', 'a', 'b']);
    expect(listing.fileTotal).toBe(3);
  });
});

describe('busy retry', () => {
  test('a busy refusal is sent again, then given up', async () => {
    let calls = 0;
    const busy = () => {
      calls += 1;
      return Promise.reject(new CustomError('busy', 409, FILE_BUSY_CODE));
    };
    await expect(retryWhileBusy(busy)).rejects.toBeInstanceOf(CustomError);
    expect(calls).toBe(3);
  }, 10_000);

  test('another refusal is not', async () => {
    let calls = 0;
    const refused = () => {
      calls += 1;
      return Promise.reject(new CustomError('nope', 409));
    };
    await expect(retryWhileBusy(refused)).rejects.toBeInstanceOf(CustomError);
    expect(calls).toBe(1);
  });
});

describe('refusal data', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const answer = (body: Record<string, unknown>) => {
    globalThis.fetch = (async () =>
      Response.json(body, {
        status: 409,
        headers: { 'content-type': PROBLEM_MEDIA_TYPE },
      })) as unknown as typeof fetch;
  };

  test('the ids a refusal names travel with the error', async () => {
    answer(problemBody(409, 'used', 'FILE_IN_USE', { fileIds: ['f1'] }));
    const error = await api(getMediaStats).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CustomError);
    expect((error as CustomError).data).toEqual({ fileIds: ['f1'] });
  });

  test('a refusal without ids carries none', async () => {
    answer(problemBody(409, 'no'));
    const error = await api(getMediaStats).catch((caught: unknown) => caught);
    expect((error as CustomError).data).toBeUndefined();
  });
});

describe('blurhash', () => {
  test('decodes as the reference library does', () => {
    for (const hash of [
      'LIJi2%^QsC+]}uTJazrrkWX8a|n$',
      'LN7#lGYyO,xu*GXhS^sWkUfkfkf7',
      'LQJzya]=v%#q|PsEbbkCw3n*XRba',
    ])
      expect(decodeBlurhash(hash, 32, 32)).toEqual(decode(hash, 32, 32));
  });

  test('a hash that is not one draws nothing', () => {
    expect(decodeBlurhash('short', 32, 32)).toBeNull();
    expect(decodeBlurhash('LIJi2%^QsC+]}uTJazrrkWX8a|n', 32, 32)).toBeNull();
  });
});
