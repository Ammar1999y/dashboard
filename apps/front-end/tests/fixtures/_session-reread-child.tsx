// Run by `tests/session-reread.test.ts` in a process of its own: React looks
// for a document once, when it loads, and other test files load it without one.
// Answers the session's reads in turn under a mounted dashboard page, and
// prints what stood on it after each.

import type { NextRouter } from 'next/router';

import '@/scripts/test-preload';

import { JSDOM } from 'jsdom';

const { window: page } = new JSDOM('<!doctype html><body></body>', {
  url: 'http://localhost:3000/dash/users',
  pretendToBeVisual: true,
});
const layoutStubs = {
  matchMedia: () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }),
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
};
Object.assign(page, layoutStubs);
for (const name of Object.getOwnPropertyNames(page))
  if (!(name in globalThis))
    Reflect.set(globalThis, name, Reflect.get(page, name));
Object.assign(globalThis, {
  window: page,
  document: page.document,
  navigator: page.navigator,
  location: page.location,
  Event: page.Event,
});

type Answer = 'signed-in' | '401' | '503' | 'network';
let answer: Answer = '503';
const SESSION = {
  user: { id: 'u1', name: 'سارة', email: 'sara@example.com' },
  session: { id: 's1', userId: 'u1' },
};
const responses: Record<Answer, () => Response> = {
  'signed-in': () => Response.json(SESSION),
  '401': () => new Response(null, { status: 401 }),
  '503': () => new Response(null, { status: 503 }),
  network: () => {
    throw new TypeError('Failed to fetch');
  },
};
let reads = 0;
globalThis.fetch = Object.assign(
  () => {
    reads += 1;
    return new Promise<Response>((resolve) => resolve(responses[answer]()));
  },
  { preconnect() {} }
);

const { useQueryClient } = await import('@tanstack/react-query');
const { RouterContext } =
  await import('next/dist/shared/lib/router-context.shared-runtime');
const { useEffect } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MSG_RETRY } = await import('@/constants/messages');
const { default: ReactQueryProvider } =
  await import('@/components/app/react-query-provider');
const { default: DashboardLayout } = await import('@/components/dash/layout');
const { recheckSession } = await import('@/lib/auth/client');
const { sessionSignal } = await import('@/lib/auth/session-scope');

const replaced: string[] = [];
const router = {
  asPath: '/dash/users',
  pathname: '/dash/users',
  route: '/dash/users',
  query: {},
  isReady: true,
  events: { on() {}, off() {}, emit() {} },
  replace: (path: string) => {
    replaced.push(path);
    return Promise.resolve(true);
  },
  prefetch: () => Promise.resolve(),
} as unknown as NextRouter;

const KEY = ['typed-for'];
let mounts = 0;
let readCache = (): unknown => undefined;
function Form() {
  const client = useQueryClient();
  readCache = () => client.getQueryData(KEY);
  useEffect(() => {
    mounts += 1;
    client.setQueryData(KEY, 'cached');
  }, [client]);
  return <input id='form' />;
}

const host = document.createElement('div');
document.body.append(host);
createRoot(host).render(
  <RouterContext.Provider value={router}>
    <ReactQueryProvider>
      <DashboardLayout>
        <Form />
      </DashboardLayout>
    </ReactQueryProvider>
  </RouterContext.Provider>
);

const field = () => host.querySelector<HTMLInputElement>('#form');
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
async function until(holds: () => boolean) {
  for (let tries = 0; tries < 250; tries += 1) {
    if (holds()) return settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`waited in vain for ${holds}\n${host.innerHTML}`);
}
/** What stands on the page once the session has been read again. */
async function reread(next: Answer) {
  answer = next;
  const before = reads;
  recheckSession();
  await until(() => reads > before);
  return standing();
}
const standing = () => ({
  typed: field()?.value ?? null,
  mounts,
  cached: readCache() ?? null,
  sameSignIn: !signal.aborted,
  failed: host.textContent.includes(MSG_RETRY),
});

let signal = sessionSignal();
await until(() => host.textContent !== '');
const failedFirst = standing();

answer = 'signed-in';
host.querySelector('button')?.click();
await until(() => field() !== null);
signal = sessionSignal();
const typedInto = field();
if (typedInto) typedInto.value = 'نصف نموذج';

const outcome = {
  failedFirst,
  unavailable: await reread('503'),
  offline: await reread('network'),
  back: await reread('signed-in'),
  refused: await reread('401'),
  replaced,
};
console.log(JSON.stringify(outcome));
process.exit(0);
