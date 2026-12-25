import type { SQL } from 'bun';

/**
 * Drizzle wraps the driver error in a `DrizzleQueryError`, so the PostgreSQL
 * fields sit either on the thrown value or one `cause` level down. Read
 * structurally, not with `instanceof`, so this module imports no driver at
 * runtime.
 *
 * **`errno` carries the SQLSTATE, not `code`.** `Bun.SQL`'s `PostgresError`
 * puts its own identifier in `code` — `'ERR_POSTGRES_SERVER_ERROR'` for every
 * constraint violation — and the five-character SQLSTATE in `errno`, as a
 * STRING (`42P01`, `23P01`). `code` is read as well, so a SQLSTATE is still
 * recognised under the name every other PostgreSQL client uses.
 *
 * The field names are `Pick`ed from Bun's own `PostgresError` rather than
 * hand-written, so a rename or a type change there is a build failure instead
 * of a matcher that silently stops matching. Bun's spelling is not consistent
 * across its drivers: `MySQLError` carries `errno: number` AND
 * `sqlState: string`.
 */
type PgErrorFields = Pick<SQL.PostgresError, 'code' | 'errno' | 'constraint'>;
function dbErrorField<K extends keyof PgErrorFields>(
  error: unknown,
  key: K
): unknown {
  if (!error || typeof error !== 'object') return undefined;
  return key in error ? Reflect.get(error, key) : undefined;
}

function causeOf(e: unknown): unknown {
  return e && typeof e === 'object' && 'cause' in e ? e.cause : undefined;
}

function hasSqlState(e: unknown, sqlState: string): boolean {
  const cause = causeOf(e);
  return (
    dbErrorField(e, 'errno') === sqlState ||
    dbErrorField(e, 'code') === sqlState ||
    dbErrorField(cause, 'errno') === sqlState ||
    dbErrorField(cause, 'code') === sqlState
  );
}

/** PostgreSQL `undefined_function`. */
export function isUndefinedFunction(e: unknown): boolean {
  return hasSqlState(e, '42883');
}

/** PostgreSQL `undefined_table`, which a missing schema raises too. */
export function isUndefinedTable(e: unknown): boolean {
  return hasSqlState(e, '42P01');
}

/** PostgreSQL `insufficient_privilege`. */
export function isInsufficientPrivilege(e: unknown): boolean {
  return hasSqlState(e, '42501');
}

/** PostgreSQL `unique_violation`. */
export function isUniqueViolation(e: unknown): boolean {
  return hasSqlState(e, '23505');
}

/**
 * PostgreSQL `foreign_key_violation` — AND `restrict_violation`.
 *
 * A constraint declared `ON DELETE RESTRICT` / `ON UPDATE RESTRICT` refuses with
 * SQLSTATE `23001`, not `23503`. Several columns in `db/schema.ts` are declared
 * that way, so a caller matching only `23503` would let a restrict refusal fall
 * through to the 500 path while believing it was mapped.
 */
export function isForeignKeyViolation(e: unknown): boolean {
  return hasSqlState(e, '23503') || hasSqlState(e, '23001');
}

/**
 * PostgreSQL `character_not_in_repertoire` — a NUL byte reaching a text
 * parameter.
 *
 * The read path filters at its entry points (`@app/shared/data-table/parsers`,
 * `lib/data-table/params.ts`); this is the boundary that makes a MISSED site a
 * 422 instead of an unhandled fault whose log line embeds the SQL and its
 * parameters.
 */
export function isInvalidTextEncoding(e: unknown): boolean {
  return hasSqlState(e, '22021');
}

/**
 * PostgreSQL `deadlock_detected`: the transaction was aborted to break a lock
 * cycle, and a retry normally succeeds.
 */
export function isDeadlock(e: unknown): boolean {
  return hasSqlState(e, '40P01');
}

/** PostgreSQL `lock_not_available`: a `NOWAIT` lock found the row held. */
export function isLockNotAvailable(e: unknown): boolean {
  return hasSqlState(e, '55P03');
}

/** PostgreSQL `query_canceled`: a statement exceeded `statement_timeout`. */
export function isStatementTimeout(e: unknown): boolean {
  return hasSqlState(e, '57014');
}

const CONNECTION_ENDED = new Set([
  'ERR_POSTGRES_CONNECTION_CLOSED',
  // `admin_shutdown`, `crash_shutdown`, `idle_session_timeout`.
  '57P01',
  '57P02',
  '57P05',
]);

/**
 * The connection the statement was given had ended, which says nothing of the
 * server: the pool opens another for the next one.
 */
export function isConnectionEnded(e: unknown): boolean {
  return [e, causeOf(e)].some((error) =>
    [dbErrorField(error, 'code'), dbErrorField(error, 'errno')].some(
      (code) => typeof code === 'string' && CONNECTION_ENDED.has(code)
    )
  );
}

/** PostgreSQL left a readiness question unanswered past the probe's bound. */
export class ProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`postgres did not answer the probe in time (${timeoutMs} ms)`);
    this.name = 'ProbeTimeoutError';
  }
}

/** No pooled connection came free within the bound `withTransaction` set. */
export class ConnectionTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(
      `postgres connection not acquired in time (${timeoutMs} ms): pool exhausted, or the database unreachable`
    );
    this.name = 'ConnectionTimeoutError';
  }
}

/**
 * A fault a retry after `DATABASE_RETRY_AFTER_S` normally clears, answered 503.
 * A statement timeout reaching here is a list-pool statement past its default
 * (`db/index.ts`); a transaction with a deadline maps its own first.
 */
export function isDatabaseContention(e: unknown): boolean {
  return (
    isDeadlock(e) ||
    e instanceof ConnectionTimeoutError ||
    isStatementTimeout(e)
  );
}

export function getConstraintName(e: unknown): string {
  const direct = dbErrorField(e, 'constraint');
  if (typeof direct === 'string') return direct;
  const nested = dbErrorField(causeOf(e), 'constraint');
  return typeof nested === 'string' ? nested : '';
}
