/**
 * What an integration test uses to get a clean database.
 *
 * One database per worker, emptied between cases (`resetTables`), not a fresh
 * one per file: cloning a migrated template takes 0.5–1.3 s and dropping it about
 * 1.5 s, emptying it a few tens of milliseconds.
 */
import { SQL } from 'bun';
import type { Executor, Tx } from '@/db';

import { getTableName, is, sql } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';

import { db, withTransaction } from '@/db';
import { isLockNotAvailable } from '@/db/errors';
import * as schema from '@/db/schema';

import { DATABASE_URL } from '@/lib/env.server';

import { compareCodeUnits } from '@/utils/text';

import { onceConnected } from './connections';
import { isHarnessDatabase } from './names';

/**
 * Every table Drizzle knows about, read out of the schema module rather than
 * listed here.
 *
 * A hand-written list is a list that silently stops covering a new table: the
 * suite keeps passing while rows from the previous file survive into the next
 * one, which surfaces as an unrelated uniqueness violation somewhere else.
 */
export function schemaTableNames(): string[] {
  const names: string[] = [];
  // A `filter` with a type predicate does not type-check here: the schema's
  // exported union includes enums and relations, and `PgTable<TableConfig>` is
  // not assignable to the narrow per-table types the union carries. `is()` is
  // still the discriminator; the loop just keeps the narrowing local.
  for (const value of Object.values(schema))
    if (is(value, PgTable)) names.push(getTableName(value as PgTable));
  return names.toSorted(compareCodeUnits);
}

/** Memoised: one round trip per process, not one per `resetTables` call. */
const ownership: { checked: string | null } = { checked: null };

/**
 * Refuses to touch a database this harness did not create.
 *
 * **This is the load-bearing safety guard, and it lives here rather than in an
 * environment variable because this is where the destruction happens.** The
 * preload used to point `DATABASE_URL` at a dead port whenever
 * `HARNESS_RUN_TOKEN` was absent, which protected a bare `bun test` by accident
 * and broke every other `bun test` in the repository on purpose — `bun run
 * probe:db` went from passing to 17 connection failures, and the error named a
 * refused port rather than the preload.
 *
 * Asked of the SERVER, like the preload's guard 2, because the URL is the thing
 * that would be wrong. Every helper that WRITES calls this, so the protection
 * holds no matter how `bun test` was invoked — a hand-run of one integration
 * file, or a bare `bun test` that walks all three tiers, now fails with a
 * sentence naming the cause instead of truncating `app`.
 */
export async function assertHarnessDatabase(): Promise<string> {
  if (ownership.checked) return ownership.checked;

  const name = await currentDatabase();
  if (!isHarnessDatabase(name))
    throw new Error(
      `refusing to write to "${name}": it is not a database this harness ` +
        'created. Run the database tiers through `bun run test:integration` / ' +
        '`bun run test:process`, which provision one and point DATABASE_URL at it.'
    );

  ownership.checked = name;
  return name;
}

/**
 * How long a clear waits for a transaction still open on a table, just under
 * the tier's default time for a case, so the failure names what holds it.
 */
const CLEAR_WAIT_MS = 25_000;

/**
 * Rows deleted since the last `TRUNCATE` before the next one: beyond it, what
 * they left behind would slow every scan more than new files cost.
 */
const CLEAR_BY_TRUNCATE_FROM_ROWS = 5000;

/**
 * Leaves what `TRUNCATE … RESTART IDENTITY CASCADE` over `tables` does, and
 * waits like it for whoever still writes to one of them.
 *
 * `DELETE`, because `TRUNCATE` gives every table and index new files whatever
 * they held, so its cost grows with the schema and not with the rows. The keys
 * and any triggers are off for this transaction alone, which a role needs a
 * privilege for: one without it truncates. Which tables hold rows is not
 * remembered: each is emptied every time.
 */
const clearStatement = (tables: readonly string[], waitMs: number) => {
  const list = tables.map((name) => `"${name}"`).join(', ');
  return `do $clear$
declare
  reached oid[];
  target oid;
  emptied bigint;
  total bigint := coalesce(nullif(current_setting('harness.deleted', true), ''), '0')::bigint;
begin
  perform set_config('lock_timeout', '${waitMs}', true);
  lock table ${list} in access exclusive mode;
  if not has_parameter_privilege('session_replication_role', 'set') then
    truncate table ${list} restart identity cascade;
    return;
  end if;
  with recursive dependents(id) as (
    select unnest(array[${tables.map((name) => `'"${name}"'`).join(', ')}]::regclass[])::oid
    union
    select conrelid from pg_constraint join dependents on confrelid = id
     where contype = 'f'
  )
  select array_agg(id) into reached from dependents;
  perform set_config('session_replication_role', 'replica', true);
  foreach target in array reached loop
    execute 'delete from ' || target::regclass;
    get diagnostics emptied = row_count;
    total := total + emptied;
  end loop;
  for target in
    select objid from pg_depend
     where classid = 'pg_class'::regclass and refclassid = 'pg_class'::regclass
       and refobjid = any(reached) and deptype in ('a', 'i')
       and objid in (select oid from pg_class where relkind = 'S')
  loop
    execute 'alter sequence ' || target::regclass || ' restart';
  end loop;
  if total > ${CLEAR_BY_TRUNCATE_FROM_ROWS} then
    truncate table ${list} restart identity cascade;
    total := 0;
  end if;
  perform set_config('harness.deleted', total::text, false);
end
$clear$`;
};

/**
 * One connection for clearing, apart from the application's: a session reads
 * every table and index it touches for the first time, which costs 400 ms on
 * each connection of a pool in turn and nothing on the same one again.
 */
const clearing: { client: SQL | null } = { client: null };

function clearingClient(): SQL {
  clearing.client ??= new SQL(DATABASE_URL, { max: 1 });
  return clearing.client;
}

/** Every other session of this database still inside a transaction, by its last statement. */
async function openTransactions(): Promise<string[]> {
  const rows = await db.execute<{ pid: number; state: string; query: string }>(
    sql`select pid, state, left(query, 200) as query from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and xact_start is not null`
  );
  return rows.map(({ pid, state, query }) => `${pid} (${state}): ${query}`);
}

/**
 * Empties `tables`, and every table that references one. Fails, naming it, when
 * a transaction the case before left open holds one of them.
 */
export async function clearTables(
  tables: readonly string[],
  {
    executor,
    waitMs = CLEAR_WAIT_MS,
  }: { executor?: Executor; waitMs?: number } = {}
): Promise<void> {
  await assertHarnessDatabase();
  try {
    const statement = clearStatement(tables, waitMs);
    await (executor
      ? executor.execute(sql.raw(statement))
      : onceConnected(() => clearingClient().unsafe(statement)));
  } catch (error) {
    if (!isLockNotAvailable(error)) throw error;
    const open = await openTransactions();
    throw new Error(
      `a transaction still open kept the tables from being cleared for ${waitMs} ms: ${open.join(' | ')}`,
      { cause: error }
    );
  }
}

/**
 * Every table of the schema, in a `beforeAll`, and in `beforeEach` for a file
 * that needs a clean slate between tests.
 *
 * `_harness_schema` and `drizzle.__drizzle_migrations` are absent by construction
 * — neither is in the Drizzle schema — which is what keeps the ownership marker
 * and the migration ledger intact.
 */
export const resetTables = (): Promise<void> => clearTables(schemaTableNames());

/** The database this worker is actually connected to, asked of the server. */
export async function currentDatabase(): Promise<string> {
  const rows = await db.execute<{ db: string }>(
    sql`select current_database() as db`
  );
  const row = rows[0];
  if (!row) throw new Error('current_database() returned no row');
  return row.db;
}

export async function waitForUserLock(): Promise<void> {
  await assertHarnessDatabase();
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const rows = await db.execute(sql`select pid from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and wait_event_type = 'Lock' and cardinality(pg_blocking_pids(pid)) > 0
        and query like '%"users"%'`);
    if (rows.length > 0) return;
    await Bun.sleep(10);
  }
  throw new Error('No request reached a blocked users query.');
}

/** A transaction on its own connection that keeps what `acquire` took until `release`. */
export function holdUntilReleased(acquire: (tx: Tx) => Promise<unknown>) {
  const acquired = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished = withTransaction(async (tx) => {
    await acquire(tx);
    acquired.resolve();
    await release.promise;
  });
  finished.catch(acquired.reject);
  return {
    acquired: acquired.promise,
    release: release.resolve,
    finished,
    releaseAfter: (ms: number) => setTimeout(release.resolve, ms),
  };
}
