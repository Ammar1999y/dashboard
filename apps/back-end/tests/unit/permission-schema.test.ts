import { describe, expect, test } from 'bun:test';

import { Ajv2020 } from 'ajv/dist/2020';

/**
 * Contract probe for the permission payload schemas (C-04).
 *
 * Covers the shapes the dashboard client actually emits, plus the ones an
 * external caller plausibly emits, so a future strictness change has to declare
 * which of them it is breaking.
 */
import { permissionValidationMsg } from '@app/shared/messages/validation';
import {
  adminUpdatePermissionBodySchema,
  createPermissionSchema,
  pagePermissionSchema,
  permissionsArraySchema,
} from '@app/shared/validation/permissions';

import { publishedSchema } from '@/lib/http/openapi/finalize';

/**
 * One `bun test` case per assertion, keeping every original `check(...)` call
 * site unchanged.
 *
 * This file used to be a standalone CLI probe that kept its own tally and exited
 * with a status. It therefore did not match Bun's test glob and had NEVER run in
 * CI — three of the twelve files in this directory were in that state, so
 * `bun run test`'s "60 pass" covered six files, not nine. Renaming alone would
 * have been worse than leaving it out: an explicit exit inside a test file ends
 * the whole run, silently skipping every file after it.
 *
 * `ok` is evaluated by the caller before the case runs, which is exactly what the
 * CLI version did; `detail` goes into the test name so a failure reads the same
 * as the old `FAIL  <label>  <detail>` line.
 */
function check(label: string, ok: boolean, detail = ''): void {
  test(detail ? `${label} — ${detail}` : label, () => {
    expect(ok).toBe(true);
  });
}

function page(input: unknown) {
  const r = pagePermissionSchema.safeParse(input);
  return r.success
    ? { ok: true as const, data: r.data }
    : { ok: false as const, msg: r.error.issues[0]?.message ?? '' };
}

// ── what the current UI sends: only the page's own available actions ──
const uiHome = page({ name: 'home', permissions: { view: true } });
check('UI home matrix accepted', uiHome.ok, JSON.stringify(uiHome));

const uiUsers = page({
  name: 'users',
  permissions: {
    view: true,
    viewOwn: false,
    edit: true,
    editOwn: false,
    delete: false,
    deleteOwn: false,
    create: true,
  },
});
check('UI users matrix accepted', uiUsers.ok, JSON.stringify(uiUsers));

// ── uniform full matrix from an external caller ────────────────────────
const uniform = page({
  name: 'home',
  permissions: { view: true, edit: false, delete: false, create: false },
});
check('unavailable actions set false are normalized away', uniform.ok);
check(
  'normalized matrix keeps only available actions',
  uniform.ok && JSON.stringify(uniform.data.permissions) === '{"view":true}',
  uniform.ok ? JSON.stringify(uniform.data.permissions) : ''
);

// ── granting something the page cannot express is still refused ────────
const granted = page({ name: 'home', permissions: { view: true, edit: true } });
check(
  'unavailable action set TRUE is rejected',
  !granted.ok,
  granted.ok ? '' : granted.msg
);

// ── unknown/misspelled keys are still refused ──────────────────────────
const typo = page({ name: 'home', permissions: { view: true, dleete: true } });
check('misspelled action rejected', !typo.ok);
const typoFalse = page({
  name: 'home',
  permissions: { view: true, dleete: false },
});
check('misspelled action rejected even when false', !typoFalse.ok);

// ── structural guards unchanged ────────────────────────────────────────
check(
  'null permissions rejected',
  !page({ name: 'home', permissions: null }).ok
);
check('missing permissions rejected', !page({ name: 'home' }).ok);
check('unknown page rejected', !page({ name: 'nope', permissions: {} }).ok);
check(
  'extra top-level key rejected',
  !page({ name: 'home', permissions: { view: true }, extra: 1 }).ok
);
check(
  'write without view rejected',
  !page({ name: 'users', permissions: { edit: true, view: false } }).ok
);
check(
  'editOwn with viewOwn accepted',
  page({ name: 'users', permissions: { editOwn: true, viewOwn: true } }).ok
);
check(
  'create alone accepted (no view needed)',
  page({ name: 'users', permissions: { create: true } }).ok
);

// ── collection contracts ───────────────────────────────────────────────
const clientCreatePayload = {
  roleName: 'محرر',
  description: 'وصف',
  isActive: true,
  permissions: [
    { name: 'home', permissions: { view: true } },
    {
      name: 'users',
      permissions: {
        view: true,
        viewOwn: false,
        edit: false,
        editOwn: false,
        delete: false,
        deleteOwn: false,
        create: false,
      },
    },
  ],
};

check(
  'collection POST accepts the real client payload',
  createPermissionSchema.safeParse(clientCreatePayload).success,
  JSON.stringify(
    createPermissionSchema.safeParse(clientCreatePayload).error?.issues?.[0]
  )
);

// The collection POST is deliberately lenient on unknown TOP-LEVEL keys, so a
// caller may post back a response object and have the server-owned fields
// dropped. Asserting they are STRIPPED, not merely accepted.
const withServerOwned = createPermissionSchema.safeParse({
  ...clientCreatePayload,
  scope: 'standard',
  createdBy: '019702b8-6c2e-7000-8000-000000000000',
  createdAt: '2026-01-01',
  usersCount: 3,
});
check('collection POST accepts server-owned extras', withServerOwned.success);
check(
  'collection POST STRIPS them from the parsed output',
  withServerOwned.success &&
    ['scope', 'createdBy', 'createdAt', 'usersCount'].every(
      (k) => !(k in withServerOwned.data)
    ),
  withServerOwned.success ? Object.keys(withServerOwned.data).join(',') : ''
);
check(
  'an empty description is none, so it never reads as a change of one',
  createPermissionSchema.parse({ ...clientCreatePayload, description: ' ' })
    .description === null
);
check(
  'collection POST still rejects a missing required field',
  !createPermissionSchema.safeParse({
    description: 'x',
    permissions: clientCreatePayload.permissions,
  }).success
);
check(
  'strict PUT accepts the real client payload',
  adminUpdatePermissionBodySchema.safeParse({
    roleName: 'محرر',
    description: 'وصف',
    isActive: true,
    permissions: clientCreatePayload.permissions,
  }).success
);
check(
  'strict PUT rejects a response-only field',
  !adminUpdatePermissionBodySchema.safeParse({
    roleName: 'محرر',
    isActive: true,
    usersCount: 3,
  }).success
);
// The target comes from the path. `id` in the body used to be accepted by the
// with-`id` variant the handler parsed and then silently overridden, while the
// published schema promised a 422 for it.
check(
  'strict PUT rejects an id in the body',
  !adminUpdatePermissionBodySchema.safeParse({
    id: '019702b8-6c2e-7000-8000-000000000000',
    roleName: 'محرر',
    isActive: true,
  }).success
);

// ── a grant that needs one on another page ─────────────────────────────
describe('page prerequisites', () => {
  const create = { name: 'users', permissions: { create: true } } as const;
  const view = (action: 'view' | 'viewOwn') => ({
    name: 'permissions',
    permissions: { [action]: true },
  });
  const cases: readonly (readonly [string, unknown[], boolean])[] = [
    ['users create with permissions view', [create, view('view')], true],
    ['the same, pages reversed', [view('view'), create], true],
    ['users create alone', [create], false],
    ['users create with permissions viewOwn', [create, view('viewOwn')], false],
    [
      'users create with permissions view false',
      [create, { name: 'permissions', permissions: { view: false } }],
      false,
    ],
    [
      'users create false needs nothing',
      [{ name: 'users', permissions: { create: false } }],
      true,
    ],
    ['permissions view alone', [view('view')], true],
  ];
  const ajv = new Ajv2020({ strict: false });
  const published = ajv.compile(
    publishedSchema(permissionsArraySchema, 'input')
  );

  for (const [label, matrix, accepted] of cases)
    test(`${label}: ${accepted ? 'accepted' : 'refused'}, as the document says`, () => {
      const parsed = permissionsArraySchema.safeParse(matrix);
      expect(parsed.success).toBe(accepted);
      if (!accepted)
        expect(parsed.error?.issues.map(({ message }) => message)).toContain(
          permissionValidationMsg.prerequisiteRequired(
            { page: 'users', action: 'create' },
            { page: 'permissions', action: 'view' }
          )
        );
      expect(published(matrix)).toBe(accepted);
    });

  test('role create and update carry the rule too', () => {
    const body = {
      roleName: 'منشئ',
      isActive: true,
      permissions: [create],
    };
    expect(createPermissionSchema.safeParse(body).success).toBe(false);
    expect(adminUpdatePermissionBodySchema.safeParse(body).success).toBe(false);
    expect(
      adminUpdatePermissionBodySchema.safeParse({
        ...body,
        permissions: undefined,
      }).success
    ).toBe(true);
  });
});
