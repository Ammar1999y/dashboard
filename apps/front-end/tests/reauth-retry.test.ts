import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';

import * as betterAuth from '@app/shared/api/better-auth';
import { updatePermission } from '@app/shared/api/permissions';
import { changePassword, deleteUser } from '@app/shared/api/users';
import { PROBLEM_MEDIA_TYPE, problemBody } from '@app/shared/api/wire';
import { CustomError } from '@app/shared/error-class';
import {
  INVALID_RESPONSE_CODE,
  REAUTH_REQUIRED_CODE,
} from '@app/shared/error-codes';
import { CAPTCHA_HEADER } from '@app/shared/validation/auth';
import {
  MSG_REAUTH_PROVEN_RESUBMIT,
  MSG_SAVED_NOT_SHOWN,
} from '@/constants/messages';

// `lib/env.js` reads these at load; a real build gets them from the environment.
process.env.NEXT_PUBLIC_API_URL ??= 'https://api.test.invalid';
process.env.NEXT_PUBLIC_URL ??= 'http://localhost:3000';

const { isReauthRequired, REAUTH_PROVEN_RESUBMIT_CODE, retryAfterReauth } =
  await import('@/lib/api/reauth-retry');
const { markProving, reauthDialog, requestReauth, settleReauth, withReauth } =
  await import('@/lib/auth/reauth');
const { COMMITTED_CODE } = await import('@/lib/api/mutation');
const { api } = await import('@/lib/api/client');
const { authClient } = await import('@/lib/auth/client');

const ID = '01910000-0000-7000-8000-000000000001';
const OTHER_ID = '01910000-0000-7000-8000-000000000002';
const NOW = '2026-10-16T09:00:00.000Z';
const { retryAfterMs } = await import('@/lib/api/fetch');
const { takeSentCaptcha, withCaptcha } = await import('@/lib/auth/captcha');

const refused = () => new CustomError('needs proof', 401, REAUTH_REQUIRED_CODE);

const caught = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

/** An `attempt` answering `outcomes` in turn, counting its calls. */
const attempts = (...outcomes: (() => unknown)[]) => {
  let calls = 0;
  return {
    run: async () => {
      const outcome = outcomes[calls] ?? outcomes.at(-1);
      calls += 1;
      return outcome?.();
    },
    get calls() {
      return calls;
    },
  };
};

const fail = (error: unknown) => () => {
  throw error;
};

const prompting = (answer: boolean) => {
  const state = { calls: 0 };
  return {
    state,
    prompt: async () => {
      state.calls += 1;
      return answer;
    },
  };
};

describe('isReauthRequired', () => {
  test('is the 401 carrying the code, and nothing else', () => {
    expect(isReauthRequired(refused())).toBe(true);
    expect(
      isReauthRequired(new CustomError('m', 403, REAUTH_REQUIRED_CODE))
    ).toBe(false);
    expect(isReauthRequired(new CustomError('m', 401))).toBe(false);
    expect(
      isReauthRequired(new CustomError('m', 401, 'EMAIL_NOT_VERIFIED'))
    ).toBe(false);
    expect(isReauthRequired(new CustomError('m', 503))).toBe(false);
    expect(isReauthRequired(new Error(REAUTH_REQUIRED_CODE))).toBe(false);
  });
});

describe('retryAfterReauth', () => {
  test('an attempt that succeeds never prompts', async () => {
    const work = attempts(() => 'done');
    const { prompt, state } = prompting(true);

    expect(await retryAfterReauth(work.run, { prompt })).toBe('done');
    expect([work.calls, state.calls]).toEqual([1, 0]);
  });

  test('a refusal prompts, and a proof retries the same attempt once', async () => {
    const work = attempts(fail(refused()), () => 'done');
    const { prompt, state } = prompting(true);

    expect(await retryAfterReauth(work.run, { prompt })).toBe('done');
    expect([work.calls, state.calls]).toEqual([2, 1]);
  });

  test('a single-use request is not sent again after a proof: the caller resubmits', async () => {
    const work = attempts(fail(refused()), () => 'done');
    const { prompt, state } = prompting(true);

    const error = await caught(() =>
      retryAfterReauth(work.run, { prompt, singleUse: true })
    );

    expect(error).toBeInstanceOf(CustomError);
    expect([
      (error as CustomError).code,
      (error as CustomError).message,
    ]).toEqual([REAUTH_PROVEN_RESUBMIT_CODE, MSG_REAUTH_PROVEN_RESUBMIT]);
    expect([work.calls, state.calls]).toEqual([1, 1]);
  });

  test('a declined prompt rethrows the refusal and never retries', async () => {
    const first = refused();
    const work = attempts(fail(first), () => 'done');
    const { prompt, state } = prompting(false);

    expect(await caught(() => retryAfterReauth(work.run, { prompt }))).toBe(
      first
    );
    expect([work.calls, state.calls]).toEqual([1, 1]);
  });

  test('a declined prompt rethrows the refusal of a single-use request too', async () => {
    const first = refused();
    const work = attempts(fail(first), () => 'done');
    const { prompt } = prompting(false);

    expect(
      await caught(() =>
        retryAfterReauth(work.run, { prompt, singleUse: true })
      )
    ).toBe(first);
    expect(work.calls).toBe(1);
  });

  test('a second refusal goes to the caller, without a second prompt', async () => {
    const second = refused();
    const work = attempts(fail(refused()), fail(second));
    const { prompt, state } = prompting(true);

    expect(await caught(() => retryAfterReauth(work.run, { prompt }))).toBe(
      second
    );
    expect([work.calls, state.calls]).toEqual([2, 1]);
  });

  test.each([
    ['a 403 with the code', new CustomError('m', 403, REAUTH_REQUIRED_CODE)],
    ['a signed-out 401', new CustomError('m', 401)],
    ['a wrong password', new CustomError('m', 401, '__')],
    ['an offline failure', new CustomError('m', 503)],
    ['a committed write', new CustomError('m', 500, COMMITTED_CODE)],
    ['a plain error', new Error('boom')],
  ])('%s is never retried and never prompts', async (_, error) => {
    const work = attempts(fail(error), () => 'done');
    const { prompt, state } = prompting(true);

    expect(await caught(() => retryAfterReauth(work.run, { prompt }))).toBe(
      error
    );
    expect([work.calls, state.calls]).toEqual([1, 0]);
  });

  test('an abort before the prompt skips it and the retry', async () => {
    const controller = new AbortController();
    const work = attempts(
      () => {
        controller.abort();
        throw refused();
      },
      () => 'done'
    );
    const { prompt, state } = prompting(true);

    const error = await caught(() =>
      retryAfterReauth(work.run, { prompt, signal: controller.signal })
    );

    expect(error).toBeInstanceOf(DOMException);
    expect([work.calls, state.calls]).toEqual([1, 0]);
  });

  test('an abort during the prompt rejects at once and never retries', async () => {
    const controller = new AbortController();
    const work = attempts(fail(refused()), () => 'done');
    const answered = { settle: (_: boolean) => {} };
    const prompt = () =>
      new Promise<boolean>((resolve) => {
        answered.settle = resolve;
        queueMicrotask(() => controller.abort());
      });

    const error = await caught(() =>
      retryAfterReauth(work.run, { prompt, signal: controller.signal })
    );
    answered.settle(true);

    expect(error).toBeInstanceOf(DOMException);
    expect(work.calls).toBe(1);
  });

  test('an abort between the proof and the retry never retries', async () => {
    const controller = new AbortController();
    const work = attempts(fail(refused()), () => 'done');
    const prompt = async () => {
      controller.abort();
      return true;
    };

    const error = await caught(() =>
      retryAfterReauth(work.run, { prompt, signal: controller.signal })
    );

    expect(error).toBeInstanceOf(DOMException);
    expect(work.calls).toBe(1);
  });

  test('a proof that landed while the attempt was in flight needs no prompt of its own', async () => {
    let started = 0;
    const prompts: number[] = [];
    const run = async () => {
      started += 1;
      if (started === 1) throw refused();
      return 'done';
    };

    const result = await retryAfterReauth(run, {
      prompt: async (startedAt) => {
        prompts.push(startedAt);
        return true;
      },
    });

    expect(result).toBe('done');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toBeLessThanOrEqual(Date.now());
  });
});

describe('the prompt', () => {
  const realDocument = Reflect.get(globalThis, 'document');
  const realElement = Reflect.get(globalThis, 'HTMLElement');

  // `createDialog` remembers the focused element to give focus back to.
  beforeAll(() => {
    Reflect.set(globalThis, 'document', { activeElement: null, body: null });
    Reflect.set(globalThis, 'HTMLElement', class {});
  });
  afterAll(() => {
    Reflect.set(globalThis, 'document', realDocument);
    Reflect.set(globalThis, 'HTMLElement', realElement);
  });
  afterEach(() => {
    const open = reauthDialog.getPayload();
    if (open) settleReauth(open, false);
  });

  test('concurrent callers share one prompt and one answer', async () => {
    const first = requestReauth();
    const second = requestReauth();
    const request = reauthDialog.getPayload();

    expect(first).toBe(second);
    expect(request).not.toBeNull();
    if (request) settleReauth(request, true);

    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(reauthDialog.getPayload()).toBeNull();
  });

  test('a declined prompt answers every caller false, and the next call asks again', async () => {
    const first = requestReauth();
    const request = reauthDialog.getPayload();
    if (request) settleReauth(request, false);
    expect(await first).toBe(false);

    const next = requestReauth();
    expect(next).not.toBe(first);
    expect(reauthDialog.getPayload()).not.toBe(request);
  });

  test('a late settle of a finished request changes nothing', async () => {
    const first = requestReauth();
    const request = reauthDialog.getPayload();
    if (!request) throw new Error('the prompt did not open');
    settleReauth(request, false);
    expect(await first).toBe(false);

    const next = requestReauth();
    settleReauth(request, true);

    expect(reauthDialog.getPayload()).not.toBeNull();
    const current = reauthDialog.getPayload();
    if (current) settleReauth(current, true);
    expect(await next).toBe(true);
  });

  test('a proof by another caller while this request was in flight answers it without a prompt', async () => {
    let started = 0;
    const run = async () => {
      started += 1;
      if (started > 1) return 'done';
      await Bun.sleep(5);
      const request = reauthDialog.getPayload();
      if (request) settleReauth(request, true);
      throw refused();
    };
    const other = requestReauth();

    const result = await withReauth(run);

    expect(await other).toBe(true);
    expect(result).toBe('done');
    expect(reauthDialog.getPayload()).toBeNull();
  });
});

describe('api', () => {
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

  interface Sent {
    method: string | undefined;
    body: BodyInit | null | undefined;
    headers: Headers;
  }

  const serve = (...responses: (() => Response)[]) => {
    const sent: Sent[] = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      sent.push({
        method: init?.method,
        body: init?.body,
        headers: new Headers(init?.headers),
      });
      const respond = responses[sent.length - 1] ?? responses.at(-1);
      return respond?.();
    }) as typeof fetch;
    return sent;
  };

  const refusal = () =>
    Response.json(problemBody(401, 'needs proof', REAUTH_REQUIRED_CODE), {
      status: 401,
      headers: { 'content-type': PROBLEM_MEDIA_TYPE },
    });
  const updated = () =>
    Response.json({ message: 'ok', data: { updatedAt: NOW } });
  const deleted = () => Response.json({ message: 'ok', data: null });

  const ROLE = {
    roleName: 'محرر',
    description: null,
    isActive: true,
    permissions: [],
  };
  const updateRole = (options?: { signal?: AbortSignal }) =>
    api(updatePermission, { params: { id: ID }, body: ROLE }, options);
  const removeUser = (id = ID, signal?: AbortSignal) =>
    api(deleteUser, { params: { id } }, { signal });

  /** Answers the prompt once it has opened, as the dialog would. */
  const answerPrompt = async (proven: boolean) => {
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();
    if (request) settleReauth(request, proven);
  };

  test('a refused JSON write prompts and is sent again, once, as it was', async () => {
    const sent = serve(refusal, updated);
    const write = updateRole();
    await answerPrompt(true);

    const result = await write;

    expect(result.data).toEqual({ updatedAt: NOW });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body).toBe(sent[0]?.body);
    expect(sent[1]?.body).toBe(JSON.stringify(ROLE));
    expect(sent[1]?.headers.get('content-type')).toBe('application/json');
  });

  test('a refused write that spent a captcha token is not sent again: the form resubmits', async () => {
    const sent = serve(refusal, deleted);
    const write = api(
      changePassword,
      { body: { currentPassword: 'Admin@1234', newPassword: 'Admin@12345' } },
      { captcha: 'token' }
    );
    await answerPrompt(true);

    const error = await caught(() => write);

    expect((error as CustomError).code).toBe(REAUTH_PROVEN_RESUBMIT_CODE);
    expect(sent).toHaveLength(1);
    expect(reauthDialog.getPayload()).toBeNull();
  });

  test('a declined prompt on a captcha write rethrows the server’s refusal', async () => {
    const sent = serve(refusal, deleted);
    const write = api(
      changePassword,
      { body: { currentPassword: 'Admin@1234', newPassword: 'Admin@12345' } },
      { captcha: 'token' }
    );
    await answerPrompt(false);

    const error = await caught(() => write);

    expect((error as CustomError).code).toBe(REAUTH_REQUIRED_CODE);
    expect(sent).toHaveLength(1);
  });

  test('a declined prompt fails with the server’s refusal after one request', async () => {
    const sent = serve(refusal, deleted);
    const write = removeUser();
    await answerPrompt(false);

    const error = await caught(() => write);

    expect(error).toBeInstanceOf(CustomError);
    expect([
      (error as CustomError).status,
      (error as CustomError).code,
      (error as CustomError).message,
    ]).toEqual([401, REAUTH_REQUIRED_CODE, 'needs proof']);
    expect(sent).toHaveLength(1);
  });

  test('a second refusal after the proof is the caller’s, not a second prompt', async () => {
    const sent = serve(refusal, refusal);
    const write = removeUser();
    await answerPrompt(true);

    const error = await caught(() => write);

    expect((error as CustomError).code).toBe(REAUTH_REQUIRED_CODE);
    expect(sent).toHaveLength(2);
    expect(reauthDialog.getPayload()).toBeNull();
  });

  test('an abort while the prompt is open ends the write without a retry', async () => {
    const sent = serve(refusal, deleted);
    const controller = new AbortController();
    const write = removeUser(ID, controller.signal);
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    controller.abort();

    expect(await caught(() => write)).toBeInstanceOf(DOMException);
    expect(reauthDialog.getPayload()).toBeNull();
    expect(sent).toHaveLength(1);
  });

  test('the prompt outlives one caller that aborts while another still waits', async () => {
    serve(refusal);
    const controller = new AbortController();
    const aborted = removeUser(ID, controller.signal);
    const waiting = removeUser(OTHER_ID);
    while (reauthDialog.getPayload()?.waiters !== 2) await Bun.sleep(1);
    controller.abort();

    expect(await caught(() => aborted)).toBeInstanceOf(DOMException);
    const request = reauthDialog.getPayload();
    expect(request).not.toBeNull();
    if (request) settleReauth(request, false);
    expect(await caught(() => waiting)).toBeInstanceOf(CustomError);
  });

  test('an abort during a proof leaves the prompt to finish it', async () => {
    serve(refusal);
    const controller = new AbortController();
    const write = removeUser(ID, controller.signal);
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();
    if (request) markProving(request, true);
    controller.abort();

    expect(await caught(() => write)).toBeInstanceOf(DOMException);
    expect(reauthDialog.getPayload()).toBe(request);
  });

  test.each([
    ['a 403', 403, undefined],
    ['a signed-out 401', 401, undefined],
    ['a wrong password', 401, '__'],
    ['a server fault', 500, undefined],
  ])('%s never prompts', async (_, status, code) => {
    const sent = serve(() =>
      Response.json(problemBody(status, 'm', code), {
        status,
        headers: { 'content-type': PROBLEM_MEDIA_TYPE },
      })
    );

    const error = await caught(() => updateRole());

    expect((error as CustomError).status).toBe(status);
    expect(sent).toHaveLength(1);
    expect(reauthDialog.getPayload()).toBeNull();
  });

  test('a write whose answer is unreadable is committed, never retried', async () => {
    const sent = serve(() => new Response('', { status: 200 }));

    const error = await caught(() => updateRole());

    expect((error as CustomError).code).toBe(COMMITTED_CODE);
    expect(sent).toHaveLength(1);
  });
});

describe('api() on a Better Auth plugin entry', () => {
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

  const serve = (...responses: (() => Response)[]) => {
    const sent: { url: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      sent.push({
        url: String(input instanceof Request ? input.url : input),
        body: init?.body,
      });
      const respond = responses[sent.length - 1] ?? responses.at(-1);
      return respond?.();
    }) as typeof fetch;
    return sent;
  };

  const authProblem = (status: number, message: string, code: string) =>
    Response.json(
      { ...problemBody(status, message, code), message },
      { status, headers: { 'content-type': PROBLEM_MEDIA_TYPE } }
    );
  const refusal = () => authProblem(401, 'needs proof', REAUTH_REQUIRED_CODE);
  const defaultSet = () => Response.json({ data: { defaultMethod: 'totp' } });
  const removed = () =>
    Response.json({ message: 'ok', data: { removedMethod: 'totp' } });

  const setDefault = () =>
    api(betterAuth.setDefaultTwoFactorMethod, { body: { method: 'totp' } });

  test('reads the answer whole, with or without a message', async () => {
    serve(defaultSet, () => Response.json({ message: 'done' }));

    const set = await setDefault();
    const disabled = await api(betterAuth.disableTwoFactor, { body: {} });

    expect(set).toEqual({ data: { defaultMethod: 'totp' } });
    expect(disabled).toEqual({ message: 'done' });
  });

  test('a refusal on an entry with `policy.reauth` prompts and the request is sent again', async () => {
    const sent = serve(refusal, removed);
    const write = api(betterAuth.disableTwoFactorMethod, {
      body: { method: 'totp' },
    });
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();
    if (request) settleReauth(request, true);

    const result = await write;

    expect(result.data.removedMethod).toBe('totp');
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body).toBe(sent[0]?.body);
  });

  test('an entry without `policy.reauth` never prompts', async () => {
    const sent = serve(refusal, defaultSet);

    const error = await caught(setDefault);

    expect((error as CustomError).code).toBe(REAUTH_REQUIRED_CODE);
    expect(reauthDialog.getPayload()).toBeNull();
    expect(sent).toHaveLength(1);
  });

  test('a POST without a body sends none', async () => {
    const sent = serve(() => Response.json({ data: { trusted: true } }));

    await api(betterAuth.trustCurrentDevice);

    expect(sent[0]?.body).toBeUndefined();
  });

  test('onSuccess runs with the whole answer, and one that throws makes a committed write', async () => {
    serve(defaultSet);
    const seen: unknown[] = [];

    await api(
      betterAuth.setDefaultTwoFactorMethod,
      { body: { method: 'totp' } },
      { onSuccess: (data) => void seen.push(data) }
    );
    const error = await caught(() =>
      api(
        betterAuth.setDefaultTwoFactorMethod,
        { body: { method: 'totp' } },
        {
          onSuccess: () => {
            throw new Error('cache');
          },
        }
      )
    );

    expect(seen).toEqual([{ data: { defaultMethod: 'totp' } }]);
    expect((error as CustomError).code).toBe(COMMITTED_CODE);
  });

  test('onUnreadAnswer runs for an unreadable POST answer, which still rejects as committed', async () => {
    serve(() => Response.json({ unexpected: true }));
    const ran: string[] = [];

    const error = await caught(() =>
      api(
        betterAuth.setDefaultTwoFactorMethod,
        { body: { method: 'totp' } },
        {
          onSuccess: () => void ran.push('success'),
          onUnreadAnswer: () => void ran.push('unread'),
        }
      )
    );

    expect((error as CustomError).code).toBe(COMMITTED_CODE);
    expect(ran).toEqual(['unread']);
  });

  test('a refusal runs neither', async () => {
    serve(() => authProblem(403, 'no', '__'));
    const ran: string[] = [];

    await caught(() =>
      api(
        betterAuth.disableTwoFactor,
        { body: {} },
        {
          onSuccess: () => void ran.push('success'),
          onUnreadAnswer: () => void ran.push('unread'),
        }
      )
    );

    expect(ran).toEqual([]);
  });

  test('a declined prompt fails with the server’s status, code and message', async () => {
    const sent = serve(refusal, removed);
    const write = api(betterAuth.disableTwoFactor, { body: {} });
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();
    if (request) settleReauth(request, false);

    const error = await caught(() => write);

    expect([
      (error as CustomError).status,
      (error as CustomError).code,
      (error as CustomError).message,
    ]).toEqual([401, REAUTH_REQUIRED_CODE, 'needs proof']);
    expect(sent).toHaveLength(1);
  });

  test('a 403 never prompts', async () => {
    serve(() => authProblem(403, 'no', '__'));

    const error = await caught(() =>
      api(betterAuth.disableTwoFactor, { body: {} })
    );

    expect((error as CustomError).status).toBe(403);
    expect(reauthDialog.getPayload()).toBeNull();
  });

  test('an unreadable answer is a committed write on a POST and invalid on a GET', async () => {
    serve(() => Response.json({ unexpected: true }));

    const post = await caught(setDefault);
    const get = await caught(() => api(betterAuth.reauthMethods));

    expect([(post as CustomError).code, (post as CustomError).message]).toEqual(
      [COMMITTED_CODE, MSG_SAVED_NOT_SHOWN]
    );
    expect((get as CustomError).code).toBe(INVALID_RESPONSE_CODE);
  });

  test('a refusal keeps its `Retry-After`, which a resend countdown reads', async () => {
    serve(() =>
      Response.json(
        { ...problemBody(429, 'انتظر', '__'), message: 'انتظر' },
        {
          status: 429,
          headers: { 'content-type': PROBLEM_MEDIA_TYPE, 'Retry-After': '42' },
        }
      )
    );

    const error = (await caught(() =>
      api(betterAuth.twoFactorOtpSend, { body: {} })
    )) as CustomError;

    expect([error.status, error.message]).toEqual([429, 'انتظر']);
    expect(retryAfterMs(error)).toBe(42_000);
  });

  test('a body without the `data` its entry publishes is unreadable', async () => {
    serve(() => Response.json({ message: 'ok' }));

    const get = await caught(() => api(betterAuth.reauthMethods));

    expect((get as CustomError).code).toBe(INVALID_RESPONSE_CODE);
  });

  test('the server’s invalid_response is a committed write on a POST and stays itself on a GET', async () => {
    serve(() => authProblem(500, 'خطأ', INVALID_RESPONSE_CODE));
    const ran: string[] = [];

    const post = await caught(() =>
      api(
        betterAuth.setDefaultTwoFactorMethod,
        { body: { method: 'totp' } },
        { onUnreadAnswer: () => void ran.push('unread') }
      )
    );
    const get = await caught(() => api(betterAuth.reauthMethods));

    expect((post as CustomError).code).toBe(COMMITTED_CODE);
    expect(ran).toEqual(['unread']);
    expect((get as CustomError).code).toBe(INVALID_RESPONSE_CODE);
  });

  describe('an entry that `changesSession`', () => {
    // `listen` has no unsubscribe and also fires once when it subscribes, so
    // each test counts what its own calls add.
    let signals = 0;
    beforeAll(() => {
      authClient.$store.listen('$sessionSignal', () => {
        signals += 1;
      });
    });
    const signalled = async (run: () => Promise<unknown>) => {
      const before = signals;
      await caught(run).catch(() => undefined);
      return signals - before;
    };

    test('reads the session again after a success, even an unreadable one', async () => {
      serve(() => Response.json({ unexpected: true }));

      const count = await signalled(() =>
        api(betterAuth.twoFactorPasskeyVerify, { body: { response: {} } })
      );

      expect(count).toBe(1);
    });

    test('not after a refusal, nor after an entry that does not', async () => {
      serve(() => authProblem(401, 'no', '__'), defaultSet);

      const refused = await signalled(() =>
        api(betterAuth.twoFactorPasskeyVerify, { body: { response: {} } })
      );
      const before = signals;
      await setDefault();

      expect([refused, signals - before]).toEqual([0, 0]);
    });
  });
});

describe('withCaptcha', () => {
  test('moves the token to its header and leaves the rest of the body', () => {
    expect(withCaptcha({ email: 'a@b.co', captcha: 'token' })).toEqual({
      data: { email: 'a@b.co' },
      headers: { [CAPTCHA_HEADER]: 'token' },
    });
  });

  test('a token is reported as sent once, and only when a request was built with it', () => {
    expect(takeSentCaptcha('unused')).toBe(false);

    withCaptcha({ captcha: 'spent' });

    expect(takeSentCaptcha('spent')).toBe(true);
    expect(takeSentCaptcha('spent')).toBe(false);
  });
});
