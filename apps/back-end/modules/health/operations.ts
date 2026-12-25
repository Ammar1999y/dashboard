/**
 * What an outside monitor asks every few minutes: whether a scheduled job
 * failed or never came, whether the disk is filling, whether answers fail or are
 * slow. The server cannot report its own death, so the asking is done from
 * outside (reports/coolify-deployment.md §9). Served only while
 * `OPERATIONS_MONITOR` is on.
 */
import { statfs } from 'node:fs/promises';
import type { operationsProblemsSchema } from '@app/shared/responses/health';
import type * as z from 'zod';

import { isUndefinedTable } from '@/db/errors';

import { getOperationsHealth } from '@app/shared/api/health';
import { HTTP_STATUS } from '@app/shared/http-status';
import { MSG_INTERNAL_ERROR } from '@app/shared/messages/common';
import { MAINTENANCE_TOKEN_HEADER } from '@app/shared/validation/health';

import {
  OPERATIONS_MONITOR_ENABLED,
  RATE_LIMIT_ENABLED,
  SQLITE_DIR,
} from '@/lib/env.server';
import { bind } from '@/lib/http/binding';
import { recentTraffic, trafficProblems } from '@/lib/http/traffic';
import { readRuns, runProblems } from '@/lib/maintenance/runs';
import { SCHEDULED_JOBS } from '@/lib/maintenance/schedule';

import { bestEffort } from '@/utils/log';

import { databaseChecks, requireMaintenanceToken } from './shared';

type Problem = z.input<typeof operationsProblemsSchema>['problems'][number];

/** Room left for a database on the same server, a build and an incident's logs. */
const DISK_FREE_MIN_PERCENT = 15;

/**
 * Of the disk under the data volume, which is the server's own: every container
 * shares it. Null where it cannot be read, which is a problem too.
 */
async function diskFreePercent(): Promise<number | null> {
  const stats = await bestEffort('health.disk unreadable', () =>
    statfs(RATE_LIMIT_ENABLED ? SQLITE_DIR : '/')
  );
  return stats && stats.blocks > 0
    ? Math.floor((stats.bavail / stats.blocks) * 100)
    : null;
}

async function databaseProblems(): Promise<Problem[]> {
  const { postgres, migrations } = await databaseChecks();
  if (!postgres) return [{ check: 'postgres', state: 'failed' }];
  const behind: Problem[] = [{ check: 'migrations', state: 'failed' }];
  if (migrations === false) return behind;
  try {
    return runProblems(SCHEDULED_JOBS, await readRuns(), new Date());
  } catch (error) {
    // The ledgers could not be compared, and the runs' own migration is missing.
    if (isUndefinedTable(error)) return behind;
    throw error;
  }
}

export const operationsHealthBinding = bind(getOperationsHealth, {
  enabled: OPERATIONS_MONITOR_ENABLED,
  preAuthIpLimit: false,
  credential: requireMaintenanceToken,
  failure: MSG_INTERNAL_ERROR,
  detail: {
    summary: 'Report what asks for an operator',
    description:
      'Served only by a deployment that switched it on; any other answers 404.',
    tags: ['Operations'],
    requiredHeaders: {
      [MAINTENANCE_TOKEN_HEADER]:
        'The shared maintenance secret. Required on every request to this route; without it the answer is 401.',
    },
    responses: {
      200: 'Nothing asks for an operator.',
      401: 'The request carried no valid maintenance token.',
      503: 'Something does: `problems` names it.',
    },
  },
  handler: async () => {
    const [fromDatabase, free] = await Promise.all([
      databaseProblems(),
      diskFreePercent(),
    ]);
    const traffic = recentTraffic();
    const problems: Problem[] = [
      ...fromDatabase,
      ...(free === null || free < DISK_FREE_MIN_PERCENT
        ? [{ check: 'disk' as const, state: 'failed' as const }]
        : []),
      ...trafficProblems(traffic).map((check) => ({
        check,
        state: 'failed' as const,
      })),
    ];
    const figures = { diskFreePercent: free, ...traffic };
    return problems.length === 0
      ? { raw: { status: 'ok' as const, problems: [], figures } }
      : {
          raw: { status: 'problems' as const, problems, figures },
          status: HTTP_STATUS.SERVICE_UNAVAILABLE,
        };
  },
});
