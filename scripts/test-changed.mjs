/* eslint-disable unicorn/no-process-exit, security/detect-non-literal-fs-filename,
   security/detect-unsafe-regex -- a command-line tool: its exit code is its answer, and it reads the
   repository's own files, as git lists them. */
/**
 * `bun run test:changed [base] [--list]`: the tests that a change since `base`
 * (default `main`) can break most directly, the working tree included, in both
 * apps. For the time of the work; the whole tiers run once, at its end.
 *
 * Every integration file loads the whole application, so its imports say
 * nothing. A test is chosen when:
 * - it changed, or it reaches a changed file through imports, or a script or
 *   child program it names, without passing by a file that joins everything
 *   (`HUBS`);
 * - it calls an endpoint that a changed file serves, by its contract's name or
 *   by its path.
 * The files that hold every route and contract to a list (`LISTING`) run with
 * any change of their app: that is where a new one is missed.
 *
 * What it says it leaves out is as much its answer as what it runs: a file most
 * tests rest on cannot be narrowed, and only its nearest tests are chosen.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const BACK = 'apps/back-end/';
const FRONT = 'apps/front-end/';
const SHARED = 'packages/shared/src/';
const SCRIPTS = 'scripts/';

/** Chosen for one changed file; past it, only the nearest are. */
const TESTS_MAX = 12;
/** More endpoints than this rest on a file: only those it serves itself are followed. */
const SERVED_MAX = 20;
/** An endpoint more tests than this call says nothing of any of them. */
const CALLED_MAX = 15;

/** Each joins every module, so whatever imports it reaches everything. */
const HUBS = new Set([
  `${BACK}app.ts`,
  `${BACK}server.ts`,
  `${BACK}db/index.ts`,
  `${BACK}db/schema.ts`,
  `${BACK}modules/index.ts`,
]);
/** @param {string} file */
const isHub = (file) =>
  HUBS.has(file) || file.startsWith(`${BACK}tests/helpers/`);

const LISTING = {
  back: [
    'bindings',
    'harness-layout',
    'openapi-document',
    'route-auth-flags',
    'zod-compile',
  ].map((name) => `${BACK}tests/unit/${name}.test.ts`),
  front: ['nav', 'tailwind-classes'].map(
    (name) => `${FRONT}tests/${name}.test.ts`
  ),
};

/** @param {string[]} args */
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 })
    .split('\n')
    .filter(Boolean);

const TEST = /\.test\.(?:tsx?|mjs)$/;
/** What no import names and every test of an app runs under. */
const EVERYWHERE =
  /(?:^|\/)(?:package\.json|bun\.lock|bunfig\.toml|tsconfig[^/]*\.json|preload[\w-]*\.tsx?)$|^patches\//;
const CODE = /\.(?:tsx?|mjs)$/;

/**
 * The suite a test file belongs to.
 *
 * @param {string} file
 * @returns {'unit' | 'integration' | 'front' | null}
 */
export function suiteOf(file) {
  if (!TEST.test(file)) return null;
  if (file.startsWith(`${BACK}tests/unit/`)) return 'unit';
  if (file.startsWith(`${BACK}tests/integration/`)) return 'integration';
  return file.startsWith(FRONT) ? 'front' : null;
}

const IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]|(?:import|require)\(\s*['"]([^'"]+)['"]\s*\)|(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
/** A child program a test starts by its file's name. */
const FIXTURE = /['"`/]((?:fixtures\/)?_[\w-]+\.tsx?)['"`]/g;
/** A script a test runs or reads by its path, once `path.join`'s parts are one. */
const SCRIPT = /['"/](scripts\/[\w/-]+\.(?:ts|mjs))['"]/g;
const JOINED = /['"],\s*['"]/g;
/** A contract entry: its name and its path. */
const ENTRY =
  /export const (\w+) = \w+\(\{(?:(?!\n\}\)).)*?\n {2}path: '([^']+)'/gs;

/** @param {string} file */
const appOf = (file) => (file.startsWith(FRONT) ? FRONT : BACK);

/** @param {string} clause */
const namesIn = (clause) =>
  (/\{([^}]*)\}/s.exec(clause)?.[1] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name && !name.startsWith('type '))
    .map((name) => name.replace(/\s+as\s.*$/s, ''));

/** @typedef {Map<string, { text: string, imports: { file: string, names: string[] }[] }>} Graph */

/**
 * Every source file with what it imports, by name.
 *
 * @param {readonly string[]} files
 * @param {(file: string) => string} read
 * @returns {Graph}
 */
export function readGraph(files, read) {
  const known = new Set(files);
  /** @param {string} from @param {string} spec */
  const resolve = (from, spec) => {
    const at = spec.startsWith('@app/shared/')
      ? SHARED + spec.slice('@app/shared/'.length)
      : spec.startsWith('@/')
        ? appOf(from) + spec.slice(2)
        : spec.startsWith('.')
          ? path.posix.join(path.posix.dirname(from), spec)
          : null;
    if (at === null) return null;
    return (
      ['', '.ts', '.tsx', '.mjs', '/index.ts', '/index.tsx']
        .map((end) => at + end)
        .find((file) => known.has(file)) ?? null
    );
  };
  /** @type {Graph} */
  const graph = new Map();
  for (const file of files) {
    const text = read(file);
    /** @type {{ file: string, names: string[] }[]} */
    const imports = [];
    for (const [, type, clause = '', from, dynamic, bare] of text.matchAll(
      IMPORT
    )) {
      const target = resolve(file, from ?? dynamic ?? bare ?? '');
      const names = namesIn(clause);
      // What only a type check sees is the type check's.
      const isType =
        !!type || (names.length === 0 && /^\{[^}]*\}$/s.test(clause.trim()));
      if (target && !isType) imports.push({ file: target, names });
    }
    for (const [, name = ''] of text.matchAll(FIXTURE)) {
      const target = files.find((one) =>
        one.endsWith(`/fixtures/${path.posix.basename(name)}`)
      );
      if (target && target !== file) imports.push({ file: target, names: [] });
    }
    if (file.includes('/tests/'))
      for (const [, name = ''] of text
        .replaceAll(JOINED, '/')
        .matchAll(SCRIPT)) {
        const target = [appOf(file) + name, name].find((one) => known.has(one));
        if (target) imports.push({ file: target, names: [] });
      }
    graph.set(file, { text, imports });
  }
  return graph;
}

/**
 * A call of `path` as a test spells it: a parameter is a template's, an id, or
 * what is added after the string.
 *
 * @param {string} path
 */
function callOf(path) {
  const parts = path
    .split('/')
    .map((part) =>
      part.startsWith(':')
        ? String.raw`(?:\$\{[^}]*\}|[\da-f]{8}-[\da-f-]{27}|${part}\b|(?=['"\`]))`
        : RegExp.escape(part)
    );
  // eslint-disable-next-line security/detect-non-literal-regexp -- a path of the contract, escaped
  return new RegExp(String.raw`${parts.join('/')}(?![\w/-])`);
}

/**
 * Whatever leads to `file` through imports, each with how many steps away.
 *
 * @param {ReadonlyMap<string, ReadonlySet<string>>} importers
 * @param {string} file
 */
function reaching(importers, file) {
  const steps = new Map([[file, 0]]);
  let front = [file];
  for (let step = 1; front.length > 0; step += 1) {
    const next = new Set(
      front
        .filter((at) => at === file || !isHub(at))
        .flatMap((at) => [...(importers.get(at) ?? [])])
        .filter((at) => !steps.has(at))
    );
    front = [...next];
    for (const at of front) steps.set(at, step);
  }
  return steps;
}

/** @param {ReadonlyMap<string, ReadonlySet<string>>} chosen */
const reasonsIn = (chosen) =>
  chosen.values().reduce((sum, { size }) => sum + size, 0);

/**
 * The tests to run for `changed`, each with its reasons, what was left out, and
 * the changed files no test was found for.
 *
 * @param {Graph} graph
 * @param {readonly string[]} changed
 */
export function chooseTests(graph, changed) {
  /** @type {Map<string, Set<string>>} */
  const importers = new Map();
  for (const [file, { imports }] of graph)
    for (const { file: target } of imports)
      importers.set(target, (importers.get(target) ?? new Set()).add(file));
  const tests = graph
    .keys()
    .filter((file) => suiteOf(file) !== null)
    .toArray();
  /** @type {Map<string, Set<string>>} */
  const chosen = new Map();
  /** @type {string[]} */
  const left = [];
  /** @param {string} file */
  const sourceOf = (file) => graph.get(file) ?? { text: '', imports: [] };
  /** @param {string} test @param {string} why */
  const choose = (test, why) =>
    chosen.set(test, (chosen.get(test) ?? new Set()).add(why));

  /** @type {Map<string, { file: string, call: RegExp }>} */
  const entries = new Map();
  for (const [file, { text }] of graph)
    if (file.startsWith(`${SHARED}api/`))
      for (const [, name = '', path = ''] of text.matchAll(ENTRY))
        entries.set(name, { file, call: callOf(path) });
  /**
   * The integration tests that call an endpoint.
   *
   * @param {string} name
   */
  const callersOf = (name) => {
    const entry = entries.get(name);
    return tests.filter((test) => {
      if (!entry || suiteOf(test) !== 'integration') return false;
      const { text, imports } = sourceOf(test);
      return (
        entry.call.test(text) ||
        imports.some(
          (one) => one.file === entry.file && one.names.includes(name)
        )
      );
    });
  };

  for (const file of changed)
    if (EVERYWHERE.test(file)) left.push(`${file}: every test runs under it`);
  const known = changed.filter((one) => graph.has(one));
  /** @type {string[]} */
  const untested = [];
  for (const file of known) {
    if (suiteOf(file) !== null) {
      choose(file, 'it changed');
      continue;
    }
    // A process or matrix file: `ELSEWHERE` names its tier.
    if (TEST.test(file)) continue;
    const before = { left: left.length, reasons: reasonsIn(chosen) };
    const steps = reaching(importers, file);
    const reached = steps
      .entries()
      .filter(([test]) => suiteOf(test) !== null)
      .toArray()
      .toSorted(([, a], [, b]) => a - b);
    const nearest = reached.slice(0, TESTS_MAX);
    const limit = nearest.at(-1)?.[1] ?? 0;
    // Of as many at one distance none is nearer: all of them, or none.
    const kept =
      reached.length <= TESTS_MAX
        ? reached
        : reached.filter(([, step]) => step < limit);
    for (const [test] of kept) choose(test, file);
    if (kept.length < reached.length)
      left.push(
        `${file}: ${reached.length} tests rest on it, ${kept.length} chosen`
      );

    /** @param {string} at */
    const servedBy = (at) =>
      at.startsWith(FRONT) || at.includes('/tests/')
        ? []
        : at.startsWith(SHARED)
          ? entries
              .entries()
              .filter(([, entry]) => entry.file === at)
              .map(([name]) => name)
              .toArray()
          : sourceOf(at)
              .imports.flatMap(({ names }) => names)
              .filter((name) => entries.has(name));
    const all = new Set(
      steps
        .keys()
        .filter((at) => at.startsWith(BACK))
        .flatMap(servedBy)
    );
    const isCentral = all.size > SERVED_MAX;
    if (isCentral) left.push(`${file}: ${all.size} endpoints rest on it`);
    const served = isCentral
      ? new Set(servedBy(file))
      : all.union(new Set(servedBy(file)));
    /** @type {string[]} */
    const common = [];
    for (const name of served) {
      const callers = callersOf(name);
      if (callers.length > CALLED_MAX) common.push(name);
      else for (const test of callers) choose(test, `${name} of ${file}`);
    }
    if (common.length > 0)
      left.push(`${file}: most tests call ${common.join(', ')}`);
    if (
      left.length > before.left ||
      reasonsIn(chosen) > before.reasons ||
      EVERYWHERE.test(file)
    )
      continue;
    const slow = steps
      .keys()
      .filter((at) => TEST.test(at))
      .map((at) => path.posix.basename(at))
      .toArray();
    if (slow.length > 0)
      left.push(`${file}: only ${slow.join(', ')}, which this does not run`);
    else untested.push(file);
  }

  /** @param {string[]} roots */
  const touches = (...roots) =>
    changed.some((file) => roots.some((root) => file.startsWith(root)));
  const listing = [
    ...(touches(BACK, SHARED) ? LISTING.back : []),
    ...(touches(FRONT, SHARED) ? LISTING.front : []),
  ];
  for (const file of listing)
    if (graph.has(file)) choose(file, 'lists what the whole app holds');
  return { chosen, left, untested };
}

/** What no test here covers, by the tier or check that does. */
/** @type {readonly (readonly [RegExp, string])[]} */
const ELSEWHERE = [
  [
    /^apps\/back-end\/(?:db\/|scripts\/migrate)/,
    'a migration or schema: `bun run lint:migrations` and `check:schema-drift` in apps/back-end',
  ],
  [
    /^apps\/back-end\/(?:server|lib\/(?:shutdown|env|maintenance\/schedule)|tests\/process\/)/,
    'how a server starts or stops: `bun run test:process` in apps/back-end',
  ],
  [
    /^apps\/back-end\/(?:lib\/auth\/two-factor|tests\/matrix\/)/,
    'two-factor sign-in: `bun run test:matrix` in apps/back-end',
  ],
];

const SUITES = [
  {
    suite: 'unit',
    title: 'back-end unit',
    cwd: BACK,
    command: (/** @type {string[]} */ files) => [
      'tests/helpers/run.ts',
      'unit',
      ...files,
    ],
  },
  {
    suite: 'integration',
    title: 'back-end integration',
    cwd: BACK,
    command: (/** @type {string[]} */ files) => [
      'tests/helpers/run.ts',
      'integration',
      ...files,
    ],
  },
  {
    suite: 'front',
    title: 'front end',
    cwd: FRONT,
    // The suite's own flags, so its files run here as they do there.
    command: (/** @type {string[]} */ files) => [
      'test',
      ...JSON.parse(readFileSync(`${FRONT}package.json`, 'utf8'))
        .scripts.test.split(' ')
        .filter((/** @type {string} */ word) => word.startsWith('--')),
      ...files,
    ],
  },
];

/** @param {string[]} args */
function main(args) {
  const isList = args.includes('--list');
  const [base = 'main', ...others] = args.filter((arg) => arg !== '--list');
  if (others.length > 0 || base.startsWith('-')) {
    console.error('usage: bun run test:changed [base] [--list]');
    process.exit(2);
  }
  const [root = '.'] = git('rev-parse', '--show-toplevel');
  process.chdir(root);
  const [from = base] = git('merge-base', base, 'HEAD');
  const changed = [
    ...new Set([
      ...git('diff', '--name-only', from),
      ...git('ls-files', '--others', '--exclude-standard'),
    ]),
  ];
  const files = git(
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    BACK,
    FRONT,
    SHARED,
    SCRIPTS
  ).filter((file) => CODE.test(file) && existsSync(file));
  const graph = readGraph(files, (file) => readFileSync(file, 'utf8'));
  const { chosen, left, untested } = chooseTests(graph, changed);

  console.log(
    `${changed.length} files changed since ${base} (${from.slice(0, 8)})`
  );
  const runs = SUITES.map((one) => ({
    ...one,
    files: chosen
      .keys()
      .filter((file) => suiteOf(file) === one.suite)
      .toArray(),
  })).filter((one) => one.files.length > 0);
  for (const { title, files: picked } of runs) {
    console.log(`\n${title}, ${picked.length}:`);
    for (const file of picked) {
      const [why, ...more] = chosen.get(file) ?? [];
      console.log(
        `  ${path.posix.basename(file)}  ← ${why}${more.length > 0 ? ` and ${more.length} more` : ''}`
      );
    }
  }
  if (runs.length === 0) console.log('No test is chosen.');
  if (left.length > 0)
    console.log(
      `\nToo central to narrow; the whole run at the end covers the rest:\n${left.map((line) => `  ${line}`).join('\n')}`
    );
  if (untested.length > 0)
    console.log(
      `\nNo test found for:\n${untested.map((file) => `  ${file}`).join('\n')}`
    );
  for (const [pattern, says] of ELSEWHERE)
    if (changed.some((file) => pattern.test(file)))
      console.log(`\nAlso ${says}.`);
  if (isList) return;

  let exitCode = 0;
  for (const { title, cwd, command, files: picked } of runs) {
    console.log(`\n── ${title} ──`);
    const { status } = spawnSync(
      process.execPath,
      command(picked.map((file) => `./${file.slice(cwd.length)}`)),
      {
        cwd,
        stdio: 'inherit',
        env: { ...process.env, ...(cwd === FRONT && { NODE_ENV: 'test' }) },
      }
    );
    if (status !== 0) exitCode = status ?? 1;
  }
  process.exit(exitCode);
}

if (import.meta.main) main(process.argv.slice(2));
