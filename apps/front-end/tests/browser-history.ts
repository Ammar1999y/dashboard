/**
 * A session history for code that drives `history` and `location` directly,
 * since the tests run without a DOM. Like a browser: `pushState` drops the
 * forward entries, the state is stored as a structured clone, and `back`/`go`
 * move later, in a task of their own, which dispatches `popstate`.
 */
interface Entry {
  url: string;
  state: unknown;
}

// Each event type has its own shape.
type Listener = (event: any) => void;

let queued = 0;

/** Runs `task` in a later task, as the browser runs a traversal; `settle` waits for it. */
export function later(task: () => void): void {
  queued += 1;
  setTimeout(() => {
    queued -= 1;
    task();
  }, 0);
}

const GLOBALS = [
  'location',
  'history',
  'addEventListener',
  'removeEventListener',
  'document',
  'HTMLElement',
] as const;

export function installHistory(url: string, state: unknown = null) {
  const saved = GLOBALS.map((name): [string, unknown] => [
    name,
    Reflect.get(globalThis, name),
  ]);
  const entries: Entry[] = [{ url: new URL(url).href, state }];
  let index = 0;
  const listeners = new Map<string, Set<Listener>>();
  const of = (type: string) => {
    let set = listeners.get(type);
    if (!set) listeners.set(type, (set = new Set()));
    return set;
  };
  const dispatch = (type: string, event: object) => {
    for (const listener of of(type)) listener(event);
  };

  const current = (): Entry => {
    const entry = entries[index];
    if (!entry) throw new Error(`No history entry at ${index}`);
    return entry;
  };
  const resolve = (next: string | URL) => new URL(next, current().url).href;

  const location = {
    get href() {
      return current().url;
    },
    get origin() {
      return new URL(current().url).origin;
    },
    get pathname() {
      return new URL(current().url).pathname;
    },
    get search() {
      return new URL(current().url).search;
    },
  };

  const history = {
    get state() {
      return current().state;
    },
    get length() {
      return entries.length;
    },
    pushState(next: unknown, _title: string, nextUrl: string | URL) {
      entries.splice(index + 1);
      entries.push({ url: resolve(nextUrl), state: structuredClone(next) });
      index += 1;
    },
    replaceState(next: unknown, _title: string, nextUrl: string | URL) {
      entries[index] = { url: resolve(nextUrl), state: structuredClone(next) };
    },
    go(delta: number) {
      later(() => {
        const target = index + delta;
        if (target < 0 || target >= entries.length) return;
        index = target;
        dispatch('popstate', { state: current().state });
      });
    },
    back() {
      history.go(-1);
    },
    forward() {
      history.go(1);
    },
  };

  Object.assign(globalThis, {
    location,
    history,
    addEventListener: (type: string, listener: Listener) => {
      of(type).add(listener);
    },
    removeEventListener: (type: string, listener: Listener) => {
      of(type).delete(listener);
    },
    document: { activeElement: null, body: {} },
    HTMLElement: class {},
  });

  return {
    /** Every entry's URL, oldest first. */
    urls: () => entries.map((entry) => entry.url),
    index: () => index,
    /** Waits until no traversal, and no work one started (`later`), is left. */
    async settle() {
      do await new Promise((done) => setTimeout(done, 1));
      while (queued > 0);
    },
    /** Fires a window event at its listeners, as the browser would. */
    dispatch,
    /** A navigation by the app's router: a new entry with Next's state. */
    navigate(nextUrl: string, nextState: unknown) {
      history.pushState(nextState, '', nextUrl);
    },
    uninstall() {
      for (const [name, value] of saved) {
        if (value === undefined) Reflect.deleteProperty(globalThis, name);
        else Reflect.set(globalThis, name, value);
      }
    },
  };
}
