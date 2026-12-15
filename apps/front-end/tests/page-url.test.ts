import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { DEFAULT_PER_PAGE } from '@app/shared/data-table/parsers';
import { createDialog, DIALOG_URL_IDS } from '@/lib/dialogs';
import { mirrorPageParams, registerPageParams } from '@/lib/history';

import {
  mirrorTableToUrl,
  TABLE_URL_DELAY_MS,
  useDataTableStore,
} from '@/components/ui/data-table/store/url-store';

import { installHistory } from './browser-history';
import { installNextRouter, nextState, ORIGIN } from './next-router';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pause = () => wait(TABLE_URL_DELAY_MS + 50);

const USERS = nextState('k1', '/dash/users');
const DEFAULT_SORT = [{ id: 'createdAt', desc: true }];

let browser: ReturnType<typeof installHistory>;
let router: ReturnType<typeof installNextRouter>;
let stopTable: () => void;
const dialog = createDialog({ urlId: DIALOG_URL_IDS.themeCustomizer });
// One a link may open.
const restorable = createDialog({
  urlId: DIALOG_URL_IDS.labOuter,
  restoreFromUrl: true,
});
const setPage = (page: number) =>
  useDataTableStore.getState().actions.setPage(page);
const search = () => new URL(location.href).search;
const entryField = (name: 'as' | 'url'): unknown =>
  Reflect.get(history.state as object, name);

function bindTable(tableKey: string) {
  useDataTableStore.setState({
    page: 1,
    perPage: DEFAULT_PER_PAGE,
    sort: [],
    filters: [],
    joinOperator: 'and',
    search: '',
    tableKey,
  });
}

beforeEach(() => {
  browser = installHistory(
    `${ORIGIN}/dash/roles`,
    nextState('k0', '/dash/roles')
  );
  browser.navigate(`${ORIGIN}/dash/users`, USERS);
  router = installNextRouter();
  bindTable('/dash/users');
  stopTable = mirrorTableToUrl();
});

afterEach(async () => {
  stopTable();
  await browser.settle();
  router.uninstall();
  browser.uninstall();
});

describe('table state in the address', () => {
  test('is written once the changes pause', async () => {
    setPage(2);
    setPage(3);
    expect(search()).toBe('');
    await pause();
    expect(search()).toBe('?page=3');
    expect(browser.urls()).toHaveLength(2);
  });

  test("goes into Next's `as` and `url` too, without a dialog's param", async () => {
    dialog.open();
    setPage(2);
    await pause();
    expect(search()).toBe('?module=theme-customizer&page=2');
    expect(entryField('as')).toBe('/dash/users?page=2');
    expect(entryField('url')).toBe('/dash/users?page=2');
    dialog.close();
    await browser.settle();
  });

  test('a change while a dialog is open survives closing it', async () => {
    dialog.open();
    setPage(2);
    await pause();
    dialog.close();
    await browser.settle();
    expect(browser.index()).toBe(1);
    expect(search()).toBe('?page=2');
  });

  test('a change while a dialog is open survives Back closing it', async () => {
    dialog.open();
    setPage(2);
    history.back();
    await browser.settle();
    expect(dialog.getPayload()).toBeNull();
    expect(search()).toBe('?page=2');
  });

  test('a change not yet written goes under a dialog opened before it was', async () => {
    setPage(2);
    dialog.open();
    expect(browser.urls().slice(1)).toEqual([
      `${ORIGIN}/dash/users?page=2`,
      `${ORIGIN}/dash/users?page=2&module=theme-customizer`,
    ]);
    dialog.close();
    await browser.settle();
    expect(search()).toBe('?page=2');
  });

  test('a change not yet written never lands on the page Back went to', async () => {
    setPage(2);
    history.back();
    await browser.settle();
    await pause();
    expect(browser.urls()).toEqual([
      `${ORIGIN}/dash/roles`,
      `${ORIGIN}/dash/users`,
    ]);
  });

  test('Back from another page returns to the state the page was left in', async () => {
    setPage(2);
    await pause();
    setPage(3);
    // Not yet written when the link is followed: the route change writes it.
    router.followLink('/dash/settings', 'k2');
    history.back();
    await browser.settle();
    expect(location.href).toBe(`${ORIGIN}/dash/users?page=3`);
    // Forward and Back again: the entry keeps it.
    history.forward();
    await browser.settle();
    history.back();
    await browser.settle();
    expect(location.href).toBe(`${ORIGIN}/dash/users?page=3`);
  });

  test('a link to the page on screen keeps its state in the address', async () => {
    setPage(2);
    await pause();
    const { length } = browser.urls();
    // Next replaces the entry with the link's bare URL.
    router.followLink('/dash/users', 'k9');
    expect(browser.urls()).toHaveLength(length);
    expect(location.href).toBe(`${ORIGIN}/dash/users?page=2`);
    expect(entryField('as')).toBe('/dash/users?page=2');
  });

  test('a link to the page naming a dialog opens it on this entry, no new one', async () => {
    setPage(2);
    await pause();
    const before = browser.urls();
    expect(router.followLink('/dash/users?module=lab-outer', 'k9')).toBe(false);
    expect(restorable.getPayload()).not.toBeNull();
    expect(browser.urls()).toEqual([
      ...before,
      `${ORIGIN}/dash/users?page=2&module=lab-outer`,
    ]);
    history.back();
    await browser.settle();
    expect(restorable.getPayload()).toBeNull();
    expect(browser.index()).toBe(before.length - 1);
    expect(location.href).toBe(`${ORIGIN}/dash/users?page=2`);
  });

  test('a link to the page from inside a dialog closes it, leaving no entry of the page', async () => {
    dialog.open();
    expect(router.followLink('/dash/users', 'k9')).toBe(false);
    await browser.settle();
    expect(dialog.getPayload()).toBeNull();
    expect(browser.index()).toBe(1);
    expect(location.href).toBe(`${ORIGIN}/dash/users`);
    // Back leaves the page at once.
    history.back();
    await browser.settle();
    expect(location.href).toBe(`${ORIGIN}/dash/roles`);
  });

  test('a link to the page from inside a dialog opens the dialogs it names instead', async () => {
    dialog.open();
    router.followLink('/dash/users?module=lab-outer', 'k9');
    await browser.settle();
    expect(dialog.getPayload()).toBeNull();
    expect(restorable.getPayload()).not.toBeNull();
    expect(browser.urls().slice(1)).toEqual([
      `${ORIGIN}/dash/users`,
      `${ORIGIN}/dash/users?module=lab-outer`,
    ]);
    restorable.close();
    await browser.settle();
  });

  test('unmounting writes a pending change, unless the entry is another page', async () => {
    setPage(2);
    stopTable();
    expect(search()).toBe('?page=2');

    stopTable = mirrorTableToUrl();
    setPage(3);
    browser.navigate(
      `${ORIGIN}/dash/settings`,
      nextState('k2', '/dash/settings')
    );
    stopTable();
    stopTable = () => {};
    await pause();
    expect(browser.urls()).toEqual([
      `${ORIGIN}/dash/roles`,
      `${ORIGIN}/dash/users?page=2`,
      `${ORIGIN}/dash/settings`,
    ]);
  });

  test('a table replaced on the same entry never writes the next one with its own defaults', async () => {
    setPage(2);
    await pause();
    // The next table binds the store before this one's mirror stops, and
    // starts from the address, as `DataTableView` restarts it.
    useDataTableStore
      .getState()
      .actions.initTable('/dash/users other', DEFAULT_SORT);
    stopTable();
    stopTable = mirrorTableToUrl(DEFAULT_SORT);
    await pause();
    expect(search()).toBe('?page=2');
  });

  test("a table left for another never writes that table's state", async () => {
    setPage(2);
    router.followLink('/dash/permissions', 'k2');
    // The next table binds the store before this one's mirror stops.
    useDataTableStore
      .getState()
      .actions.initTable('/dash/permissions', DEFAULT_SORT);
    stopTable();
    stopTable = () => {};
    await pause();
    expect(location.href).toBe(`${ORIGIN}/dash/permissions`);
    expect(browser.urls()[1]).toBe(`${ORIGIN}/dash/users?page=2`);
  });
});

describe('page params', () => {
  test('a dialog entry carries every registered part, and its own params last', () => {
    const unregister = registerPageParams((params) =>
      params.set('folder', 'f1')
    );
    setPage(2);
    dialog.open();
    unregister();
    const params = [...new URL(location.href).searchParams];
    expect(params.toSorted()).toEqual([
      ['folder', 'f1'],
      ['module', 'theme-customizer'],
      ['page', '2'],
    ]);
    expect(params.at(-1)).toEqual(['module', 'theme-customizer']);
    dialog.close();
  });

  test('a part writes only the page it was registered on', () => {
    const unregister = registerPageParams((params) =>
      params.set('folder', 'f1')
    );
    browser.navigate(
      `${ORIGIN}/dash/settings`,
      nextState('k2', '/dash/settings')
    );
    dialog.open();
    unregister();
    expect(location.href).toBe(
      `${ORIGIN}/dash/settings?module=theme-customizer`
    );
    dialog.close();
  });

  test('a change that leaves the params as they were writes nothing', async () => {
    let writes = 0;
    const replaceState = history.replaceState.bind(history);
    history.replaceState = (...args) => {
      writes += 1;
      replaceState(...args);
    };
    let folder = 'f1';
    let notify = () => {};
    const stop = mirrorPageParams({
      write: (params) => params.set('folder', folder),
      subscribe: (onChange) => {
        notify = onChange;
        return () => {};
      },
      delayMs: 0,
    });
    notify();
    await wait(10);
    expect(writes).toBe(0);
    folder = 'f2';
    notify();
    await wait(10);
    expect(writes).toBe(1);
    expect(search()).toBe('?folder=f2');
    stop();
  });
});
