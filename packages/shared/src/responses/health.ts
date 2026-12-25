import * as z from 'zod';

/**
 * One flag per storage readiness check; the deep probe adds the last two. With
 * `RATE_LIMIT=off` there is no SQLite store, and only the database is checked.
 */
const storageChecksSchema = z.object({
  journalModeWal: z.boolean().optional(),
  schemaVersion: z.boolean().optional(),
  busyTimeout: z.boolean().optional(),
  synchronousNormal: z.boolean().optional(),
  postgres: z.boolean(),
  /** Every migration of this release is applied; absent when nothing could be compared. */
  migrations: z.boolean().optional(),
  quickCheck: z.boolean().optional(),
  writable: z.boolean().optional(),
});

export const storageReadySchema = z.object({
  status: z.literal('ok'),
  checks: storageChecksSchema,
});

export const storageUnauthorizedSchema = z.object({
  status: z.literal('unauthorized'),
});

export const storageUnavailableSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('degraded'), checks: storageChecksSchema }),
  z.object({ status: z.literal('error') }),
]);

/** What an outside monitor is told is wrong. `name` is the job's. */
const operationsProblemSchema = z.object({
  check: z.enum(['postgres', 'migrations', 'job', 'disk', 'errors', 'slow']),
  name: z.string().optional(),
  state: z.enum(['failed', 'degraded', 'overdue', 'never']),
  /** The last time a job did all it was asked to. */
  lastOkAt: z.iso.datetime().nullable().optional(),
});

/** Figures beside the verdict, so one answer says how near a limit the server is. */
const operationsFiguresSchema = z.object({
  /** Of the disk that holds the application's data; null where it cannot be read. */
  diskFreePercent: z.number().nullable(),
  /** Of the last 15 minutes, in the process that answers. */
  answered: z.number(),
  failed: z.number(),
  slow: z.number(),
});

export const operationsOkSchema = z.object({
  status: z.literal('ok'),
  problems: z.array(operationsProblemSchema).length(0),
  figures: operationsFiguresSchema,
});

export const operationsProblemsSchema = z.object({
  status: z.literal('problems'),
  problems: z.array(operationsProblemSchema).min(1),
  figures: operationsFiguresSchema,
});
