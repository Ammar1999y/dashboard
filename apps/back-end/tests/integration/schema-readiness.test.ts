/**
 * Readiness and the migration ledgers. A container deployed ahead of its
 * `db:migrate` must not pass; one behind the schema must, since the schema is
 * migrated while the previous release still serves; and one that cannot learn
 * what is applied must not be held back for it.
 */
import { afterEach, beforeAll, expect, spyOn, test } from 'bun:test';

import { sql } from 'drizzle-orm';

import { app } from '@/app';
import * as database from '@/db';
import * as schemaVersion from '@/db/schema-version';

import { HTTP_STATUS } from '@app/shared/http-status';

import { SQLITE_MAINTENANCE_TOKEN } from '@/lib/env.server';

import { compareCodeUnits } from '@/utils/text';

import { assertHarnessDatabase } from '../helpers/database';
import { baseHeaders } from '../helpers/session';

beforeAll(() => assertHarnessDatabase());

const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const refusal = (errno: string) =>
  Object.assign(new Error('refused'), { errno });
const UNDEFINED_FUNCTION = refusal('42883');
const UNDEFINED_TABLE = refusal('42P01');
const INSUFFICIENT_PRIVILEGE = refusal('42501');

/** What each way of reading the ledgers answers, and the lines written meanwhile. */
function ledgers(answers: Record<'function' | 'tables', string[] | Error>) {
  const lines = spyOn(console, 'error').mockImplementation(() => {});
  cleanups.push(() => lines.mockRestore());
  const asked = spyOn(database, 'appliedMigrations').mockImplementation(
    async (from) => {
      const answer = answers[from];
      if (answer instanceof Error) throw answer;
      return answer;
    }
  );
  cleanups.push(() => asked.mockRestore());
  return { asked, answers, lines: () => lines.mock.calls.map(String) };
}

async function readiness() {
  const response = await app.handle(
    new Request('http://localhost/api/health/storage', {
      headers: baseHeaders({
        'x-maintenance-token': SQLITE_MAINTENANCE_TOKEN ?? '',
      }),
    })
  );
  return { status: response.status, body: (await response.json()) as unknown };
}

test('the function and the ledgers themselves answer alike, and name every file', async () => {
  const applied = await database.appliedMigrations('function');
  const read = await database.appliedMigrations('tables');
  expect(read.toSorted(compareCodeUnits)).toEqual(
    applied.toSorted(compareCodeUnits)
  );
  expect(applied).toContainEqual(
    expect.stringMatching(/^sql \d+_applied_migrations\.sql$/)
  );
  expect(await schemaVersion.schemaCheck()()).toBe(true);
});

test('without the function, the server’s own refusal leads to the ledgers', async () => {
  const [written] = await database.db.execute<{ ddl: string }>(
    sql`select pg_get_functiondef('applied_migrations'::regproc) as ddl`
  );
  if (!written) throw new Error('the function is missing');
  await database.db.execute(sql`drop function applied_migrations()`);
  try {
    await expect(database.appliedMigrations('function')).rejects.toMatchObject({
      errno: '42883',
    });
    expect(await schemaVersion.schemaCheck()()).toBe(true);
  } finally {
    await database.db.execute(sql.raw(written.ddl));
  }
});

test('a release waits for its own migrations, and survives those of the next', async () => {
  const applied = await database.appliedMigrations('function');
  const { asked, answers, lines } = ledgers({
    function: applied,
    tables: applied,
  });
  const isCurrent = schemaVersion.schemaCheck();
  const newest = ['drizzle ', 'sql '].map((ledger) =>
    applied
      .filter((name) => name.startsWith(ledger))
      .toSorted(compareCodeUnits)
      .at(-1)
  );

  for (const lacking of newest) {
    answers.function = applied.filter((name) => name !== lacking);
    expect(await isCurrent()).toBe(false);
    expect(await isCurrent()).toBe(false);
  }
  // Polled every few seconds, so each finding is said once.
  expect(lines()).toHaveLength(newest.length);
  expect(lines().at(-1)).toContain(newest.at(-1)?.slice('sql '.length) ?? '');
  expect(lines().at(-1)).toContain('bun run db:migrate');

  answers.function = [
    ...applied,
    'drizzle 9999999999999',
    'sql 999_of_the_next_release.sql',
  ];
  expect(await isCurrent()).toBe(true);
  const { length } = asked.mock.calls;
  expect(await isCurrent()).toBe(true);
  expect(asked.mock.calls).toHaveLength(length);
});

test('where the function is missing, the ledgers say whether a migration is', async () => {
  const applied = await database.appliedMigrations('function');
  const { answers, lines } = ledgers({
    function: UNDEFINED_FUNCTION,
    tables: applied.filter((name) => !name.endsWith('_applied_migrations.sql')),
  });
  // A database of the release before the function.
  expect(await schemaVersion.schemaCheck()()).toBe(false);
  expect(lines().at(-1)).toMatch(/"files":\["\d+_applied_migrations\.sql"\]/);

  // Nobody has migrated it at all.
  answers.tables = UNDEFINED_TABLE;
  expect(await schemaVersion.schemaCheck()()).toBe(false);

  // Dropped by hand: nothing is missing from the schema.
  answers.tables = applied;
  expect(await schemaVersion.schemaCheck()()).toBe(true);
});

test('what cannot be compared is said and fails nothing', async () => {
  const { answers, lines } = ledgers({
    function: UNDEFINED_FUNCTION,
    tables: INSUFFICIENT_PRIVILEGE,
  });
  const isCurrent = schemaVersion.schemaCheck();
  expect(await isCurrent()).toBeNull();
  answers.function = INSUFFICIENT_PRIVILEGE;
  expect(await isCurrent()).toBeNull();
  expect(lines()).toHaveLength(1);
  expect(lines()[0]).toContain('health.schema not compared');

  const check = spyOn(schemaVersion, 'isSchemaCurrent').mockResolvedValue(null);
  cleanups.push(() => check.mockRestore());
  const { status, body } = await readiness();
  expect(status).toBe(HTTP_STATUS.OK);
  expect(body).toMatchObject({ status: 'ok', checks: { postgres: true } });
  expect(body).not.toHaveProperty('checks.migrations');
});

test('readiness answers 503 until the schema is current', async () => {
  const check = spyOn(schemaVersion, 'isSchemaCurrent').mockResolvedValue(
    false
  );
  cleanups.push(() => check.mockRestore());
  expect(await readiness()).toMatchObject({
    status: HTTP_STATUS.SERVICE_UNAVAILABLE,
    body: { status: 'degraded', checks: { postgres: true, migrations: false } },
  });

  check.mockRestore();
  expect(await readiness()).toMatchObject({
    status: HTTP_STATUS.OK,
    body: { checks: { migrations: true } },
  });
});

test('a role with no right on the ledgers reads them through the function alone', async () => {
  const role = `readiness_${crypto.randomUUID().replaceAll('-', '')}`;
  const undone = new Error('undone');
  const attempt = database.withTransaction(async (tx) => {
    await tx.execute(sql.raw(`create role ${role}`));
    await tx.execute(sql.raw(`set local role ${role}`));
    const [row] = await tx.execute<{ files: number }>(
      sql`select count(*)::int as files from applied_migrations()`
    );
    expect(row?.files).toBeGreaterThan(0);
    const [held] = await tx.execute<{ held: boolean }>(
      sql`select has_schema_privilege('drizzle', 'usage') as held`
    );
    expect(held?.held).toBe(false);
    throw undone;
  });
  await expect(attempt).rejects.toBe(undone);
});
