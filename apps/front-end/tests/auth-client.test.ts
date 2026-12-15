import { afterEach, describe, expect, test } from 'bun:test';

import { PROBLEM_MEDIA_TYPE, problemBody } from '@app/shared/api/wire';
import { CustomError } from '@app/shared/error-class';
import { MSG_SERVICE_UNAVAILABLE } from '@app/shared/messages/common';
import { MSG_OFFLINE, MSG_UNEXPECTED_ERROR } from '@/constants/messages';

// `lib/env.js` reads these at load; a real build gets them from the environment.
process.env.NEXT_PUBLIC_API_URL ??= 'https://api.test.invalid';
process.env.NEXT_PUBLIC_URL ??= 'http://localhost:3000';

const { authClient, toAuthError } = await import('@/lib/auth/client');
const { toSessionFailure } = await import('@/lib/auth/use-session');
const { retryAfterMs } = await import('@/lib/api/fetch');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const answer = (respond: () => Response) => {
  globalThis.fetch = (async () => respond()) as unknown as typeof fetch;
};

const offline = () => {
  globalThis.fetch = (async () => {
    throw new TypeError('Failed to fetch');
  }) as unknown as typeof fetch;
};

const caught = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

/** The session as the atom holds it after one check. */
const checkSession = async () => {
  const atom = authClient.$store.atoms.session!;
  await atom.get().refetch();
  return atom.get();
};

describe('auth client transport', () => {
  test('a network failure is the same offline error as the API client', async () => {
    offline();

    const error = await caught(() =>
      authClient.signIn.email({ email: 'a@b.co', password: 'x' })
    );

    expect(error).toBeInstanceOf(CustomError);
    expect((error as CustomError).message).toBe(MSG_OFFLINE);
  });

  test('an abort rethrows as is', async () => {
    const controller = new AbortController();
    controller.abort();
    globalThis.fetch = (async () => {
      throw new DOMException('aborted', 'AbortError');
    }) as unknown as typeof fetch;

    const error = await caught(() =>
      authClient.signIn.email({
        email: 'a@b.co',
        password: 'x',
        fetchOptions: { signal: controller.signal },
      })
    );

    expect(error).toBeInstanceOf(DOMException);
  });

  test('a refusal keeps the server message, status and code', async () => {
    answer(() =>
      Response.json(
        { ...problemBody(403, 'm', 'EMAIL_NOT_VERIFIED'), message: 'm' },
        { status: 403, headers: { 'content-type': PROBLEM_MEDIA_TYPE } }
      )
    );

    const { error } = await authClient.signIn.email({
      email: 'a@b.co',
      password: 'x',
    });
    const failure = toAuthError(error);

    expect([failure.status, failure.code, failure.message]).toEqual([
      403,
      'EMAIL_NOT_VERIFIED',
      'm',
    ]);
  });

  test('a refusal keeps its stated wait, which the body alone would lose', async () => {
    answer(() =>
      Response.json(
        { ...problemBody(503, 'busy'), message: 'busy' },
        {
          status: 503,
          headers: {
            'content-type': PROBLEM_MEDIA_TYPE,
            'Retry-After': '2',
          },
        }
      )
    );

    const { error } = await authClient.signIn.email({
      email: 'a@b.co',
      password: 'x',
    });
    const failure = toAuthError(error);

    expect([failure.status, failure.message, retryAfterMs(failure)]).toEqual([
      503,
      'busy',
      2000,
    ]);
  });

  test('the stated wait survives an engine without Response.json', async () => {
    answer(
      () =>
        new Response(
          JSON.stringify({ ...problemBody(429, 'slow'), message: 'slow' }),
          {
            status: 429,
            headers: { 'content-type': PROBLEM_MEDIA_TYPE, 'Retry-After': '3' },
          }
        )
    );
    const json: unknown = Response.json;
    // As Chrome 88 and Safari 15 have it; Bun's is writable, not deletable.
    if (!Reflect.set(Response, 'json', undefined))
      throw new Error('Response.json could not be removed');
    try {
      const { error } = await authClient.signIn.email({
        email: 'a@b.co',
        password: 'x',
      });
      const failure = toAuthError(error);
      expect([failure.status, failure.message, retryAfterMs(failure)]).toEqual([
        429,
        'slow',
        3000,
      ]);
    } finally {
      Reflect.set(Response, 'json', json);
    }
  });

  test('a refusal without Retry-After carries none', async () => {
    answer(() =>
      Response.json(
        { ...problemBody(503, 'busy'), message: 'busy' },
        { status: 503, headers: { 'content-type': PROBLEM_MEDIA_TYPE } }
      )
    );

    const { error } = await authClient.signIn.email({
      email: 'a@b.co',
      password: 'x',
    });

    expect(toAuthError(error).responseHeaders).toBeUndefined();
  });

  test('a refusal without a body says why', async () => {
    answer(() => new Response('<html>', { status: 502 }));

    const { error } = await authClient.signIn.email({
      email: 'a@b.co',
      password: 'x',
    });

    expect(toAuthError(error).message).toBe(MSG_SERVICE_UNAVAILABLE);
  });

  test('anything else is unexpected, not a guess', () => {
    const original = console.error;
    console.error = () => {};
    try {
      expect(toAuthError('boom').message).toBe(MSG_UNEXPECTED_ERROR);
    } finally {
      console.error = original;
    }
  });
});

describe('session check', () => {
  test('signed out is no failure', async () => {
    answer(() => Response.json(null));

    const session = await checkSession();

    expect(session.data).toBeNull();
    expect(toSessionFailure(session.error)).toBeNull();
  });

  test('a 401 is signed out, not a failure', async () => {
    answer(() => Response.json({ message: 'no' }, { status: 401 }));

    const session = await checkSession();

    expect(session.data).toBeNull();
    expect(toSessionFailure(session.error)).toBeNull();
  });

  test('a server failure is a failure, with its status', async () => {
    answer(() => Response.json({ message: 'down' }, { status: 500 }));

    const session = await checkSession();
    const failure = toSessionFailure(session.error);

    expect(session.data).toBeNull();
    expect([failure?.status, failure?.message]).toEqual([500, 'down']);
  });

  test('a network failure is the offline failure', async () => {
    offline();

    const session = await checkSession();

    expect(toSessionFailure(session.error)?.message).toBe(MSG_OFFLINE);
  });
});
