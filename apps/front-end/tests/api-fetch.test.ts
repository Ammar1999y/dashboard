import { afterEach, describe, expect, test } from 'bun:test';

import { listRoles, updateSelf } from '@app/shared/api/users';
import { PROBLEM_MEDIA_TYPE, problemBody } from '@app/shared/api/wire';
import { CustomError } from '@app/shared/error-class';
import { INVALID_RESPONSE_CODE } from '@app/shared/error-codes';
import {
  MSG_BODY_TOO_LARGE,
  MSG_SERVICE_UNAVAILABLE,
  MSG_TOO_MANY_REQUESTS,
} from '@app/shared/messages/common';
import {
  MSG_OFFLINE,
  MSG_SAVED_NOT_SHOWN,
  MSG_UNEXPECTED_ERROR,
} from '@/constants/messages';

// `lib/env.js` reads these at load; a real build gets them from the environment.
process.env.NEXT_PUBLIC_API_URL ??= 'https://api.test.invalid';
process.env.NEXT_PUBLIC_URL ??= 'http://localhost:3000';

const { fetchOnline, retryAfterMs } = await import('@/lib/api/fetch');
const { api } = await import('@/lib/api/client');
const { COMMITTED_CODE } = await import('@/lib/api/mutation');

const NOW = '2026-10-16T09:00:00.000Z';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const answer = (
  respond: (init?: RequestInit) => Response | Promise<Response>
) => {
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) =>
    respond(init)) as typeof fetch;
};

const problem = (
  status: number,
  detail: string,
  code?: string,
  headers?: Record<string, string>
) =>
  Response.json(problemBody(status, detail, code), {
    status,
    headers: { ...headers, 'content-type': PROBLEM_MEDIA_TYPE },
  });

const html = (status: number) =>
  new Response('<html>error</html>', {
    status,
    headers: { 'Content-Type': 'text/html' },
  });

const caught = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

const failureOf = async (run: () => Promise<unknown>) => {
  const error = await caught(run);
  expect(error).toBeInstanceOf(CustomError);
  return error as CustomError;
};

interface RenameOptions {
  signal?: AbortSignal;
  onSuccess?: (data: { updatedAt: string }) => void;
  onUnreadAnswer?: () => void;
}

const read = (signal?: AbortSignal) => api(listRoles, undefined, { signal });
const rename = (options: RenameOptions = {}) =>
  api(updateSelf, { body: { name: 'x' } }, options);

describe('a write', () => {
  test.each([
    ['an empty 200', () => new Response('', { status: 200 })],
    ['an HTML 200', () => new Response('<html>', { status: 200 })],
    ['a JSON null 200', () => new Response('null', { status: 200 })],
  ])(
    '%s is a committed write, never a retryable failure',
    async (_, respond) => {
      answer(respond);
      let ranOnSuccess = false;
      let ranOnUnreadAnswer = false;

      const error = await failureOf(() =>
        rename({
          onSuccess: () => {
            ranOnSuccess = true;
          },
          onUnreadAnswer: () => {
            ranOnUnreadAnswer = true;
          },
        })
      );

      expect(error.code).toBe(COMMITTED_CODE);
      expect(error.message).toBe(MSG_SAVED_NOT_SHOWN);
      expect(ranOnSuccess).toBe(false);
      expect(ranOnUnreadAnswer).toBe(true);
    }
  );

  test('a throwing onUnreadAnswer still reports the write as committed', async () => {
    answer(() => new Response('', { status: 200 }));

    const error = await failureOf(() =>
      rename({
        onUnreadAnswer: () => {
          throw new Error('cache');
        },
      })
    );

    expect(error.code).toBe(COMMITTED_CODE);
  });

  test('a readable answer runs onSuccess only', async () => {
    answer(() => Response.json({ message: 'm', data: { updatedAt: NOW } }));
    let ranOnUnreadAnswer = false;
    let received: unknown;

    await rename({
      onSuccess: (data) => {
        received = data;
      },
      onUnreadAnswer: () => {
        ranOnUnreadAnswer = true;
      },
    });

    expect(received).toEqual({ updatedAt: NOW });
    expect(ranOnUnreadAnswer).toBe(false);
  });

  test('a refused write keeps its status and code', async () => {
    answer(() => problem(403, 'm', 'EMAIL_NOT_VERIFIED'));

    const error = await failureOf(() => rename());

    expect([error.status, error.code, error.message]).toEqual([
      403,
      'EMAIL_NOT_VERIFIED',
      'm',
    ]);
  });

  test('an abort rethrows as is, not as committed', async () => {
    const controller = new AbortController();
    controller.abort();
    answer(() => {
      throw new DOMException('aborted', 'AbortError');
    });

    const error = await caught(() => rename({ signal: controller.signal }));

    expect(error).toBeInstanceOf(DOMException);
  });
});

describe('a read', () => {
  test('a broken 2xx body is an invalid response', async () => {
    answer(() => new Response('', { status: 200 }));

    const error = await failureOf(() => read());

    expect(error.code).toBe(INVALID_RESPONSE_CODE);
  });

  test('a 429 carries its Retry-After', async () => {
    answer(() => problem(429, 'rl', undefined, { 'Retry-After': '30' }));

    const error = await failureOf(() => read());

    expect(error.message).toBe('rl');
    expect(error.responseHeaders).toEqual({ 'Retry-After': '30' });
    expect(retryAfterMs(error)).toBe(30_000);
  });

  test('a failure without Retry-After carries no headers', async () => {
    answer(() => problem(500, 'm'));

    const error = await failureOf(() => read());

    expect(error.responseHeaders).toBeUndefined();
    expect(retryAfterMs(error)).toBeUndefined();
  });

  test.each([
    [413, MSG_BODY_TOO_LARGE],
    [429, MSG_TOO_MANY_REQUESTS],
    [502, MSG_SERVICE_UNAVAILABLE],
    [503, MSG_SERVICE_UNAVAILABLE],
    [504, MSG_SERVICE_UNAVAILABLE],
    [500, MSG_UNEXPECTED_ERROR],
    [404, MSG_UNEXPECTED_ERROR],
  ])('an HTML %i keeps its status and says why', async (status, message) => {
    answer(() => html(status));

    const error = await failureOf(() => read());

    expect([error.status, error.message, error.code]).toEqual([
      status,
      message,
      undefined,
    ]);
  });

  test('a problem without a detail says why', async () => {
    answer(() => problem(503, ''));

    const error = await failureOf(() => read());

    expect(error.message).toBe(MSG_SERVICE_UNAVAILABLE);
  });

  test('a rejected fetch is offline', async () => {
    answer(() => {
      throw new TypeError('Failed to fetch');
    });

    const error = await failureOf(() => read());

    expect([error.status, error.message]).toEqual([503, MSG_OFFLINE]);
  });

  test('an abort before the answer rethrows as is', async () => {
    const controller = new AbortController();
    controller.abort();
    answer(() => {
      throw new DOMException('aborted', 'AbortError');
    });

    const error = await caught(() => read(controller.signal));

    expect(error).toBeInstanceOf(DOMException);
  });

  test('an abort while the body is read rethrows as is', async () => {
    const controller = new AbortController();
    answer(
      () =>
        new Response(
          new ReadableStream({
            start(stream) {
              controller.abort();
              stream.error(new DOMException('aborted', 'AbortError'));
            },
          }),
          { status: 200 }
        )
    );

    const error = await caught(() => read(controller.signal));

    expect(error).toBeInstanceOf(DOMException);
  });
});

describe('fetchOnline', () => {
  test('passes an abort through and maps a network failure', async () => {
    answer(() => {
      throw new TypeError('Failed to fetch');
    });
    const offline = await failureOf(() => fetchOnline('/x'));
    expect(offline.message).toBe(MSG_OFFLINE);

    const controller = new AbortController();
    controller.abort();
    answer(() => {
      throw new DOMException('aborted', 'AbortError');
    });
    expect(
      await caught(() => fetchOnline('/x', { signal: controller.signal }))
    ).toBeInstanceOf(DOMException);
  });
});

describe('retryAfterMs', () => {
  const withRetryAfter = (value: string) => {
    const error = new CustomError('m', 503);
    error.responseHeaders = { 'Retry-After': value };
    return error;
  };

  test('reads seconds and dates, and ignores anything else', () => {
    expect(retryAfterMs(withRetryAfter('2'))).toBe(2000);
    expect(retryAfterMs(withRetryAfter(' 0 '))).toBe(0);
    expect(retryAfterMs(withRetryAfter('soon'))).toBeUndefined();
    expect(retryAfterMs(withRetryAfter('-5'))).toBeUndefined();
    expect(retryAfterMs(withRetryAfter('1.5'))).toBeUndefined();
    expect(retryAfterMs(withRetryAfter(''))).toBeUndefined();
    expect(retryAfterMs(withRetryAfter('99999999'))).toBe(99_999_999_000);

    const later = new Date(Date.now() + 60_000).toUTCString();
    const wait = retryAfterMs(withRetryAfter(later)) ?? 0;
    expect(wait).toBeGreaterThan(55_000);
    expect(wait).toBeLessThanOrEqual(60_000);
    const earlier = new Date(Date.now() - 60_000).toUTCString();
    expect(retryAfterMs(withRetryAfter(earlier))).toBe(0);

    expect(retryAfterMs(new Error('x'))).toBeUndefined();
    expect(retryAfterMs(new CustomError('m', 503))).toBeUndefined();
  });
});
