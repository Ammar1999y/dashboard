/**
 * The two database accounts of `reports/coolify-deployment.md` §3.3: its
 * statements, run as they are printed there, on a database of this file's own,
 * then the application's work under the limited account.
 */
import { SQL } from 'bun';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import crypto from 'node:crypto';

import { newRunToken } from '../helpers/names';
import {
  adminUrl,
  dropWorkerDatabases,
  provisionDatabases,
  workerUrl,
} from '../helpers/provision';
import { masked, runScript } from '../helpers/script';

const token = newRunToken(Date.now(), crypto.randomBytes(6).toString('hex'));
const admin = new SQL(adminUrl(), { max: 1 });
const names = await provisionDatabases(admin, token, 1);
const owner = new SQL(workerUrl(token, 1), { max: 1 });

// Roles belong to the whole server, so the printed name may be somebody's.
const account = `app_user_${crypto.randomBytes(6).toString('hex')}`;
const password = crypto.randomBytes(16).toString('hex');
const limited = new URL(workerUrl(token, 1));
limited.username = account;
limited.password = password;
const app = new SQL(limited.href, { max: 1 });

const runbook = await Bun.file('reports/coolify-deployment.md').text();

/** The SQL block that holds `marker`, for this run's account. */
function printed(marker: string): string {
  const block = runbook
    .matchAll(/```sql\n([\s\S]*?)```/g)
    .map(([, text = '']) => text)
    .find((text) => text.includes(marker));
  if (!block) throw new Error(`the runbook has no SQL with "${marker}"`);
  return block
    .replaceAll('app_user', () => account)
    .replaceAll('…', () => password);
}

beforeAll(async () => {
  await owner.unsafe(printed('CREATE ROLE app_user'));
}, 60_000);
afterAll(async () => {
  await app.close();
  // Its default grants outlive its tables' and would keep the role.
  await owner.unsafe(`drop owned by ${account}; drop role ${account}`);
  await owner.close();
  expect(await dropWorkerDatabases(admin, names)).toEqual([]);
  await admin.close();
}, 120_000);

const refusal = async (statement: string) => {
  try {
    await app.unsafe(statement);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return 'allowed';
};

test('the application reads and writes, and its first administrator is created', async () => {
  const { exit, stderr } = await runScript(
    'scripts/create-admin.ts',
    ['--email=limited@gmail.com', '--name=Limited Account'],
    { ...process.env, DATABASE_URL: limited.href }
  );
  expect({ exit, stderr: masked(stderr) }).toEqual({ exit: 0, stderr: '' });
  const [counts] = await app`
    select (select count(*)::int from users) as users,
      (select count(*)::int from audit_logs) as audited`;
  expect(counts).toEqual({ users: 1, audited: 1 });
}, 60_000);

test('it can tell whether the migrations are applied', async () => {
  const [row]: Array<{ applied: number }> =
    await app`select count(*)::int as applied from applied_migrations()`;
  expect(row?.applied).toBeGreaterThan(50);
});

test.each([
  ['change an audit row', "update audit_logs set user_email = 'x'"],
  ['delete an audit row', 'delete from audit_logs'],
  ['empty a table', 'truncate sessions'],
  ['read the migration ledger', 'select * from drizzle.__drizzle_migrations'],
  ['create a table', 'create table probe (id int)'],
])('it may not %s', async (_label, statement) => {
  expect(await refusal(statement)).toContain('permission denied');
});

test('it may not drop a table', async () => {
  expect(await refusal('drop table users')).toContain('must be owner');
});

test('a table of a later migration is within its reach', async () => {
  await owner`create table later_release (id int)`;
  expect(await refusal('insert into later_release values (1)')).toBe('allowed');
  await owner`drop table later_release`;
});

test('the check the runbook prints finds nothing amiss', async () => {
  const [rights = '', unreadable = ''] = printed('has_table_privilege')
    .split(';')
    .map((statement) => statement.trim());
  const held: boolean[][] = await owner.unsafe(rights).values();
  expect(held.flat()).toEqual([false, false, true]);
  expect(await owner.unsafe(unreadable)).toHaveLength(0);
});
