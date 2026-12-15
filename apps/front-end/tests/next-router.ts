import type { NextRouter } from 'next/router';

import mitt from 'next/dist/shared/lib/mitt';

import {
  closeAllDialogs,
  completeRouteChange,
  shouldRoutePop,
  startRouteChange,
  syncDialogsWithUrl,
} from '@/lib/dialogs';
import { handleCalledOffRouteChanges, trackPageEntry } from '@/lib/history';

import { later } from './browser-history';

export const ORIGIN = 'http://localhost';

/** Next's state on an entry it wrote. */
export const nextState = (key: string, as: string) => ({
  __N: true,
  key,
  as,
  url: as,
  options: {},
});

const field = (state: object, name: string): string => {
  const value: unknown = Reflect.get(state, name);
  if (typeof value !== 'string') throw new Error(`No ${name} on the entry`);
  return value;
};

/**
 * Next's Pages Router, as far as the app's history code meets it
 * (`next/dist/shared/lib/router/router.js`), with `DialogUrlSync`'s listeners:
 *
 * - A pop onto an entry Next wrote goes through `beforePopState`; routed, it
 *   later emits `routeChangeStart`, which a listener may throw from to call it
 *   off, then rewrites the entry from its state (`changeState`), so the
 *   address becomes the entry's `as`.
 * - A link emits `routeChangeStart`, then pushes the new page's entry.
 *
 * A browser history (`installHistory`) must be installed first.
 */
export function installNextRouter() {
  const events: NextRouter['events'] = mitt();

  // Next's own `asPath`, which only its navigations change.
  let asPath = location.pathname + location.search;

  const onPopState = ({ state }: { state: unknown }) => {
    if (typeof state !== 'object' || state === null || !('__N' in state))
      return;
    if (!shouldRoutePop(state)) return;
    const as = field(state, 'as');
    const routed = {
      ...nextState(field(state, 'key'), as),
      url: field(state, 'url'),
    };
    // `change` is async: the other popstate listeners run first.
    later(() => {
      try {
        events.emit('routeChangeStart', as);
      } catch {
        return;
      }
      history.replaceState(routed, '', as);
      asPath = as;
      completeRouteChange();
    });
  };

  const onRouteChangeStart = (as: string) => startRouteChange(events, as);
  const stopHandling = handleCalledOffRouteChanges();
  events.on('routeChangeStart', onRouteChangeStart);
  addEventListener('popstate', onPopState);
  addEventListener('popstate', syncDialogsWithUrl);
  trackPageEntry();

  return {
    events,
    /**
     * A link to `as`: `false` when a listener called it off. One to Next's
     * own `asPath` replaces the entry, keeping its key (`urlIsNew`).
     */
    followLink(as: string, key: string): boolean {
      try {
        events.emit('routeChangeStart', as);
      } catch {
        return false;
      }
      if (as === asPath) {
        const current: unknown = history.state;
        const kept =
          typeof current === 'object' && current !== null
            ? field(current, 'key')
            : key;
        history.replaceState(nextState(kept, as), '', as);
      } else {
        history.pushState(nextState(key, as), '', as);
      }
      asPath = as;
      completeRouteChange();
      return true;
    },
    uninstall() {
      stopHandling();
      removeEventListener('popstate', onPopState);
      removeEventListener('popstate', syncDialogsWithUrl);
      closeAllDialogs();
    },
  };
}
