import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { UserDetail } from '@/types/user';
import type { NextRouter } from 'next/router';
import type { ReactNode } from 'react';

import { useEffect } from 'react';

import { useFormContext } from 'react-hook-form';

import { click, find, mount, settle, submit, type } from './_page';

import '@/lib/zod-locale';

import { MSG_UNSAVED_LEAVE } from '@/constants/messages';

// Cloudflare's widget, passed at once.
await mock.module('@/components/dash/auth/turnstile', () => ({
  default: function Passed() {
    const { setValue } = useFormContext();
    useEffect(() => setValue('captcha', 'passed'), [setValue]);
    return null;
  },
}));

const { QueryClient, QueryClientProvider } =
  await import('@tanstack/react-query');
const { RouterContext } =
  await import('next/dist/shared/lib/router-context.shared-runtime');
const { default: mitt } = await import('next/dist/shared/lib/mitt');
const { handleCalledOffRouteChanges } = await import('@/lib/history');
const { useLeaveGuard } = await import('@/hooks/use-leave-guard');
const { NameForm } = await import('@/components/dash/account/name-form');
const { PasswordSection } =
  await import('@/components/dash/account/tabs/password');
const { PhoneChange } = await import('@/components/dash/account/phone-change');
const { default: SiteSettings } = await import('@/components/dash/settings');
const { default: EditUser } = await import('@/components/dash/users/edit');
const { default: CreatePermission } =
  await import('@/components/dash/permissions/create');

const ME = '0199f1d6-3b8a-7c21-9f4e-0f1a2b3c4d5e';
const OTHER = '0199f1d6-3b8a-7c21-9f4e-0f1a2b3c4d5f';
const NOW = '2026-01-01T00:00:00.000Z';
const everything = {
  view: true,
  edit: true,
  delete: true,
  create: true,
  viewOwn: true,
  editOwn: true,
  deleteOwn: true,
};
const user: UserDetail = {
  id: OTHER,
  name: 'سالم',
  email: 'salem@gmail.com',
  emailVerified: true,
  phoneNumber: '+966501234567',
  phoneNumberVerified: false,
  isActive: true,
  roleId: 'custom',
  role: null,
  permissions: [{ name: 'users', permissions: { view: true } }],
  createdAt: NOW,
  updatedAt: NOW,
};

interface Request {
  method: string;
  path: string;
  body: Record<string, unknown>;
}
const requests: Request[] = [];
/** The answers of the server, by method and path; every other is a failure. */
let answers: Record<string, unknown> = {};

const answer = (data: unknown) => ({ message: 'تم', data });
const writes = () => requests.filter(({ method }) => method !== 'GET');

const serve = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  const text = await request.text();
  requests.push({
    method: request.method,
    path: pathname,
    body: text ? JSON.parse(text) : {},
  });
  const key = `${request.method} ${pathname}`;
  if (!(key in answers))
    return new Response(JSON.stringify({ message: key }), { status: 500 });
  return new Response(JSON.stringify(answers[key]), {
    status: request.method === 'POST' && pathname !== SETTINGS ? 201 : 200,
    headers: { 'content-type': 'application/json' },
  });
};
globalThis.fetch = Object.assign(serve, { preconnect() {} });

const SETTINGS = '/api/dash/settings';
const stored = {
  id: OTHER,
  createdAt: NOW,
  updatedAt: NOW,
  siteTitle: 'الموقع',
  primaryColor: '#006b5a',
};
const signedIn = {
  user: { ...user, id: ME, name: 'مدير' },
  session: {
    id: ME,
    userId: ME,
    token: 't',
    expiresAt: '2099-01-01T00:00:00.000Z',
    createdAt: NOW,
    updatedAt: NOW,
    metadata: {
      roleId: ME,
      permissions: { users: everything, permissions: everything },
    },
  },
};

/** A page's router: a link or a `push` tells the guards, then moves. */
let events = mitt() as NextRouter['events'];
let visited: string[] = [];
let asked: string[] = [];
let consent = true;
const go = async (url: string) => {
  try {
    events.emit('routeChangeStart', url);
  } catch {
    return false;
  }
  visited.push(url);
  return true;
};

const page = (node: ReactNode, query: Record<string, string> = {}) => {
  const router = {
    events,
    query,
    isReady: true,
    pathname: '/dash/form',
    asPath: '/dash/form',
    route: '/dash/form',
    push: go,
    replace: go,
    prefetch: async () => {},
    beforePopState() {},
  } as unknown as NextRouter;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <RouterContext.Provider value={router}>
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    </RouterContext.Provider>
  );
};

/** Whether closing the tab would ask. */
const asksToClose = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
const cancelLink = () => find('form a[href]');

let stopHandling = () => {};
beforeEach(() => {
  stopHandling = handleCalledOffRouteChanges();
  events = mitt() as NextRouter['events'];
  requests.length = 0;
  visited = [];
  asked = [];
  consent = true;
  globalThis.confirm = (message?: string) => {
    asked.push(message ?? '');
    return consent;
  };
  answers = {
    'GET /api/auth/get-session': signedIn,
    [`GET /api/dash/users/${OTHER}`]: answer(user),
    [`GET /api/dash/users/${OTHER}/sessions`]: answer([]),
    [`PUT /api/dash/users/${OTHER}`]: answer({ updatedAt: NOW }),
    'PUT /api/dash/users/me': answer({ updatedAt: NOW }),
    'POST /api/dash/permissions': answer({ id: OTHER }),
    'POST /api/dash/users/me/change-password': answer(null),
    [`GET ${SETTINGS}`]: answer(stored),
    [`POST ${SETTINGS}`]: answer({
      id: OTHER,
      createdAt: NOW,
      updatedAt: NOW,
    }),
  };
});
afterEach(() => stopHandling());

const button = (label: string) => {
  const found = [...document.querySelectorAll('button')].find(
    ({ textContent, ariaLabel }) => textContent === label || ariaLabel === label
  );
  if (!found) throw new Error(`No button ${label}`);
  return found;
};

describe('a form that stays open after it is saved', () => {
  test('sends what is typed after the save, not what was saved before', async () => {
    await mount(page(<NameForm user={signedIn.user} />));
    for (const name of ['الاسم الثاني', 'الاسم الثالث']) {
      await type('input[name=name]', name);
      await submit();
    }
    expect(writes().map(({ body }) => body.name)).toEqual([
      'الاسم الثاني',
      'الاسم الثالث',
    ]);
  });

  test('empties the passwords on screen', async () => {
    await mount(page(<PasswordSection />));
    await type('input[name=currentPassword]', 'Old-secret-1!');
    await type('input[name=newPassword]', 'New-secret-2!');
    await submit();
    expect(writes().map(({ path }) => path)).toEqual([
      '/api/dash/users/me/change-password',
    ]);
    expect(find<HTMLInputElement>('input[name=currentPassword]').value).toBe(
      ''
    );
    expect(find<HTMLInputElement>('input[name=newPassword]').value).toBe('');
  });
});

test('a phone number changed without a code empties its form', async () => {
  answers['POST /api/dash/users/me/change-phone'] = answer({
    autoVerified: true,
  });
  await mount(page(<PhoneChange userId={ME} />));
  await type('input[name=newPhoneNumber]', '0501234568');
  await type('input[name=currentPassword]', 'Old-secret-1!');
  await submit();
  expect(writes()).toHaveLength(1);
  for (const name of ['newPhoneNumber', 'currentPassword'])
    expect(find<HTMLInputElement>(`input[name=${name}]`).value).toBe('');
});

const FORMS = [
  {
    name: 'user',
    open: () => page(<EditUser />, { id: OTHER }),
    field: 'input[name=name]',
    list: '/dash/users',
  },
  {
    name: 'role',
    open: () => page(<CreatePermission />),
    field: 'input[name=roleName]',
    list: '/dash/permissions',
  },
  {
    name: 'settings',
    open: () => page(<SiteSettings />),
    field: 'input[name=siteTitle]',
    list: '/dash',
  },
];

describe.each(FORMS)('leaving the $name form', ({ open, field, list }) => {
  test('asks once something is typed, and not when it is as it was', async () => {
    await mount(open());
    await settle();
    expect(asksToClose()).toBeFalse();
    const { value } = find<HTMLInputElement>(field);
    await type(field, 'نص آخر');
    expect(asksToClose()).toBeTrue();

    consent = false;
    expect(await go('/dash/elsewhere')).toBeFalse();
    expect(asked).toEqual([MSG_UNSAVED_LEAVE]);
    expect(find<HTMLInputElement>(field).value).toBe('نص آخر');

    await type(field, value);
    expect(asksToClose()).toBeFalse();
    expect(await go('/dash/elsewhere')).toBeTrue();
    expect(asked).toHaveLength(1);
  });

  test('its cancel leaves without a question', async () => {
    await mount(open());
    await settle();
    await type(field, 'نص آخر');
    await click(cancelLink());
    expect(visited).toEqual([list]);
    expect(asked).toEqual([]);
    expect(asksToClose()).toBeFalse();
  });

  test('signing out leaves without a question', async () => {
    // The dashboard renders nothing for a cleared session, then moves on.
    function Dashboard({ isSignedIn }: { isSignedIn: boolean }) {
      useEffect(() => {
        if (!isSignedIn) void go('/dash/sign-in');
      }, [isSignedIn]);
      return isSignedIn ? open() : null;
    }
    const { render } = await mount(<Dashboard isSignedIn />);
    await settle();
    await type(field, 'نص آخر');
    await render(<Dashboard isSignedIn={false} />);
    expect(visited).toEqual(['/dash/sign-in']);
    expect(asked).toEqual([]);
  });

  test('the next form starts with its guard up', async () => {
    const first = await mount(open());
    await settle();
    await click(cancelLink());
    await first.unmount();
    await mount(open());
    await settle();
    await type(field, 'نص آخر');
    expect(asksToClose()).toBeTrue();
  });
});

describe('a save', () => {
  test('goes to the list without a question', async () => {
    await mount(page(<EditUser />, { id: OTHER }));
    await settle();
    await type('input[name=name]', 'اسم آخر');
    await submit();
    expect(writes()).toHaveLength(1);
    expect(visited).toEqual(['/dash/users']);
    expect(asked).toEqual([]);
    expect(asksToClose()).toBeFalse();
  });

  test('that the server refuses keeps the question', async () => {
    delete answers['PUT /api/dash/users/' + OTHER];
    await mount(page(<EditUser />, { id: OTHER }));
    await settle();
    await type('input[name=name]', 'اسم آخر');
    await submit();
    expect(visited).toEqual([]);
    expect(asksToClose()).toBeTrue();
  });

  test('whose answer cannot be read counts as one', async () => {
    answers['PUT /api/dash/users/' + OTHER] = { message: 'تم', data: 'x' };
    await mount(page(<EditUser />, { id: OTHER }));
    await settle();
    await type('input[name=name]', 'اسم آخر');
    await submit();
    expect(visited).toEqual(['/dash/users']);
    expect(asked).toEqual([]);
  });

  test('of the settings, which stay open, is where the next edit starts', async () => {
    await mount(page(<SiteSettings />));
    await settle();
    await type('input[name=siteTitle]', 'عنوان ثان');
    await submit();
    expect(asksToClose()).toBeFalse();

    await type('input[name=siteTitle]', 'عنوان ثالث');
    expect(asksToClose()).toBeTrue();
    await submit();
    expect(writes().map(({ body }) => body.siteTitle)).toEqual([
      'عنوان ثان',
      'عنوان ثالث',
    ]);
    expect(asksToClose()).toBeFalse();
  });

  test('of the settings leaves its rows working', async () => {
    const row = (n: number) => ({
      order: n,
      id: `0199f1d6-3b8a-7c21-9f4e-0f1a2b3c4d${n}0`,
      key: `link-${n}`,
      title: `رابط ${n}`,
      link: `/${n}`,
      showInHeader: false,
      showInFooter: false,
    });
    answers[`GET ${SETTINGS}`] = answer({
      ...stored,
      navLinks: [row(1), row(2)],
    });
    await mount(page(<SiteSettings />));
    await settle();
    await click(button('الروابط'));
    // One panel leaves before the next comes in.
    await settle(900);
    await type('input[name="navLinks.0.title"]', 'أول');
    await submit();
    expect(asksToClose()).toBeFalse();

    await click(button('حذف'));
    expect(asksToClose()).toBeTrue();
    await type('input[name="navLinks.0.title"]', 'ثان');
    await submit();
    expect(writes().map(({ body }) => body.navLinks)).toMatchObject([
      [{ title: 'أول' }, { title: 'رابط 2' }],
      [{ title: 'ثان' }],
    ]);
    expect(asksToClose()).toBeFalse();
  });
});

test('the settings open on a site with no color yet, and take one', async () => {
  answers[`GET ${SETTINGS}`] = answer({ ...stored, primaryColor: null });
  await mount(page(<SiteSettings />));
  await settle();
  const color = 'input[placeholder="اختر لون"]';
  expect(find<HTMLInputElement>(color).value).toBe('');

  await type(color, '#112233');
  await submit();
  expect(writes().at(-1)?.body.primaryColor).toBe('#112233');
});

test('a granted permission alone is something to lose', async () => {
  await mount(page(<CreatePermission />));
  await settle();
  const cell = find('[data-page=users][data-verb=view] [data-nav]');
  await click(cell);
  expect(asksToClose()).toBeTrue();
});

test('two guards ask one question', async () => {
  function Upload() {
    useLeaveGuard(true, 'upload');
    return null;
  }
  await mount(
    page(
      <>
        <Upload />
        <CreatePermission />
      </>
    )
  );
  await settle();
  await type('input[name=roleName]', 'دور');
  expect(await go('/dash/elsewhere')).toBeTrue();
  expect(asked).toEqual(['upload']);
  // The next change is a question of its own.
  await go('/dash/another');
  expect(asked).toHaveLength(2);
});
