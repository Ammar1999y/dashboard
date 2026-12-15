import { describe, expect, test } from 'bun:test';

import { getUser, updateSelf } from '@app/shared/api/users';
import { CustomError } from '@app/shared/error-class';
import { HTTP_STATUS } from '@app/shared/http-status';

// The harness first: it sets the flag `@/lib/env` reads when it loads.
import { api } from './mocks-harness';

const { mock } = await import('@/mocks/lib/endpoint');

const ID = '01910000-0000-7000-8000-000000000001';
const NOW = '2026-10-16T09:00:00.000Z';

const run = (handler: ReturnType<typeof mock>, request: Request) =>
  handler.run({ request, requestId: crypto.randomUUID() });

describe('mock()', () => {
  test('answers the entry’s status with its success body, and hands over the path’s params', async () => {
    let seen: unknown;
    const handler = mock(updateSelf, () => ({
      message: 'تم',
      data: { updatedAt: NOW },
    }));
    const result = await run(
      handler,
      new Request(api('/api/dash/users/me'), { method: 'PUT', body: '{}' })
    );
    const detail = mock(getUser, ({ params }) => {
      seen = params.id;
      return { message: 'تم', data: { nope: true } as never };
    });

    expect(result?.response?.status).toBe(HTTP_STATUS.OK);
    expect(await result?.response?.json()).toEqual({
      message: 'تم',
      data: { updatedAt: NOW },
    });
    expect(
      run(detail, new Request(api(`/api/dash/users/${ID}`)))
    ).rejects.toThrow('GET /api/dash/users/:id answered outside its contract');
    await Bun.sleep(0);
    expect(seen).toBe(ID);
  });

  test('reads the body only when asked, so a refusal can come first', async () => {
    const handler = mock(updateSelf, async ({ body, request }) => {
      if (!request.headers.has('cookie'))
        throw new CustomError('ممنوع', HTTP_STATUS.FORBIDDEN);
      await body();
      return { message: 'تم', data: { updatedAt: NOW } };
    });
    const refused = await run(
      handler,
      new Request(api('/api/dash/users/me'), {
        method: 'PUT',
        body: 'not json',
      })
    ).catch((error: unknown) => error);

    expect((refused as CustomError).status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  test('a body its schema refuses is the 422 with the issue’s message, or the route’s own', async () => {
    const handler = mock(updateSelf, async ({ body }) => {
      await body('النص الثابت');
      return { message: 'تم', data: { updatedAt: NOW } };
    });
    const error = await run(
      handler,
      new Request(api('/api/dash/users/me'), {
        method: 'PUT',
        body: JSON.stringify({ name: '' }),
      })
    ).catch((caught: unknown) => caught);
    const unreadable = await run(
      handler,
      new Request(api('/api/dash/users/me'), { method: 'PUT', body: '[]' })
    ).catch((caught: unknown) => caught);

    expect([
      (error as CustomError).status,
      (error as CustomError).message,
    ]).toEqual([HTTP_STATUS.UNPROCESSABLE, 'النص الثابت']);
    expect((unreadable as CustomError).status).toBe(HTTP_STATUS.BAD_REQUEST);
  });
});
