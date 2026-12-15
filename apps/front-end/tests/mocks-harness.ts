import { afterAll, afterEach, beforeAll } from 'bun:test';
import type { MockRole, MockUser } from '@/mocks/store';
import type { PagePermission } from '@/types/permission';
import type {
  DashboardPage,
  PermissionAction,
} from '@app/shared/permissions/constants';
import type { EntityID } from '@app/shared/types';

import * as z from 'zod';
import { problemSchema } from '@app/shared/api/wire';
import { HTTP_STATUS } from '@app/shared/http-status';
import {
  DEFAULT_PAGE_PERMISSIONS,
  ROLE_SCOPE,
} from '@app/shared/permissions/constants';

import { mockNetwork } from './mock-network';

// Read when `@/lib/env` loads, so before any mock module: it picks the origin
// the handlers answer.
process.env.NEXT_PUBLIC_API_MOCKING = 'enabled';
process.env.NEXT_PUBLIC_ENABLED_OTP_CHANNELS = 'email,sms';

await import('@/lib/zod-locale');
const { handlers } = await import('@/mocks/handlers');
const { clearMockData } = await import('@/mocks/lib/db');
const http = await import('@/mocks/lib/http');
const { completeChallenge } = await import('@/mocks/lib/sign-in');
export const store = await import('@/mocks/store');

export const { api, withApiErrors } = http;
export const UPLOAD_PATH = (await import('@app/shared/api/media'))
  .uploadRecordFile.path;

/** One server for every mock test file: they share the module cache. */
export const server = mockNetwork(handlers);

// The mock wrapper throws on an answer outside the published contract; a test
// that ignores the answer would still pass on the 500 that follows.
const contractBreaks: unknown[] = [];
server.events.on('unhandledException', ({ error }) => {
  contractBreaks.push(error);
});

/** Every file starts from the seed, signed out, with the real handlers. */
export function useMockApi() {
  beforeAll(() => server.enable());
  afterEach(() => {
    server.resetHandlers();
    clearMockData();
    const [first] = contractBreaks.splice(0);
    if (first) throw first;
  });
  afterAll(() => server.disable());
}

export interface Answer {
  status: number;
  json: unknown;
}

/** `body` is sent as JSON; a string is sent as it is. */
export async function call(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>
): Promise<Answer> {
  const response = await fetch(api(path), {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body:
      body === undefined || typeof body === 'string'
        ? body
        : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

const messageShape = z.object({ message: z.string() });
const createdShape = z.object({ data: z.object({ id: z.string() }) });
const listShape = z.object({ data: z.array(z.object({ id: z.string() })) });

/** What the user is told: a refusal's `detail`, a success's `message`. */
export const messageOf = ({ status, json }: Answer) =>
  status >= HTTP_STATUS.BAD_REQUEST
    ? problemSchema.parse(json).detail
    : messageShape.parse(json).message;

/** A refusal, read as the client reads it. */
export const problemOf = ({ json }: Answer) => problemSchema.parse(json);
export const createdId = ({ json }: Answer) => createdShape.parse(json).data.id;
export const listedIds = ({ json }: Answer) =>
  listShape.parse(json).data.map(({ id }) => id);

export const PASSWORD = 'Admin@1234';

/** The sign-in answer as the server gives it: a seeded account with a second factor gets a challenge. */
export const rawSignIn = (email: string) =>
  call('POST', '/api/auth/sign-in/email', { email, password: PASSWORD });

const challengeShape = z.object({ twoFactorRedirect: z.literal(true) });

/**
 * A session with no re-authentication window: `reauth: true` routes refuse it.
 * A second factor is passed without its ceremony, since what a test is about
 * is what the session does; `mocks-sign-in.test.ts` covers the challenge.
 */
export async function signInUnproven(email: string): Promise<Answer> {
  const answer = await rawSignIn(email);
  if (!challengeShape.safeParse(answer.json).success) return answer;

  const issued = store.challenge.get();
  const user = issued && store.users.find(issued.userId);
  if (!user) throw new Error('a challenge with no account');
  const { session, user: sessionUser } = completeChallenge(user);
  return {
    status: 200,
    json: { redirect: false, token: session.token, user: sessionUser },
  };
}

export const reauthenticate = () =>
  call('POST', '/api/dash/auth/reauth', { password: PASSWORD });

/**
 * Signs in and proves the password, so the writes a test is about are not
 * answered 401 `REAUTH_REQUIRED`; `mocks-reauth.test.ts` covers that answer.
 */
export async function signIn(email: string) {
  const answer = await signInUnproven(email);
  if (answer.status === 200) await reauthenticate();
  return answer;
}

export const seededUser = (email: string): MockUser => {
  const user = store.users.all().find((u) => u.email === email);
  if (!user) throw new Error(`no seeded user ${email}`);
  return user;
};

export const seededRole = (roleName: string): MockRole => {
  const role = store.roles.all().find((r) => r.roleName === roleName);
  if (!role) throw new Error(`no seeded role ${roleName}`);
  return role;
};

type Grants = Partial<Record<DashboardPage, readonly PermissionAction[]>>;

/** A full matrix granting exactly `grants`, e.g. `{ users: ['view'] }`. */
export const matrix = (grants: Grants): PagePermission[] =>
  DEFAULT_PAGE_PERMISSIONS.map(({ name, availablePermissions }) => ({
    name,
    permissions: Object.fromEntries(
      availablePermissions.map((action) => [
        action,
        grants[name]?.includes(action) ?? false,
      ])
    ),
  }));

let accounts = 0;

/**
 * A standard role granting `grants`, and a signed-in member of it. Written to
 * the store directly: what is under test is the request that follows.
 */
export async function signInWithRole(
  grants: Grants,
  {
    roleActive = true,
    reauthenticated = true,
  }: { roleActive?: boolean; reauthenticated?: boolean } = {}
): Promise<{ user: MockUser; role: MockRole }> {
  const timestamp = new Date().toISOString();
  const id = (n: number) =>
    `01910000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
  accounts += 1;
  const role = store.roles.insert({
    id: id(accounts * 2),
    roleName: `test-role-${accounts}`,
    description: null,
    isActive: true,
    scope: ROLE_SCOPE.STANDARD,
    permissions: matrix(grants),
    createdBy: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const user = store.users.insert({
    id: id(accounts * 2 + 1),
    name: `مستخدم ${accounts}`,
    email: `tester${accounts}@gmail.com`,
    password: PASSWORD,
    emailVerified: true,
    phoneNumber: null,
    phoneNumberVerified: false,
    isActive: true,
    roleId: role.id,
    role: store.roleRef(role),
    createdBy: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const answer = await (reauthenticated ? signIn : signInUnproven)(user.email);
  if (answer.status !== 200) throw new Error(`sign-in ${answer.status}`);
  if (!roleActive) store.roles.update(role.id, { isActive: false });
  return { user, role };
}

/** A user row for a create request, distinct per call. */
export function newUserBody(
  extra: Record<string, unknown> & { roleId: EntityID }
) {
  accounts += 1;
  return {
    name: `مستخدم جديد ${accounts}`,
    email: `new${accounts}@gmail.com`,
    password: 'Abcd@1234',
    isActive: true,
    phoneNumber: null,
    ...extra,
  };
}
