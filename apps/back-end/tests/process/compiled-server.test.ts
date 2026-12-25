/**
 * The executable `scripts/build-binary.ts` writes, driven through the paths
 * bundling can break and the source tiers cannot see: a dependency that finds a
 * file beside itself at run time (argon2's addon, css-tree's JSON, jsdom), a
 * worker started from its own URL (SVG), and the `NODE_ENV` that must stay a
 * run-time read.
 *
 * Built for this host and run from an empty directory, so nothing reaches it
 * from the checkout. R2 and Turnstile are one local stand-in
 * (`R2_ENDPOINT`, `TURNSTILE_SITEVERIFY_URL`), so nothing leaves the machine;
 * PostgreSQL is the tier's database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Subprocess } from 'bun';

import { eq } from 'drizzle-orm';

import { db } from '@/db';
import { users } from '@/db/schema';
import { processOutput } from '@/scripts/process-output';

import { MAINTENANCE_TOKEN_HEADER } from '@app/shared/validation/health';

import { resetTables } from '../helpers/database';
import {
  baseHeaders,
  mergeCookies,
  seedUser,
  TEST_PASSWORD,
  uniqueEmail,
} from '../helpers/session';

const BACK_END = path.join(import.meta.dir, '..', '..');
const PORT = 39_521;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const BUILD_TIMEOUT_MS = 300_000;
const BOOT_TIMEOUT_MS = 30_000;

const HOST_TARGETS: Record<string, string> = {
  'linux-x64': 'bun-linux-x64',
  'linux-arm64': 'bun-linux-arm64',
  'darwin-arm64': 'bun-darwin-arm64',
  'win32-x64': 'bun-windows-x64',
};

interface StoredObject {
  bytes: Uint8Array;
  contentType: string | null;
}

/** Bucket and key joined with `/`, as the path-style request names them. */
const store = new Map<string, StoredObject>();
const unexpectedStoreCalls: string[] = [];

const SITEVERIFY_PATH = '/siteverify';

/** Path-style S3 for the single `PutObject` an upload makes, and siteverify. */
function startStandIn() {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === SITEVERIFY_PATH && request.method === 'POST')
        return Response.json({ success: true });
      const key = decodeURIComponent(pathname.slice(1));
      if (
        request.method === 'PUT' &&
        !request.headers.has('x-amz-copy-source')
      ) {
        if (request.headers.get('if-none-match') === '*' && store.has(key))
          return new Response(null, { status: 412 });
        const bytes = new Uint8Array(await request.arrayBuffer());
        store.set(key, {
          bytes,
          contentType: request.headers.get('content-type'),
        });
        const etag = new Bun.CryptoHasher('md5').update(bytes).digest('hex');
        return new Response(null, { headers: { etag: `"${etag}"` } });
      }
      unexpectedStoreCalls.push(`${request.method} ${key}`);
      return new Response(null, { status: 501 });
    },
  });
}

const state: {
  dir?: string;
  standIn?: ReturnType<typeof Bun.serve>;
  server?: Subprocess<'ignore', 'pipe', 'pipe'>;
  output: Promise<string>[];
} = { output: [] };

async function build(outfile: string): Promise<void> {
  const target = HOST_TARGETS[`${process.platform}-${process.arch}`];
  if (!target)
    throw new Error(
      `no compile target for ${process.platform}-${process.arch}`
    );
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      'scripts/build-binary.ts',
      `--target=${target}`,
      `--outfile=${outfile}`,
      '--aot',
    ],
    {
      cwd: BACK_END,
      // Route capture imports app.ts. An invalid caller origin must never
      // reach it. The server below gets the test deployment's real origin.
      env: { ...process.env, PUBLIC_URL: 'invalid-build-origin' },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  const { stdout, stderr, code } = await processOutput(child);
  if (code !== 0)
    throw new Error(`build exited ${code}:\n${stdout}\n${stderr}`);
}

async function waitForBoot(server: Subprocess): Promise<void> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.exitCode !== null)
      throw new Error(`compiled server exited ${server.exitCode} during boot`);
    try {
      await fetch(`${ORIGIN}/api/health/storage`);
      return;
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error(
    `compiled server did not answer within ${BOOT_TIMEOUT_MS} ms`
  );
}

beforeAll(async () => {
  await resetTables();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'compiled-server-'));
  state.dir = dir;
  const outfile = path.join(
    dir,
    process.platform === 'win32' ? 'server.exe' : 'server'
  );
  await build(outfile);

  state.standIn = startStandIn();
  const run = path.join(dir, 'run');
  const sqliteDir = path.join(dir, 'sqlite');
  await Bun.write(path.join(run, '.keep'), '');

  const server = Bun.spawn([outfile], {
    cwd: run,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(PORT),
      SQLITE_DIR: sqliteDir,
      R2_ENDPOINT: `http://127.0.0.1:${state.standIn.port}`,
      TURNSTILE_SITEVERIFY_URL: `http://127.0.0.1:${state.standIn.port}${SITEVERIFY_PATH}`,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  state.server = server;
  state.output = [
    new Response(server.stdout).text(),
    new Response(server.stderr).text(),
  ];
  await waitForBoot(server);
}, BUILD_TIMEOUT_MS + BOOT_TIMEOUT_MS);

afterAll(async () => {
  if (state.server && state.server.exitCode === null) {
    state.server.kill('SIGKILL');
    await state.server.exited;
  }
  await state.standIn?.stop(true);
  if (state.dir)
    try {
      rmSync(state.dir, { recursive: true, force: true, maxRetries: 10 });
    } catch {
      // Windows can hold a just-killed executable or SQLite handle a moment.
    }
});

async function signIn(email: string, password: string): Promise<string> {
  const response = await fetch(`${ORIGIN}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: baseHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ email, password }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const cookie = mergeCookies('', response.headers.getSetCookie());
  expect(cookie).not.toBe('');
  return cookie;
}

const authed = (cookie: string, init: RequestInit = {}): RequestInit => ({
  ...init,
  headers: { ...baseHeaders({ cookie }), ...init.headers },
});

const admin: { email?: string; cookie?: string } = {};
async function adminCookie(): Promise<string> {
  if (!admin.cookie) {
    const user = await seedUser();
    admin.email = user.email;
    admin.cookie = await signIn(user.email, user.password);
  }
  return admin.cookie;
}

describe('the compiled server', () => {
  test('signs in a password the source server hashed (argon2 addon)', async () => {
    expect(await adminCookie()).toInclude('=');
  }, 60_000);

  test('hashes a new password itself, and that password signs in', async () => {
    const email = uniqueEmail();
    const response = await fetch(`${ORIGIN}/api/dev/sign-up`, {
      method: 'POST',
      headers: baseHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        name: 'Compiled Signup',
        email,
        password: TEST_PASSWORD,
      }),
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const [row] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email));
    expect(row).toBeDefined();

    expect(await signIn(email, TEST_PASSWORD)).toInclude('=');
  }, 60_000);

  test('cleans an SVG in its SVG worker and stores the result', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 8 8">' +
      '<!-- compiled-server marker --><metadata>compiled-server marker</metadata>' +
      '<rect width="8" height="8" fill="#0000ff" onclick="alert(1)"/></svg>';
    const form = new FormData();
    form.append(
      'files',
      new File([svg], 'logo.svg', { type: 'image/svg+xml' })
    );

    const response = await fetch(
      `${ORIGIN}/api/upload/file?resource=users`,
      authed(await adminCookie(), { method: 'POST', body: form })
    );

    expect(response.status, await response.clone().text()).toBe(201);
    const stored = store
      .values()
      .find((object) => object.contentType === 'image/svg+xml');
    expect(stored).toBeDefined();
    const text = new TextDecoder().decode(stored?.bytes);
    // SVGO's own rewrites: the colour shortened and the rectangle a path.
    expect(text).toInclude('fill="#00f"');
    expect(text).not.toInclude('compiled-server marker');
    expect(text).not.toInclude('onclick');
    expect(unexpectedStoreCalls).toEqual([]);
  }, 60_000);

  // Its list of hand-written migrations is defined at the build: there is no
  // folder beside it to read.
  test('knows the migrations of its release', async () => {
    const response = await fetch(`${ORIGIN}/api/health/storage`, {
      headers: baseHeaders({
        [MAINTENANCE_TOKEN_HEADER]: process.env.SQLITE_MAINTENANCE_TOKEN ?? '',
      }),
    });
    expect(await response.json()).toMatchObject({
      checks: { postgres: true, migrations: true },
    });
    expect(response.status).toBe(200);
  });

  // Generated on first request, through the documentation modules
  // `lib/http/openapi/docs.ts` imports lazily: a boot never evaluates them.
  test('serves the OpenAPI document', async () => {
    const response = await fetch(
      `${ORIGIN}/openapi.json`,
      authed(await adminCookie())
    );

    expect(response.status, await response.clone().text()).toBe(200);
    const document: unknown = await response.json();
    expect(document).toMatchObject({
      paths: { '/api/upload/file': expect.any(Object) },
    });
  }, 60_000);

  // Windows has no SIGTERM to deliver: `kill` there terminates outright.
  test.skipIf(process.platform === 'win32')(
    'stops cleanly on SIGTERM',
    async () => {
      const server = state.server;
      if (!server) throw new Error('compiled server not started');
      server.kill('SIGTERM');
      expect(await server.exited).toBe(0);
      const [stdout] = await Promise.all(state.output);
      expect(stdout).toInclude('"msg":"server stopped"');
    },
    60_000
  );
});
