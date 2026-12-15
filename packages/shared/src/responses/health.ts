import * as z from 'zod';

/**
 * One flag per storage readiness check; the deep probe adds the last two. With
 * `RATE_LIMIT=off` there is no SQLite store, and only `postgres` is checked.
 */
const storageChecksSchema = z.object({
  journalModeWal: z.boolean().optional(),
  schemaVersion: z.boolean().optional(),
  busyTimeout: z.boolean().optional(),
  synchronousNormal: z.boolean().optional(),
  postgres: z.boolean(),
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
