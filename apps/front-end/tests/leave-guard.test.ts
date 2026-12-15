import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { DEFAULT_PER_PAGE } from '@app/shared/data-table/parsers';
import { createDialog, DIALOG_URL_IDS } from '@/lib/dialogs';
import { writeUrl } from '@/lib/history';

import { guardRouteChanges } from '@/hooks/use-leave-guard';
import {
  mirrorTableToUrl,
  useDataTableStore,
} from '@/components/ui/data-table/store/url-store';

import { installHistory } from './browser-history';
import { installNextRouter, nextState, ORIGIN } from './next-router';

const MEDIA = '/dash/media';

let browser: ReturnType<typeof installHistory>;
let router: ReturnType<typeof installNextRouter>;
let confirms: number;
let stopGuard: () => void = () => {};
const menu = createDialog({ urlId: DIALOG_URL_IDS.mobileMenu });

/** Guards the page, answering each prompt in turn, then leaving. */
const guard = (answers: boolean[] = []) => {
  stopGuard = guardRouteChanges(
    router.events,
    () => answers[confirms++] ?? true
  );
};

beforeEach(() => {
  confirms = 0;
  browser = installHistory(
    `${ORIGIN}/dash/users`,
    nextState('k0', '/dash/users')
  );
  router = installNextRouter();
});

afterEach(async () => {
  stopGuard();
  stopGuard = () => {};
  await browser.settle();
  router.uninstall();
  browser.uninstall();
});

describe('leave guard', () => {
  test('a cancelled link keeps the page, after the page wrote its URL', async () => {
    router.followLink(MEDIA, 'k1');
    router.followLink('/dash/roles', 'k2');
    history.back();
    await browser.settle();
    // A folder opened: the address changes without Next.
    writeUrl('replaceState', new URL(`${ORIGIN}${MEDIA}?folder=f1`));
    guard([false, false]);

    expect(router.followLink('/dash/settings', 'k3')).toBe(false);
    await browser.settle();
    expect(location.href).toBe(`${ORIGIN}${MEDIA}?folder=f1`);
    expect(confirms).toBe(1);
  });

  test('a cancelled Back returns to the page, asking once', async () => {
    router.followLink(MEDIA, 'k1');
    writeUrl('replaceState', new URL(`${ORIGIN}${MEDIA}?folder=f1`));
    guard([false]);

    history.back();
    await browser.settle();
    expect(location.href).toBe(`${ORIGIN}${MEDIA}?folder=f1`);
    expect(confirms).toBe(1);
  });

  test('a cancelled Back over a dialog entry of the page before returns, asking once', async () => {
    menu.open();
    // A link in the menu: the menu closes without touching history.
    router.followLink(MEDIA, 'k1');
    expect(browser.urls()).toHaveLength(3);
    guard([false, false, false]);

    history.back();
    await browser.settle();
    expect(confirms).toBe(1);
    expect(location.href).toBe(`${ORIGIN}${MEDIA}`);
    expect(browser.index()).toBe(2);
  });

  test('a confirmed Back over a dialog entry leaves for the page before it', async () => {
    menu.open();
    router.followLink(MEDIA, 'k1');
    guard([true]);

    history.back();
    await browser.settle();
    expect(confirms).toBe(1);
    expect(location.href).toBe(`${ORIGIN}/dash/users`);
    expect(browser.index()).toBe(0);
  });

  test('a cancel throws no Error, and its rejection is marked handled', () => {
    router.followLink(MEDIA, 'k1');
    guard([false]);
    let thrown: unknown;
    try {
      router.events.emit('routeChangeStart', '/dash/roles');
    } catch (error) {
      thrown = error;
    }
    // Next's dev overlay reports only an unhandled `Error`.
    expect(thrown).toBeDefined();
    expect(thrown).not.toBeInstanceOf(Error);

    const rejection = (reason: unknown) => {
      let handled = false;
      browser.dispatch('unhandledrejection', {
        reason,
        preventDefault: () => {
          handled = true;
        },
      });
      return handled;
    };
    expect(rejection(thrown)).toBe(true);
    expect(rejection(new Error('another failure'))).toBe(false);
  });

  test('a confirmed link leaves', () => {
    router.followLink(MEDIA, 'k1');
    guard([true]);
    expect(router.followLink('/dash/roles', 'k2')).toBe(true);
    expect(location.href).toBe(`${ORIGIN}/dash/roles`);
  });

  test('a table change not yet written survives a Back the guard calls off', async () => {
    useDataTableStore.setState({
      page: 1,
      perPage: DEFAULT_PER_PAGE,
      sort: [],
      filters: [],
      joinOperator: 'and',
      search: '',
      tableKey: '/dash/users',
    });
    router.followLink('/dash/permissions', 'k1');
    const stopTable = mirrorTableToUrl();
    guard([false]);

    useDataTableStore.getState().actions.setPage(2);
    history.back();
    await browser.settle();
    expect(location.href).toBe(`${ORIGIN}/dash/permissions?page=2`);
    expect(confirms).toBe(1);
    stopTable();
  });
});
