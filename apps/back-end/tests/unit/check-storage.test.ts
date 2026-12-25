/**
 * `scripts/check-storage.ts`, spawned as an operator runs it, against a local
 * stand-in for R2 (`R2_ENDPOINT`): nothing here reaches a real bucket.
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';

import { processOutput } from '@/scripts/process-output';

const ACCESS_KEY = 'storage-check-access-key';
const SECRET_KEY = 'storage-check-secret-key';

type Refusal = { method: string; bucket: string; status: number; code: string };

const store = {
  objects: new Map<string, Buffer<ArrayBuffer>>(),
  calls: [] as string[],
  refusal: null as Refusal | null,
  corrupt: false,
};

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const key = decodeURIComponent(new URL(request.url).pathname);
    store.calls.push(`${request.method} ${key.split('/', 2)[1]}`);
    const { refusal } = store;
    if (
      refusal?.method === request.method &&
      key.startsWith(`/${refusal.bucket}/`)
    )
      return new Response(
        `<?xml version="1.0"?><Error><Code>${refusal.code}</Code><Message>key ${ACCESS_KEY}</Message></Error>`,
        {
          status: refusal.status,
          headers: { 'content-type': 'application/xml' },
        }
      );
    if (request.method === 'PUT') {
      store.objects.set(key, Buffer.from(await request.arrayBuffer()));
      return new Response(null, { headers: { etag: '"stand-in"' } });
    }
    if (request.method === 'DELETE') {
      store.objects.delete(key);
      return new Response(null, { status: 204 });
    }
    const body = store.objects.get(key);
    if (!body) return new Response(null, { status: 404 });
    return new Response(store.corrupt ? 'something else' : body);
  },
});

afterAll(() => server.stop(true));
beforeEach(() => {
  store.objects.clear();
  store.calls = [];
  store.refusal = null;
  store.corrupt = false;
});

async function check(env: Record<string, string> = {}) {
  const outcome = await processOutput(
    Bun.spawn([process.execPath, '--no-env-file', 'scripts/check-storage.ts'], {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        R2_ENDPOINT: server.url.origin,
        R2_ACCOUNT_ID: 'account',
        R2_ACCESS_KEY_ID: ACCESS_KEY,
        R2_SECRET_ACCESS_KEY: SECRET_KEY,
        R2_PUBLIC_BUCKET: 'open',
        R2_PRIVATE_BUCKET: 'closed',
        ...env,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  );
  const output = outcome.stdout + outcome.stderr;
  expect(output).not.toContain(ACCESS_KEY);
  expect(output).not.toContain(SECRET_KEY);
  expect(output).not.toContain('X-Amz-');
  return outcome;
}

test('every bucket is written, read and left empty', async () => {
  const { stdout, stderr, code } = await check();
  expect({ stderr, code }).toEqual({ stderr: '', code: 0 });
  expect(stdout.trim().split('\n')).toEqual([
    'public bucket: wrote, read and deleted an object',
    'private bucket: wrote, read and deleted an object',
  ]);
  expect(store.calls).toEqual([
    'PUT open',
    'GET open',
    'DELETE open',
    'PUT closed',
    'GET closed',
    'DELETE closed',
  ]);
  expect(store.objects.size).toBe(0);
}, 30_000);

test('a wrong secret is named in a sentence, and the other bucket is still tried', async () => {
  store.refusal = {
    method: 'PUT',
    bucket: 'open',
    status: 403,
    code: 'SignatureDoesNotMatch',
  };
  const { stdout, stderr, code } = await check();
  expect(code).toBe(1);
  expect(stderr).toContain(
    'public bucket: write: SignatureDoesNotMatch: R2_SECRET_ACCESS_KEY is not the secret of R2_ACCESS_KEY_ID'
  );
  expect(stdout).toContain('private bucket: wrote');
}, 30_000);

test('an object that comes back different fails, and is deleted', async () => {
  store.corrupt = true;
  const { stderr, code } = await check({ R2_PUBLIC_BUCKET: '' });
  expect(code).toBe(1);
  expect(stderr).toContain('private bucket: read: the object came back');
  expect(store.objects.size).toBe(0);
}, 30_000);

test('a refused delete names the object left behind', async () => {
  store.refusal = {
    method: 'DELETE',
    bucket: 'closed',
    status: 403,
    code: 'AccessDenied',
  };
  const { stderr, code } = await check({ R2_PUBLIC_BUCKET: '' });
  expect(code).toBe(1);
  const [left] = store.objects.keys();
  expect(left).toStartWith('/closed/preflight/');
  expect(stderr).toContain(`Delete ${left?.replace('/closed/', '')} by hand`);
}, 30_000);

test('without a credential or a bucket it says which is missing and calls nothing', async () => {
  const noKey = await check({ R2_SECRET_ACCESS_KEY: '' });
  expect(noKey.code).toBe(1);
  expect(noKey.stderr).toContain('not set: R2_SECRET_ACCESS_KEY');
  const noBucket = await check({ R2_PUBLIC_BUCKET: '', R2_PRIVATE_BUCKET: '' });
  expect(noBucket.code).toBe(1);
  expect(noBucket.stderr).toContain('R2_PUBLIC_BUCKET or R2_PRIVATE_BUCKET');
  expect(store.calls).toEqual([]);
}, 30_000);
