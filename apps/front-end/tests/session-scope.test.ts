import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';

import { QueryCache, QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { updatePermission } from '@app/shared/api/permissions';
import { PROBLEM_MEDIA_TYPE, problemBody } from '@app/shared/api/wire';
import { CustomError } from '@app/shared/error-class';
import { REAUTH_REQUIRED_CODE } from '@app/shared/error-codes';
import { MSG_OFFLINE } from '@/constants/messages';

// `lib/env.js` reads these at load; a real build gets them from the environment.
process.env.NEXT_PUBLIC_API_URL ??= 'https://api.test.invalid';
process.env.NEXT_PUBLIC_URL ??= 'http://localhost:3000';

const { api } = await import('@/lib/api/client');
const { dropWithdrawn } = await import('@/lib/api/query-cache');
const { markProving, reauthDialog, settleReauth } =
  await import('@/lib/auth/reauth');
const {
  enterSession,
  onSessionLeave,
  SessionChangedError,
  sessionIdentity,
  sessionSignal,
} = await import('@/lib/auth/session-scope');
const { grantsKey, readGrants } = await import('@/lib/grants');
const { toastError } = await import('@/lib/toast-error');

const ID = '01910000-0000-7000-8000-000000000001';
const NOW = '2026-10-16T09:00:00.000Z';
const ROLE = {
  roleName: 'محرر',
  description: null,
  isActive: true,
  permissions: [],
};

const caught = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

let accounts = 0;
/** Signs a new account in, from whoever was before. */
const switchAccount = () => {
  accounts += 1;
  enterSession(`account-${accounts}`);
};

describe('the session work belongs to', () => {
  test('leaving an account calls off its work; entering one calls off nothing', () => {
    switchAccount();
    const first = sessionSignal();
    enterSession(`account-${accounts}`);
    expect(first.aborted).toBe(false);

    enterSession(null);
    expect(first.aborted).toBe(true);

    const signedOut = sessionSignal();
    switchAccount();
    expect(signedOut.aborted).toBe(false);
    expect(sessionSignal()).toBe(signedOut);

    switchAccount();
    expect(signedOut.aborted).toBe(true);
    expect(sessionSignal().aborted).toBe(false);
  });

  test('the same account signed in again is another sign-in', () => {
    const signedIn = (sessionId: string) =>
      sessionIdentity({
        user: { id: 'shared-admin' },
        session: { id: sessionId },
      });
    enterSession(signedIn('session-1'));
    const first = sessionSignal();
    enterSession(signedIn('session-1'));
    expect(first.aborted).toBe(false);

    enterSession(signedIn('session-2'));
    expect(first.aborted).toBe(true);
    expect(signedIn('session-2')).not.toContain('token');
  });

  test('what belongs to a sign-in is told when it leaves, and only then', () => {
    let left = 0;
    onSessionLeave(() => (left += 1));
    enterSession(null);
    left = 0;

    switchAccount();
    expect(left).toBe(0);
    enterSession(`account-${accounts}`);
    expect(left).toBe(0);
    switchAccount();
    expect(left).toBe(1);
    enterSession(null);
    expect(left).toBe(2);
  });

  test('work called off is never toasted', () => {
    const shown = spyOn(toast, 'error');
    try {
      toastError(new SessionChangedError());
      expect(shown).not.toHaveBeenCalled();
      toastError(new CustomError('m', 500));
      expect(shown).toHaveBeenCalledTimes(1);
    } finally {
      shown.mockRestore();
    }
  });
});

describe('a write the account that sent it outlived', () => {
  const realFetch = globalThis.fetch;
  const realDocument = Reflect.get(globalThis, 'document');
  const realElement = Reflect.get(globalThis, 'HTMLElement');

  beforeAll(() => {
    Reflect.set(globalThis, 'document', { activeElement: null, body: null });
    Reflect.set(globalThis, 'HTMLElement', class {});
  });
  afterAll(() => {
    Reflect.set(globalThis, 'document', realDocument);
    Reflect.set(globalThis, 'HTMLElement', realElement);
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    const open = reauthDialog.getPayload();
    if (open) settleReauth(open, false);
  });

  /** Answers each request with the next of `responses` once `release` is called for it. */
  const serve = (...responses: (() => Response)[]) => {
    const sent: (() => void)[] = [];
    globalThis.fetch = (() => {
      const respond = responses[sent.length] ?? responses.at(-1);
      return new Promise<Response | undefined>((resolve) => {
        sent.push(() => resolve(respond?.()));
      });
    }) as unknown as typeof fetch;
    return sent;
  };
  const answered = async (sent: (() => void)[], count: number) => {
    while (sent.length < count) await Bun.sleep(1);
    sent[count - 1]?.();
  };

  const refusal = () =>
    Response.json(problemBody(401, 'needs proof', REAUTH_REQUIRED_CODE), {
      status: 401,
      headers: { 'content-type': PROBLEM_MEDIA_TYPE },
    });
  const updated = () =>
    Response.json({ message: 'ok', data: { updatedAt: NOW } });
  const forbidden = () =>
    Response.json(problemBody(403, 'no'), {
      status: 403,
      headers: { 'content-type': PROBLEM_MEDIA_TYPE },
    });

  const updateRole = (bookkeeping: { onSuccess?: () => void } = {}) =>
    api(updatePermission, { params: { id: ID }, body: ROLE }, bookkeeping);

  test('a success answered after a switch runs no bookkeeping', async () => {
    switchAccount();
    const sent = serve(updated);
    let patched = false;
    const write = updateRole({ onSuccess: () => (patched = true) });

    switchAccount();
    await answered(sent, 1);

    expect(await caught(() => write)).toBeInstanceOf(SessionChangedError);
    expect(patched).toBe(false);
  });

  test('a refusal answered after a switch is not the new account’s either', async () => {
    switchAccount();
    const sent = serve(forbidden);
    const write = updateRole();

    switchAccount();
    await answered(sent, 1);

    expect(await caught(() => write)).toBeInstanceOf(SessionChangedError);
  });

  test('a write sent signed out finishes for the account that signs in', async () => {
    enterSession(null);
    const sent = serve(updated);
    let patched = false;
    const write = updateRole({ onSuccess: () => (patched = true) });

    switchAccount();
    await answered(sent, 1);

    expect((await write).data.updatedAt).toBe(NOW);
    expect(patched).toBe(true);
  });

  test('an open prompt is declined by a switch and the write is never sent again', async () => {
    switchAccount();
    const sent = serve(refusal, updated);
    const write = updateRole();
    await answered(sent, 1);
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();

    switchAccount();

    expect(request?.settled).toBe(true);
    expect(reauthDialog.getPayload()).toBeNull();
    expect(await caught(() => write)).toBeInstanceOf(SessionChangedError);
    expect(sent).toHaveLength(1);
  });

  test('a proof in flight does not hold the prompt open across a switch', async () => {
    switchAccount();
    const sent = serve(refusal, updated);
    const write = updateRole();
    await answered(sent, 1);
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();
    if (request) markProving(request, true);

    switchAccount();
    // The proof lands for whoever holds the cookie now: still not this write's.
    if (request) settleReauth(request, true);

    expect(await caught(() => write)).toBeInstanceOf(SessionChangedError);
    expect(sent).toHaveLength(1);
  });

  test('a proof made for one account opens no window for the next', async () => {
    switchAccount();
    const first = serve(refusal, updated);
    const proven = updateRole();
    await answered(first, 1);
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();
    // Later than the next write starts, which alone would let it skip the prompt.
    setSystemTime(new Date('2026-10-16T10:00:00.000Z'));
    if (request) settleReauth(request, true);
    await answered(first, 2);
    await proven;

    switchAccount();
    setSystemTime(new Date('2026-10-16T09:00:00.000Z'));
    const second = serve(refusal, updated);
    const write = updateRole();
    setSystemTime();
    await answered(second, 1);

    // The new account is asked, rather than retried on the old one's proof.
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    expect(second).toHaveLength(1);
    const asked = reauthDialog.getPayload();
    if (asked) settleReauth(asked, false);
    expect((await caught(() => write)) as CustomError).toMatchObject({
      code: REAUTH_REQUIRED_CODE,
    });
  });
});

describe('a read the server withdrew', () => {
  const KEY = ['users', 'list'];
  const realFetch = globalThis.fetch;
  // A 401 reads the session again; signed out is the answer.
  beforeEach(() => {
    globalThis.fetch = (() =>
      Promise.resolve(Response.json(null))) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const clientWith = () =>
    new QueryClient({
      queryCache: new QueryCache({ onError: dropWithdrawn }),
      defaultOptions: { queries: { retry: false } },
    });

  const refetchFailing = async (error: Error) => {
    const queryClient = clientWith();
    queryClient.setQueryData(KEY, ['row']);
    await queryClient
      .fetchQuery({
        queryKey: KEY,
        queryFn: () => Promise.reject(error),
        staleTime: 0,
      })
      .catch(() => undefined);
    return queryClient.getQueryCache().find({ queryKey: KEY })?.state;
  };

  test.each([
    ['answered signed out', 401],
    ['refused', 403],
    ['no longer found', 404],
  ])('%s drops what it held and shows the error', async (_, status) => {
    const state = await refetchFailing(new CustomError('m', status));

    expect(state?.data).toBeUndefined();
    expect(state?.status).toBe('error');
    expect((state?.error as CustomError).status).toBe(status);
  });

  test.each([
    ['a request for proof', new CustomError('m', 401, REAUTH_REQUIRED_CODE)],
    ['a server fault', new CustomError('m', 500)],
    ['the network', new CustomError(MSG_OFFLINE, 503)],
    ['a failure without a status', new Error('boom')],
  ])('%s keeps what it held', async (_, error) => {
    const state = await refetchFailing(error);

    expect(state?.data).toEqual(['row']);
    expect(state?.status).toBe('error');
  });

  describe('signed out', () => {
    /** Holds each session read until `answer` is called for it. */
    const holdSessionReads = () => {
      const reads: (() => void)[] = [];
      globalThis.fetch = ((input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.includes('/get-session'))
          return Promise.reject(new Error(`unexpected ${url}`));
        return new Promise<Response>((resolve) => {
          reads.push(() => resolve(Response.json(null)));
        });
      }) as typeof fetch;
      return reads;
    };
    const tick = () => Bun.sleep(5);

    test('reads the session again once, however many reads were refused meanwhile', async () => {
      // Whatever an earlier 401 started has landed.
      await tick();
      const reads = holdSessionReads();
      await Promise.all([
        refetchFailing(new CustomError('m', 401)),
        refetchFailing(new CustomError('m', 401)),
        refetchFailing(new CustomError('m', 401)),
      ]);
      await tick();
      expect(reads).toHaveLength(1);

      reads[0]?.();
      await tick();
      await refetchFailing(new CustomError('m', 401));
      await tick();
      expect(reads).toHaveLength(2);
      reads[1]?.();
      await tick();
    });

    test('a request for proof is not a sign-out', async () => {
      const reads = holdSessionReads();
      await refetchFailing(new CustomError('m', 401, REAUTH_REQUIRED_CODE));
      await refetchFailing(new CustomError('m', 403));
      await tick();
      expect(reads).toHaveLength(0);
    });
  });
});

describe('grantsKey', () => {
  const keyOf = (permissions: Record<string, Record<string, boolean>>) =>
    grantsKey(readGrants({ metadata: { permissions } }));

  test('is equal for the same grants, in any order, with or without denied actions', () => {
    expect(
      keyOf({
        users: { view: true, create: false },
        media: { view: true },
      })
    ).toBe(
      keyOf({
        media: { delete: false, view: true },
        users: { view: true },
        permissions: { view: false },
      })
    );
  });

  test('tells a narrowed grant apart', () => {
    expect(keyOf({ users: { view: true } })).not.toBe(
      keyOf({ users: { viewOwn: true } })
    );
  });
});
