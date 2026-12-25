/* eslint-disable unicorn/no-process-exit -- this IS the process entry point: a
   rejected runtime must exit non-zero before anything serves, and a completed
   shutdown must end the process rather than throw into nothing. */
/**
 * Entry point: validate the runtime, then start the app.
 *
 * ⚠️ Static imports here are leaves only (`utils/log`, `lib/startup`,
 * `package.json`): imports are evaluated before this file's code, so importing
 * the application statically would let `lib/env.server.ts` decide whether this
 * is production before `NODE_ENV` is validated. The application is loaded by
 * dynamic import, below the checks.
 */
import { version as bunVersion } from 'bun';
import { Database } from 'bun:sqlite';

import { errorClassOf, logLine, thrownAt } from '@/utils/log';

import {
  bunVersionVerdict,
  MIN_SQLITE_VERSION,
  nodeEnvVerdict,
  portVerdict,
  rateLimitVerdict,
  sqliteVersionVerdict,
} from './lib/startup';
import packageManifest from './package.json';

function fail(message: string): never {
  logLine('error', { msg: 'startup rejected', reason: message });
  process.exit(1);
}

function requireNodeEnv(): string {
  const verdict = nodeEnvVerdict(process.env.NODE_ENV);
  if (!verdict.ok) fail(verdict.reason);
  return verdict.nodeEnv;
}

function requirePort(): number {
  const verdict = portVerdict(process.env.PORT);
  if (!verdict.ok) fail(verdict.reason);
  return verdict.port;
}

function requireRateLimitSwitch(): boolean {
  const verdict = rateLimitVerdict(process.env.RATE_LIMIT);
  if (!verdict.ok) fail(verdict.reason);
  return verdict.enabled;
}

function assertBunVersion(): void {
  const verdict = bunVersionVerdict(bunVersion, packageManifest.packageManager);
  if (!verdict.ok) fail(verdict.reason);
  if (verdict.warning) console.warn(verdict.warning);
}

function assertSqliteVersion(): void {
  const db = new Database(':memory:');
  let version: string;
  try {
    const statement = db.prepare<{ v: string }, []>(
      'SELECT sqlite_version() AS v'
    );
    version = statement.get()?.v ?? '';
    statement.finalize();
  } finally {
    db.close(true);
  }

  const verdict = sqliteVersionVerdict(version, MIN_SQLITE_VERSION);
  if (!verdict.ok) fail(verdict.reason);
}

const nodeEnv = requireNodeEnv();
const port = requirePort();
const rateLimitEnabled = requireRateLimitSwitch();
assertBunVersion();
if (rateLimitEnabled) assertSqliteVersion();

// Only now. Everything below this line reads a validated NODE_ENV.
const { app, MAX_ROUTE_TIMEOUT_SECONDS } = await import('./app');
const { MAX_REQUEST_BODY_BYTES } = await import('./lib/http/request');
const { drainAfterResponse, pendingAfterResponse } =
  await import('./lib/http/after-response');
const { prepareServedDocument } = await import('./lib/http/openapi/serve');
const { closeRateLimitStore } = await import('./lib/rate-limit/store');
const { closeCacheStore } = await import('./lib/cache');
const { applicationPoolUsable, closeDatabase } = await import('./db');
const { watchApplicationPool } = await import('./lib/pool-watchdog');
const { stopSvgWorker } = await import('./lib/media/image/svg-jobs');
const { scheduleWhenOwner } = await import('./lib/maintenance/ownership');
const { startSchedule } = await import('./lib/maintenance/schedule');
const { tryAcquireWriterLock } = await import('./lib/sqlite/writer-lock');
const { OPERATIONS_MONITOR_ENABLED, SQLITE_DIR } =
  await import('./lib/env.server');
const {
  createShutdown,
  listenerStopDeps,
  SHUTDOWN_POLICY,
  shutdownTimeoutMs,
  stopServerGracefully,
} = await import('./lib/shutdown');

const IDLE_TIMEOUT_SECONDS = 60;

/** The orchestrator's stop grace period must exceed this value. */
const SHUTDOWN_TIMEOUT_MS = shutdownTimeoutMs({
  idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
  maxRouteTimeoutSeconds: MAX_ROUTE_TIMEOUT_SECONDS,
});

// Before listening: a broken SQLITE_DIR must fail the boot, not a bound port.
const claimWriterLock = () => tryAcquireWriterLock(SQLITE_DIR);
let writerLock: ReturnType<typeof claimWriterLock> = null;
if (rateLimitEnabled)
  try {
    writerLock = claimWriterLock();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

app.listen({ port, idleTimeout: IDLE_TIMEOUT_SECONDS }, (server) => {
  logLine('log', {
    msg: 'server started',
    port: server.port,
    hostname: server.hostname,
    env: nodeEnv,
    bun: bunVersion,
    rateLimit: rateLimitEnabled ? 'on' : 'off',
    operationsMonitor: OPERATIONS_MONITOR_ENABLED ? 'on' : 'off',
    idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
    maxRouteTimeoutSeconds: MAX_ROUTE_TIMEOUT_SECONDS,
    maxRequestBodyBytes: MAX_REQUEST_BODY_BYTES,
    // The effective shutdown timing, for the deployment's stop grace period.
    shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
    gracefulStopMs: SHUTDOWN_POLICY.gracefulStopMs,
  });
});

const listener = app.server;
if (!listener) fail('the listener did not start');

// After `listen`, so the port opens without waiting for it, and in production
// only: a development restart should not pay for a page it may never open.
if (nodeEnv === 'production') prepareServedDocument();

const stopServer = (budgetMs: number) =>
  stopServerGracefully({
    budgetMs,
    ...listenerStopDeps(listener),
    error: (line) => logLine('error', line),
  });

// With SQLite off no process owns a directory, and every job left acts on
// PostgreSQL or R2, elected per firing, so each process starts it.
const schedule = rateLimitEnabled
  ? scheduleWhenOwner(writerLock, claimWriterLock)
  : { ...startSchedule(), release: () => {} };

const shutdown = createShutdown(
  {
    stopServer,
    haltSweeps: schedule.halt,
    stopSweeps: schedule.stopAndDrain,
    drainAfterResponse,
    pendingAfterResponse,
    closeStores,
    exit: (code) => process.exit(code),
    log: (line) => logLine('log', line),
    error: (line) => logLine('error', line),
  },
  { shutdownMs: SHUTDOWN_TIMEOUT_MS }
);

const stopPoolWatch = watchApplicationPool({
  usable: applicationPoolUsable,
  intervalMs: 30_000,
  confirmMs: 5000,
  onWedged: () => {
    logLine('error', {
      msg: 'database pool unusable',
      effect: 'exiting so the restart policy replaces this process',
    });
    void shutdown('applicationPoolUnusable', 1);
  },
});

const closeState = { done: false };
// One store's failure must not strand the others, but it must not be reported as
// a clean stop either: every close is attempted, then the failures are raised
// together for the coordinator's exit code.
async function closeStores(): Promise<void> {
  if (closeState.done) return;
  closeState.done = true;
  stopPoolWatch();
  stopSvgWorker();
  const failures = [
    await closeStore('postgres', closeDatabase),
    await closeStore('rate-limit', closeRateLimitStore),
    await closeStore('cache', closeCacheStore),
    // Keep ownership until every protected store has closed.
    await closeStore('writer-lock', schedule.release),
  ].filter((failure) => failure !== null);

  if (failures.length > 0)
    throw new AggregateError(
      failures.map((failure) => failure.error),
      `stores left open: ${failures.map((failure) => failure.store).join(', ')}`
    );
}

async function closeStore(
  name: string,
  close: () => void | Promise<void>
): Promise<{ store: string; error: unknown } | null> {
  try {
    await close();
    return null;
  } catch (error) {
    logLine('error', {
      msg: 'store close failed',
      store: name,
      errorClass: errorClassOf(error),
    });
    return { store: name, error };
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    void shutdown(signal);
  });

// Both sync and async escaped faults must use the store-draining shutdown path.
for (const event of ['unhandledRejection', 'uncaughtException'] as const)
  process.on(event, (error: unknown) => {
    logLine('error', {
      msg: 'unhandled fault',
      event,
      errorClass: errorClassOf(error),
      thrownAt: thrownAt(error),
    });
    void shutdown(event, 1);
  });
