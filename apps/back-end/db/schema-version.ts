import { readdirSync } from 'node:fs';

import { appliedMigrations } from '@/db';
import {
  isInsufficientPrivilege,
  isUndefinedFunction,
  isUndefinedTable,
} from '@/db/errors';

import { logLine } from '@/utils/log';

import journal from './drizzle/meta/_journal.json';

/** The names in `db/migrations`, which `scripts/build-binary.ts` defines: the executable carries no folder to list. */
declare const SQL_MIGRATION_FILES: readonly string[] | undefined;

/** Every migration this release was written for, its file by the name `appliedMigrations` gives it. */
function knownMigrations(): Map<string, string> {
  const files =
    typeof SQL_MIGRATION_FILES === 'undefined'
      ? // eslint-disable-next-line security/detect-non-literal-fs-filename -- a folder of this repository
        readdirSync(new URL('migrations', import.meta.url)).filter((file) =>
          file.endsWith('.sql')
        )
      : SQL_MIGRATION_FILES;
  return new Map([
    ...journal.entries.map(
      ({ when, tag }) => [`drizzle ${when}`, `${tag}.sql`] as const
    ),
    ...files.map((file) => [`sql ${file}`, file] as const),
  ]);
}

/**
 * What is applied, or null when this role may not learn it. The function is
 * itself a migration's, so where it is missing the ledgers say whether that
 * migration is, or whether something else dropped it.
 */
async function readApplied(): Promise<string[] | null> {
  for (const from of ['function', 'tables'] as const)
    try {
      return await appliedMigrations(from);
    } catch (error) {
      // No ledger: a database nobody has migrated.
      if (isUndefinedTable(error)) return [];
      if (!isUndefinedFunction(error) && !isInsufficientPrivilege(error))
        throw error;
    }
  return null;
}

const REMEDY = 'run `bun run db:migrate` from this release';

/**
 * Whether the database holds every migration of this release; null when it
 * cannot be told, which is logged and must not fail a container whose schema
 * may be whole. More than the release knows is fine: the schema is migrated
 * while the previous release still serves. Asked until it holds, then never
 * again, since migrations are not undone under a running release.
 */
export function schemaCheck(): () => Promise<boolean | null> {
  const state = { isCurrent: false, reported: '' };
  // Once for each finding: readiness is polled every few seconds.
  const report = (finding: { msg: string } & Record<string, unknown>) => {
    const line = JSON.stringify(finding);
    if (line === state.reported) return;
    state.reported = line;
    logLine('error', finding);
  };
  return async () => {
    if (state.isCurrent) return true;
    const applied = await readApplied();
    if (applied === null) {
      report({
        msg: 'health.schema not compared',
        reason:
          'applied_migrations() is missing or refused, and the drizzle schema is not readable by this role',
        effect: 'readiness passes without the migrations check',
        remedy: `${REMEDY}; if nothing is pending, grant this role the function or the drizzle ledgers`,
      });
      return null;
    }
    const done = new Set(applied);
    const missing = [...knownMigrations()]
      .filter(([name]) => !done.has(name))
      .map(([, file]) => file);
    if (missing.length > 0)
      report({
        msg: 'health.schema behind this release',
        missing: missing.length,
        files: missing.slice(0, 5),
        remedy: REMEDY,
      });
    state.isCurrent = missing.length === 0;
    return state.isCurrent;
  };
}

/** For readiness: a container deployed ahead of its `db:migrate` answers every other check while its queries fail. */
export const isSchemaCurrent = schemaCheck();
