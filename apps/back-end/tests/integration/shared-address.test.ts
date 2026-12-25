/**
 * An office leaves through one public address. Its people must not spend each
 * other's budget, and nobody may use that to guess passwords, to hammer the
 * session store or to shut a colleague out.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from 'bun:test';
import type { SignedInSession } from '../helpers/session';

import { eq } from 'drizzle-orm';

import { app } from '@/app';
import { db } from '@/db';
import { sessions } from '@/db/schema';

import { BETTER_AUTH_PREFIX } from '@app/shared/api/endpoint';
import { HTTP_STATUS } from '@app/shared/http-status';
import { MSG_TOO_MANY_REQUESTS } from '@app/shared/messages/common';

import { auth } from '@/lib/auth';
import { BETTER_AUTH_ENDPOINTS, SIGN_IN_PEAK } from '@/lib/auth/allowed-paths';
import {
  LOCK_DURATION_SECONDS,
  MAX_FAILED_ATTEMPTS,
} from '@/lib/auth/login-guard';
import { requestSessionKey } from '@/lib/auth/session/read';
import {
  enforceSignInLimits,
  SIGN_IN_ADDRESS_LIMIT,
  SIGN_IN_NAME_LIMIT,
} from '@/lib/auth/sign-in-limits';
import { PUBLIC_ORIGIN } from '@/lib/env';
import {
  allowlistedPathScope,
  PRE_AUTH_LIMIT,
  preAuthScope,
} from '@/lib/http/pre-auth';
import { getRateLimitStore } from '@/lib/rate-limit/store';

import { resetTables } from '../helpers/database';
import { expectAuthError } from '../helpers/expect-body';
import { dropMockedClockWindows } from '../helpers/rate-limit';
import {
  baseHeaders,
  seedUser,
  signIn,
  TEST_IP,
  uniqueEmail,
} from '../helpers/session';
import { resetSqliteStores } from '../helpers/sqlite';
import { recordStatements } from '../helpers/statements';

const OFFICE = 150;
const LIST = '/api/dash/users';
const GET_SESSION = '/api/auth/get-session';
const WRONG = 'Wrong!Passw0rd';

const get = async (
  who: { cookie: string },
  path: string,
  extra: Record<string, string> = {}
) => {
  const { status } = await app.handle(
    new Request(`http://localhost${path}`, {
      headers: baseHeaders({ cookie: who.cookie, ...extra }),
    })
  );
  return status;
};

const signInAs = (
  email: string,
  password: string,
  extra: Record<string, string> = {}
) =>
  app.handle(
    new Request('http://localhost/api/auth/sign-in/email', {
      method: 'POST',
      headers: baseHeaders({ 'content-type': 'application/json', ...extra }),
      body: JSON.stringify({ email, password }),
    })
  );

async function times<T>(count: number, run: () => Promise<T>): Promise<T[]> {
  const found: T[] = [];
  for (let one = 0; one < count; one += 1) found.push(await run());
  return found;
}

const distinct = (statuses: readonly number[]) => [...new Set(statuses)];

/** The count of every limiter row whose scope is `scope`. */
function charged(scope: string): number[] {
  const rows = getRateLimitStore()
    .db.prepare('select key, count from rate_limit')
    .all() as { key: string; count: number }[];
  return rows
    .filter(({ key }) => key.startsWith(`${scope}:`))
    .map(({ count }) => count);
}

const person = async (): Promise<SignedInSession> => signIn(await seedUser());

async function tokenCookie(value: string): Promise<{ cookie: string }> {
  const context = await auth.$context;
  return { cookie: `${context.authCookies.sessionToken.name}=${value}` };
}

/** The session token alone, so nothing answers from the cookie cache. */
async function tokenOnly({
  cookie,
}: SignedInSession): Promise<{ cookie: string }> {
  const context = await auth.$context;
  const { name } = context.authCookies.sessionToken;
  const token = cookie.split('; ').find((pair) => pair.startsWith(`${name}=`));
  if (!token) throw new Error('sign-in set no session token');
  return { cookie: token };
}

beforeAll(async () => {
  await resetTables();
});

/** One fixed window, however long a test takes. */
beforeEach(() => {
  resetSqliteStores();
  setSystemTime(new Date());
});
afterEach(() => {
  setSystemTime();
  dropMockedClockWindows();
});

// The files after this one share the address and its 15 minutes.
afterAll(resetSqliteStores);

describe('people with a session', () => {
  test('an office signs in and works within one minute, and nobody is refused', async () => {
    const people = await times(OFFICE, person);
    const statuses: number[] = [];
    for (const path of [LIST, GET_SESSION, LIST, GET_SESSION])
      for (const one of people) statuses.push(await get(one, path));
    expect(statuses).toHaveLength(4 * OFFICE);
    expect(distinct(statuses)).toEqual([HTTP_STATUS.OK]);
  }, 180_000);

  test('one session that floods spends its own budget, from every address, and nothing past it', async () => {
    const colleague = await person();
    const stolen = await person();
    const addresses = [TEST_IP, '198.51.100.9'];
    const statuses: number[] = [];
    for (let sent = 0; sent < PRE_AUTH_LIMIT + 20; sent += 1)
      statuses.push(
        await get(stolen, LIST, {
          'cf-connecting-ip': addresses[sent % 2] ?? TEST_IP,
        })
      );
    expect(statuses.filter((status) => status === HTTP_STATUS.OK).length).toBe(
      60
    );
    expect(statuses.at(-1)).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    const scope = preAuthScope(LIST);
    expect(charged(`session.${scope}`)).toEqual([PRE_AUTH_LIMIT]);
    expect(charged(`signed-in.${scope}`)).toEqual([
      PRE_AUTH_LIMIT / 2,
      PRE_AUTH_LIMIT / 2,
    ]);
    expect(await get(colleague, LIST)).toBe(HTTP_STATUS.OK);
  }, 60_000);

  test('a made-up token gets the anonymous budget, and spending it stops no colleague', async () => {
    const colleague = await person();
    const forged = await tokenCookie(`forged.${'A'.repeat(43)}=`);
    const statuses = await times(PRE_AUTH_LIMIT + 1, () => get(forged, LIST));
    expect(distinct(statuses.slice(0, PRE_AUTH_LIMIT))).toEqual([
      HTTP_STATUS.UNAUTHORIZED,
    ]);
    expect(statuses.at(-1)).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    expect(charged(preAuthScope(LIST))).toEqual([PRE_AUTH_LIMIT]);
    expect(await get(colleague, LIST)).toBe(HTTP_STATUS.OK);
  }, 60_000);

  const END: Record<string, (ended: SignedInSession) => Promise<unknown>> = {
    'was revoked': (ended) =>
      db.delete(sessions).where(eq(sessions.userId, ended.user.userId)),
    expired: (ended) =>
      db
        .update(sessions)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(sessions.userId, ended.user.userId)),
    'signed out': (ended) =>
      app.handle(
        new Request('http://localhost/api/auth/sign-out', {
          method: 'POST',
          headers: baseHeaders({
            cookie: ended.cookie,
            origin: PUBLIC_ORIGIN,
          }),
        })
      ),
  };
  test.each(
    Object.keys(END).flatMap((how) =>
      [LIST, GET_SESSION].map((path) => [how, path] as const)
    )
  )(
    'the token of a session that %s is read once, then counted as anonymous on %s',
    async (how, path) => {
      const ended = await person();
      await END[how]?.(ended);
      const dead = await tokenOnly(ended);
      const headers = new Headers(baseHeaders(dead));
      expect(await requestSessionKey(headers)).not.toBeNull();
      await get(dead, path);
      expect(await requestSessionKey(headers)).toBeNull();

      const scope =
        path === LIST ? preAuthScope(path) : allowlistedPathScope(path);
      expect(charged(scope)).toEqual([]);
      await get(dead, path);
      expect(charged(scope)).toEqual([1]);
      expect(charged(`session.${scope}`)).toEqual([1]);
    }
  );

  test('telling a session from a stranger reads no table', async () => {
    const one = await person();
    const recorder = recordStatements();
    const key = await requestSessionKey(
      new Headers(baseHeaders({ cookie: one.cookie }))
    ).finally(recorder.stop);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(recorder.statements).toEqual([]);
  });

  test('a session counts by itself only where it is what the path answers to', async () => {
    const one = await person();
    const counted: string[] = [];
    for (const { path, methods, session } of BETTER_AUTH_ENDPOINTS) {
      if (path === '/sign-out') continue;
      await app.handle(
        new Request(`http://localhost${BETTER_AUTH_PREFIX}${path}`, {
          method: methods[0],
          headers: baseHeaders({ cookie: one.cookie }),
        })
      );
      const scope = allowlistedPathScope(`${BETTER_AUTH_PREFIX}${path}`);
      const bySession = charged(`session.${scope}`).length > 0;
      expect(charged(scope).length > 0).toBe(!bySession);
      expect([path, bySession]).toEqual([
        path,
        session === 'session' || session === 'optional',
      ]);
      if (bySession) counted.push(path);
    }
    expect(counted).toContain('/get-session');
  }, 60_000);
});

describe('signing in', () => {
  test('an office fits in one minute, and a session buys nobody more tries', async () => {
    const { cookie } = await person();
    const statuses = await times(SIGN_IN_PEAK, async () => {
      const { status } = await signInAs(uniqueEmail(), WRONG, {
        cookie,
        origin: PUBLIC_ORIGIN,
      });
      return status;
    });
    // The last is one past the peak, the sign-in above being the first.
    expect(distinct(statuses.slice(0, -1))).toEqual([HTTP_STATUS.UNAUTHORIZED]);
    expect(statuses.at(-1)).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
  }, 120_000);

  test('one name runs out from any number of addresses, alike with and without an account', async () => {
    const colleague = await seedUser();
    const { email: held } = await seedUser();
    for (const name of [uniqueEmail(), held]) {
      let host = 0;
      const statuses = await times(SIGN_IN_NAME_LIMIT, async () => {
        host += 1;
        const { status } = await signInAs(name, WRONG, {
          'cf-connecting-ip': `198.51.100.${host}`,
        });
        return status;
      });
      expect(distinct(statuses)).toEqual([HTTP_STATUS.UNAUTHORIZED]);
      const refused = await signInAs(name, WRONG);
      expect(refused.headers.get('retry-after')).not.toBeNull();
      await expectAuthError(
        refused,
        HTTP_STATUS.TOO_MANY_REQUESTS,
        MSG_TOO_MANY_REQUESTS
      );
    }
    const entered = await signInAs(colleague.email, colleague.password);
    expect(entered.status).toBe(HTTP_STATUS.OK);
  }, 60_000);

  test('a stranger who spends a name keeps its owner out no longer than the lock does', async () => {
    const owner = await seedUser();
    // The worst moment: the last second of one window and the first of the next.
    const windowMs = LOCK_DURATION_SECONDS * 1000;
    const edge = Math.ceil(Date.now() / windowMs) * windowMs;
    const strangers = () =>
      times(SIGN_IN_NAME_LIMIT, () =>
        signInAs(owner.email, WRONG, { 'cf-connecting-ip': '198.51.100.7' })
      );
    setSystemTime(new Date(edge - 1000));
    await strangers();
    setSystemTime(new Date(edge));
    await strangers();
    const during = await signInAs(owner.email, owner.password);
    expect(during.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);

    setSystemTime(new Date(edge + windowMs + 1000));
    const entered = await signInAs(owner.email, owner.password);
    expect(entered.status).toBe(HTTP_STATUS.OK);
  }, 60_000);

  test('one password on many names runs out, however slowly it goes', async () => {
    const headers = new Headers(baseHeaders());
    await times(SIGN_IN_ADDRESS_LIMIT, () =>
      enforceSignInLimits(headers, uniqueEmail())
    );
    const next = await seedUser();
    const refused = await signInAs(next.email, next.password);
    expect(refused.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    // From elsewhere the name was never spent.
    const entered = await signInAs(next.email, next.password, {
      'cf-connecting-ip': '198.51.100.8',
    });
    expect(entered.status).toBe(HTTP_STATUS.OK);
  }, 60_000);

  test('hammering one name leaves its office most of the address budget', async () => {
    const headers = new Headers(baseHeaders());
    const name = uniqueEmail();
    let refusals = 0;
    await times(SIGN_IN_ADDRESS_LIMIT, () =>
      enforceSignInLimits(headers, name).catch(() => {
        refusals += 1;
      })
    );
    expect(refusals).toBe(SIGN_IN_ADDRESS_LIMIT - SIGN_IN_NAME_LIMIT);
    expect(charged('sign-in.address')).toEqual([SIGN_IN_NAME_LIMIT]);
  });

  test('wrong passwords still lock the account, whoever sends them', async () => {
    const one = await seedUser();
    await times(MAX_FAILED_ATTEMPTS, () => signInAs(one.email, WRONG));
    const { status } = await signInAs(one.email, one.password);
    expect(status).toBe(HTTP_STATUS.UNAUTHORIZED);
  });
});
