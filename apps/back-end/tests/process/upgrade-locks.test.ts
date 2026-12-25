/**
 * `scripts/migrate.ts` beside a request of the release still serving, which
 * reads two of the changed tables in the other order: the migrator lets go and
 * starts over, and the request gets its answer.
 */
import { SQL } from 'bun';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import crypto from 'node:crypto';

import { processOutput } from '@/scripts/process-output';

import { migrateUpTo } from '../helpers/earlier-schema';
import { newRunToken } from '../helpers/names';
import {
  adminUrl,
  dropWorkerDatabases,
  provisionDatabases,
  workerUrl,
} from '../helpers/provision';

const token = newRunToken(Date.now(), crypto.randomBytes(6).toString('hex'));
const admin = new SQL(adminUrl(), { max: 1 });
const names = await provisionDatabases(admin, token, 1);
const url = workerUrl(token, 1);
const client = new SQL(url, { max: 1 });
const reader = new SQL(url, { max: 1 });

// The migration after it changes `users`, then `accounts`.
beforeAll(() => migrateUpTo(client, '0010_media_unfiled'), 120_000);
afterAll(async () => {
  await client.close();
  await reader.close();
  expect(await dropWorkerDatabases(admin, names)).toEqual([]);
  await admin.close();
}, 120_000);

/** Resolves once the migrator holds `held` and waits for `awaited`. */
async function untilBlocked(held: string, awaited: string): Promise<void> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
    const [state]: Array<{ holds: boolean | null; waits: boolean | null }> =
      await client`
        select bool_or(lock.granted and lock.relation = ${held}::regclass) as holds,
          bool_or(not lock.granted and lock.relation = ${awaited}::regclass) as waits
        from pg_locks lock
        where lock.mode = 'AccessExclusiveLock' and lock.locktype = 'relation'
          and lock.database = (select oid from pg_database where datname = current_database())`;
    if (state?.holds && state.waits) return;
    await Bun.sleep(10);
  }
  throw new Error('the migrator never waited');
}

test('a request reading the changed tables in another order is answered, and the migration waits for it', async () => {
  const child = await reader.begin(async (tx) => {
    await tx`select count(*) from accounts`;
    const migrator = Bun.spawn(
      [process.execPath, '--no-env-file', 'scripts/migrate.ts'],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          DATABASE_URL: url,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    await untilBlocked('users', 'accounts');
    const [answer] = await tx`select count(*)::int as users from users`;
    expect(answer).toEqual({ users: 0 });
    return migrator;
  });
  const { stdout, stderr, code } = await processOutput(child);
  expect({ stderr, code }).toEqual({ stderr: '', code: 0 });
  expect(stdout).toContain('tables in use, trying again');
}, 120_000);

test('a migration that fails prints the reason, not the statement alone', async () => {
  await migrateUpTo(client, '0010_media_unfiled');
  await client`alter table users add column auth_revoked_at text`;
  const { stderr, code } = await processOutput(
    Bun.spawn([process.execPath, '--no-env-file', 'scripts/migrate.ts'], {
      env: { ...process.env, DATABASE_URL: url },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  );
  expect(code).toBe(1);
  expect(stderr).toContain('because: column "auth_revoked_at"');
}, 120_000);
