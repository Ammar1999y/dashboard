/* eslint-disable unicorn/no-process-exit -- CLI entry point: the exit code IS
   this tool's result contract, which is the case the rule excepts */
/**
 * `bun run db:migrate`: applies every pending migration to `DATABASE_URL`, in
 * four phases under one advisory lock.
 *
 * **Phase 1: `db/drizzle/`, through `drizzle-orm`'s own migrator.** Not
 * `drizzle-kit migrate`, which connects only through `pg`, `postgres`,
 * `@neondatabase/serverless` or `@vercel/postgres`, none of which this project
 * has. It writes the same `drizzle.__drizzle_migrations` ledger with the same
 * hashes, so an environment migrated by the CLI continues where it was.
 *
 * **Phase 2: `db/migrations/`, hand-written SQL** (extensions, trigram
 * indexes) that Drizzle Kit cannot express, applied once per file under the
 * `drizzle.__sql_migrations` ledger (`applySqlMigrations`); they run after
 * phase 1 because they index its tables. Each file is ONE multi-statement
 * query in one transaction, so `CREATE INDEX CONCURRENTLY` needs a file of its
 * own.
 *
 * **Phase 3: the referrer contract.** Every table referencing `files` must use
 * the composite `(file_id, file_status)` key; a plain `file_id` key is
 * invisible to `unreferenced()` and blocks only the final row delete, after the
 * object is already destroyed. A new referrer can only arrive through a
 * migration, so this is where it is caught.
 *
 * **Phase 4: `grantSystemRoles`** (`lib/permissions/system-grants.ts`): a page
 * or an action this release added reaches the system roles, which nobody can
 * edit. The release still serving ignores a page it does not know.
 *
 * **The lock:** phases 1 and 2 read what is pending before their transaction, so
 * two concurrent migrators would replay the same DDL. Both ledgers' applied
 * history is checked under it before phase 1 applies anything.
 *
 * Reads `process.env.DATABASE_URL` directly rather than importing
 * `@/lib/env.server`: migrating must not require the pepper keyring, the
 * Turnstile secret or the session key. Everything imported here is a leaf that
 * opens no connection.
 */
import { SQL } from 'bun';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { LedgerSource } from '@/db/migration-ledger';

import { drizzle } from 'drizzle-orm/bun-sql';
import { migrate } from 'drizzle-orm/bun-sql/migrator';

import { isDeadlock, isLockNotAvailable } from '@/db/errors';
import {
  applySqlMigrations,
  assertLedgerPrefix,
  assertSqlMigrationHistory,
  migrationHash,
  readSqlMigrations,
  tableExists,
} from '@/db/migration-ledger';

import { referrerContractViolations } from '@/lib/media/referrer-contract';
import { registeredFileColumns } from '@/lib/media/usage-sources';
import { grantSystemRoles } from '@/lib/permissions/system-grants';

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, '..');

const DRIZZLE_DIR = path.join(WORKSPACE_ROOT, 'db', 'drizzle');
const SQL_DIR = path.join(WORKSPACE_ROOT, 'db', 'migrations');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

// One connection: these phases are strictly sequential and nothing else is using
// the pool, so a second one would only be another thing to close.
const client = new SQL(connectionString, { max: 1 });

/**
 * An arbitrary constant, and the only thing that makes two migrators serialize.
 * Any other holder of this exact number would deadlock with them, so it is
 * declared next to its only use rather than in a shared constants file where a
 * second caller could quietly adopt it.
 */
const MIGRATION_LOCK_KEY = 8_421_337_104_552_113n;

/** For every wait for a lock but phase 1's. */
const LOCK_WAIT = '10s';
/**
 * Phase 1 changes many tables in one transaction, and a request of the running
 * release may read some of them in another order, so the two can wait for each
 * other. Under PostgreSQL's `deadlock_timeout` (1 s) it is always this side
 * that gives way: it lets go of every table, waits and starts over, and no
 * request is aborted. The last attempt waits as the rest of the run does, which
 * is also what makes PostgreSQL cancel an autovacuum in the way.
 */
const BRIEF_LOCK_WAIT = '500ms';
const BRIEF_ATTEMPTS = 20;
const PAUSE_MS = 1000;

async function applyJournal(run: () => Promise<unknown>): Promise<void> {
  await client.unsafe(`set lock_timeout = '${BRIEF_LOCK_WAIT}'`);
  for (let attempt = 1; attempt <= BRIEF_ATTEMPTS; attempt++)
    try {
      await run();
      await client.unsafe(`set lock_timeout = '${LOCK_WAIT}'`);
      return;
    } catch (error) {
      if (!isLockNotAvailable(error) && !isDeadlock(error)) throw error;
      process.stdout.write('tables in use, trying again ... ');
      await Bun.sleep(PAUSE_MS);
    }
  await client.unsafe(`set lock_timeout = '${LOCK_WAIT}'`);
  await run();
}

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

/** The journal as the installed migrator reads it, plus the hash it would write. */
async function journalWithHashes(): Promise<
  Array<JournalEntry & { hash: string }>
> {
  const raw: unknown = JSON.parse(
    await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
  );
  const entries =
    typeof raw === 'object' && raw !== null && 'entries' in raw
      ? raw.entries
      : undefined;
  if (!Array.isArray(entries))
    throw new TypeError('meta/_journal.json has no entries');

  return Promise.all(
    entries.map(async (entry: unknown) => {
      const { idx, when, tag } = entry as Partial<JournalEntry>;
      if (
        typeof idx !== 'number' ||
        typeof when !== 'number' ||
        typeof tag !== 'string'
      )
        throw new TypeError(
          `malformed journal entry: ${JSON.stringify(entry)}`
        );
      /* eslint-disable-next-line security/detect-non-literal-fs-filename -- the
         tag comes from this repository's own journal, under a fixed in-repo
         directory; the same file the migrator itself reads */
      const sql = await readFile(path.join(DRIZZLE_DIR, `${tag}.sql`), 'utf8');
      return {
        idx,
        when,
        tag,
        hash: migrationHash(sql),
      };
    })
  );
}

interface LedgerRow {
  hash: string;
  created_at: string | number | bigint;
}

/** The ledger, oldest first — the order the migrator wrote it in. */
async function ledgerRows(): Promise<LedgerRow[] | null> {
  if (!(await tableExists(client, 'drizzle.__drizzle_migrations'))) return null;
  const rows: unknown[] = await client`
    select hash, created_at
    from drizzle.__drizzle_migrations
    order by created_at asc, id asc
  `;
  return rows.map((row) => {
    if (
      typeof row !== 'object' ||
      row === null ||
      !('hash' in row) ||
      !('created_at' in row) ||
      typeof row.hash !== 'string' ||
      !(
        typeof row.created_at === 'string' ||
        typeof row.created_at === 'number' ||
        typeof row.created_at === 'bigint'
      )
    )
      throw new Error('malformed drizzle migration ledger row');
    return { hash: row.hash, created_at: row.created_at };
  });
}

const DRIZZLE_JOURNAL: LedgerSource = {
  ledger: 'migration ledger',
  entries: 'journal entry(ies)',
  remedy: 'Generate a new migration instead of editing this one.',
};

/** Phase 1's ledger against its journal, keyed by the `when` drizzle records. */
function assertJournalPrefix(
  journal: Array<JournalEntry & { hash: string }>,
  rows: LedgerRow[]
): void {
  assertLedgerPrefix(
    DRIZZLE_JOURNAL,
    journal.map(({ when, tag, hash }) => ({
      key: String(when),
      file: `${tag}.sql`,
      hash,
    })),
    rows.map((row) => ({ key: String(Number(row.created_at)), hash: row.hash }))
  );
}

/**
 * What the installed migrator does NOT check, and what makes its `ok` a lie.
 *
 * `drizzle-orm/pg-core/dialect.js` selects only the NEWEST ledger row and
 * applies every journal entry whose `when` is larger. It writes hashes and never
 * reads them back. Three states therefore migrate "successfully" while the
 * database and `db/schema.ts` disagree:
 *
 * - **A journal that is not strictly increasing.** Two branches generate
 *   migrations, the later-merged one carries the SMALLER `when`, and on every
 *   environment already past the larger one it is skipped forever — while a
 *   fresh install applies both. Checked BEFORE applying, because after the
 *   larger entry lands the skip is permanent.
 * - **An applied file edited afterwards.** The ledger keeps the old hash and the
 *   migrator never compares, so the edit reaches new databases only.
 * - **A code rollback behind the database.** More ledger rows than journal
 *   entries: the running code expects a schema that has already moved on.
 *
 * Each is a deployment that fails at the first request touching the difference
 * rather than at the gate, so the gate refuses instead.
 *
 * ⚠️ Two of the three are properties of what is ALREADY applied, and a refusal
 * that has let the pending set commit first is not a refusal — a migration that
 * drops the columns an edited predecessor was supposed to read from takes the
 * state with it. So `assertJournalPrefix` runs before the migrator too, over the
 * rows that exist then, as does phase 2's `assertSqlMigrationHistory`; this pass
 * adds only what needs the run to have happened, which is that every journal
 * entry now HAS a row.
 */
async function verifyLedger(
  journal: Array<JournalEntry & { hash: string }>
): Promise<void> {
  const rows = (await ledgerRows()) ?? [];
  assertJournalPrefix(journal, rows);
  if (rows.length !== journal.length)
    throw new Error(
      `migration ledger has ${rows.length} row(s) for ${journal.length} journal ` +
        'entry(ies) after migrating. The migrator skipped an entry.'
    );
}

/** Refused before anything is applied — see `verifyLedger`. */
function assertJournalOrdered(journal: JournalEntry[]): void {
  for (const [index, entry] of journal.entries()) {
    const previous = journal[index - 1];
    if (previous && entry.when <= previous.when)
      throw new Error(
        `journal timestamps are not strictly increasing: ${entry.tag} ` +
          `(${entry.when}) does not follow ${previous.tag} (${previous.when}). ` +
          'Any environment already past the later timestamp would skip this ' +
          'migration permanently. Regenerate it so it sorts last.'
      );
    if (entry.idx !== index)
      throw new Error(
        `journal entry ${index} declares idx ${entry.idx}; the migrator applies ` +
          'entries in array order, so the two must agree.'
      );
  }
}

try {
  const [target] = await client`select current_database() as db`;
  console.log(`database: ${(target as { db: string }).db}\n`);

  // Blocking, not `try_advisory_lock`: a concurrent migrator is something to
  // WAIT for, and refusing would turn a rolling deploy into a failed release.
  process.stdout.write('migration lock ... ');
  await client`select pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
  console.log('acquired');

  // Set after the advisory lock, which it would otherwise cap. The running
  // release keeps serving while this runs, and DDL queued behind one of its
  // transactions queues every later query behind itself: failing the deploy is
  // better than stalling the live app.
  await client.unsafe(`set lock_timeout = '${LOCK_WAIT}'`);

  const journal = await journalWithHashes();

  process.stdout.write('journal order ... ');
  assertJournalOrdered(journal);
  console.log('ok');

  process.stdout.write('applied history ... ');
  const applied = await ledgerRows();
  if (applied) assertJournalPrefix(journal, applied);
  const sqlFiles = await readSqlMigrations(SQL_DIR);
  await assertSqlMigrationHistory(client, sqlFiles);
  console.log(applied ? 'ok' : 'none yet');

  process.stdout.write('drizzle migrations ... ');
  const database = drizzle({ client });
  await applyJournal(() =>
    migrate(database, { migrationsFolder: DRIZZLE_DIR })
  );
  console.log('ok');

  process.stdout.write('ledger parity ... ');
  await verifyLedger(journal);
  console.log('ok');

  const files = await applySqlMigrations(client, sqlFiles);

  process.stdout.write('referrer contract ... ');
  const violations = await referrerContractViolations(
    (statement) => client.unsafe(statement),
    registeredFileColumns()
  );
  if (violations.length > 0)
    throw new Error(
      'foreign keys into files break the referrer contract, so deleting one ' +
        'would destroy the object before PostgreSQL refuses the row: ' +
        violations.join('; ')
    );
  console.log('ok');

  process.stdout.write('system roles ... ');
  const granted = await grantSystemRoles(database);
  console.log(
    granted.length === 0 ? 'ok' : `granted ${[...new Set(granted)].join(', ')}`
  );

  console.log(`\nup to date (${files.length} hand-written file(s) applied).`);
} catch (error) {
  console.error('\nFAILED:', error instanceof Error ? error.message : error);
  // Drizzle's own message is the statement alone.
  if (error instanceof Error && error.cause instanceof Error)
    console.error('because:', error.cause.message);
  process.exitCode = 1;
} finally {
  // Before the close, and tolerant of never having been taken: the connection
  // dying releases it anyway, but an explicit release keeps a pooled backend
  // from carrying the lock into whatever reuses it.
  await client`select pg_advisory_unlock(${MIGRATION_LOCK_KEY})`.catch(
    () => []
  );
  await client.close();
}
