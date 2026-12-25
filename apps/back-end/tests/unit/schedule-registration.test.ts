/**
 * Every scheduled job goes through `runElected`'s turns. One started beside them
 * holds pool connections the turns do not count, which is how jobs due at one
 * minute take the whole pool and wait on each other for good.
 */
import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import { MAX_ELECTED_JOBS, MAX_POOL_CONNECTIONS } from '@/db/limits';

import { SCHEDULED_JOBS } from '@/lib/maintenance/schedule';

const ROOT = path.join(import.meta.dir, '..', '..');

/** Files under the server's own folders whose text matches `pattern`. */
async function filesWith(pattern: RegExp): Promise<string[]> {
  const found: string[] = [];
  for (const folder of ['lib', 'modules', 'db', 'utils']) {
    const files = new Bun.Glob('**/*.ts').scan(path.join(ROOT, folder));
    for await (const file of files)
      if (pattern.test(await Bun.file(path.join(ROOT, folder, file)).text()))
        found.push(`${folder}/${file.replaceAll('\\', '/')}`);
  }
  if (pattern.test(await Bun.file(path.join(ROOT, 'server.ts')).text()))
    found.push('server.ts');
  return found.toSorted((a, b) => a.localeCompare(b));
}

describe('scheduled jobs', () => {
  test('jobs running together leave requests most of the pool', () => {
    // Raise one of the two and this asks for the other.
    expect(MAX_ELECTED_JOBS).toBe(Math.floor(MAX_POOL_CONNECTIONS / 5));
  });

  test('a cron is registered in the schedule alone', async () => {
    expect(await filesWith(/Bun\.cron\(/)).toEqual([
      'lib/maintenance/schedule.ts',
    ]);
  });

  test('a connection is held outside a transaction by the election alone', async () => {
    expect(await filesWith(/reserveConnection\(|\$client\.reserve\(/)).toEqual([
      'db/transaction.ts',
      'lib/maintenance/election.ts',
    ]);
  });

  test('every job but the sweep of the local SQLite stores is elected', () => {
    const others = SCHEDULED_JOBS.filter(({ shared }) => !shared);
    expect(others.filter(({ name }) => name !== 'sqlite-expiry-sweep')).toEqual(
      []
    );
  });

  test('each job has a name of its own, which is its lock', () => {
    const names = SCHEDULED_JOBS.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
  });
});
