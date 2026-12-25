import { beforeAll, describe, expect, test } from 'bun:test';
import type { SignedInSession } from '../helpers/session';

import { eq } from 'drizzle-orm';

import { app } from '@/app';
import { db } from '@/db';
import { users } from '@/db/schema';

import { HTTP_STATUS } from '@app/shared/http-status';

import { resetTables } from '../helpers/database';
import { authedRequest, baseHeaders, signedInUser } from '../helpers/session';

const URL_PATH = '/openapi.json';

const state: { admin: SignedInSession | null } = { admin: null };

function admin(): SignedInSession {
  if (!state.admin) throw new Error('fixture not seeded');
  return state.admin;
}

beforeAll(async () => {
  await resetTables();
  state.admin = await signedInUser();
});

async function bodyOf(response: Response): Promise<string> {
  return response.text();
}

describe('access', () => {
  test('an anonymous caller is refused and receives no path names', async () => {
    const response = await app.handle(
      new Request(`http://localhost${URL_PATH}`, { headers: baseHeaders() })
    );

    expect(response.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(await bodyOf(response)).not.toContain('"paths"');
  });

  test('a caller holding dashboard access receives the document', async () => {
    const response = await app.handle(authedRequest(admin(), URL_PATH));
    const document = (await response.json()) as {
      openapi?: string;
      paths?: Record<string, unknown>;
    };

    expect(response.status).toBe(HTTP_STATUS.OK);
    expect(document.openapi).toBeString();
    expect(Object.keys(document.paths ?? {}).length).toBeGreaterThan(0);
  });

  test('one reader has a budget of their own', async () => {
    const reader = await signedInUser();
    const statuses = new Set<number>();
    for (let read = 0; read < 30; read += 1) {
      const response = await app.handle(authedRequest(reader, URL_PATH));
      statuses.add(response.status);
    }
    expect([...statuses]).toEqual([HTTP_STATUS.OK]);
    const refused = await app.handle(authedRequest(reader, URL_PATH));
    expect(refused.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
    const other = await app.handle(authedRequest(admin(), URL_PATH));
    expect(other.status).toBe(HTTP_STATUS.OK);
  });

  test('a signed-in caller with no view grant anywhere is refused', async () => {
    // The distinction the gate has to make: authenticated is not the same as
    // holding dashboard access. A role with every grant switched off must not
    // receive the map.
    const noGrants = await signedInUser({
      permissions: { home: {}, users: {}, permissions: {} },
    });
    const response = await app.handle(authedRequest(noGrants, URL_PATH));

    expect(response.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(await bodyOf(response)).not.toContain('"paths"');
  });

  test('a caller deactivated after signing in is refused', async () => {
    // Signed in first, then suspended with the session row left intact — a
    // deactivated user cannot sign in at all, so seeding one inactive would
    // prove nothing about this gate.
    const session = await signedInUser();
    await db
      .update(users)
      .set({ isActive: false })
      .where(eq(users.id, session.user.userId));

    const response = await app.handle(authedRequest(session, URL_PATH));

    expect(response.status).not.toBe(HTTP_STATUS.OK);
    expect(await bodyOf(response)).not.toContain('"paths"');
  });
});

describe('cost', () => {
  test('the response is byte-identical across requests', async () => {
    // The document is frozen after the first build, so this is the observable
    // half of the memoisation. The deterministic half — that the manifest getter
    // is invoked exactly once — is asserted in
    // `tests/unit/openapi-contract.test.ts`, where it needs no timing.
    const a = await bodyOf(await app.handle(authedRequest(admin(), URL_PATH)));
    const b = await bodyOf(await app.handle(authedRequest(admin(), URL_PATH)));

    expect(a).toBe(b);
  });
});

describe('the statuses it publishes are the ones the routes answer', () => {
  type Operation = {
    responses: Record<string, { description?: string } | undefined>;
  };

  async function operation(path: string, method: string): Promise<Operation> {
    type Document = { paths: Record<string, Record<string, Operation>> };
    const response = await app.handle(authedRequest(admin(), URL_PATH));
    const document = (await response.json()) as Document;
    const found = document.paths[path]?.[method];
    if (!found) throw new Error(`${method} ${path} is not in the document`);
    return found;
  }

  test('a route that answers a malformed id with 404 publishes no 422', async () => {
    const response = await app.handle(
      authedRequest(admin(), '/api/dash/media/files/nope')
    );

    expect(response.status).toBe(HTTP_STATUS.NOT_FOUND);
    const published = await operation('/api/dash/media/files/{id}', 'get');
    expect(Object.keys(published.responses)).toContain('404');
    expect(Object.keys(published.responses)).not.toContain('422');
  });

  test('the administrative 2FA reset publishes the 422 it answers a malformed id', async () => {
    const response = await app.handle(
      authedRequest(admin(), '/api/dash/users/nope/two-factor/reset', {
        method: 'POST',
      })
    );

    expect(response.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    const published = await operation(
      '/api/dash/users/{id}/two-factor/reset',
      'post'
    );
    expect(Object.keys(published.responses)).toContain('422');
  });

  test('re-auth answers a failed body schema with the 401 it publishes for a wrong password', async () => {
    const response = await app.handle(
      authedRequest(admin(), '/api/dash/auth/reauth', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: '' }),
      })
    );

    expect(response.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    const published = await operation('/api/dash/auth/reauth', 'post');
    expect(Object.keys(published.responses)).not.toContain('422');
    expect(published.responses['401']?.description).toContain('password');
  });
});

describe('what the document names', () => {
  test('it does not name the routes that no longer exist', async () => {
    const body = await bodyOf(
      await app.handle(authedRequest(admin(), URL_PATH))
    );

    expect(body).not.toContain('/api/internal/sqlite-sweep');
    expect(body).not.toContain('/api/internal/db-sweep');
  });

  test('the upload route it names cannot be used to enumerate page names', async () => {
    // The coupling this route has with `POST /api/upload/file`, asserted from
    // this side: closing the document is only safe because the upload route no
    // longer answers differently for a real page name than for an unknown one.
    const unknown = await app.handle(
      new Request('http://localhost/api/upload/file?resource=nope', {
        method: 'POST',
        headers: baseHeaders(),
      })
    );
    const real = await app.handle(
      new Request('http://localhost/api/upload/file?resource=users', {
        method: 'POST',
        headers: baseHeaders(),
      })
    );

    // The gate itself, before the equality: two 404s from a retired path would
    // also be equal, and were, after the route moved.
    expect(real.status).toBe(HTTP_STATUS.UNAUTHORIZED);
    expect(unknown.status).toBe(real.status);
    expect(await bodyOf(unknown)).toBe(await bodyOf(real));
  });
});
