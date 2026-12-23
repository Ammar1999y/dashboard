/**
 * The tier runner: `bun tests/helpers/run.ts <unit|integration|process> [args…]`.
 *
 * This is not a test runner — `bun test` still runs the tests. It exists for
 * three jobs a preload cannot do:
 *
 * 1. **Provision once, sequentially.** A preload runs per worker, and under
 *    `--isolate` per FILE, so `CREATE DATABASE` there means N processes racing to
 *    clone one template — which PostgreSQL refuses outright while any connection
 *    to the template is open.
 * 2. **Drop at the end, exactly once, whatever happened.** A preload's `afterAll`
 *    fires more than once per worker (measured on Bun 1.4.0) and never at all
 *    when a worker is killed, so a drop registered there is both premature and
 *    unreliable. Here it is a `finally` around the child process.
 * 3. **Make the selection honest.** `bun test <path>` is a filename FILTER, not a
 *    path: a test file outside the filter is skipped silently with exit 0, which
 *    is how `bun run test` came to run ten files while `ci.yml` believed it ran
 *    the suite. This runner fails when its tier matched nothing, and
 *    `tests/unit/harness-layout.test.ts` asserts every file under `tests/` lives
 *    in a tier some script runs.
 *
 * Every database it creates is named from a run token unique to this invocation,
 * so several agents can run the suite at once without truncating each other's
 * tables — the failure mode a worker-index name produces, and it looks like a
 * flaky assertion rather than a name collision.
 */
/* eslint-disable unicorn/no-process-exit -- CLI entry point: the exit code IS
   this tool's result contract, which is the case the rule excepts */
import { SQL } from 'bun';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  configurationCoverageFlags,
  stampCoverageProvenance,
} from '@/scripts/coverage-provenance';

import { loadTestEnv } from './env-file';
import { newRunToken } from './names';
import {
  adminUrl,
  createWorkerDatabases,
  dropWorkerDatabases,
  ensureTemplate,
  LEASE_RENEW_MS,
  maxWorkers,
  reclaimStale,
  renewLeases,
} from './provision';
import { splitForwardedArguments } from './run-arguments';

const REPO_ROOT = path.join(import.meta.dir, '..', '..');

interface Tier {
  /** Needs PostgreSQL, and therefore the database preload. */
  database: boolean;
  /** Extra `bun test` flags. */
  flags: readonly string[];
  /** How many worker databases to provision. */
  workers: 'auto' | 1;
  /**
   * Per-file durations for `--parallel`, which then starts the slowest files
   * first; without them it goes by path, and a long file can start last. They
   * only order the files. A forwarded `--update-timings` rewrites the file.
   */
  timings?: string;
  /**
   * Files, by name, that a whole-tier run gives a child and a database of
   * their own beside the serial rest. Only for a file that waits rather than
   * works, binds no fixed port and shares no directory: anything else skews
   * the rest's timing assertions or collides with them.
   */
  beside?: readonly string[];
  /**
   * Extra environment for the child, layered UNDER `NODE_ENV`.
   *
   * For configuration a test cannot set for itself because it is read at module
   * load — the two-factor method list is the case that needed it.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * `development` for the database tiers: it is what makes `/api/dev/sign-up`
   * reachable (the real seeding path), what lets `lib/captcha.ts` accept a token
   * against Cloudflare's published test secret, and what matches the branch a
   * developer's own process takes. `bun test` forces `NODE_ENV=test` unless the
   * process environment says otherwise — an env FILE cannot override it
   * (measured), so it has to be passed here.
   */
  nodeEnv: string;
  /**
   * Gate the run on which response-contract answers it produced
   * (`./response-coverage.ts`). Only the tier that drives the route table as a
   * whole: the matrix reaches a handful of its routes, so a gate there would be
   * an allowlist of everything else.
   */
  contractCoverage?: true;
  /**
   * Hold every in-process answer to the served document
   * (`./preload-document-check.ts`). The tiers that drive `app` in process;
   * the process tier's servers are child processes it cannot see into.
   */
  documentCheck?: true;
  /**
   * Run the tier once PER configuration, in one child each.
   *
   * The two-factor configuration is read at module load — the allow-list, and
   * therefore which paths exist at all, is derived from it — so a test cannot
   * change it and a single child can only ever exercise one deployment. That is
   * exactly how an empty method list came to remove enforcement from
   * `/sign-in/email` while `/passwordless/verify` kept refusing, with every
   * suite green: the suite proved ONE deployment works.
   */
  configurations?: readonly Configuration[];
}

interface Configuration {
  name: string;
  env: Record<string, string>;
  /**
   * The tier's files this row runs, by file name; absent, all of them. For a
   * row whose configuration only some files have cases for.
   */
  files?: readonly string[];
  /**
   * Every other row of the tier leaves this row's `files` out: they assert
   * only this configuration and would fail under the others.
   */
  exclusive?: true;
}

/**
 * The two-factor configuration both code tiers run under.
 *
 * Declared once and shared, because a tier that disagreed with another about
 * which methods exist would make the same assertion pass in one and fail in the
 * other for a reason no test names.
 *
 * Both OTP channels while account recovery stays on `email`, so the tier covers
 * BOTH sides of the recovery-overlap rule with one configuration: an `otp/sms`
 * enrolment is a different possession from an emailed recovery code and an
 * `otp/email` one is not. `sms` alone made the overlap unreachable — every
 * `otp/email` fixture was outside the enabled channel list, so the refusal it
 * asserted came from the method never being offered at all.
 */
const TWO_FACTOR_TEST_ENV: Readonly<Record<string, string>> = {
  NEXT_PUBLIC_ENABLED_2FA_METHODS: 'totp,backup_code,otp,passkey',
  NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: 'email,sms',
};

const TIERS: Record<string, Tier> = {
  /**
   * Isolated per file, on the unit tier and nowhere else: a fresh module
   * registry is the only thing that contains a `mock.module` — the mocks live
   * here, and `mock.restore()` does not undo one (measured on Bun 1.4.0). It
   * costs a preload run per file, which is free without a database and would be
   * a clone per file with one.
   *
   * `--parallel` implies `--isolate`. Four workers peak at 2.5 GB.
   *
   * The timeout bounds a hang, as the database tiers' does: on a busy machine
   * a case that takes 0.5 s alone has taken 7 s.
   */
  unit: {
    database: false,
    flags: [
      `--parallel=${Math.min(4, os.availableParallelism())}`,
      '--timeout=30000',
    ],
    workers: 1,
    nodeEnv: 'test',
    // Same reason as the integration tier: read at module load, so it cannot be
    // set per test. The offered-method intersection has the enabled set as one
    // of its three terms, and with none configured every case is vacuously empty.
    env: { ...TWO_FACTOR_TEST_ENV, ENABLED_OAUTH_PROVIDERS: '' },
  },
  /**
   * `--parallel` for wall-clock, `--no-isolate` so the preload — and therefore
   * the database handshake — runs once per worker instead of once per file.
   *
   * No `--concurrent` and no `--max-concurrency`: tests inside one file share a
   * database and a rate-limit file, so running them concurrently makes every
   * counter assertion order-dependent. Parallelism belongs at the file level,
   * where each worker has its own state.
   */
  integration: {
    database: true,
    flags: ['--no-isolate'],
    workers: 'auto',
    timings: './tests/helpers/integration-timings.json',
    nodeEnv: 'development',
    contractCoverage: true,
    documentCheck: true,
    /**
     * Two-factor configuration is read at MODULE LOAD — the allow-list, and
     * therefore which Better Auth paths exist at all, is derived from it — so it
     * cannot be set per file or per test. It is declared here, in committed
     * code, rather than in the gitignored `.env.test`: the suite asserts the
     * behaviour of a configured deployment, and a machine-local file would let
     * that behaviour differ between developers.
     *
     * Existing tests are unaffected because a seeded user has
     * `two_factor_enabled = false`, so no challenge is issued for them.
     */
    env: {
      ...TWO_FACTOR_TEST_ENV,
      ENABLED_OAUTH_PROVIDERS: 'google',
      GOOGLE_CLIENT_ID: 'harness.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'harness-google-client-secret',
    },
    // Contact changes by email alone, as CI deploys, so a developer's `.env`
    // cannot decide which branch the suite asserts. The phone row reruns the
    // files that hold cases only a phone channel reaches; the rest assert
    // the email-only deployment and would fail there. Each later row is a
    // deployment a load-time environment value decides: a row, never a child
    // process, is how a test asks for one.
    configurations: [
      {
        name: 'email-contact',
        env: { NEXT_PUBLIC_ENABLED_OTP_CHANNELS: 'email' },
      },
      {
        name: 'phone-contact',
        env: { NEXT_PUBLIC_ENABLED_OTP_CHANNELS: 'email,sms' },
        files: [
          'binding-gate.test.ts',
          'declared-refusals.test.ts',
          'password-reauth-guard.test.ts',
          'phone-change-success.test.ts',
        ],
      },
      {
        name: 'no-otp-channel',
        env: {
          NEXT_PUBLIC_ENABLED_OTP_CHANNELS: '',
          NEXT_PUBLIC_ENABLED_2FA_METHODS: 'totp',
          NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: '',
        },
        files: ['otp-off.test.ts'],
        exclusive: true,
      },
      {
        name: 'two-factor-off',
        env: {
          NEXT_PUBLIC_ENABLED_OTP_CHANNELS: 'email,sms',
          NEXT_PUBLIC_ENABLED_2FA_METHODS: '',
          NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: '',
        },
        files: ['two-factor-off.test.ts'],
        exclusive: true,
      },
      {
        name: 'https-origin',
        env: {
          NEXT_PUBLIC_ENABLED_OTP_CHANNELS: 'email',
          PUBLIC_URL: 'https://localhost',
        },
        files: ['secure-cookie-cache.test.ts'],
        exclusive: true,
      },
    ],
  },
  /**
   * Serial. Every test here owns a real socket, a real child process or a real
   * file lock, and two of them competing for a port is a failure with nothing to
   * do with the assertion.
   *
   * The two beside it wait out a cron minute and an R2 deadline in children
   * that are idle meanwhile and listen, if at all, on port 0.
   */
  process: {
    database: true,
    flags: [],
    workers: 1,
    nodeEnv: 'development',
    beside: ['r2-deadline.test.ts', 'schedule-drain.test.ts'],
  },
  /**
   * The configuration matrix. One child per row, serially, against one worker
   * database that each row resets.
   *
   * The rows are the SUPPORTED deployments, not a sample: an empty method list,
   * each method alone, and each OTP channel. `TWO_FACTOR_MATRIX` names the row
   * to the test file, which is what lets one file assert a different contract
   * per configuration rather than the intersection of all of them.
   */
  matrix: {
    database: true,
    flags: ['--no-isolate'],
    workers: 1,
    nodeEnv: 'development',
    documentCheck: true,
    // The outbox, not stubbed providers: this is the tier that runs every OTP
    // channel, so it is where the delivered text per channel and purpose is
    // asserted. The integration tier keeps the provider stubs, because several
    // of its files assert on the provider CALL itself.
    env: { OTP_DELIVERY: 'outbox' },
    configurations: [
      {
        name: 'disabled',
        env: {
          NEXT_PUBLIC_ENABLED_2FA_METHODS: '',
          NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: '',
        },
      },
      {
        name: 'totp-only',
        env: {
          NEXT_PUBLIC_ENABLED_2FA_METHODS: 'totp',
          NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: '',
        },
      },
      {
        name: 'backup-only',
        env: {
          NEXT_PUBLIC_ENABLED_2FA_METHODS: 'backup_code',
          NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: '',
        },
      },
      {
        name: 'passkey-only',
        env: {
          NEXT_PUBLIC_ENABLED_2FA_METHODS: 'passkey',
          NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: '',
        },
      },
      {
        name: 'otp-email',
        env: {
          NEXT_PUBLIC_ENABLED_2FA_METHODS: 'otp,totp',
          NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: 'email',
        },
      },
      {
        name: 'otp-whatsapp',
        env: {
          NEXT_PUBLIC_ENABLED_2FA_METHODS: 'otp,totp',
          NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: 'whatsapp',
        },
      },
    ],
  },
};

const [tierName, ...forwarded] = process.argv.slice(2);
const tier = tierName ? TIERS[tierName] : undefined;
if (!tier || !tierName) {
  console.error(
    `usage: bun tests/helpers/run.ts <${Object.keys(TIERS).join('|')}> [name] [bun test flags…]`
  );
  process.exit(2);
}

/**
 * A forwarded NAME narrows the run to one file; forwarded FLAGS are passed on.
 *
 * They have to be told apart, and the reason is a real trap. `bun test` UNIONS
 * its positional filters, so appending the tier path next to a forwarded name
 * matched both — `run.ts integration retention-sweep` ran the whole tier, and
 * Bun's own echo showed why: `Args: … "retention-sweep" "tests/integration"`.
 * The narrower filter has to REPLACE the tier path, not sit beside it, and
 * `tests/<tier>/<name>` is still tier-scoped because it contains the tier path.
 *
 * This matters beyond convenience: with no way to run one file, a single file
 * that exhausts memory or hangs takes the whole tier down with it and there is
 * no way to bisect.
 */
const split = splitForwardedArguments(forwarded);
if ('refused' in split) {
  console.error(split.refused);
  process.exit(2);
}
const { flags: forwardedFlags, names: forwardedNames } = split;
if (forwardedNames.length > 1) {
  console.error(
    `expected at most one file name to narrow to, got: ${forwardedNames.join(', ')}`
  );
  process.exit(2);
}
const selection = forwardedNames[0]
  ? `tests/${tierName}/${forwardedNames[0]}`
  : `tests/${tierName}`;

const REPORTER_OUTFILE = '--reporter-outfile=';

/**
 * Each configuration row writes its JUnit file under its own name: each child
 * overwrites the file, so one shared name kept only the last row's results.
 */
function rowReporterFlags(
  flags: readonly string[],
  row: { name?: string }
): readonly string[] {
  if (!row.name) return flags;
  const rowName = row.name;
  return flags.map((flag) => {
    if (!flag.startsWith(REPORTER_OUTFILE)) return flag;
    const outfile = path.parse(flag.slice(REPORTER_OUTFILE.length));
    return `${REPORTER_OUTFILE}${path.join(outfile.dir, `${outfile.name}.${rowName}${outfile.ext}`)}`;
  });
}

/**
 * Whole, unfiltered runs only: a filter or shard may leave a child no test,
 * which `bun test` fails, and one coverage report cannot hold three runs.
 */
const besideRequested =
  !forwardedNames[0] &&
  forwardedFlags.every((flag) => flag.startsWith('--reporter'))
    ? (tier.beside ?? [])
    : [];

loadTestEnv();

const runToken = newRunToken(
  Date.now(),
  Math.random().toString(36).slice(2, 8)
);

/**
 * Provisioning state, in one holder so `teardown` can run from a `finally` that
 * does not know how far `provision` got. A crashed provision must still drop the
 * databases it had already created.
 */
const run: {
  admin: SQL | null;
  created: string[];
  lease: Timer | null;
  renewing: Promise<void> | null;
} = {
  admin: null,
  created: [],
  lease: null,
  renewing: null,
};

async function provision(): Promise<void> {
  const admin = new SQL(adminUrl(), { max: 1 });
  run.admin = admin;

  const reclaimed = await reclaimStale(admin, Date.now());
  if (reclaimed.length > 0)
    console.log(`reclaimed ${reclaimed.length} abandoned harness database(s)`);

  await ensureTemplate(admin);

  const budget = await maxWorkers(admin);
  const requested =
    tier?.workers === 'auto'
      ? Number(process.env.TEST_WORKERS ?? 4)
      : 1 + besideRequested.length;
  const workers = Math.max(1, Math.min(requested, budget));
  if (workers < requested)
    console.log(
      `capped at ${workers} worker(s): the server's max_connections leaves room for ${budget}`
    );

  run.created = await createWorkerDatabases(admin, runToken, workers);
  await renewLeases(admin, run.created, Date.now());
  run.lease = setInterval(() => {
    run.renewing = renewLeases(admin, run.created, Date.now()).catch(
      (error: unknown) => {
        console.warn('could not renew the harness database lease:', error);
      }
    );
  }, LEASE_RENEW_MS);
}

async function teardown(): Promise<void> {
  if (run.lease) clearInterval(run.lease);
  await run.renewing;
  const { admin, created } = run;
  if (!admin) return;
  if (created.length > 0) {
    const failed = await dropWorkerDatabases(admin, created);
    if (failed.length > 0)
      console.warn(
        `could not drop: ${failed.join(', ')} — \`bun run test:db:reset\` clears them`
      );
  }
  await admin.close();
  run.admin = null;
  run.created = [];
  run.lease = null;
  run.renewing = null;
}

// A whole-tier run only: one narrowed file cannot be expected to reach every
// answer.
const contractCoverageDir =
  tier.contractCoverage && !forwardedNames[0]
    ? mkdtempSync(path.join(os.tmpdir(), `response-coverage-${runToken}-`))
    : null;

/**
 * Every database case's default, sized from full-tier runs rather than lone
 * files: a case pays an Argon2id sign-in or two, which other workers slow
 * several times over. Bun does not stop a timed-out case, so its body runs on
 * into the next one, after `beforeEach` has truncated the tables under it.
 */
const DATABASE_CASE_TIMEOUT_MS = 30_000;

function testCommand(
  flags: readonly string[],
  row: { name?: string; files?: readonly string[] }
): string[] {
  return [
    process.execPath,
    'test',
    '--no-env-file',
    ...flags,
    ...rowReporterFlags(
      configurationCoverageFlags(forwardedFlags, {
        fullTier: !forwardedNames[0],
        focused: row.files !== undefined,
      }),
      row
    ),
  ];
}

function childEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    ...tier?.env,
    NODE_ENV: tier?.nodeEnv,
    ...(tier?.database && { HARNESS_RUN_TOKEN: runToken }),
    RESPONSE_CONTRACT_CHECK: 'enforce',
    ...(contractCoverageDir && {
      RESPONSE_CONTRACT_COVERAGE_DIR: contractCoverageDir,
    }),
  };
}

/** Ctrl-C must still reach the teardown rather than orphaning N databases. */
function forwardSignals(child: Bun.Subprocess): void {
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  process.on('SIGINT', forward('SIGINT'));
  process.on('SIGTERM', forward('SIGTERM'));
}

/**
 * One `beside` file in its own child, its output held back so it cannot land
 * inside another file's. Its JUnit report is named after it, as a row's is.
 */
async function runBeside(
  flags: readonly string[],
  file: string,
  workerId: number
): Promise<{ file: string; code: number; output: string }> {
  const child = Bun.spawn(
    [
      ...testCommand(flags, { name: path.basename(file, '.test.ts') }),
      `tests/${tierName}/${file}`,
    ],
    {
      cwd: REPO_ROOT,
      // What `--parallel` sets: the preload names the database from it.
      env: { ...childEnv(), BUN_TEST_WORKER_ID: String(workerId) },
      stdio: ['inherit', 'pipe', 'pipe'],
    }
  );
  forwardSignals(child);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { file, code, output: `${stdout}${stderr}` };
}

const startedAt = Date.now();
let exitCode = 1;
try {
  if (tier.database) await provision();

  const flags = [...tier.flags];
  if (tier.database) {
    flags.push(`--timeout=${DATABASE_CASE_TIMEOUT_MS}`);
    if (tier.workers === 'auto' && run.created.length > 1) {
      flags.push(`--parallel=${run.created.length}`);
      if (tier.timings) flags.push(`--timings=${tier.timings}`);
    }
    flags.push('--preload', './tests/helpers/preload-database.ts');
  }
  // After the database preload: it loads the application.
  if (tier.documentCheck)
    flags.push('--preload', './tests/helpers/preload-document-check.ts');

  // One child per configuration, or one child. A row is a whole `bun test`
  // process because the configuration is read at module load.
  const rows = tier.configurations ?? [{ name: '', env: {} }];
  exitCode = 0;
  const exclusive = rows.flatMap((row) =>
    row.exclusive
      ? (row.files ?? []).map((file) => `tests/${tierName}/${file}`)
      : []
  );
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a tier directory named by a key of `TIERS`
  const tierFiles = readdirSync(path.join(REPO_ROOT, 'tests', tierName)).map(
    (file) => `tests/${tierName}/${file}`
  );
  // Too few connections for a database each: they run in the serial child.
  const beside =
    run.created.length > besideRequested.length ? besideRequested : [];
  const besideRuns = beside.map((file, index) =>
    runBeside(flags, file, index + 2)
  );

  for (const row of rows) {
    // A narrowed name keeps the files of the row it is a filter for.
    const selections = row.files
      ? row.files
          .map((file) => `tests/${tierName}/${file}`)
          .filter((file) => file.includes(selection))
      : [selection];
    if (selections.length === 0) continue;
    const ignored = exclusive.filter((file) => !selections.includes(file));
    // `bun test` fails a filter that matches only ignored files. A name that
    // also matches others still runs them here.
    const named = forwardedNames[0]
      ? tierFiles.filter((file) => file.includes(selection))
      : [];
    if (
      !row.files &&
      named.length > 0 &&
      named.every((file) => ignored.includes(file))
    )
      continue;
    if (row.name) console.log(`\n── configuration: ${row.name} ──`);
    const child = Bun.spawn(
      [
        ...testCommand(flags, row),
        ...[
          ...ignored,
          ...beside.map((file) => `tests/${tierName}/${file}`),
        ].map((file) => `--path-ignore-patterns=${file}`),
        ...selections,
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...childEnv(),
          ...row.env,
          ...(row.name && { TWO_FACTOR_MATRIX: row.name }),
        },
        stdio: ['inherit', 'inherit', 'inherit'],
      }
    );
    forwardSignals(child);

    const code = await child.exited;
    // Every row runs: stopping at the first failure hides which OTHER
    // configurations are broken, and that inventory is the whole point.
    if (code !== 0) exitCode = code;
  }

  for (const besideRun of besideRuns) {
    const { file, code, output } = await besideRun;
    console.log(`\n── beside the tier: ${file} ──\n${output}`);
    if (code !== 0) exitCode = code;
  }

  if (contractCoverageDir) {
    const { responseCoverageReport } = await import('./response-coverage');
    const report = responseCoverageReport(contractCoverageDir);
    console.log(`\n${report.lines.join('\n')}`);
    if (exitCode === 0 && report.failed) exitCode = 1;
  }
} finally {
  if (contractCoverageDir)
    rmSync(contractCoverageDir, { recursive: true, force: true });
  await teardown();
  // Written after the child exits, so the stamp cannot outlive a run that never
  // finished — and only for a run that asked for coverage, so a later tier
  // cannot claim the report an earlier one produced.
  await stampCoverageProvenance({
    coverageDir: path.join(REPO_ROOT, 'coverage'),
    tier: tierName,
    selection,
    flags: forwardedFlags,
    startedAt,
  });
}

process.exit(exitCode);
