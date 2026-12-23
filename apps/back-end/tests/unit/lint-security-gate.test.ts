/* eslint-disable security/detect-non-literal-fs-filename -- fixed repository paths derived from this module */
/**
 * The lint gate itself: do a `security/*` warning, a floating promise on a
 * type-aware path, an import across a core boundary and an import the
 * production image cannot resolve actually FAIL the check a developer and CI
 * run?
 *
 * ESLint is started directly so a probe's type errors cannot prevent the rule
 * under test from running. The `lint` script is pinned separately below, by
 * whole `&&` stage. The warning probe gets the real binary and a run of its
 * own, so nothing but its warning can set the exit code. The rest go through
 * `_eslint-batch-child.ts`, one process per workspace: building the
 * type-aware program is nearly the whole cost, and there it is built once.
 *
 * **The probes are written INSIDE the repository**: `eslint.config.mjs` scopes
 * the type-aware block and the core import boundaries by `files`, so a probe
 * in an OS temp directory would meet neither. That scoping is part of what
 * this asserts. `.gitignore` carries the probe names as a backstop, and
 * `removeProbes` verifies the removal: `rmSync` ignores `maxRetries` for a
 * file, and a Windows handle held by an exiting child can outlive it.
 */
import { expect, test } from 'bun:test';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as z from 'zod';

const REPO_ROOT = path.join(import.meta.dir, '..', '..');
const ESLINT_CLI = fileURLToPath(
  new URL('bin/eslint.js', import.meta.resolve('eslint/package.json'))
);
const BATCH_CHILD = path.join(
  import.meta.dir,
  '..',
  'fixtures',
  '_eslint-batch-child.ts'
);
const FIXTURE = path.join(
  import.meta.dir,
  '..',
  'fixtures',
  '_security-warning.json'
);
const FLOATING_FIXTURE = path.join(
  import.meta.dir,
  '..',
  'fixtures',
  '_floating-promise.json'
);
const PROBE = path.join(REPO_ROOT, `security-lint-probe-${process.pid}.ts`);
const FLOATING_PROBE = path.join(
  REPO_ROOT,
  'lib',
  `floating-promise-probe-${process.pid}.ts`
);
const BOUNDARY_PROBE = path.join(
  REPO_ROOT,
  'lib',
  `import-boundary-probe-${process.pid}.ts`
);
/** The docs loader, the one core file the field-docs boundary exempts. */
const DOCS_LOADER = 'lib/http/openapi/docs.ts';
const SHARED_ROOT = path.join(REPO_ROOT, '..', '..', 'packages', 'shared');

/**
 * Sources linted in memory under a real path, so the config's `files` scoping
 * and type-aware project both apply. `flagged` holds the 1-based lines that
 * import what the image's production install lacks; `literal` the lines that
 * hide a module name from the import rules.
 */
const DEPENDENCY_CASES = [
  {
    cwd: REPO_ROOT,
    file: 'lib/r2/buckets.ts',
    lines: [
      "import Ajv from 'ajv';",
      "import { createRouter } from 'better-call';",
      'export const used: unknown[] = [Ajv, createRouter];',
    ],
    flagged: [1, 2],
    literal: [],
  },
  {
    // Exempt for `better-call` alone, and only here.
    cwd: REPO_ROOT,
    file: 'lib/auth/session/read.ts',
    lines: [
      "import Ajv from 'ajv';",
      "export const loader = () => import('@redocly/openapi-core');",
      "import { createRouter } from 'better-call';",
      "import { base64 } from '@better-auth/utils/base64';",
      "import type { Options } from 'ajv';",
      "import { version } from 'bun';",
      "import * as z from 'zod';",
      'export const used: unknown[] = [Ajv, createRouter, base64, version, z];',
      'export type Used = Options;',
    ],
    flagged: [1, 2, 4],
    literal: [],
  },
  {
    cwd: REPO_ROOT,
    file: 'scripts/healthcheck.ts',
    lines: [
      "import Ajv from 'ajv';",
      'export const loader = () => import(`@redocly/openapi-core`);',
      'export const used: unknown = Ajv;',
    ],
    flagged: [1],
    literal: [2],
  },
  {
    // `packages/shared` ships in both images and lints with its own manifest.
    cwd: SHARED_ROOT,
    file: 'src/images/svg-sanitizer.ts',
    lines: [
      "export { format } from 'prettier';",
      "import type { Config } from 'svgo';",
      "import * as z from 'zod';",
      'export const used: unknown[] = [z];',
      'export type Used = Config;',
    ],
    flagged: [1],
    literal: [],
  },
] as const;

/** One per line: each crosses a core boundary where `no-restricted-imports` cannot see it. */
const BOUNDARY_CROSSINGS = [
  "export const framework = () => import('elysia');",
  "export const subpath = () => import('elysia/adapter');",
  "export const plugin = () => import('@elysia/openapi');",
  "export const docs = () => import('@app/shared/validation/media.docs');",
  "export const docsFile = () => import('./x.docs.ts');",
  'export const template = () => import(`elysia`);',
  "export type FrameworkType = import('elysia').Context;",
  "export type DocsType = typeof import('./x.docs');",
] as const;

const eslintReport = z.array(
  z.object({
    filePath: z.string(),
    messages: z.array(
      z.object({
        // Absent on the notice for a file ESLint ignored.
        line: z.number().optional(),
        ruleId: z.string().nullable(),
        severity: z.number(),
      })
    ),
  })
);
const batchReport = z.array(
  z.object({ exitCode: z.number(), stdout: z.string() })
);

// A type-aware run on a loaded machine. The child is killed before the test
// would be: a test timeout ends the process before `finally` removes the
// probes, and a leftover probe then fails every later `lint` in this
// repository.
const LINT_CHILD_TIMEOUT_MS = 540_000;
const LINT_RUN_TIMEOUT_MS = 600_000;

const GATE_FLAGS = ['--max-warnings', '0', '--format', 'json'] as const;

/**
 * The exact commands `lint` must run, as `&&`-joined stages.
 *
 * Substring matching was not enough, and the gap was the whole point of the
 * assertion: `toInclude('eslint .')` passes for
 * `bun run typecheck && eslint . --max-warnings 0 || true`, for
 * `bun run typecheck ; eslint . --max-warnings 0`, and for a script whose ESLint
 * invocation is commented out of a longer command — i.e. for exactly the edits
 * that disarm the gate. Whole stages plus a ban on `||` and `;` reject all
 * three.
 */
const REQUIRED_LINT_STAGES = [
  'bun run typecheck',
  'eslint . --max-warnings 0',
] as const;

/**
 * Removes the probes and proves they are gone.
 *
 * A leaked probe is untracked, deliberately rule-violating source under `lib/`
 * that `git add -A` commits, after which everyone's `lint` gate fails on a file
 * they never wrote. `rmSync`'s `maxRetries` is documented as ignored unless
 * `recursive` is true, so the retry is explicit.
 */
function removeProbes(files: readonly string[]): void {
  let left = files;
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const file of left) {
      try {
        rmSync(file, { force: true });
      } catch {
        // A Windows handle from the just-exited child; retried below.
      }
    }
    left = left.filter((file) => existsSync(file));
    if (left.length === 0) return;
    Bun.sleepSync(50);
  }
  throw new Error(
    `probes could not be removed and are now untracked: ${left.join(', ')}`
  );
}

/** Runs `run` with every probe on disk, and removes the ones it created. */
async function withProbes<T>(
  probes: readonly (readonly [file: string, source: string])[],
  run: () => Promise<T>
): Promise<T> {
  const created: string[] = [];
  try {
    for (const [file, source] of probes) {
      // `wx` refuses an existing file, which is then not ours to remove.
      const handle = openSync(file, 'wx');
      created.push(file);
      try {
        writeFileSync(handle, source);
      } finally {
        closeSync(handle);
      }
    }
    return await run();
  } finally {
    removeProbes(created);
  }
}

async function runChild(
  cwd: string,
  args: readonly string[],
  options: { env?: Record<string, string>; input?: string } = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, '--no-env-file', ...args], {
    cwd,
    env: { ...process.env, FORCE_COLOR: '0', ...options.env },
    stdin: new TextEncoder().encode(options.input ?? ''),
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: LINT_CHILD_TIMEOUT_MS,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (child.signalCode !== null)
    throw new Error(`ESLint was killed (${child.signalCode}): ${stderr}`);
  return { exitCode, stdout, stderr };
}

interface LintedFile {
  messages: { line: number; ruleId: string; severity: number }[];
  /** The lines `rule` reported, in order. */
  ruleLines: (rule: string) => number[];
}

/** One ESLint command line's exit code and JSON report. */
interface RawRun {
  exitCode: number;
  stdout: string;
}

interface GateRun {
  exitCode: number;
  files: LintedFile[];
}

/**
 * Reads a report that must cover exactly `files`, in the order given. A file
 * ESLint ignored, could not parse or left out reports none of the rules
 * asserted below, so it throws here rather than pass as clean.
 */
function readRun(
  cwd: string,
  files: readonly string[],
  { exitCode, stdout }: RawRun
): GateRun {
  const report = eslintReport.parse(JSON.parse(stdout));
  expect(report).toHaveLength(files.length);
  return {
    exitCode,
    files: files.map((file) => {
      const result = report.find(
        ({ filePath }) => path.relative(cwd, filePath) === path.normalize(file)
      );
      const notLinted = `ESLint did not lint ${file}: ${stdout}`;
      if (!result) throw new Error(notLinted);
      const messages = result.messages.map(({ line, ruleId, severity }) => {
        if (line === undefined || ruleId === null) throw new Error(notLinted);
        return { line, ruleId, severity };
      });
      return {
        messages,
        ruleLines: (rule) =>
          messages
            .filter(({ ruleId }) => ruleId === rule)
            .map(({ line }) => line),
      };
    }),
  };
}

interface GateJob {
  files: readonly string[];
  /** Linted in memory as `files[0]`; absent, the files are read from disk. */
  source?: string;
}

/** Runs every job in one process under `cwd`, each as its own command line. */
async function lintBatch(
  cwd: string,
  jobs: readonly GateJob[]
): Promise<RawRun[]> {
  const { exitCode, stdout, stderr } = await runChild(cwd, [BATCH_CHILD], {
    // On a "single run", CI's default, typescript-eslint builds one program for
    // files on disk and a second for sources in memory.
    env: { TSESTREE_SINGLE_RUN: 'false' },
    input: JSON.stringify(
      jobs.map(({ files, source }) =>
        source === undefined
          ? { args: [...files, ...GATE_FLAGS] }
          : {
              args: ['--stdin', '--stdin-filename', ...files, ...GATE_FLAGS],
              source,
            }
      )
    ),
  });
  if (exitCode !== 0) throw new Error(`ESLint batch failed: ${stderr}`);
  const runs = batchReport.parse(JSON.parse(stdout));
  expect(runs).toHaveLength(jobs.length);
  return runs;
}

function dependencyJob({
  file,
  lines,
}: (typeof DEPENDENCY_CASES)[number]): GateJob {
  return { files: [file], source: lines.join('\n') };
}

const FLOATING_JOB: GateJob = {
  files: [path.relative(REPO_ROOT, FLOATING_PROBE)],
};
const BOUNDARY_JOB: GateJob = {
  files: [path.relative(REPO_ROOT, BOUNDARY_PROBE), DOCS_LOADER],
};

const batches = new Map<string, Promise<Map<string, RawRun>>>();

/**
 * The run of the job over `files`. The first test to ask starts its
 * workspace's batch; each test reads its own report, so one bad report fails
 * its test alone, while a batch that could not run fails them all.
 */
async function gateRun(cwd: string, { files }: GateJob): Promise<GateRun> {
  let batch = batches.get(cwd);
  if (!batch) {
    batch = startBatch(cwd);
    batches.set(cwd, batch);
  }
  const runs = await batch;
  const run = runs.get(files.join('\n'));
  if (!run) throw new Error(`no gate run covers ${files.join(', ')}`);
  return readRun(cwd, files, run);
}

async function startBatch(cwd: string): Promise<Map<string, RawRun>> {
  const inMemory = DEPENDENCY_CASES.filter((entry) => entry.cwd === cwd).map(
    (entry) => dependencyJob(entry)
  );
  // Files on disk first: a source linted in memory replaces that module in the
  // program every later job is typed against.
  const jobs =
    cwd === REPO_ROOT ? [FLOATING_JOB, BOUNDARY_JOB, ...inMemory] : inMemory;
  const runs = await withProbes(
    cwd === REPO_ROOT
      ? [
          [FLOATING_PROBE, fixtureSource(FLOATING_FIXTURE)],
          [BOUNDARY_PROBE, BOUNDARY_CROSSINGS.join('\n')],
        ]
      : [],
    () => lintBatch(cwd, jobs)
  );
  return new Map(
    runs.map((run, index) => [jobs[index]?.files.join('\n') ?? '', run])
  );
}

/** The only file of a one-file run. */
function onlyFile({ files }: GateRun): LintedFile {
  const [file] = files;
  if (!file || files.length !== 1) throw new Error('expected one linted file');
  return file;
}

function fixtureSource(file: string): string {
  const fixture: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (
    typeof fixture !== 'object' ||
    fixture === null ||
    !('source' in fixture) ||
    typeof fixture.source !== 'string'
  )
    throw new Error(`${path.basename(file)} has no string source`);
  return fixture.source;
}

test('the lint script still runs ESLint over the tree with no warning budget', () => {
  // What the runs below stand in for. `--max-warnings 0` is the whole reason a
  // `security/*` warning is a failure at all, and `eslint .` is what makes it
  // cover files no hook happened to stage.
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')
  );
  const lint = (manifest as { scripts?: Record<string, string> }).scripts?.lint;
  const typecheck = (manifest as { scripts?: Record<string, string> }).scripts
    ?.typecheck;

  expect(typecheck).toBe('bun check');
  expect(lint).toBeString();
  const script = String(lint);

  // Nothing that lets a failing stage through, and nothing that comments one
  // out. `&&` is the only separator this script may use.
  expect(script).not.toInclude('||');
  expect(script).not.toInclude(';');
  expect(script).not.toInclude('#');

  const stages = script.split('&&').map((stage) => stage.trim());
  for (const stage of REQUIRED_LINT_STAGES) expect(stages).toContain(stage);
});

test(
  'a security/* warning fails the lint gate',
  async () => {
    const file = path.relative(REPO_ROOT, PROBE);
    const { exitCode, files } = await withProbes(
      [[PROBE, fixtureSource(FIXTURE)]],
      async () =>
        readRun(
          REPO_ROOT,
          [file],
          await runChild(REPO_ROOT, [ESLINT_CLI, file, ...GATE_FLAGS])
        )
    );

    // The one finding is a warning (severity 1), so the budget alone fails the
    // run; an error beside it would hide a gate that lets warnings through.
    expect(files.flatMap(({ messages }) => messages)).toEqual([
      { line: 2, ruleId: 'security/detect-non-literal-regexp', severity: 1 },
    ]);
    expect(exitCode).toBe(1);
  },
  LINT_RUN_TIMEOUT_MS
);

test(
  'a floating promise on a security check fails the lint gate',
  async () => {
    const run = await gateRun(REPO_ROOT, FLOATING_JOB);

    expect(run.exitCode).toBe(1);
    expect(
      onlyFile(run).ruleLines('@typescript-eslint/no-floating-promises')
    ).toHaveLength(1);
  },
  LINT_RUN_TIMEOUT_MS
);

test(
  'a dynamic import or import type across a core boundary fails the lint gate, and the docs loader alone may load field docs',
  async () => {
    const { exitCode, files } = await gateRun(REPO_ROOT, BOUNDARY_JOB);
    const [probe, loader] = files.map(({ messages }) =>
      messages
        .filter(({ ruleId }) => ruleId.startsWith('no-restricted-'))
        .map(({ line }) => line)
    );

    expect(exitCode).toBe(1);
    expect(probe).toEqual(BOUNDARY_CROSSINGS.map((_line, index) => index + 1));
    // Not vacuous: the loader does import field docs, dynamically.
    expect(readFileSync(path.join(REPO_ROOT, DOCS_LOADER), 'utf8')).toMatch(
      /import\('[^']+\.docs'\)/
    );
    expect(loader).toEqual([]);
  },
  LINT_RUN_TIMEOUT_MS
);

test.each(DEPENDENCY_CASES)(
  'a production import the image cannot resolve fails the lint gate ($file)',
  async (entry) => {
    const { cwd, flagged, literal } = entry;
    const run = await gateRun(cwd, dependencyJob(entry));
    const { ruleLines } = onlyFile(run);

    expect(run.exitCode).toBe(1);
    expect(ruleLines('import-x/no-extraneous-dependencies')).toEqual([
      ...flagged,
    ]);
    expect(ruleLines('no-restricted-syntax')).toEqual([...literal]);
  },
  LINT_RUN_TIMEOUT_MS
);
