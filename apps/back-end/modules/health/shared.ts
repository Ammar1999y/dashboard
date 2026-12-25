import type { storageReadySchema } from '@app/shared/responses/health';
import type * as z from 'zod';

import { applicationPoolUsable, pingDatabase } from '@/db';
import { isSchemaCurrent } from '@/db/schema-version';

import { HTTP_STATUS } from '@app/shared/http-status';
import { MAINTENANCE_TOKEN_HEADER } from '@app/shared/validation/health';

import { maintenanceTokenMatches } from '@/lib/maintenance/token';

import { errorClassOf, logLine } from '@/utils/log';

export type Checks = z.input<typeof storageReadySchema>['checks'];

/** Both routes' credential, checked in admission before anything is read. */
export function requireMaintenanceToken(headers: Headers) {
  return maintenanceTokenMatches(headers.get(MAINTENANCE_TOKEN_HEADER))
    ? undefined
    : {
        raw: { status: 'unauthorized' as const },
        status: HTTP_STATUS.UNAUTHORIZED,
      };
}

async function postgresReachable(): Promise<boolean> {
  try {
    if (!(await pingDatabase())) return false;
  } catch (error) {
    // Driver errors can include connection details, so log only their class.
    logLine('error', {
      msg: 'health.postgres unreachable',
      errorClass: errorClassOf(error),
    });
    return false;
  }
  // A reachable server is not enough: a wedged application pool fails every
  // request while the probe's own pool answers, and only a restart clears it.
  if (await applicationPoolUsable()) return true;
  logLine('error', { msg: 'health.postgres applicationPoolUnusable' });
  return false;
}

/** `migrations` is left out where nothing could be compared. */
export async function databaseChecks(): Promise<
  Pick<Checks, 'postgres' | 'migrations'>
> {
  if (!(await postgresReachable())) return { postgres: false };
  try {
    const migrations = await isSchemaCurrent();
    return { postgres: true, ...(migrations !== null && { migrations }) };
  } catch (error) {
    logLine('error', {
      msg: 'health.schema unanswered',
      errorClass: errorClassOf(error),
    });
    return { postgres: false };
  }
}
