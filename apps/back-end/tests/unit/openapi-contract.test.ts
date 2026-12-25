/**
 * What the served document promises a client, operation by operation, held to
 * the runtime it describes. It reads the document `GET /openapi.json`
 * serves, generated from the registered bindings and the Better Auth merge;
 * `openapi-document.test.ts` holds the same document to the validators and to
 * each binding's own declaration.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import type { AnyBinding } from '@/lib/http/binding';
import type { JsonSchema } from '@/lib/http/openapi/json-schema';
import type { PaginationMeta } from '@app/shared/types/api';

import { createApp } from '@/app';
import { BINDINGS, REGISTERED_BINDINGS, registeredBindings } from '@/modules';
import { generateDocument } from '@/server/elysia/openapi';

import { isPluginPath, PLUGIN_ENDPOINTS } from '@app/shared/api/all';
import { isRawResponse } from '@app/shared/api/endpoint';
import { PROBLEM_MEDIA_TYPE } from '@app/shared/api/wire';
import { operatorsForSpec } from '@app/shared/data-table/column-specs';
import {
  MEDIA_FILTER_COLUMNS,
  PERMISSIONS_FILTER_COLUMNS,
  USERS_FILTER_COLUMNS,
} from '@app/shared/data-table/filterable-columns';
import {
  MAX_FILTER_ITEMS,
  MAX_FILTER_VALUES,
  MAX_FILTERS_RAW_LENGTH,
  MAX_ID_LENGTH,
  MAX_PER_PAGE,
  MAX_SORT_ITEMS,
  MAX_VALUE_LENGTH,
} from '@app/shared/data-table/parsers';
import { UUID_V7_PATTERN } from '@app/shared/utils';
import {
  MAX_DOCUMENT_SIZE_MB,
  PASSWORD_MAX,
  PASSWORD_MIN,
} from '@app/shared/validation/constants';
import { OTP_CHANNELS } from '@app/shared/validation/enums';
import { ALLOWED_MIME_TYPES } from '@app/shared/validation/media-types';
import { isChannelEnabled } from '@app/shared/validation/otp';
import { isTwoFactorMethodEnabled } from '@app/shared/validation/two-factor';

import { auth } from '@/lib/auth';
import {
  BETTER_AUTH_ENDPOINTS,
  BETTER_AUTH_KNOWN_ENDPOINTS,
  BETTER_AUTH_ROUTE_PREFIX,
  betterAuthServes,
} from '@/lib/auth/allowed-paths';
import { FORCED_BODY_FIELDS } from '@/lib/auth/path-policy';
import {
  BETTER_AUTH_PASSWORD_LOCKOUT_PATHS,
  BETTER_AUTH_SET_COOKIE,
  BETTER_AUTH_SPENT_INPUT_REMEDIES,
  BETTER_AUTH_TRUSTED_RESPONSES,
  LIBRARY_VERIFIER_DESCRIPTIONS,
} from '@/lib/http/openapi/better-auth-tables';
import { finalizeDocument } from '@/lib/http/openapi/finalize';
import { isSafeMethod } from '@/lib/http/origin';
import { generateUuidV7 } from '@/lib/id';

import { compareCodeUnits } from '@/utils/text';

/**
 * The production surface (this tier runs as `test`, which registers what
 * production does) and the development one, which adds `/api/dev/*`.
 */
const documents: { production: JsonSchema; development: JsonSchema } = {
  production: {},
  development: {},
};
const DEVELOPMENT_BINDINGS = registeredBindings(BINDINGS, true);

beforeAll(async () => {
  documents.production = await generateDocument(
    createApp({
      bindings: REGISTERED_BINDINGS,
      prefixes: [BETTER_AUTH_ROUTE_PREFIX],
    }),
    REGISTERED_BINDINGS
  );
  documents.development = await generateDocument(
    createApp({
      bindings: DEVELOPMENT_BINDINGS,
      prefixes: [BETTER_AUTH_ROUTE_PREFIX],
    }),
    DEVELOPMENT_BINDINGS
  );
});

const production = (): JsonSchema => documents.production;
const development = (): JsonSchema => documents.development;

const openApiPath = (path: string) => path.replaceAll(/:(\w+)/g, '{$1}');
const label = (binding: AnyBinding) => binding.key;

/** The status codes one operation declares, sorted. */
function statusesOf(document: unknown, path: string, method: string): string[] {
  const responses = operationOf(document, path, method).responses as Record<
    string,
    unknown
  >;
  return Object.keys(responses).toSorted(compareCodeUnits);
}

function pathsOf(document: unknown): string[] {
  const paths =
    typeof document === 'object' &&
    document !== null &&
    'paths' in document &&
    typeof document.paths === 'object' &&
    document.paths !== null
      ? document.paths
      : {};
  return Object.keys(paths);
}

function operationOf(
  document: unknown,
  pathName: string,
  method: string
): Record<string, unknown> {
  const paths = (document as { paths: Record<string, unknown> }).paths;
  const pathItem = paths[pathName];
  if (!pathItem || typeof pathItem !== 'object')
    throw new Error(`${pathName} is not in the document`);
  const operation = (pathItem as Record<string, unknown>)[method];
  if (!operation || typeof operation !== 'object')
    throw new Error(`${method} ${pathName} is not in the document`);
  return operation as Record<string, unknown>;
}

const bindingOperation = (document: unknown, binding: AnyBinding) =>
  operationOf(
    document,
    openApiPath(binding.entry.path),
    binding.entry.method.toLowerCase()
  );

const bindingStatuses = (document: unknown, binding: AnyBinding) =>
  statusesOf(
    document,
    openApiPath(binding.entry.path),
    binding.entry.method.toLowerCase()
  );

/** Follows a `$ref` into `components.schemas`; an inline schema is returned as it is. */
function resolveRef(
  document: unknown,
  schema: Record<string, unknown>
): Record<string, unknown> {
  const ref = schema.$ref;
  if (typeof ref !== 'string') return schema;
  const name = ref.replace('#/components/schemas/', '');
  const components = (document as { components: Record<string, unknown> })
    .components;
  const schemas = components.schemas as Record<string, unknown>;
  const resolved = schemas[name];
  if (typeof resolved !== 'object' || resolved === null)
    throw new Error(`unresolvable $ref ${ref}`);
  return resolved as Record<string, unknown>;
}

/** A refusal is a problem; every other published body is JSON. */
const mediaTypeOf = (status: string) =>
  Number(status) >= 400 ? PROBLEM_MEDIA_TYPE : 'application/json';

function responseSchemaOf(
  document: unknown,
  pathName: string,
  method: string,
  status: string
): Record<string, unknown> {
  const operation = operationOf(document, pathName, method);
  const responses = operation.responses as Record<string, unknown>;
  const response = responses[status] as Record<string, unknown>;
  const content = response.content as Record<string, unknown>;
  const media = content[mediaTypeOf(status)] as Record<string, unknown>;
  return resolveRef(document, media.schema as Record<string, unknown>);
}

function requestSchemaOf(
  document: unknown,
  pathName: string,
  method: string,
  mediaType = 'application/json'
): Record<string, unknown> {
  const operation = operationOf(document, pathName, method);
  const requestBody = operation.requestBody as Record<string, unknown>;
  const content = requestBody.content as Record<string, unknown>;
  const media = content[mediaType] as Record<string, unknown>;
  return resolveRef(document, media.schema as Record<string, unknown>);
}

function visitObjects(
  value: unknown,
  visit: (value: Record<string, unknown>) => void
): void {
  if (Array.isArray(value)) {
    for (const item of value) visitObjects(item, visit);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const object = value as Record<string, unknown>;
  visit(object);
  for (const child of Object.values(object)) visitObjects(child, visit);
}

function objectProperty(
  object: Record<string, unknown>,
  key: string
): Record<string, unknown> {
  const value = object[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`${key} is not an object`);
  return value as Record<string, unknown>;
}

function documentOperations(document: unknown): Array<{
  pathName: string;
  method: string;
  operation: Record<string, unknown>;
}> {
  const paths = (document as { paths: Record<string, unknown> }).paths;
  const operations: Array<{
    pathName: string;
    method: string;
    operation: Record<string, unknown>;
  }> = [];
  for (const [pathName, pathItem] of Object.entries(paths))
    for (const method of ['get', 'post', 'put', 'delete']) {
      const operation = (pathItem as Record<string, unknown>)[method];
      if (operation && typeof operation === 'object')
        operations.push({
          pathName,
          method,
          operation: operation as Record<string, unknown>,
        });
    }
  return operations;
}

const hasCaptchaHeader = (operation: Record<string, unknown>) =>
  (Array.isArray(operation.parameters) ? operation.parameters : []).some(
    (parameter) =>
      typeof parameter === 'object' &&
      parameter !== null &&
      'name' in parameter &&
      parameter.name === 'x-captcha-response'
  );

describe('the OpenAPI document', () => {
  test('email commits document revoking every session and the required client alert on both routes', () => {
    // The prose sits on the operation: the success status's wording is the
    // policy's.
    const descriptionOf = (path: string): string =>
      String(operationOf(development(), path, 'post').description);

    for (const path of [
      '/api/dash/users/me/change-email',
      '/api/dash/users/me/change-email/verify',
    ]) {
      expect(descriptionOf(path)).toContain(
        'every session is revoked, including the current one'
      );
      expect(descriptionOf(path)).toContain('show an alert');
    }

    // Each operation names the fields IT returns. The start operation answers
    // `otpSent` or `autoVerified` and never `verified`, so prose telling a
    // client to branch on `data.verified` there described a response that
    // cannot arrive and stranded it before code entry.
    const start = descriptionOf('/api/dash/users/me/change-email');
    expect(start).toContain('data.otpSent');
    expect(start).toContain('data.autoVerified');
    expect(start).not.toContain('data.verified');
    expect(descriptionOf('/api/dash/users/me/change-email/verify')).toContain(
      'data.verified'
    );
  });

  test('credential proof fields describe the optional reauthentication window and errors preserve their code', () => {
    for (const path of [
      '/api/dash/users/me/change-password',
      '/api/dash/users/me/change-email',
      '/api/dash/users/me/change-phone',
    ]) {
      const schema = requestSchemaOf(development(), path, 'post');
      expect(
        objectProperty(objectProperty(schema, 'properties'), 'currentPassword')
          .description
      ).toContain('401 REAUTH_REQUIRED');
      expect(schema.required).not.toContain('currentPassword');
      const error = responseSchemaOf(development(), path, 'post', '401');
      expect(
        objectProperty(objectProperty(error, 'properties'), 'code').type
      ).toBe('string');
    }
  });

  test('builds over both surfaces, and the production one holds no /api/dev path', () => {
    // The case a development-only check cannot reach: a document that builds
    // only with `/api/dev/*` registered answers every authorised production
    // caller with a 500.
    expect(pathsOf(development()).length).toBeGreaterThan(0);
    const paths = pathsOf(production());
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => path.startsWith('/api/dev'))).toEqual([]);
    expect(
      pathsOf(development()).filter((path) => path.startsWith('/api/dev'))
    ).not.toEqual([]);
  });

  test('refuses a binding on a path the Better Auth prefix also claims, whatever the methods', () => {
    // The merge assigns each Better Auth path item, so a binding on a shared
    // path would vanish from the document whether or not the two share a
    // method: the failure mode a published contract cannot afford.
    const generated = {
      paths: { '/api/auth/get-session': { post: { responses: {} } } },
      components: {},
    };
    expect(() =>
      finalizeDocument(generated, [], {
        paths: { '/api/auth/get-session': { get: { responses: {} } } },
        schemas: {},
        securitySchemes: {},
      })
    ).toThrow(
      '/api/auth/get-session is published by a binding and by the Better Auth prefix'
    );
  });

  test('names no /api/internal path — those routes no longer exist', () => {
    expect(
      pathsOf(development()).filter((path) => path.startsWith('/api/internal'))
    ).toEqual([]);
  });

  test('names every route its surface registers', () => {
    for (const [document, bindings] of [
      [production(), REGISTERED_BINDINGS],
      [development(), DEVELOPMENT_BINDINGS],
    ] as const) {
      const documented = new Set(pathsOf(document));
      for (const binding of bindings)
        expect(documented).toContain(openApiPath(binding.entry.path));
    }
  });
});

describe('the envelope schema against the shape handlers actually emit', () => {
  /**
   * Compared against a REAL `PaginationMeta` value rather than a copied list,
   * so a field added to that type without the document fails here: a `meta`
   * that once declared `pageSize` and omitted `pageCount` left every generated
   * client without a pager.
   */
  const meta: PaginationMeta = {
    page: 1,
    perPage: 10,
    total: 0,
    pageCount: 1,
  };

  test('meta declares exactly the keys of a PaginationMeta value', () => {
    const schema = responseSchemaOf(
      production(),
      '/api/dash/users',
      'get',
      '200'
    );
    const metaSchema = objectProperty(
      objectProperty(schema, 'properties'),
      'meta'
    );
    expect(
      Object.keys(objectProperty(metaSchema, 'properties')).toSorted(
        compareCodeUnits
      )
    ).toEqual(Object.keys(meta).toSorted(compareCodeUnits));
  });
});

describe('request and response contract fidelity', () => {
  test('the document is OpenAPI 3.1.1 and every operation is named, tagged, and explicit about security', () => {
    const document = production();
    expect(document.openapi).toBe('3.1.1');
    expect(document.servers).toEqual([expect.objectContaining({ url: '/' })]);

    const operationIds = new Set<string>();
    for (const { operation } of documentOperations(document)) {
      expect(typeof operation.summary).toBe('string');
      expect((operation.summary as string).length).toBeGreaterThan(0);
      expect(Array.isArray(operation.tags)).toBe(true);
      expect(Array.isArray(operation.security)).toBe(true);
      expect(typeof operation.operationId).toBe('string');
      expect(operationIds.has(operation.operationId as string)).toBe(false);
      operationIds.add(operation.operationId as string);
    }
    // Derived, not a literal: one operation per registered binding plus one
    // per Better Auth method, on the PRODUCTION surface.
    const expectedOperations =
      REGISTERED_BINDINGS.length +
      BETTER_AUTH_ENDPOINTS.reduce(
        (total, endpoint) => total + endpoint.methods.length,
        0
      );
    expect(operationIds.size).toBe(expectedOperations);
  });

  test('no subschema carries $schema', () => {
    // A converter stamps it on results spliced in as SUBSCHEMAS, where 2020-12
    // does not allow it.
    const offenders: string[] = [];
    visitObjects(production(), (value) => {
      if ('$schema' in value)
        offenders.push(JSON.stringify(value).slice(0, 80));
    });
    expect(offenders).toEqual([]);
  });

  test('a user and the role endpoint publish the SAME permissions shape', () => {
    // Both handlers map `role.rolePermissions` identically, so the one field
    // the two endpoints share must not have two published types.
    const permissionsOf = (path: string) =>
      objectProperty(
        objectProperty(
          objectProperty(
            responseSchemaOf(production(), path, 'get', '200'),
            'properties'
          ),
          'data'
        ),
        'properties'
      ).permissions;

    const user = permissionsOf('/api/dash/users/{id}');
    expect(user).toEqual({
      type: 'array',
      description: expect.any(String),
      items: expect.objectContaining({ type: 'object' }),
    });
    expect(user).toEqual(permissionsOf('/api/dash/permissions/{id}'));
  });

  test('the two routes that re-issue the session cookie say so', () => {
    for (const pathName of [
      '/api/dash/users/me/change-email',
      '/api/dash/users/me/change-email/verify',
    ]) {
      const responses = operationOf(production(), pathName, 'post')
        .responses as Record<string, Record<string, unknown>>;
      expect(objectProperty(responses['200'] ?? {}, 'headers')).toHaveProperty(
        'Set-Cookie'
      );
    }
    // Not on a route that leaves the identity alone.
    const password = operationOf(
      production(),
      '/api/dash/users/me/change-password',
      'post'
    ).responses as Record<string, Record<string, unknown>>;
    expect(password['200']?.headers).toBeUndefined();
  });

  test('a 503 that only a deployment change clears is not described as a throttle', () => {
    // The limiter owns the same status, and its "retry shortly" wording is
    // wrong for a state only a deployment change clears. The route's own words
    // sit on the operation; the status keeps the policy's.
    for (const pathName of [
      '/api/dash/users/me/change-email',
      '/api/dash/users/me/change-phone',
    ])
      expect(
        String(operationOf(production(), pathName, 'post').description)
      ).toContain('no channel this deployment enables');
    expect(
      String(
        operationOf(production(), '/api/dash/users/me/change-password', 'post')
          .description
      )
    ).not.toContain('channel');
  });

  test('a 503 after a single-use input was spent names the remedy, not a retry', () => {
    const document = development();
    const betterAuthUnavailable = (pathName: string) =>
      String(
        (
          operationOf(
            document,
            `/api/auth${pathName}`,
            betterAuthServes(pathName, 'POST') ? 'post' : 'get'
          ).responses as Record<string, Record<string, unknown>>
        )['503']?.description
      );
    const RETRY = 'deadlock; retry after `Retry-After`';

    // What a retry actually meets, traced per path; the OAuth paths are not
    // served with OAuth disabled, as in this tier.
    const remedies: Record<string, string> = {
      '/passwordless/verify': 'request a new code',
      '/two-factor/otp/verify': 'request a new code',
      '/two-factor/verify-totp': 'next code',
      '/two-factor/passkey/verify':
        'a new one at `/two-factor/passkey/options`',
      '/passkey/delete-passkey': 'a new one at `/two-factor/passkey/grant`',
      '/oauth/google/callback': 'start a new sign-in',
    };
    expect(
      Object.keys(BETTER_AUTH_SPENT_INPUT_REMEDIES).toSorted(compareCodeUnits)
    ).toEqual(Object.keys(remedies).toSorted(compareCodeUnits));
    const served = Object.entries(remedies).filter(
      ([pathName]) =>
        betterAuthServes(pathName, 'POST') || betterAuthServes(pathName, 'GET')
    );
    expect(served.length).toBeGreaterThanOrEqual(5);
    for (const [pathName, remedy] of served) {
      const description = betterAuthUnavailable(pathName);
      expect(description, pathName).toContain(remedy);
      expect(description, pathName).not.toContain(RETRY);
    }
    // Their 503 rolls the spend back, so the retry it invites succeeds.
    for (const pathName of [
      '/two-factor/verify-backup-code',
      '/oauth/result',
      '/sign-in/email',
    ]) {
      if (
        !betterAuthServes(pathName, 'POST') &&
        !betterAuthServes(pathName, 'GET')
      )
        continue;
      expect(betterAuthUnavailable(pathName), pathName).toContain(RETRY);
    }

    // The project's own routes publish theirs on the same status.
    const bindingUnavailable = (
      binding: (typeof DEVELOPMENT_BINDINGS)[number]
    ) =>
      String(
        (
          bindingOperation(document, binding).responses as Record<
            string,
            Record<string, unknown>
          >
        )['503']?.description
      );
    const spentInput = DEVELOPMENT_BINDINGS.filter((binding) =>
      bindingUnavailable(binding).includes('spent')
    );
    expect(spentInput.map(label).toSorted(compareCodeUnits)).toEqual([
      'POST /api/auth/forgot-password/complete',
      'POST /api/auth/forgot-password/reset',
    ]);
    const remedyOf = (name: string) => {
      const binding = spentInput.find((each) => label(each) === name);
      if (!binding) throw new Error(`${name} publishes no spent-input remedy`);
      return bindingUnavailable(binding);
    };
    expect(remedyOf('POST /api/auth/forgot-password/reset')).toContain(
      'request a new code'
    );
    expect(remedyOf('POST /api/auth/forgot-password/complete')).toContain(
      'keep the grant'
    );
    expect(
      DEVELOPMENT_BINDINGS.filter((binding) =>
        String(bindingOperation(document, binding).description).includes(
          'A 503'
        )
      ).map(label)
    ).toEqual([]);
  });

  test('handler-enriched ids stay in the path and out of update bodies', () => {
    const permissionBody = requestSchemaOf(
      production(),
      '/api/dash/permissions/{id}',
      'put'
    );
    expect(
      Object.keys(permissionBody.properties as Record<string, unknown>)
    ).not.toContain('id');

    // The administrative shape alone: self-rename is `PUT /api/dash/users/me`.
    const userBody = requestSchemaOf(
      production(),
      '/api/dash/users/{id}',
      'put'
    );
    expect(userBody.anyOf).toBeUndefined();
    expect(
      Object.keys(userBody.properties as Record<string, unknown>)
    ).not.toContain('id');
    expect(userBody.required).toEqual(
      expect.arrayContaining(['name', 'email', 'roleId', 'isActive'])
    );

    const operation = operationOf(production(), '/api/dash/users/{id}', 'put');
    const forbidden = (operation.responses as Record<string, unknown>)['403'];
    expect(JSON.stringify(forbidden)).toInclude(
      'The path names the caller’s own account'
    );
    const id = (operation.parameters as Record<string, unknown>[]).find(
      (parameter) => parameter.name === 'id'
    );
    // The pattern tolerates the whitespace the runtime trims, so no `format`.
    const idSchema = id?.schema as { type?: unknown; pattern?: string };
    expect(idSchema.type).toBe('string');
    /* eslint-disable-next-line security/detect-non-literal-regexp -- the
       document's own published pattern is the assertion */
    const idPattern = new RegExp(idSchema.pattern ?? '(?!)');
    expect(idPattern.test(generateUuidV7())).toBe(true);
    expect(idPattern.test(crypto.randomUUID())).toBe(false);
  });

  test('runtime password, phone, permission, and pagination constraints survive publication', () => {
    const passwordBody = requestSchemaOf(
      production(),
      '/api/dash/users/me/change-password',
      'post'
    );
    const passwordProperties = objectProperty(passwordBody, 'properties');
    // NOT a pattern, and not the bounds either: NFKC runs before every one of
    // them, so each was refusing passwords the server accepts. What survives is
    // the prose — see `passwordSchema`.
    for (const field of ['currentPassword', 'newPassword']) {
      const leaf = objectProperty(passwordProperties, field);
      expect([field, leaf.pattern, leaf.minLength, leaf.maxLength]).toEqual([
        field,
        undefined,
        undefined,
        undefined,
      ]);
      expect(String(leaf.description)).toContain(
        `${PASSWORD_MIN} to ${PASSWORD_MAX} characters`
      );
    }

    const phoneBody = requestSchemaOf(
      production(),
      '/api/dash/users/me/change-phone',
      'post'
    );
    // A required phone never accepts `''` — the mistake a form is likeliest to
    // submit for an untouched field.
    const phone = (phoneBody.properties as Record<string, unknown>)
      .newPhoneNumber as Record<string, unknown>;
    expect(phone.anyOf).toEqual([
      { type: 'string', minLength: 1 },
      { type: 'number' },
    ]);
    expect(phone.description).toContain('Saudi mobile');

    // The optional one must not inherit that bound: `''` is how it is cleared.
    const userBody = requestSchemaOf(production(), '/api/dash/users', 'post');
    const optionalPhone = objectProperty(
      objectProperty(userBody, 'properties'),
      'phoneNumber'
    );
    expect(optionalPhone.type).toEqual(['string', 'number', 'null']);

    const permissionBody = requestSchemaOf(
      production(),
      '/api/dash/permissions',
      'post'
    );
    const permissions = (
      permissionBody.properties as Record<string, Record<string, unknown>>
    ).permissions;
    expect(permissions?.['x-unique-by']).toBe('name');
    const item = permissions?.items as Record<string, unknown>;
    expect(Array.isArray(item.allOf)).toBe(true);
  });

  /**
   * Every route that runs the shared list parser, MEDIA INCLUDED — it was the
   * one left out, so nothing checked that its published contract matched the
   * descriptor map it enforces.
   */
  const LIST_ROUTES = [
    ['/api/dash/users', USERS_FILTER_COLUMNS],
    ['/api/dash/permissions', PERMISSIONS_FILTER_COLUMNS],
    ['/api/dash/media', MEDIA_FILTER_COLUMNS],
  ] as const;

  test('every list route publishes the complete bounded query DSL and its 422', () => {
    const expected = [
      'filters',
      'joinOperator',
      'maxPerPage',
      'page',
      'perPage',
      'search',
      'sort',
    ];
    for (const [pathName] of LIST_ROUTES) {
      const operation = operationOf(production(), pathName, 'get');
      const parameters = operation.parameters as Record<string, unknown>[];
      expect(
        parameters
          .map((parameter) => parameter.name)
          .filter((name): name is string => typeof name === 'string')
          .toSorted(compareCodeUnits)
          // Media adds `folder` and `scope` of its own; this test owns the
          // shared DSL.
          .filter((name) => expected.includes(name))
      ).toEqual(expected);
      // A digit string, its bounds in the prose.
      const perPage = parameters.find(
        (parameter) => parameter.name === 'perPage'
      );
      expect(perPage?.schema).toMatchObject({
        type: 'string',
        pattern: String.raw`^\d+$`,
      });
      expect(String(perPage?.description)).toContain(`1 to ${MAX_PER_PAGE}`);
      const filters = parameters.find(
        (parameter) => parameter.name === 'filters'
      );
      expect(filters?.schema).toMatchObject({
        type: 'string',
        maxLength: MAX_FILTERS_RAW_LENGTH,
      });
      // The one parameter the parser ignores rather than rejects, so a
      // published length would be a bound the server never enforces.
      const search = parameters.find(
        (parameter) => parameter.name === 'search'
      );
      expect(search?.schema).toEqual({ type: 'string' });
      expect(search?.description).toContain('ignored rather than rejected');
      expect(statusesOf(production(), pathName, 'get')).toContain('422');
    }
  });

  /**
   * The published allowlist IS the enforced one: derived from the descriptor
   * map the handler enforces, and asserted in both directions, so a column
   * added to or removed from the map cannot leave the prose behind.
   */
  test('the published filter contract is derived from the enforced descriptors', () => {
    for (const [pathName, specs] of LIST_ROUTES) {
      const parameters = operationOf(production(), pathName, 'get')
        .parameters as Record<string, unknown>[];
      const describedBy = (name: string): string => {
        const parameter = parameters.find((p) => p.name === name);
        return String(parameter?.description ?? '');
      };
      const filters = describedBy('filters');
      const sort = describedBy('sort');

      /** One column's clause, so an operator is checked against ITS column. */
      const clauseFor = (id: string): string => {
        const opens = filters.indexOf(`\`${id}\` (`);
        expect(opens).toBeGreaterThanOrEqual(0);
        const closes = filters.indexOf(')', opens);
        return filters.slice(opens, closes);
      };

      for (const [id, spec] of Object.entries(specs)) {
        expect(sort).toContain(`\`${id}\``);
        const clause = clauseFor(id);
        expect(clause).toContain(spec.type);
        // Operators the column really accepts, and no operator it refuses:
        // `notILike` is gated by `allowScanOnly` and is a 422 without it.
        for (const operator of operatorsForSpec(spec))
          expect(clause).toContain(operator);
        if (!spec.allowScanOnly) expect(clause).not.toContain('notILike');
        const members = spec.values ?? [];
        for (const member of members) expect(clause).toContain(member);
      }

      // Nothing published that is not enforced. Counted on the clause opener,
      // not the bare id: the prose above the list names the `id` FIELD of each
      // filter object, which is not a column.
      for (const id of ['password', 'deletedAt', 'roleId', 'id'])
        if (!Object.hasOwn(specs, id))
          expect(filters).not.toContain(`\`${id}\` (`);
      expect(filters.split('` (').length - 1).toBe(Object.keys(specs).length);

      // Every enforced cap reaches the caller.
      for (const cap of [
        MAX_FILTER_ITEMS,
        MAX_FILTER_VALUES,
        MAX_ID_LENGTH,
        MAX_VALUE_LENGTH,
      ])
        expect(filters).toContain(String(cap));
      expect(sort).toContain(String(MAX_SORT_ITEMS));
      expect(sort).toContain(String(MAX_ID_LENGTH));
    }
  });

  test('only the sends narrow their channel union to what this deployment enabled', () => {
    // `channelEnabledRefine` is the half `z.toJSONSchema` cannot see.
    const channelsOf = (pathName: string): string[] => {
      const schema = requestSchemaOf(production(), pathName, 'post');
      const branches = (schema.oneOf ?? schema.anyOf) as
        Record<string, unknown>[] | undefined;
      return (branches ?? [])
        .map(
          (branch) =>
            objectProperty(objectProperty(branch, 'properties'), 'channel')
              .const
        )
        .filter((value): value is string => typeof value === 'string');
    };
    const enabled: string[] = OTP_CHANNELS.filter((channel) =>
      isChannelEnabled(channel)
    );
    // Guard: with none enabled the routes are withheld.
    expect(enabled.length).toBeGreaterThan(0);

    for (const pathName of [
      '/api/auth/otp/send',
      '/api/auth/forgot-password/send',
      '/api/auth/passwordless/send',
    ])
      expect(channelsOf(pathName).toSorted(compareCodeUnits)).toEqual(
        enabled.toSorted(compareCodeUnits)
      );

    // A verify spends an already-delivered code, so it accepts a channel
    // disabled since.
    const every: string[] = [...OTP_CHANNELS];
    for (const pathName of [
      '/api/auth/otp/verify',
      '/api/auth/forgot-password/reset',
    ])
      expect(channelsOf(pathName).toSorted(compareCodeUnits)).toEqual(
        every.toSorted(compareCodeUnits)
      );
  });

  test('every application success has concrete data and no success flag, and every refusal is a problem', () => {
    const envelopes = REGISTERED_BINDINGS.filter(
      (binding) => !isRawResponse(binding.entry.response)
    );
    expect(envelopes.length).toBeGreaterThan(0);
    for (const binding of envelopes) {
      const pathName = openApiPath(binding.entry.path);
      const method = binding.entry.method.toLowerCase();
      const successStatus = String(binding.entry.status);
      const success = responseSchemaOf(
        production(),
        pathName,
        method,
        successStatus
      );
      const successProperties = objectProperty(success, 'properties');
      expect(successProperties).not.toHaveProperty('success');
      expect(success.required).toEqual(
        expect.arrayContaining(['message', 'data'])
      );
      expect(
        Object.keys(objectProperty(successProperties, 'data')).length
      ).toBeGreaterThan(0);

      const refusals = bindingStatuses(production(), binding).filter(
        (status) => status !== successStatus
      );
      for (const status of refusals) {
        const error = responseSchemaOf(production(), pathName, method, status);
        const errorProperties = objectProperty(error, 'properties');
        expect(errorProperties).not.toHaveProperty('success');
        expect(objectProperty(errorProperties, 'type').const).toBe(
          'about:blank'
        );
        expect(error.required).toEqual(
          expect.arrayContaining(['type', 'status', 'detail'])
        );
      }
    }
  });

  test('a refusal publishes ids in `data` only at a status whose codes name them, each problem once', () => {
    // Frozen: the statuses where a handler's refusal names ids, traced through
    // `lib/media/errors.ts`. Every other refusal of every binding publishes
    // no `data`, a folder create's and an upload's included.
    const withIds = [
      'DELETE /api/dash/media 409',
      'DELETE /api/dash/media/files 409',
      'DELETE /api/dash/media/folders/{id} 409',
      'POST /api/dash/media/files/{id}/publish 409',
      'POST /api/dash/media/files/{id}/unpublish 409',
      'PUT /api/dash/media 409',
      'PUT /api/dash/media 422',
      'PUT /api/dash/media/files 409',
      'PUT /api/dash/media/files/{id} 409',
      'PUT /api/dash/media/folders/{id} 409',
      'PUT /api/dash/media/folders/{id} 422',
    ];
    const published: Record<string, string[]> = {};
    for (const binding of REGISTERED_BINDINGS) {
      const raw = isRawResponse(binding.entry.response)
        ? Object.keys(binding.entry.response.refusals ?? {})
        : [];
      const responses = bindingOperation(production(), binding)
        .responses as Record<string, Record<string, unknown>>;
      const problems = bindingStatuses(production(), binding).filter(
        (status) =>
          status !== String(binding.entry.status) && !raw.includes(status)
      );
      for (const status of problems) {
        const content = responses[status]?.content as Record<string, unknown>;
        expect(Object.keys(content)).toEqual([PROBLEM_MEDIA_TYPE]);
        const { schema } = content[PROBLEM_MEDIA_TYPE] as {
          schema: { $ref?: unknown };
        };
        (published[String(schema.$ref)] ??= []).push(
          `${binding.entry.method} ${openApiPath(binding.entry.path)} ${status}`
        );
      }
    }
    expect(Object.keys(published).toSorted(compareCodeUnits)).toEqual([
      '#/components/schemas/MediaRefusalProblem',
      '#/components/schemas/Problem',
    ]);
    expect(
      published['#/components/schemas/MediaRefusalProblem']?.toSorted(
        compareCodeUnits
      )
    ).toEqual(withIds.toSorted(compareCodeUnits));

    const problem = (name: string) =>
      resolveRef(production(), { $ref: `#/components/schemas/${name}` });
    const plain = problem('Problem');
    expect(objectProperty(plain, 'properties')).not.toHaveProperty('data');
    const media = problem('MediaRefusalProblem');
    expect(objectProperty(objectProperty(media, 'properties'), 'data')).toEqual(
      expect.objectContaining({
        type: 'object',
        properties: {
          fileIds: expect.any(Object),
          folderIds: expect.any(Object),
        },
      })
    );
    // Omitted when it names nothing, never `null`.
    expect(media.required).toEqual(['type', 'status', 'detail']);
    expect(plain.required).toEqual(['type', 'status', 'detail']);
  });

  test('every media refusal code a route answers is published at its status', () => {
    // The entry's `errors` are the claim (`api/media.ts`); the document is held
    // to it here.
    const expected: Record<string, Record<string, readonly string[]>> = {
      'PUT /api/dash/media': {
        '404': ['FOLDER_NOT_FOUND', 'FILE_NOT_FOUND'],
        '409': ['FILE_BUSY', 'FOLDER_NAME_EXISTS'],
        '422': ['FOLDER_TOO_MANY_CHILDREN', 'FOLDER_CYCLE', 'FOLDER_TOO_DEEP'],
      },
      'DELETE /api/dash/media': {
        '404': ['FOLDER_NOT_FOUND', 'FILE_NOT_FOUND'],
        '409': ['FILE_IN_USE', 'FILE_BUSY', 'FOLDER_NOT_EMPTY', 'FOLDER_BUSY'],
        '422': ['SELECTION_TOO_LARGE'],
      },
      'POST /api/dash/media/delete-preview': {
        '404': ['FOLDER_NOT_FOUND', 'FILE_NOT_FOUND'],
      },
      'GET /api/dash/media/folders/:id': { '404': ['FOLDER_NOT_FOUND'] },
    };
    const codesOf = (binding: AnyBinding) =>
      Object.fromEntries(
        Object.entries(binding.entry.errors ?? {})
          .map(
            ([status, declared]) =>
              [
                status,
                [...(declared?.codes ?? []), ...(declared?.codesWithIds ?? [])],
              ] as const
          )
          .filter(([, codes]) => codes.length > 0)
      );
    for (const [key, statuses] of Object.entries(expected)) {
      const binding = REGISTERED_BINDINGS.find((found) => found.key === key);
      if (!binding) throw new Error(`${key} is not registered`);
      expect(codesOf(binding)).toEqual(statuses);
    }

    const coded = REGISTERED_BINDINGS.filter(
      (binding) => Object.keys(codesOf(binding)).length > 0
    );
    expect(coded.length).toBeGreaterThanOrEqual(Object.keys(expected).length);
    for (const binding of coded) {
      const responses = bindingOperation(production(), binding)
        .responses as Record<string, Record<string, unknown>>;
      const declared = Object.entries(codesOf(binding));
      for (const [status, codes] of declared) {
        const response = responses[status];
        expect(response, `${binding.key} ${status}`).toBeDefined();
        for (const code of codes)
          expect(String(response?.description)).toContain(`\`${code}\``);
      }
    }
  });

  test('each media code is declared with ids exactly where its handler attaches them, and published so', () => {
    // Frozen from the handlers through `lib/media/errors.ts`. A code missing
    // here answers no `data` at that status; `FILE_IN_USE` may too.
    const expected: Record<string, readonly string[]> = {
      'DELETE /api/dash/media 409': [
        'FILE_IN_USE',
        'FILE_BUSY',
        'FOLDER_NOT_EMPTY',
        'FOLDER_BUSY',
      ],
      'DELETE /api/dash/media/files 409': ['FILE_IN_USE', 'FILE_BUSY'],
      'DELETE /api/dash/media/folders/:id 409': [
        'FILE_IN_USE',
        'FILE_BUSY',
        'FOLDER_NOT_EMPTY',
        'FOLDER_BUSY',
      ],
      'POST /api/dash/media/files/:id/publish 409': ['FILE_BUSY'],
      'POST /api/dash/media/files/:id/unpublish 409': ['FILE_BUSY'],
      'PUT /api/dash/media 409': ['FILE_BUSY', 'FOLDER_NAME_EXISTS'],
      'PUT /api/dash/media 422': ['FOLDER_CYCLE', 'FOLDER_TOO_DEEP'],
      'PUT /api/dash/media/files 409': ['FILE_BUSY'],
      'PUT /api/dash/media/files/:id 409': ['FILE_BUSY'],
      'PUT /api/dash/media/folders/:id 409': ['FOLDER_NAME_EXISTS'],
      'PUT /api/dash/media/folders/:id 422': [
        'FOLDER_CYCLE',
        'FOLDER_TOO_DEEP',
      ],
    };
    const statuses = REGISTERED_BINDINGS.flatMap((binding) =>
      Object.entries(binding.entry.errors ?? {}).map(
        ([status, error]) => [binding, status, error] as const
      )
    );
    const declared: Record<string, readonly string[]> = {};
    for (const [binding, status, error] of statuses) {
      const withIds = error?.codesWithIds ?? [];
      expect(
        withIds.filter((code) => error?.codes?.includes(code)),
        `${binding.key} ${status} names a code twice`
      ).toEqual([]);
      if (withIds.length === 0) continue;
      declared[`${binding.key} ${status}`] = withIds;
      const responses = bindingOperation(production(), binding)
        .responses as Record<string, Record<string, unknown>>;
      expect(String(responses[status]?.description)).toContain(
        `With ${withIds.map((code) => `\`${code}\``).join(' or ')}, \`data\` names`
      );
    }
    expect(declared).toEqual(expected);
  });

  test('representative response shapes match handler outputs', () => {
    const users = responseSchemaOf(
      production(),
      '/api/dash/users',
      'get',
      '200'
    );
    expect(users.required).toEqual(['message', 'data', 'meta']);
    const userData = (users.properties as Record<string, unknown>)
      .data as Record<string, unknown>;
    const userItem = userData.items as Record<string, unknown>;
    expect(Object.keys(userItem.properties as Record<string, unknown>)).toEqual(
      expect.arrayContaining([
        'id',
        'name',
        'email',
        'isActive',
        'roleId',
        'role',
        'createdAt',
        'updatedAt',
      ])
    );

    const revoked = responseSchemaOf(
      production(),
      '/api/dash/users/{id}/sessions',
      'delete',
      '200'
    );
    const revokedData = (revoked.properties as Record<string, unknown>)
      .data as Record<string, unknown>;
    const revokedIds = (
      revokedData.properties as Record<string, Record<string, unknown>>
    ).revoked;
    expect(revokedIds).toMatchObject({ type: 'array', uniqueItems: true });
    expect(revokedIds?.items).toMatchObject({ format: 'uuid' });
  });

  test('a shared schema keeps its metadata wherever it is published', () => {
    // The media file schema is inlined where it is used (named schemas are
    // banned); each copy carries the shared schema's own id pattern.
    const file = responseSchemaOf(
      production(),
      '/api/upload/file',
      'post',
      '201'
    );
    expect(file).toMatchObject({
      properties: {
        data: {
          items: {
            properties: {
              id: { type: 'string', format: 'uuid', pattern: UUID_V7_PATTERN },
            },
          },
        },
      },
    });
  });

  test('Better Auth fragments are valid 3.1, filtered, and include hidden session query options', () => {
    const document = production();
    const getSession = operationOf(document, '/api/auth/get-session', 'get');
    expect(
      (getSession.parameters as Record<string, unknown>[])
        .map((parameter) => parameter.name)
        .filter((name): name is string => typeof name === 'string')
        .toSorted(compareCodeUnits)
    ).toEqual(['disableCookieCache', 'disableRefresh']);
    expect(getSession.security).toEqual([{}, { sessionCookie: [] }]);

    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<string, unknown>;
    // The library's own named schemas, kept only while referenced; `Passkey`
    // is contributed by the passkey plugin, so the set depends on which 2FA
    // methods this deployment enables.
    expect(Object.keys(schemas).toSorted(compareCodeUnits)).toEqual(
      [
        'AuthProblem',
        'MediaRefusalProblem',
        'Problem',
        'Session',
        'User',
        ...(isTwoFactorMethodEnabled('passkey') ? ['Passkey'] : []),
      ].toSorted(compareCodeUnits)
    );

    // Every published `$ref` resolves inside this document. A name that does
    // not is a client that cannot be generated at all.
    const refs: string[] = [];
    visitObjects(document, (object) => {
      if (typeof object.$ref === 'string') refs.push(object.$ref);
    });
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith('#/components/schemas/')).toBe(true);
      expect(schemas).toHaveProperty(ref.slice('#/components/schemas/'.length));
    }
    const user = schemas.User as Record<string, unknown>;
    expect(
      Object.keys(user.properties as Record<string, unknown>)
    ).not.toContain('roleName');
    const session = schemas.Session as Record<string, unknown>;
    const metadata = (
      session.properties as Record<string, Record<string, unknown>>
    ).metadata;
    expect(metadata).toMatchObject({ type: 'object', default: {} });

    const invalidTypes: unknown[] = [];
    const nullableKeywords: unknown[] = [];
    visitObjects(document, (object) => {
      if (object.type === 'json') invalidTypes.push(object.type);
      if ('nullable' in object) nullableKeywords.push(object.nullable);
    });
    expect(invalidTypes).toEqual([]);
    expect(nullableKeywords).toEqual([]);
  });

  test('multipart limits and throttling response headers are concrete', () => {
    // Each upload route publishes ITS field name: the record-upload route reads
    // `files`, the library route reads `file`, and a client generated from one
    // block for both would send a form one of them answers "no file" to.
    const upload = requestSchemaOf(
      production(),
      '/api/upload/file',
      'post',
      'multipart/form-data'
    );
    const files = objectProperty(objectProperty(upload, 'properties'), 'files');
    expect(files).toMatchObject({
      type: 'string',
      format: 'binary',
      maxLength: MAX_DOCUMENT_SIZE_MB * 1024 * 1024,
    });
    // From the allowlist itself, not a copy: a type admitted there is published.
    expect(files['x-allowed-content-types']).toEqual([...ALLOWED_MIME_TYPES]);
    expect(upload.required).toEqual(['files']);

    const library = requestSchemaOf(
      production(),
      '/api/dash/media/files',
      'post',
      'multipart/form-data'
    );
    expect(Object.keys(library.properties as Record<string, unknown>)).toEqual([
      'file',
    ]);
    expect(library.required).toEqual(['file']);

    const operation = operationOf(production(), '/api/upload/file', 'post');
    const limited = (
      operation.responses as Record<string, Record<string, unknown>>
    )['429'];
    expect(limited?.headers).toMatchObject({
      'Retry-After': expect.any(Object),
      'X-RateLimit-Limit': expect.any(Object),
      'X-RateLimit-Remaining': expect.any(Object),
    });
  });

  test('405 is not falsely attached to correctly selected operations', () => {
    const offenders: string[] = [];
    for (const { pathName, method, operation } of documentOperations(
      production()
    )) {
      const responses = operation.responses as Record<string, unknown>;
      if ('405' in responses) offenders.push(`${method} ${pathName}`);
    }
    expect(offenders).toEqual([]);
  });
});

describe('the Better Auth surface, per endpoint', () => {
  function operationsFor(authPath: string): string[] {
    const paths = development().paths as Record<string, unknown>;
    const entry = paths[`/api/auth${authPath}`];
    if (!entry) throw new Error(`${authPath} is not in the document`);
    return Object.keys(entry as Record<string, unknown>).toSorted(
      compareCodeUnits
    );
  }

  test('every documented path declares exactly the methods the table declares', () => {
    // The document used to emit `get` AND `post` for all four, so a generated
    // client believed `GET /sign-out`, `GET /sign-in/email` and
    // `GET /passwordless/verify` were supported. Measured against installed
    // better-auth: the first and third answer 404 and the second reaches the
    // captcha plugin's processing before its method is rejected.
    for (const endpoint of BETTER_AUTH_ENDPOINTS)
      expect(operationsFor(endpoint.path)).toEqual(
        endpoint.methods
          .map((method) => method.toLowerCase())
          .toSorted(compareCodeUnits)
      );
  });

  test('a POST-only auth path documents no GET operation', () => {
    expect(operationsFor('/sign-out')).toEqual(['post']);
    expect(operationsFor('/sign-in/email')).toEqual(['post']);
    expect(operationsFor('/passwordless/verify')).toEqual(['post']);
  });

  test('the passwordless POST documents the body it actually validates', () => {
    // `lib/auth/passwordless.ts` parses `verifyOtpSchema`; the document listed no
    // body at all, so a client generated from it sent none and got a 422.
    expect(
      operationOf(development(), '/api/auth/passwordless/verify', 'post')
        .requestBody
    ).toBeDefined();
  });

  test('Better Auth response schemas come from its generated contract', () => {
    const document = development();
    const signIn = operationOf(document, '/api/auth/sign-in/email', 'post');
    const responses = signIn.responses as Record<string, unknown>;

    for (const status of ['200', '400', '401', '403', '404', '500']) {
      const response = responses[status] as Record<string, unknown>;
      const content = response.content as Record<string, unknown>;
      const media = content[mediaTypeOf(status)] as Record<string, unknown>;
      expect(
        Object.keys(media.schema as Record<string, unknown>).length
      ).toBeGreaterThan(0);
    }

    // ⚠️ The 200 is a UNION, and both branches have to be there. A sign-in
    // against a two-factor account answers `twoFactorRedirect` and NO session
    // cookie; a document that published only the completed shape told a
    // generated client that a user who has not finished signing in is signed in.
    const schema = responseSchemaOf(
      document,
      '/api/auth/sign-in/email',
      'post',
      '200'
    ) as { anyOf?: Record<string, unknown>[] };
    expect(schema.anyOf).toHaveLength(2);
    const [completed, challenged = {}] = schema.anyOf ?? [];
    expect(
      Object.keys(completed?.properties as Record<string, unknown>)
    ).toContain('token');
    const challengeKeys = Object.keys(
      resolveRef(document, challenged).properties as Record<string, unknown>
    );
    expect(challengeKeys).toEqual(
      expect.arrayContaining([
        'twoFactorRedirect',
        'twoFactorMethods',
        'twoFactorOptions',
        'defaultMethod',
      ])
    );

    const components = document.components as Record<string, unknown>;
    expect(Object.keys(components.schemas as Record<string, unknown>)).toEqual(
      expect.arrayContaining(['Session', 'User'])
    );
  });

  test('local auth hooks keep their narrower body contract and captcha is a header', () => {
    const document = development();
    const schema = requestSchemaOf(document, '/api/auth/sign-in/email', 'post');

    expect(schema.required).toEqual(['email', 'password']);
    expect(
      Object.keys(schema.properties as Record<string, unknown>)
    ).not.toContain('captcha');
    expect(
      operationOf(document, '/api/auth/sign-in/email', 'post').parameters
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'x-captcha-response',
          in: 'header',
          required: true,
        }),
      ])
    );

    for (const endpoint of BETTER_AUTH_ENDPOINTS) {
      const operation = operationOf(
        document,
        `/api/auth${endpoint.path}`,
        endpoint.methods[0]?.toLowerCase() ?? ''
      );
      expect(hasCaptchaHeader(operation)).toBe(endpoint.captcha);
    }
  });

  test('the custom passwordless success body has a concrete schema', () => {
    // The same challenge as `/sign-in/email`, which the plugin's own hook
    // never would issue here. Both branches are this project's, so they are
    // published as one exclusive union.
    const schema = responseSchemaOf(
      development(),
      '/api/auth/passwordless/verify',
      'post',
      '200'
    ) as { oneOf?: Record<string, unknown>[] };
    expect(schema.oneOf).toHaveLength(2);
    const [completed, challenged] = schema.oneOf ?? [];
    expect(completed?.required).toEqual(['message', 'data']);
    expect(Object.keys(challenged?.properties ?? {})).toContain(
      'twoFactorRedirect'
    );
  });

  test('betterAuthServes answers on the method, not only the path', () => {
    // The predicate the 405 boundary uses.
    expect(betterAuthServes('/sign-out', 'POST')).toBe(true);
    expect(betterAuthServes('/sign-out', 'GET')).toBe(false);
    expect(betterAuthServes('/get-session', 'GET')).toBe(true);
    // Measured: better-auth's own handler throws METHOD_NOT_ALLOWED for a POST
    // here unless `session.deferSessionRefresh` is enabled, which it is not.
    expect(betterAuthServes('/get-session', 'POST')).toBe(false);
    expect(betterAuthServes('/not-an-endpoint', 'GET')).toBe(false);
  });

  test('publishes no library body field the server overwrites or never reads', () => {
    // A client sending `trustDevice: true` was answered 200, and the device
    // was silently not trusted.
    const document = development();
    for (const [authPath, forced] of FORCED_BODY_FIELDS) {
      const properties = Object.keys(
        objectProperty(
          requestSchemaOf(document, `/api/auth${authPath}`, 'post'),
          'properties'
        )
      );
      expect(properties.length).toBeGreaterThan(0);
      expect([
        authPath,
        properties.filter((name) => Object.hasOwn(forced, name)),
      ]).toEqual([authPath, []]);
    }
    // Its every field drives a social provider's logout, and none is configured.
    expect(
      operationOf(document, '/api/auth/sign-out', 'post').requestBody
    ).toBeUndefined();
  });

  test('the sign-in and sign-out answers publish no redirect the server never sends', () => {
    const document = development();
    const signIn = responseSchemaOf(
      document,
      '/api/auth/sign-in/email',
      'post',
      '200'
    ) as { anyOf?: Record<string, unknown>[] };
    const session = objectProperty(signIn.anyOf?.[0] ?? {}, 'properties');
    expect(Object.keys(session).toSorted(compareCodeUnits)).toEqual([
      'redirect',
      'token',
      'user',
    ]);
    expect(session.redirect).toMatchObject({ enum: [false] });
    const signInAnswer = (
      operationOf(document, '/api/auth/sign-in/email', 'post')
        .responses as Record<string, Record<string, unknown>>
    )['200'];
    expect(String(signInAnswer?.description)).not.toContain('redirect');
    expect(signIn.anyOf?.[0]?.description).toBeUndefined();
    const signOut = responseSchemaOf(
      document,
      '/api/auth/sign-out',
      'post',
      '200'
    );
    expect(Object.keys(objectProperty(signOut, 'properties'))).toEqual([
      'success',
    ]);
  });

  test('an answer that sets a cookie of its own publishes `Set-Cookie`', () => {
    const document = development();
    const served = BETTER_AUTH_ENDPOINTS.filter(({ path }) =>
      Object.hasOwn(BETTER_AUTH_SET_COOKIE, path)
    );
    // Named here rather than read from the table: each sets a cookie of its own
    // on success (the WebAuthn challenge one is set by the passkey plugin).
    expect(served.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        '/sign-in/email',
        '/two-factor/verify-totp',
        '/two-factor/verify-backup-code',
        '/two-factor/passkey/verify',
        '/two-factor/trust-device',
        '/passkey/generate-register-options',
        '/sign-out',
      ])
    );
    for (const { path: authPath, methods } of served) {
      const responses = operationOf(
        document,
        `/api/auth${authPath}`,
        methods[0]?.toLowerCase() ?? ''
      ).responses as Record<string, Record<string, unknown>>;
      const published = Object.entries(BETTER_AUTH_SET_COOKIE[authPath] ?? {});
      for (const [status, description] of published)
        expect(objectProperty(responses[status] ?? {}, 'headers')).toEqual(
          expect.objectContaining({
            'Set-Cookie': { description, schema: { type: 'string' } },
          })
        );
    }
  });
});

describe('the refusals an operation declares for its own authorisation', () => {
  /**
   * No authenticated operation once declared a 401 or a 403, so a generated
   * client could not represent the two failures its users hit most. Driven off
   * the bindings and not off a list of paths, so a route added under the wrong
   * policy fails here instead of shipping a contract that omits its refusals.
   */
  const of = (auth: AnyBinding['entry']['policy']['auth']) =>
    DEVELOPMENT_BINDINGS.filter(
      (binding) => binding.entry.policy.auth === auth
    );

  /** The bindings whose declared statuses fail `holds`, named for the failure. */
  const offenders = (
    auth: AnyBinding['entry']['policy']['auth'],
    holds: (statuses: readonly string[]) => boolean
  ): string[] =>
    of(auth)
      .filter((binding) => !holds(bindingStatuses(development(), binding)))
      .map(label);

  test('the bindings carry routes under every policy, so none of these passes vacuously', () => {
    expect(of('permission').length).toBeGreaterThan(0);
    expect(of('session').length).toBeGreaterThan(0);
    expect(of('public').length).toBeGreaterThan(0);
  });

  test('a permission route declares 401 AND 403', () => {
    expect(
      offenders(
        'permission',
        (statuses) => statuses.includes('401') && statuses.includes('403')
      )
    ).toEqual([]);
  });

  test('a session route declares 401', () => {
    // Not 403 by policy alone: `requireSession` answers only 401, and a
    // session route that refuses a contextual grant declares its 403 itself.
    expect(
      offenders('session', (statuses) => statuses.includes('401'))
    ).toEqual([]);
  });

  test('authenticated operations declare the real Better Auth session cookie', async () => {
    const document = development();
    const components = document.components as Record<string, unknown>;
    const securitySchemes = components.securitySchemes as Record<
      string,
      unknown
    >;
    const context = await auth.$context;

    expect(securitySchemes.sessionCookie).toEqual({
      type: 'apiKey',
      in: 'cookie',
      name: context.authCookies.sessionToken.name,
      description: expect.stringContaining('`Set-Cookie`'),
    });

    for (const binding of DEVELOPMENT_BINDINGS)
      expect([
        binding.key,
        bindingOperation(document, binding).security,
      ]).toEqual([
        binding.key,
        binding.entry.policy.auth === 'public' ? [] : [{ sessionCookie: [] }],
      ]);
  });

  test('the two-factor challenge scheme names the cookie the library sets', async () => {
    // The operations that complete a sign-in answer 401 without it, so
    // publishing them as anonymous made a generated client omit it for the
    // whole second step. The name is read from the library.
    const components = development().components as Record<string, unknown>;
    const schemes = components.securitySchemes as Record<
      string,
      Record<string, unknown>
    >;
    const context = await auth.$context;

    expect(schemes.twoFactorChallengeCookie?.name).toBe(
      context.createAuthCookie('two_factor').name
    );
    expect(schemes.twoFactorChallengeCookie?.in).toBe('cookie');
    expect(schemes.twoFactorChallengeCookie?.type).toBe('apiKey');
  });

  test('captcha is published exactly where the gate verifies one', () => {
    // Whether the gate verifies is the binding's policy; that no module
    // verifies one itself is `bindings.test.ts`'s.
    for (const binding of DEVELOPMENT_BINDINGS)
      expect([
        binding.key,
        hasCaptchaHeader(bindingOperation(development(), binding)),
      ]).toEqual([binding.key, binding.entry.policy.captcha]);
    expect(
      DEVELOPMENT_BINDINGS.some((binding) => binding.entry.policy.captcha)
    ).toBe(true);
  });

  test('a public envelope route declares no 401, and a 403 only for its captcha or a write', () => {
    // `public` is about SESSIONS. A captcha refusal is a 403 on a route no
    // session guards, and so is the cross-origin refusal of any write, so only
    // `auth` decides 401.
    const publicEnvelopes = of('public').filter(
      (binding) => !isRawResponse(binding.entry.response)
    );
    expect(
      publicEnvelopes
        .filter((binding) =>
          bindingStatuses(development(), binding).includes('401')
        )
        .map(label)
    ).toEqual([]);
    expect(
      of('public')
        .filter(
          (binding) =>
            bindingStatuses(development(), binding).includes('403') !==
            (binding.entry.policy.captcha ||
              !isSafeMethod(binding.entry.method))
        )
        .map(label)
    ).toEqual([]);
  });

  test('permission-only refusals do not claim a captcha failure', () => {
    const responses = operationOf(development(), '/api/dash/permissions', 'get')
      .responses as Record<string, { description: string }>;
    expect(responses['403']?.description.toLowerCase()).not.toContain(
      'captcha'
    );
  });

  test('a rate-limited binding publishes 429 and 503', () => {
    const limited = DEVELOPMENT_BINDINGS.filter(
      (binding) => binding.entry.policy.rateLimited
    );
    expect(limited.length).toBeGreaterThan(0);
    for (const binding of limited) {
      const statuses = bindingStatuses(development(), binding);
      expect([binding.key, statuses]).toEqual([
        binding.key,
        expect.arrayContaining(['429', '503']),
      ]);
    }
  });

  test('the document route publishes its raw success shape and envelope failures', () => {
    const schema = responseSchemaOf(
      development(),
      '/openapi.json',
      'get',
      '200'
    );

    expect(schema.required).toEqual([
      'openapi',
      'info',
      'servers',
      'tags',
      'components',
      'paths',
    ]);
    expect(statusesOf(development(), '/openapi.json', 'get')).toEqual([
      '200',
      '401',
      '403',
      '413',
      '429',
      '500',
      '503',
    ]);
  });

  test('handler-level 400 and 409 responses are not hidden by generic policy', () => {
    const conflicts = [
      'POST /api/dash/permissions',
      'PUT /api/dash/permissions/:id',
      'POST /api/dash/users',
      'PUT /api/dash/users/:id',
      'POST /api/dash/users/me/change-email',
      'POST /api/dash/users/me/change-email/verify',
      'POST /api/dash/users/me/change-phone',
      'POST /api/dash/users/me/change-phone/verify',
      'POST /api/dev/sign-up',
    ];

    for (const key of conflicts) {
      const separator = key.indexOf(' ');
      const method = key.slice(0, separator).toLowerCase();
      const routePath = openApiPath(key.slice(separator + 1));
      expect(statusesOf(development(), routePath, method)).toContain('409');
    }

    for (const routePath of [
      '/api/dash/permissions/{id}',
      '/api/dash/users/{id}',
    ])
      expect(statusesOf(development(), routePath, 'delete')).toContain('400');
  });

  test('storage health declares its raw bodies and its token requirement', () => {
    const operation = operationOf(development(), '/api/health/storage', 'get');
    // No 429: the route carries no limiter at all now that every caller has to
    // authenticate, which is what keeps the readiness probe off the limiter's
    // write lock. Its 422 (a repeated key) and 500 are the binding's.
    expect(
      Object.keys(operation.responses as Record<string, unknown>).toSorted(
        compareCodeUnits
      )
    ).toEqual(['200', '401', '413', '422', '500', '503']);

    const schema = responseSchemaOf(
      development(),
      '/api/health/storage',
      'get',
      '200'
    );
    expect(Object.keys(schema.properties as Record<string, unknown>)).toEqual([
      'status',
      'checks',
    ]);
    // Every caller that gets a body at all carries the token, so the breakdown
    // is no longer conditional.
    expect(schema.required).toEqual(['status', 'checks']);
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'x-maintenance-token',
          in: 'header',
          required: true,
        }),
      ])
    );
  });

  test('the refusal bodies are the problem, not an unconstrained schema', () => {
    // A client told only the status has been told nothing it can render, which
    // is the half of the defect a status code alone leaves open.
    for (const status of ['401', '403'])
      expect(
        Object.keys(
          objectProperty(
            responseSchemaOf(development(), '/api/dash/users', 'get', status),
            'properties'
          )
        )
      ).toEqual(expect.arrayContaining(['type', 'status', 'detail']));
  });
});

describe('the statuses each Better Auth operation declares', () => {
  /**
   * MEASURED through `app.handle` against installed better-auth 1.7.1, on a
   * throwaway environment with no real database, rather than copied from the
   * dependency's `openAPI()` plugin — whose declarations describe the library
   * and not this deployment (it calls `/get-session` `["GET","POST"]`, where
   * POST answers 405). What each observation was:
   *
   *   400  POST /sign-out with a body Better Auth's own validation refuses
   *   401  POST /sign-in/email on rejected credentials (`lib/auth/index.ts` maps
   *        `LoginRejected`) and from the `session.create` hook both
   *        session-issuing paths run — asserted against a real database in
   *        `tests/integration/sign-in-controls.test.ts`
   *   403  POST /sign-out from an untrusted origin; a missing or refused
   *        captcha (`server/elysia/auth-mount.ts`) and the unverified-contact
   *        gates on the session-issuing paths
   *   404  the allowlist `before` hook, and an endpoint whose channel is off
   *   422  POST /sign-in/email with a body `loginSchema` rejects
   *   429  the 301st GET /get-session from one session, or from one IP
   *        without one (its `preAuthLimit` is 300)
   *   500  POST /sign-in/email once the request reaches an unreachable database
   *   503  any allowlisted path with no trusted client-IP header — the admission
   *        limiter fails closed
   *
   * `/get-session` is the one that has to differ: an absent session is a 200
   * carrying `null`, and Better Auth's origin check does not run on a GET.
   */
  /**
   * The two-factor and passkey surface, probed the same way and written out
   * INDEPENDENTLY of `BETTER_AUTH_PATH_STATUSES`.
   *
   * Deriving these from the production table was tried and rejected: it would
   * make this test assert that one list equals itself, and a path added to the
   * allow-list with a guessed status set would pass. Two lists written from the
   * same measurement, which must agree, is the whole mechanism.
   *
   * Four statuses repeat and are worth naming once. 400 on every POST: Better
   * Call refuses a body it cannot parse before any middleware. 401: no session
   * where one is required, no challenge where one is, a refused password, or a
   * wrong second-factor code. 403: Better Auth's origin check, which engages on
   * any request carrying a COOKIE, so a session-bearing call without an
   * `origin` header never reaches the handler — absent from the GET paths,
   * where that check is skipped. 422: the generic over-length `password` guard.
   *
   * The first probe missed the 400s and the verifiers' 401; the integration
   * tier's document check (`tests/helpers/document-check.ts`) found them, and
   * holds every answer to these lists from now on.
   */
  const TWO_FACTOR_MEASURED: Record<string, readonly string[]> = {
    '/two-factor/disable': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/get-totp-uri': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/totp/start': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '409',
      '422',
    ],
    '/two-factor/totp/confirm': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '409',
      '422',
    ],
    '/two-factor/verify-totp': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/generate-backup-codes': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/passkey/grant': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/verify-backup-code': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/otp/send': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/otp/verify': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/passkey/options': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/passkey/verify': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/trust-device': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/trusted-devices': ['200', '404', '429', '500', '503', '401'],
    '/two-factor/trusted-devices/revoke': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    '/two-factor/methods': ['200', '404', '429', '500', '503', '401'],
    // 409 is the last-method refusal; the 404 already in the base set is a
    // method the caller has not enrolled.
    '/two-factor/methods/disable': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '409',
      '422',
    ],
    '/two-factor/methods/default': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
    // 409 is a `setId` naming a set another tab has already replaced.
    '/two-factor/backup-codes/acknowledge': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '409',
      '422',
    ],
    '/passkey/generate-register-options': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '401',
    ],
    // 409 is a credential deleted between the library's write and the enrolment
    // hook, which leaves nothing to offer as a second factor.
    '/passkey/verify-registration': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '409',
      '422',
    ],
    '/passkey/list-user-passkeys': ['200', '404', '429', '500', '503', '401'],
    // Ours now, not the plugin's: 404 for a passkey that is not the caller's,
    // 409 for the last-method refusal.
    '/passkey/delete-passkey': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '409',
      '422',
    ],
    '/passkey/update-passkey': [
      '200',
      '404',
      '429',
      '500',
      '503',
      '400',
      '401',
      '403',
      '422',
    ],
  };

  const MEASURED: Record<string, readonly string[]> = {
    '/capabilities': ['200', '404', '429', '500', '503'],
    '/reauth/methods': ['200', '401', '404', '429', '500', '503'],
    '/reauth/passkey/options': [
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
      '500',
      '503',
    ],
    '/reauth/passkey/verify': [
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
      '500',
      '503',
    ],
    '/oauth/google/start': [
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
      '500',
      '503',
    ],
    '/oauth/google/callback': [
      '200',
      '302',
      '400',
      '401',
      '404',
      '429',
      '500',
      '503',
    ],
    '/oauth/result': ['200', '401', '404', '429', '500', '503'],
    '/get-session': ['200', '404', '429', '500', '503'],
    '/sign-out': ['200', '400', '403', '404', '429', '500', '503'],
    '/sign-in/email': [
      '200',
      '400',
      '401',
      '403',
      '404',
      '422',
      '429',
      '500',
      '503',
    ],
    '/passwordless/verify': [
      '200',
      '400',
      '401',
      '403',
      '404',
      '422',
      '429',
      '500',
      '503',
    ],
    ...TWO_FACTOR_MEASURED,
  };

  test('every allowlisted path declares exactly what was measured on it', () => {
    // Walks the endpoint table, so a path added to the allowlist without being
    // probed fails here rather than publishing refusals nobody checked.
    for (const endpoint of BETTER_AUTH_ENDPOINTS)
      for (const method of endpoint.methods)
        expect([
          endpoint.path,
          statusesOf(
            development(),
            `/api/auth${endpoint.path}`,
            method.toLowerCase()
          ),
        ]).toEqual([
          endpoint.path,
          [
            ...(MEASURED[endpoint.path] ?? []),
            // Not measured on the path: the request hook refuses a declared
            // length over the prefix's ceiling before the library is called,
            // whatever the method, as it does on a binding that reads no body.
            '413',
          ].toSorted(compareCodeUnits),
        ]);
  });

  /**
   * Where a Better Auth path's 200 comes from. The generated Better Auth
   * contract describes the plugin's INTENDED shapes, and two of them were
   * wrong; this makes "nobody has checked" a failing state rather than a
   * silent default, and two sources one too: they would publish one body and
   * check another.
   */
  function successSourceProblems(
    paths: ReadonlySet<string>,
    sources: readonly (readonly [string, ReadonlySet<string>])[]
  ): string[] {
    const problems: string[] = [];
    for (const path of paths) {
      const named = sources
        .filter(([, keys]) => keys.has(path))
        .map(([name]) => name);
      if (named.length !== 1)
        problems.push(`${path} takes its 200 from [${named.join(', ')}]`);
    }
    for (const [name, keys] of sources)
      for (const key of keys)
        if (!paths.has(key)) problems.push(`${name} has unknown '${key}'`);
    return problems;
  }

  const LIBRARY_VERIFIER_PATHS: ReadonlySet<string> = new Set(
    Object.keys(LIBRARY_VERIFIER_DESCRIPTIONS)
  );
  const KNOWN_PATHS: ReadonlySet<string> = new Set(
    BETTER_AUTH_KNOWN_ENDPOINTS.map((endpoint) => endpoint.path)
  );

  test('every Better Auth path takes its 200 from exactly one source', () => {
    expect(
      successSourceProblems(KNOWN_PATHS, [
        ['PLUGIN_ENDPOINTS', new Set(PLUGIN_ENDPOINTS.keys())],
        ['LIBRARY_VERIFIER_DESCRIPTIONS', LIBRARY_VERIFIER_PATHS],
        ['BETTER_AUTH_TRUSTED_RESPONSES', BETTER_AUTH_TRUSTED_RESPONSES],
      ])
    ).toEqual([]);
    expect(LIBRARY_VERIFIER_PATHS).toEqual(
      new Set(['/two-factor/verify-totp', '/two-factor/verify-backup-code'])
    );
    expect([...BETTER_AUTH_TRUSTED_RESPONSES].filter(isPluginPath)).toEqual([]);

    expect(
      successSourceProblems(new Set(['/ours', '/twice', '/nowhere']), [
        ['OURS', new Set(['/ours', '/twice'])],
        ['THEIRS', new Set(['/twice', '/gone'])],
      ])
    ).toEqual([
      '/twice takes its 200 from [OURS, THEIRS]',
      '/nowhere takes its 200 from []',
      "THEIRS has unknown '/gone'",
    ]);
  });

  test('the backup-code endpoints publish the set id that binds them', () => {
    // Generation returns a `setId` and acknowledgement REQUIRES it; publishing
    // only the password made every generated client send a body the handler
    // answers 422. The pair is asserted together because the value the client
    // must echo is what links them.
    const generated = responseSchemaOf(
      development(),
      '/api/auth/two-factor/generate-backup-codes',
      'post',
      '200'
    );
    const data = (
      generated.properties as Record<string, Record<string, unknown>>
    ).data;
    expect(data?.required).toEqual(['backupCodes', 'setId']);

    const acknowledge = requestSchemaOf(
      development(),
      '/api/auth/two-factor/backup-codes/acknowledge',
      'post'
    );
    expect(
      Object.keys(acknowledge.properties as Record<string, unknown>).toSorted(
        compareCodeUnits
      )
    ).toEqual(['password', 'setId']);
    expect(acknowledge.required).toEqual(['setId']);
  });

  test('the two plugin verifiers publish the body their shared valid() returns', () => {
    for (const endpointPath of LIBRARY_VERIFIER_PATHS) {
      const schema = responseSchemaOf(
        development(),
        `/api/auth${endpointPath}`,
        'post',
        '200'
      );
      expect([endpointPath, schema.required]).toEqual([
        endpointPath,
        ['token', 'user'],
      ]);
    }
  });

  test('every credential-gated operation publishes the cookie requirement', () => {
    // The document decided security from path SPELLING and published
    // `security: []` for every operation behind `sessionMiddleware` or behind
    // the two-factor challenge cookie. It reads the endpoint's own metadata
    // now, so this asserts the two agree rather than restating a list.
    const expected = {
      session: [{ sessionCookie: [] }],
      optional: [{}, { sessionCookie: [] }],
      challenge: [{ twoFactorChallengeCookie: [] }],
      'session-or-challenge': [
        { sessionCookie: [] },
        { twoFactorChallengeCookie: [] },
      ],
      none: [],
    } as const;

    for (const endpoint of BETTER_AUTH_ENDPOINTS)
      for (const method of endpoint.methods) {
        const operation = operationOf(
          development(),
          `/api/auth${endpoint.path}`,
          method.toLowerCase()
        );
        expect([endpoint.path, method, operation.security]).toEqual([
          endpoint.path,
          method,
          expected[endpoint.session],
        ]);
      }

    // The premise: at least one endpoint of each kind exists, so a table that
    // silently collapsed to one value could not satisfy the loop vacuously.
    const kinds = new Set(
      BETTER_AUTH_ENDPOINTS.map((endpoint) => endpoint.session)
    );
    expect([...kinds].toSorted(compareCodeUnits)).toEqual([
      'challenge',
      'none',
      'optional',
      'session',
      'session-or-challenge',
    ]);
  });

  test('a transformed field publishes the constraint that fits its INPUT', () => {
    // `z.toJSONSchema` describes what the validator sees AFTER `z.preprocess`
    // unless asked for the input side. The email schema lowercases and trims
    // first, so an output-side allowlist pattern rejected ` User@Gmail.com ` —
    // an address the server accepts. No `format: 'email'` either, for the
    // same reason; the RESPONSE schemas keep it.
    const email = requestSchemaOf(development(), '/api/dash/users', 'post')
      .properties as Record<string, { pattern?: string; format?: string }>;

    expect(email.email?.format).toBeUndefined();
    /* eslint-disable-next-line security/detect-non-literal-regexp -- the
       pattern comes from the document under test */
    const pattern = new RegExp(email.email?.pattern ?? '(?!)');
    expect(pattern.test('user@gmail.com')).toBe(true);
    expect(pattern.test('User@Gmail.COM')).toBe(true);
    expect(pattern.test(' User@Gmail.com ')).toBe(true);
    expect(pattern.test('someone@example.com')).toBe(false);
  });

  test('a partial-update body publishes that it cannot be empty', () => {
    // Every property optional plus a `.refine` the converter drops: the
    // document described `{}` as a valid request that answers 422.
    for (const path of [
      '/api/dash/media/folders/{id}',
      '/api/dash/media/files/{id}',
    ]) {
      const schema = requestSchemaOf(development(), path, 'put');
      const names = Object.keys(
        (schema.properties ?? {}) as Record<string, unknown>
      ).toSorted(compareCodeUnits);
      expect([path, schema.anyOf]).toEqual([
        path,
        names.map((name) => ({ required: [name] })),
      ]);
    }
  });

  test('a normalised name publishes the characters its refinement rejects', () => {
    const schema = requestSchemaOf(
      development(),
      '/api/dash/media/folders',
      'post'
    );
    const name = (schema.properties as Record<string, { pattern?: string }>)
      .name;
    /* eslint-disable-next-line security/detect-non-literal-regexp -- same: the
       document's own published pattern is the assertion */
    const pattern = new RegExp(name?.pattern ?? '(?!)');

    expect(pattern.test('My Folder')).toBe(true);
    expect(pattern.test('a/b')).toBe(false);
    expect(pattern.test('..')).toBe(false);
  });

  test('a path with its own limiter publishes one auth problem and names the second limiter in the prose', () => {
    // Both producers answer the same auth problem, so there is one body and
    // the description says which limiter may answer.
    const responseOf = (pathName: string, status: string) =>
      (
        operationOf(development(), pathName, 'post').responses as Record<
          string,
          { description?: unknown; content?: unknown }
        >
      )[status];

    for (const status of ['429', '503']) {
      const limited = responseOf('/api/auth/passwordless/verify', status);
      expect(limited?.content).toEqual({
        [PROBLEM_MEDIA_TYPE]: {
          schema: { $ref: '#/components/schemas/AuthProblem' },
        },
      });
      expect(String(limited?.description)).toInclude('verify quota');
      // `/sign-in/email` has no inner limiter, so naming one would advertise
      // a refusal it cannot send.
      expect(
        String(responseOf('/api/auth/sign-in/email', status)?.description)
      ).not.toInclude('verify quota');
    }
  });
});

describe('development-only routes are not registered outside development', () => {
  test('a production surface contains no /api/dev path', () => {
    // The decision is taken once, in `registeredBindings`, so the path is
    // genuinely unrouted rather than guarded inside its handler: 404 on every
    // method, no `Allow`, no OPTIONS answer. Measured before that change with
    // `NODE_ENV=production`: `POST` answered 403 with its distinctive body,
    // `GET` answered `405 Allow: POST, OPTIONS`, `OPTIONS` answered 204 — which
    // confirms the endpoint's existence to any unauthenticated caller.
    const registered = registeredBindings(BINDINGS, false).map(
      ({ entry }) => entry.path
    );

    expect(registered.length).toBeGreaterThan(0);
    expect(registered.filter((path) => path.startsWith('/api/dev'))).toEqual(
      []
    );
    // And the bindings still carry it, so registration is what withholds it.
    expect(
      BINDINGS.some(({ entry }) => entry.path.startsWith('/api/dev'))
    ).toBe(true);
    // The ambient default agrees with the explicit flag outside development.
    expect(REGISTERED_BINDINGS.map(({ key }) => key)).toEqual(
      registeredBindings(BINDINGS, false).map(({ key }) => key)
    );
  });

  test('development keeps it, so the seeding path stays reachable', () => {
    const registered = registeredBindings(BINDINGS, true).map(
      ({ entry }) => entry.path
    );

    expect(registered.some((path) => path.startsWith('/api/dev'))).toBe(true);
    expect(
      new Set(registeredBindings(BINDINGS, false)).isSubsetOf(
        new Set(registeredBindings(BINDINGS, true))
      )
    ).toBe(true);
  });
});

describe('refusals a client branches on are published', () => {
  const description = (pathName: string, method: string, status: string) => {
    const responses = operationOf(production(), pathName, method)
      .responses as Record<string, { description?: unknown }>;
    return String(responses[status]?.description);
  };

  test.each([
    ['post', '/api/dash/users'],
    ['delete', '/api/dash/permissions/{id}'],
    ['post', '/api/dash/users/me/change-password'],
  ])(
    '%s %s names REAUTH_REQUIRED and where to answer it',
    (method, pathName) => {
      const text = description(pathName, method, '401');
      expect(text).toInclude('REAUTH_REQUIRED');
      expect(text).toInclude('POST /api/dash/auth/reauth');
    }
  );

  test('a route without re-authentication keeps the plain 401', () => {
    expect(description('/api/dash/users', 'get', '401')).not.toInclude(
      'REAUTH_REQUIRED'
    );
  });

  test.each([...BETTER_AUTH_PASSWORD_LOCKOUT_PATHS])(
    'Better Auth %s names REAUTH_REQUIRED and both ways to answer it',
    (pathName) => {
      const text = description(`/api/auth${pathName}`, 'post', '401');
      expect(text).toInclude('REAUTH_REQUIRED');
      expect(text).toInclude('`password`');
      expect(text).toInclude('POST /api/dash/auth/reauth');
    }
  );

  test('a Better Auth path that checks no password keeps the plain 401', () => {
    expect(
      description('/api/auth/two-factor/totp/confirm', 'post', '401')
    ).not.toInclude('REAUTH_REQUIRED');
  });

  test.each([
    '/api/dash/auth/reauth',
    '/api/dash/users/me/change-password',
    '/api/dash/users/me/change-email',
  ])('%s publishes the locked-account 429', (pathName) => {
    expect(description(pathName, 'post', '429')).toInclude('locked');
  });

  test.each([
    '/api/auth/two-factor/get-totp-uri',
    '/api/auth/two-factor/disable',
    '/api/auth/two-factor/passkey/grant',
  ])('%s publishes the locked-account 429 as an auth problem', (pathName) => {
    const responses = operationOf(production(), pathName, 'post')
      .responses as Record<
      string,
      { description?: unknown; content?: unknown }
    >;
    expect(String(responses['429']?.description)).toInclude('locked');
    expect(responses['429']?.content).toEqual({
      [PROBLEM_MEDIA_TYPE]: {
        schema: { $ref: '#/components/schemas/AuthProblem' },
      },
    });
  });

  test('every write publishes the cross-origin 403', () => {
    expect(description('/api/dash/auth/reauth', 'post', '403')).toInclude(
      'origin'
    );
  });

  test('every envelope route publishes the database 503 with Retry-After', () => {
    const envelopes = REGISTERED_BINDINGS.filter(
      (binding) => !isRawResponse(binding.entry.response)
    );
    for (const binding of envelopes) {
      const responses = bindingOperation(production(), binding)
        .responses as Record<
        string,
        { description?: unknown; headers?: unknown }
      >;
      expect(String(responses['503']?.description), binding.key).toInclude(
        'deadlock'
      );
      expect(responses['503']?.headers, binding.key).toHaveProperty(
        'Retry-After'
      );
    }
  });

  test('a binding publishes its refusals as a problem and its success as JSON, a raw refusal aside', () => {
    const bodies = REGISTERED_BINDINGS.flatMap((binding) => {
      const raw = isRawResponse(binding.entry.response)
        ? Object.keys(binding.entry.response.refusals ?? {})
        : [];
      const responses = bindingOperation(production(), binding)
        .responses as Record<string, { content?: Record<string, unknown> }>;
      return Object.entries(responses)
        .filter(
          ([status, response]) =>
            response.content !== undefined && !raw.includes(status)
        )
        .map(([status, response]) => ({
          at: `${binding.key} ${status}`,
          mediaTypes: Object.keys(response.content ?? {}),
          expected: [mediaTypeOf(status)],
        }));
    });
    expect(bodies.length).toBeGreaterThan(0);
    for (const { at, mediaTypes, expected } of bodies)
      expect(mediaTypes, at).toEqual(expected);
  });

  test('every Better Auth refusal is the auth problem, whoever raises it', () => {
    const bound = new Set(
      REGISTERED_BINDINGS.map(({ entry }) => openApiPath(entry.path))
    );
    const refusals = documentOperations(production())
      .filter(
        ({ pathName }) =>
          pathName.startsWith('/api/auth/') && !bound.has(pathName)
      )
      .flatMap(({ pathName, method, operation }) =>
        Object.entries(
          operation.responses as Record<string, { content?: unknown }>
        )
          .filter(([status]) => Number(status) >= 400)
          .map(([status, response]) => ({
            at: `${method} ${pathName} ${status}`,
            content: response.content,
          }))
      );
    expect(refusals.length).toBeGreaterThan(0);
    for (const { at, content } of refusals)
      expect(content, at).toEqual({
        [PROBLEM_MEDIA_TYPE]: {
          schema: { $ref: '#/components/schemas/AuthProblem' },
        },
      });
  });

  test('the problems carry their members, and only the media one carries `data`', () => {
    const schemas = (production().components as Record<string, unknown>)
      .schemas as Record<string, Record<string, unknown>>;
    const membersOf = (name: string) =>
      Object.keys(objectProperty(schemas[name] ?? {}, 'properties')).toSorted(
        compareCodeUnits
      );
    const common = ['code', 'detail', 'status', 'title', 'type'];
    expect(membersOf('Problem')).toEqual(common);
    expect(membersOf('MediaRefusalProblem')).toEqual(
      [...common, 'data'].toSorted(compareCodeUnits)
    );
    expect(membersOf('AuthProblem')).toEqual(
      [...common, 'message'].toSorted(compareCodeUnits)
    );
    expect(schemas.AuthProblem?.required).toContain('message');
    for (const name of ['Problem', 'MediaRefusalProblem', 'AuthProblem'])
      expect(schemas[name]?.required, name).toEqual(
        expect.arrayContaining(['type', 'status', 'detail'])
      );
  });

  test('every operation publishes the 500 with the code a committed write answers', () => {
    const operations = documentOperations(production());
    expect(operations.length).toBeGreaterThan(0);
    for (const { pathName, method, operation } of operations) {
      const description = String(
        (operation.responses as Record<string, { description?: unknown }>)[
          '500'
        ]?.description
      );
      expect(description, `${method} ${pathName}`).toInclude(
        'invalid_response'
      );
      expect(description, `${method} ${pathName}`).toInclude(
        'do not send it again'
      );
    }
  });

  test('every Better Auth operation publishes the database 503', () => {
    const paths = production().paths as Record<string, unknown>;
    const betterAuth = Object.keys(paths).filter((pathName) =>
      pathName.startsWith('/api/auth/')
    );
    expect(betterAuth.length).toBeGreaterThan(0);
    for (const pathName of betterAuth) {
      const operations = Object.entries(
        paths[pathName] as Record<
          string,
          { responses?: Record<string, { description?: unknown }> }
        >
      );
      for (const [method, operation] of operations)
        expect(
          String(operation.responses?.['503']?.description),
          `${method} ${pathName}`
        ).toInclude('deadlock');
    }
  });

  test('the TOTP confirmation publishes its enrolment deadline', () => {
    expect(
      description('/api/auth/two-factor/totp/confirm', 'post', '400')
    ).toInclude('/two-factor/totp/start');
  });
});
