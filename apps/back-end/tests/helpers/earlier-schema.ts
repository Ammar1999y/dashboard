/** The schema an upgrade starts from, made from this checkout's own migrations. */
import { expect } from 'bun:test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SQL } from 'bun';

import { drizzle } from 'drizzle-orm/bun-sql';
import { migrate } from 'drizzle-orm/bun-sql/migrator';

const DRIZZLE_DIR = path.resolve(import.meta.dirname, '../../db/drizzle');

/** Leaves the database empty, at the schema of the generated migrations up to `lastTag`. */
export async function migrateUpTo(client: SQL, lastTag: string): Promise<void> {
  await client.unsafe(
    'drop schema public cascade; drop schema if exists drizzle cascade; create schema public'
  );
  const folder = await mkdtemp(path.join(os.tmpdir(), 'earlier-schema-'));
  try {
    await cp(DRIZZLE_DIR, folder, { recursive: true });
    const file = path.join(folder, 'meta', '_journal.json');
    const journal = (await Bun.file(file).json()) as {
      entries: { tag: string }[];
    };
    const last = journal.entries.findIndex(({ tag }) => tag === lastTag);
    expect(last).toBeGreaterThan(0);
    journal.entries.splice(last + 1);
    await Bun.write(file, JSON.stringify(journal));
    await migrate(drizzle({ client }), { migrationsFolder: folder });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
