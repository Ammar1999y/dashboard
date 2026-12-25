/**
 * The PostgreSQL clients: the application's `Bun.SQL` connection pool and the
 * transaction helper that runs on it, the data-table list pool, and the
 * readiness probe's pool.
 *
 * The driver has to hold real TCP sessions: `FOR UPDATE` across statements and
 * `pg_advisory_xact_lock` both assume a transaction runs on one backend
 * connection. A per-query HTTP driver breaks them silently.
 */
import { SQL } from 'bun';
import type { PoolSession } from './pool-stuck';
import type { Tx } from './transaction';

import { drizzle } from 'drizzle-orm/bun-sql';

import { DATABASE_URL } from '@/lib/env.server';

import { isConnectionEnded, ProbeTimeoutError } from './errors';
import {
  DATA_TABLE_POOL_CONNECTIONS,
  MAX_POOL_CONNECTIONS,
  PROBE_POOL_CONNECTIONS,
} from './limits';
import { isPoolStuck, POOL_STUCK_AFTER_MS } from './pool-stuck';
import * as schema from './schema';
import { transactionRunner } from './transaction';

export type { Tx } from './transaction';

/**
 * Module-private on purpose: one pool of each kind per process, reachable only
 * through `db`, `dataTableDb`, `withTransaction` and `closeDatabase`, so nothing
 * can open another.
 *
 * No pool-wide `statement_timeout`, deliberately: a ceiling below a real query's duration
 * turns a slow request into a failed one, and no query here has been profiled
 * against the target host. Add one only with a measured p99 for the slowest
 * legitimate query — the data-table routes under an `allowScanOnly` filter —
 * and set it well above that. Until then a runaway query holds a connection
 * until it finishes or the client disconnects.
 * Transactions given a deadline apply a transaction-local limit per statement.
 *
 * `idle_in_transaction_session_timeout` does have a value: a request has been
 * seen to stall in Bun's driver after its row lock wait, holding that user's
 * lock until the process restarted. The timeout ends such a session and frees
 * the lock, though the stalled request itself still never answers. The longest
 * legitimate idle gap measured is a few seconds (Argon2 inside the sign-in
 * transaction under load).
 *
 * No JIT, here and on the list pool. PostgreSQL compiles a statement once its
 * estimated cost passes a threshold, however few rows it reads, and compiling
 * one that joins many tables has taken 10 to 17 s on two processors.
 * PostgreSQL for Windows has no JIT, so a developer's machine cannot show it.
 */
const IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;

/** Tells this process's sessions from another container's in `pg_stat_activity`. */
const APPLICATION_NAME = `api-${crypto.randomUUID()}`;

const client = new SQL(DATABASE_URL, {
  max: MAX_POOL_CONNECTIONS,
  connection: {
    application_name: APPLICATION_NAME,
    idle_in_transaction_session_timeout: String(IDLE_IN_TRANSACTION_TIMEOUT_MS),
    jit: 'off',
  },
});

export const db = drizzle<typeof schema>({ client, schema });

export type Executor = typeof db | Tx;

/**
 * Keeps transaction boundaries independent of the database driver at call
 * sites, and answers 503 once no connection frees up in time.
 */
export const withTransaction = transactionRunner(client);

/**
 * A data-table list's statement text follows the client's filters and sorts,
 * so on a preparing connection every distinct text would take a slot in Bun's
 * per-connection cache of 1,024 prepared statements and evict the fixed ones
 * that sign-in and session reads reuse. This pool prepares nothing, at the
 * price of planning each list statement; the fixed statements on `client` stay
 * prepared, where planning would about double a short lookup.
 *
 * Read-only for the session: unprepared, `bun:sql` types a parameter from its
 * JavaScript value, so the `jsonb` column type in `./schema.ts` would store an
 * object as `[object Object]`. A write here fails instead.
 *
 * The one pool with a default `statement_timeout`: its statements' cost follows
 * the caller's filters and page, and a client that goes away does not stop
 * them. Measured: realistic lists p99 about 0.2 s, the deepest sorted page at
 * 200k users 1.2 s. No parallel workers: at these sizes they were slower and
 * each statement took three backends.
 */
export const DATA_TABLE_STATEMENT_TIMEOUT_MS = 5000;
const dataTableClient = new SQL(DATABASE_URL, {
  max: DATA_TABLE_POOL_CONNECTIONS,
  prepare: false,
  connection: {
    default_transaction_read_only: 'on',
    statement_timeout: String(DATA_TABLE_STATEMENT_TIMEOUT_MS),
    max_parallel_workers_per_gather: '0',
    jit: 'off',
  },
});

/**
 * Read-only statements whose cost the caller shapes: a `parseDataTableParams`
 * list's rows and count, and the media aggregates beside them (folder figures,
 * library totals). Nothing that writes or runs in a transaction.
 */
export const dataTableDb = drizzle({ client: dataTableClient });

/**
 * The readiness probe's own pool: one connection, with the deadline enforced
 * where the work happens. Racing a query on the application pool against a
 * sleep abandons the query without stopping it, and the abandoned probe then
 * delays the auth and dashboard queries it exists to report on.
 *
 * This pool has a default `statement_timeout`; the application pool applies
 * transaction-local limits only when a caller supplies a deadline. `select 1`
 * needs no profiling.
 */
export const PROBE_TIMEOUT_MS = 2000;

const probeClient = new SQL(DATABASE_URL, {
  max: PROBE_POOL_CONNECTIONS,
  connectionTimeout: Math.ceil(PROBE_TIMEOUT_MS / 1000),
  connection: { statement_timeout: String(PROBE_TIMEOUT_MS) },
});

/**
 * Single-flight on the QUERY, not on the caller's wait: the entry is cleared
 * only when PostgreSQL has answered or the driver has given up, so a hanging
 * peer costs one queued statement however often the public health route is
 * polled. A caller-side clear would let each poll queue another query behind
 * the abandoned one on this single connection.
 */
const probe: { inFlight: Promise<{ error: unknown } | null> | null } = {
  inFlight: null,
};

/** Asked once more where the connection it was given had ended. */
async function askProbe(): Promise<void> {
  try {
    await probeClient`select 1`;
  } catch (error) {
    if (!isConnectionEnded(error)) throw error;
    await probeClient`select 1`;
  }
}

const probeTimedOut = Symbol('postgres-probe-timeout');

/**
 * True when PostgreSQL answered within `PROBE_TIMEOUT_MS`, false when it did
 * not answer in time. A refusal, an authentication or protocol error, or a
 * statement timeout is THROWN, so the caller can log its class: only the
 * response race is silent, because it says nothing about the database.
 *
 * The probe's one connection sits idle between polls, so a session PostgreSQL
 * ended meanwhile is found out by the next `select 1` and not by the pool. It is
 * asked once more, on a new connection; a server that is away refuses that one.
 *
 * The shared promise never rejects — it carries the failure as a value — so a
 * query that outlives every caller cannot become an unhandled rejection.
 */
export function pingDatabase(): Promise<boolean> {
  probe.inFlight ??= askProbe()
    .then(() => null)
    .catch((error: unknown) => ({ error }))
    .finally(() => {
      probe.inFlight = null;
    });

  // Bounds the RESPONSE with the same constant the server-side deadline uses;
  // an unreachable host never reaches a statement, so the driver's own bounds
  // are the only thing this waits on and this race is the floor under them.
  return Promise.race([
    probe.inFlight,
    Bun.sleep(PROBE_TIMEOUT_MS).then(() => probeTimedOut),
  ]).then((raced) => {
    if (typeof raced === 'symbol') return false;
    if (raced === null) return true;
    throw raced.error;
  });
}

/**
 * What both migration ledgers hold, as `<ledger> <entry>`: through
 * `applied_migrations()`, which a role with no right on the `drizzle` schema
 * may call, or from the `tables` themselves. On the probe's connection, so ask
 * after a ping that answered.
 */
export async function appliedMigrations(
  from: 'function' | 'tables'
): Promise<string[]> {
  const asked: Promise<{ name: string }[]> = (
    from === 'function'
      ? probeClient`select ledger || ' ' || entry as name from applied_migrations()`
      : probeClient`
          select 'drizzle ' || created_at as name from drizzle.__drizzle_migrations
          union all
          select 'sql ' || filename from drizzle.__sql_migrations`
  ).execute();
  const rows = await Promise.race([
    asked,
    Bun.sleep(PROBE_TIMEOUT_MS).then(() => null),
  ]);
  if (rows === null) throw new ProbeTimeoutError(PROBE_TIMEOUT_MS);
  return rows.map(({ name }) => name);
}

/**
 * ⚠️ Whether an application pool still hands out working connections, which
 * `pingDatabase` cannot see from its own pool. Two faults only a restart clears:
 *
 * - Bun's pool can wedge when connections die while it reconnects (a PostgreSQL
 *   restart or failover): every query then fails at once, for good, with a plain
 *   `Error` rather than one of Bun's SQL errors, which is what a dropped
 *   connection raises while the pool recovers.
 * - Every connection of the main pool can be held by code that waits for one
 *   more (`isPoolStuck`). The list pool cannot: nothing reserves from it.
 *
 * A query still waiting for a busy pool is no fault. Single-flight, so a
 * saturated pool queues at most one `select 1` however often readiness is
 * polled.
 */
interface PoolCheck {
  pool: SQL;
  inFlight: Promise<boolean> | null;
  /** When `inFlight` was asked. */
  askedAt: number;
  wedged: boolean;
}

const poolChecks: readonly PoolCheck[] = [client, dataTableClient].map(
  (pool) => ({ pool, inFlight: null, askedAt: 0, wedged: false })
);

/** Asked after a ping that answered, so a dead peer queues nothing here. */
async function applicationSessions(): Promise<readonly PoolSession[]> {
  if (!(await pingDatabase())) return [];
  const asked: Promise<PoolSession[]> = probeClient`
    select state,
      (extract(epoch from now() - state_change) * 1000)::float8 as "quietMs"
    from pg_stat_activity
    where application_name = ${APPLICATION_NAME}`.execute();
  return Promise.race([asked, Bun.sleep(PROBE_TIMEOUT_MS).then(() => [])]);
}

async function poolUsable(
  check: PoolCheck,
  stuckAfterMs: number
): Promise<boolean> {
  if (!check.inFlight) check.askedAt = performance.now();
  check.inFlight ??= check.pool`select 1`
    .execute()
    .then(
      () => true,
      (error: unknown) => error instanceof SQL.SQLError
    )
    .then((usable) => {
      check.wedged = !usable;
      return usable;
    })
    .finally(() => {
      check.inFlight = null;
    });
  const answered = await Promise.race([
    check.inFlight,
    Bun.sleep(PROBE_TIMEOUT_MS).then(() => null),
  ]);
  if (answered !== null || check.pool !== client) return answered ?? true;

  const isStuck = await isPoolStuck({
    waitedMs: performance.now() - check.askedAt,
    limitMs: stuckAfterMs,
    connections: MAX_POOL_CONNECTIONS,
    readSessions: applicationSessions,
  });
  // The query may have been answered during the look.
  if (!isStuck || check.inFlight === null) return true;
  check.wedged = true;
  return false;
}

/**
 * `false` when either application pool has wedged, or the main one is stuck.
 * `stuckAfterMs` is a parameter for the test alone.
 */
export async function applicationPoolUsable(
  stuckAfterMs = POOL_STUCK_AFTER_MS
): Promise<boolean> {
  const usable = await Promise.all(
    poolChecks.map((check) => poolUsable(check, stuckAfterMs))
  );
  return usable.every(Boolean);
}

/**
 * Closes every pool on shutdown. `close()` waits for in-flight queries; the
 * shutdown path in `server.ts` is already bounded by its own forced-exit timer,
 * so this needs no timeout of its own.
 *
 * A wedged or stuck application pool is left: its `close()` never resolves,
 * `timeout: 0` included, and it has nothing left to finish, so waiting on it
 * would only hold the exit its restart needs until that timer.
 */
export async function closeDatabase(): Promise<void> {
  await Promise.all([
    ...poolChecks.map((check) =>
      check.wedged ? undefined : check.pool.close()
    ),
    probeClient.close(),
  ]);
}
