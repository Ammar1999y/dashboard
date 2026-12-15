import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';

import * as z from 'zod';
import { sendOtp } from '@app/shared/api/auth';
import {
  getMediaStats,
  listMedia,
  uploadMediaFile,
} from '@app/shared/api/media';
import { listPermissions, updatePermission } from '@app/shared/api/permissions';
import { changeEmail, getUser, updateSelf } from '@app/shared/api/users';
import { PROBLEM_MEDIA_TYPE, problemBody } from '@app/shared/api/wire';
import { CustomError } from '@app/shared/error-class';
import {
  INVALID_RESPONSE_CODE,
  REAUTH_REQUIRED_CODE,
} from '@app/shared/error-codes';
import { CAPTCHA_HEADER } from '@app/shared/validation/auth';
import {
  MSG_SAVED_NOT_SHOWN,
  MSG_UNEXPECTED_ERROR,
} from '@/constants/messages';

// `lib/env.js` reads these at load; a real build gets them from the environment.
process.env.NEXT_PUBLIC_API_URL ??= 'https://api.test.invalid';
process.env.NEXT_PUBLIC_URL ??= 'http://localhost:3000';

const { api, readEndpoint } = await import('@/lib/api/client');
const { COMMITTED_CODE } = await import('@/lib/api/mutation');
const { reauthDialog, settleReauth } = await import('@/lib/auth/reauth');
const { takeSentCaptcha } = await import('@/lib/auth/captcha');

const ID = '01910000-0000-7000-8000-000000000001';
const NOW = '2026-10-16T09:00:00.000Z';

interface Sent {
  url: URL;
  method: string;
  body: unknown;
  headers: Headers;
}

const realFetch = globalThis.fetch;
const serve = (...responses: (() => Response)[]) => {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    sent.push({
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      body: init?.body,
      headers: new Headers(init?.headers),
    });
    const respond = responses[sent.length - 1] ?? responses.at(-1);
    if (!respond) throw new Error('nothing to answer');
    return respond();
  }) as typeof fetch;
  return sent;
};

const ok =
  (data: unknown, extra: Record<string, unknown> = {}) =>
  () =>
    Response.json({ message: 'تم', data, ...extra });
const refused = (status: number, detail: string, code?: string) => () =>
  Response.json(problemBody(status, detail, code), {
    status,
    headers: { 'content-type': PROBLEM_MEDIA_TYPE },
  });

const caught = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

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

// Compiled, never run: each line is a call the types must refuse.
export function refusedCalls() {
  // @ts-expect-error the path's :id is required
  void api(getUser);
  // @ts-expect-error a param the path does not name
  void api(getUser, { params: { id: ID, other: '1' } });
  // @ts-expect-error a body the entry does not take
  void api(updatePermission, { params: { id: ID }, body: { nope: true } });
  // @ts-expect-error a body on an entry that takes none
  void api(getMediaStats, { body: {} });
  // @ts-expect-error a captcha entry needs its token
  void api(changeEmail, {
    body: { newEmail: 'a@gmail.com', currentPassword: 'x' },
  });
  // @ts-expect-error only a list answers `meta`
  void api(getMediaStats).then((answer) => answer.meta);
  // @ts-expect-error `table` is a list's
  void api(getMediaStats, undefined, { table: undefined });
}

export async function acceptedCalls() {
  const stats = await api(getMediaStats);
  const page = await api(listPermissions, { query: { page: '2' } });
  const narrowed = await api(
    getUser,
    { params: { id: ID } },
    { narrow: z.object({ id: z.string() }) }
  );
  const renamed = await api(
    updateSelf,
    { body: { name: 'x' } },
    { onSuccess: ({ updatedAt }) => void updatedAt }
  );
  return [stats.data, page.meta.page, narrowed.data.id, renamed.data.updatedAt];
}

describe('api', () => {
  test('builds the path, the query and the JSON body from the entry', async () => {
    const sent = serve(ok({ updatedAt: NOW }));

    const answer = await api(updatePermission, {
      params: { id: ID },
      body: {
        roleName: 'محرر',
        description: null,
        isActive: true,
        permissions: [],
      },
    });

    expect(answer).toEqual({ message: 'تم', data: { updatedAt: NOW } });
    const [request] = sent;
    expect(request?.method).toBe('PUT');
    expect(request?.url.pathname).toBe(`/api/dash/permissions/${ID}`);
    expect(request?.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(String(request?.body))).toMatchObject({
      roleName: 'محرر',
    });
  });

  test('encodes a param, drops an undefined query key and writes the table', async () => {
    const sent = serve(
      ok(
        {
          visibilities: ['private'],
          canPublish: false,
          files: [],
          breadcrumbs: [],
          folders: [],
        },
        { meta: { page: 2, perPage: 10, total: 0, pageCount: 1 } }
      )
    );

    const answer = await api(
      listMedia,
      { query: { scope: 'folder', folder: undefined } },
      {
        table: {
          page: 2,
          perPage: 10,
          sort: [],
          filters: [],
          joinOperator: 'and',
          search: 'a',
        },
      }
    );

    expect(answer.meta.page).toBe(2);
    expect(sent[0]?.url.search).toBe('?scope=folder&page=2');
  });

  test('sends a multipart body as a form', async () => {
    const sent = serve(() =>
      Response.json({ message: 'تم', data: {} }, { status: 201 })
    );
    const file = new File([new Uint8Array(4)], 'a.png', { type: 'image/png' });

    await caught(() =>
      api(uploadMediaFile, { query: { folder: ID }, body: { file } })
    );

    const body = sent[0]?.body;
    expect(body).toBeInstanceOf(FormData);
    expect((body as FormData).get('file')).toBeInstanceOf(File);
  });

  test('a refusal is the problem’s detail, code, ids and Retry-After', async () => {
    serve(() =>
      Response.json(problemBody(409, 'مشغول', 'FILE_BUSY', { fileIds: [ID] }), {
        status: 409,
        headers: { 'content-type': PROBLEM_MEDIA_TYPE, 'Retry-After': '5' },
      })
    );

    const error = (await caught(() => api(getMediaStats))) as CustomError;

    expect([error.status, error.message, error.code, error.data]).toEqual([
      409,
      'مشغول',
      'FILE_BUSY',
      { fileIds: [ID] },
    ]);
    expect(error.responseHeaders).toEqual({ 'Retry-After': '5' });
  });

  test('a body that is not a problem gets the status’s own text', async () => {
    serve(() => new Response('<html>', { status: 500 }));

    const error = (await caught(() => api(getMediaStats))) as CustomError;

    expect([error.status, error.message]).toEqual([500, MSG_UNEXPECTED_ERROR]);
  });

  test('an unreadable read is invalid; an unreadable write is committed and runs onUnreadAnswer', async () => {
    serve(ok({ nope: true }));
    const read = (await caught(() => api(getMediaStats))) as CustomError;
    const ran: string[] = [];
    const write = (await caught(() =>
      api(
        updateSelf,
        { body: { name: 'x' } },
        {
          onSuccess: () => void ran.push('success'),
          onUnreadAnswer: () => void ran.push('unread'),
        }
      )
    )) as CustomError;

    expect(read.code).toBe(INVALID_RESPONSE_CODE);
    expect([write.code, write.message]).toEqual([
      COMMITTED_CODE,
      MSG_SAVED_NOT_SHOWN,
    ]);
    expect(ran).toEqual(['unread']);
  });

  test('the server’s invalid_response is committed on a write and itself on a read', async () => {
    serve(refused(500, 'خطأ', INVALID_RESPONSE_CODE));

    const read = (await caught(() => api(getMediaStats))) as CustomError;
    const write = (await caught(() =>
      api(updateSelf, { body: { name: 'x' } })
    )) as CustomError;

    expect(read.code).toBe(INVALID_RESPONSE_CODE);
    expect(write.code).toBe(COMMITTED_CODE);
  });

  test('a re-auth entry prompts on REAUTH_REQUIRED and is sent once more', async () => {
    const sent = serve(
      refused(401, 'أثبت', REAUTH_REQUIRED_CODE),
      ok({ updatedAt: NOW })
    );
    const write = api(updatePermission, {
      params: { id: ID },
      body: {
        roleName: 'x',
        description: null,
        isActive: true,
        permissions: [],
      },
    });
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();
    if (request) settleReauth(request, true);

    expect((await write).data.updatedAt).toBe(NOW);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body).toBe(sent[0]?.body);
  });

  test('an entry without re-auth never prompts', async () => {
    const sent = serve(refused(401, 'أثبت', REAUTH_REQUIRED_CODE));

    const error = (await caught(() =>
      api(updateSelf, { body: { name: 'x' } })
    )) as CustomError;

    expect(error.code).toBe(REAUTH_REQUIRED_CODE);
    expect(reauthDialog.getPayload()).toBeNull();
    expect(sent).toHaveLength(1);
  });

  test('a captcha travels in its header, counts as sent, and its write is not sent again', async () => {
    const sent = serve(refused(401, 'أثبت', REAUTH_REQUIRED_CODE), ok(null));
    const write = api(
      changeEmail,
      { body: { newEmail: 'new@gmail.com', currentPassword: 'Admin@1234' } },
      { captcha: 'token-1' }
    );
    while (!reauthDialog.getPayload()) await Bun.sleep(1);
    const request = reauthDialog.getPayload();
    if (request) settleReauth(request, true);
    const error = (await caught(() => write)) as CustomError;

    expect(sent[0]?.headers.get(CAPTCHA_HEADER)).toBe('token-1');
    expect(takeSentCaptcha('token-1')).toBe(true);
    expect(error.code).toBe('REAUTH_PROVEN_RESUBMIT');
    expect(sent).toHaveLength(1);
  });

  test('narrow is applied after the entry’s schema', async () => {
    serve(ok({ nextAllowedIn: 30 }));

    const answer = await api(
      sendOtp,
      { body: { channel: 'email', email: 'a@gmail.com' } },
      { captcha: 't', narrow: z.object({ nextAllowedIn: z.literal(30) }) }
    );
    serve(ok({ nextAllowedIn: 31 }));
    const error = (await caught(() =>
      api(
        sendOtp,
        { body: { channel: 'email', email: 'a@gmail.com' } },
        { captcha: 't2', narrow: z.object({ nextAllowedIn: z.literal(30) }) }
      )
    )) as CustomError;

    expect(answer.data.nextAllowedIn).toBe(30);
    expect(error.code).toBe(COMMITTED_CODE);
  });

  test('an abort rethrows as is', async () => {
    const controller = new AbortController();
    controller.abort();
    serve(() => {
      throw new DOMException('aborted', 'AbortError');
    });

    const error = await caught(() =>
      api(getMediaStats, undefined, { signal: controller.signal })
    );

    expect(error).toBeInstanceOf(DOMException);
  });

  test('readEndpoint reads a POST without committing', async () => {
    serve(ok({ nope: true }));

    const error = (await caught(() =>
      readEndpoint(updateSelf, { body: { name: 'x' } })
    )) as CustomError;

    expect(error.code).toBe(INVALID_RESPONSE_CODE);
  });
});
