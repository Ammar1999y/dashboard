/* eslint-disable unicorn/no-process-exit -- CLI entry point: the exit code IS
   this tool's result contract, which is the case the rule excepts */
/**
 * `bun scripts/build-binary.ts --target=bun-linux-x64 --outfile=<path> [--aot]`:
 * compiles the server and the SVG worker into one standalone executable.
 *
 * Production runs what this writes: the Dockerfile compiles it for the build
 * machine and boots it before the image exists. The paths bundling can break are
 * driven through it by `tests/process/compiled-server.test.ts`, and the CI
 * `binary` job checks its production posture and `SIGTERM` on Linux.
 *
 * Bundling breaks four spots in dependencies, each patched at load below. A
 * patch that stops matching fails the build, and an unminified pass refuses
 * output that still names a build-machine path or binds `createRequire` to the
 * bundle's URL: either works on the machine that built it and nowhere else.
 * These are tripwires for the cases found, not proof: a changed evaluation
 * order or an aliased loader passes them, and only running the output shows it.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { BunPlugin } from 'bun';

import { readSqlMigrations } from '@/db/migration-ledger';
import { compileRoutes } from '@/server/elysia/compile';

import { buildEnv } from './build-env';

const BACK_END = path.resolve(import.meta.dir, '..');
const REPOSITORY = path.resolve(BACK_END, '../..');

/** The prebuilt addon `node-gyp-build` would pick on each target at run time. */
const ARGON2_PREBUILDS = {
  'bun-linux-x64': 'linux-x64/argon2.glibc.node',
  'bun-linux-x64-musl': 'linux-x64/argon2.musl.node',
  'bun-linux-arm64': 'linux-arm64/argon2.armv8.glibc.node',
  'bun-linux-arm64-musl': 'linux-arm64/argon2.armv8.musl.node',
  'bun-darwin-arm64': 'darwin-arm64/argon2.armv8.glibc.node',
  'bun-windows-x64': 'win32-x64/argon2.glibc.node',
} as const satisfies Partial<Record<Bun.Build.CompileTarget, string>>;

type Target = keyof typeof ARGON2_PREBUILDS;

const USAGE = `usage: bun scripts/build-binary.ts --target=<${Object.keys(ARGON2_PREBUILDS).join('|')}> --outfile=<path> [--aot]`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readArgs(): { aot: boolean; target: Target; outfile: string } {
  let values;
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        target: { type: 'string' },
        outfile: { type: 'string' },
        aot: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    fail(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  }
  const { target, outfile } = values;
  if (!target || !outfile || !Object.hasOwn(ARGON2_PREBUILDS, target))
    fail(USAGE);
  return {
    aot: values.aot,
    target: target as Target,
    outfile: path.resolve(outfile),
  };
}

const { aot, target, outfile } = readArgs();

// Elysia imports app.ts to capture handlers. Use an isolated process with the
// complete route set. Only the running server decides which routes to register.
if (aot && process.env.ELYSIA_CAPTURE_CHILD !== '1') {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'api-handlers-'));
  let exitCode;
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        import.meta.path,
        ...process.argv.slice(2),
      ],
      {
        env: { ...buildEnv(scratch, 'development'), ELYSIA_CAPTURE_CHILD: '1' },
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit',
      }
    );
    exitCode = child.exitCode;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  process.exit(exitCode ?? 1);
}

const applied = new Set<string>();

/** `from`, when a pattern, carries the `g` flag so every occurrence is counted. */
function replaceOnce(
  label: string,
  file: string,
  source: string,
  from: string | RegExp,
  to: string
): string {
  const occurrences =
    typeof from === 'string'
      ? source.split(from).length - 1
      : (source.match(from)?.length ?? 0);
  if (occurrences !== 1)
    fail(
      `patch "${label}" matched ${occurrences} times in ${file}; re-check the dependency`
    );
  applied.add(label);
  return source.replace(from, () => to);
}

const x509CommonJs = path.join(
  path.dirname(Bun.resolveSync('@peculiar/x509/package.json', BACK_END)),
  'build/x509.cjs.js'
);

const compileCompat: BunPlugin = {
  name: 'compile-compat',
  setup(build) {
    // The ESM build's `import 'reflect-metadata'` runs after its ESM siblings
    // once bundled, so tsyringe's load-time check throws; CommonJS keeps order.
    build.onResolve({ filter: /^@peculiar\/x509$/ }, () => {
      applied.add('x509 commonjs build');
      return { path: x509CommonJs };
    });

    build.onLoad(
      { filter: /[\\/]node_modules[\\/]argon2[\\/]argon2\.cjs$/ },
      async (args) => ({
        contents: replaceOnce(
          'argon2 prebuild',
          args.path,
          await Bun.file(args.path).text(),
          'gypBuild(__dirname)',
          `require("./prebuilds/${ARGON2_PREBUILDS[target]}")`
        ),
        loader: 'js',
      })
    );

    // Without the binding, `require` is the bundler's and the JSON is inlined.
    build.onLoad(
      {
        filter:
          /[\\/]node_modules[\\/](?:css-tree[\\/]lib[\\/](?:data|data-patch|version)|csso[\\/]lib[\\/]version)\.js$/,
      },
      async (args) => ({
        contents: replaceOnce(
          'createRequire(import.meta.url)',
          args.path,
          await Bun.file(args.path).text(),
          'const require = createRequire(import.meta.url);',
          ''
        ),
        loader: 'js',
      })
    );

    // Synchronous XHR is unreachable from the sanitizer; this only names the
    // reason if that ever changes.
    build.onLoad(
      {
        filter:
          /[\\/]node_modules[\\/]jsdom[\\/]lib[\\/]jsdom[\\/]living[\\/]xhr[\\/]XMLHttpRequest-impl\.js$/,
      },
      async (args) => ({
        contents: replaceOnce(
          'jsdom sync XHR worker',
          args.path,
          await Bun.file(args.path).text(),
          'require.resolve("./xhr-sync-worker.js")',
          JSON.stringify('jsdom synchronous XHR is not in the compiled server')
        ),
        loader: 'js',
      })
    );
  },
};

const PATCHES = [
  'x509 commonjs build',
  'argon2 prebuild',
  'createRequire(import.meta.url)',
  'jsdom sync XHR worker',
];

const sqlMigrations = await readSqlMigrations(
  path.join(BACK_END, 'db/migrations')
);

const shared = {
  // `svg-jobs.ts` starts the worker as `svg-worker.ts` beside its own URL,
  // which in the executable is the server entry's: both must land at the root.
  entrypoints: [
    path.join(BACK_END, 'server.ts'),
    path.join(BACK_END, 'lib/media/image/svg-worker.ts'),
  ],
  naming: { entry: '[name].[ext]' },
  target: 'bun',
  format: 'esm',
  plugins: aot
    ? [compileCompat, compileRoutes(path.join(BACK_END, 'app.ts'))]
    : [compileCompat],
  // Keep the runtime read even in a production build:
  // server.ts rejects an invalid or missing value before loading the app.
  define: {
    'process.env.NODE_ENV': 'process.env.NODE_ENV',
    // Read by `db/schema-version.ts`.
    SQL_MIGRATION_FILES: JSON.stringify(sqlMigrations.map(({ file }) => file)),
  },
} satisfies Partial<Bun.BuildConfig>;

function report(result: Bun.BuildOutput, phase: string): void {
  for (const log of result.logs) console.error(String(log));
  if (!result.success) fail(`${phase} failed`);
}

const inspection = await Bun.build(shared);
report(inspection, 'bundle');
const missing = PATCHES.filter((label) => !applied.has(label));
if (missing.length > 0) fail(`patches never ran: ${missing.join(', ')}`);

// With its separator: in the image the checkout is `/app`, which bare would
// match `/apple`, `/application` and `/apply` in the bundle.
const rootWithSeparator = `${REPOSITORY}${path.sep}`;
const buildPaths = [
  rootWithSeparator,
  JSON.stringify(rootWithSeparator).slice(1, -1),
  rootWithSeparator.replaceAll('\\', '/'),
];
const leaks: string[] = [];
const markers = aot
  ? [
      process.env.PUBLIC_URL,
      process.env.BETTER_AUTH_SECRET,
      process.env.SQLITE_DIR,
    ]
  : [];
for (const output of inspection.outputs) {
  if (output.kind !== 'entry-point') continue;
  const code = await output.text();
  if (markers.some((marker) => marker && code.includes(marker)))
    leaks.push(path.basename(output.path) + ' embeds capture configuration');
  if (buildPaths.some((buildPath) => code.includes(buildPath)))
    leaks.push(`${path.basename(output.path)} names a build-machine path`);
  if (/createRequire\d*\(import\.meta\.url\)/.test(code))
    leaks.push(
      `${path.basename(output.path)} binds createRequire to its own URL`
    );
}
if (leaks.length > 0) fail(leaks.join('\n'));

const started = performance.now();
const executable = await Bun.build({
  ...shared,
  minify: {
    whitespace: true,
    syntax: true,
    identifiers: true,
    // `thrownAt` logs the throwing function's name.
    keepNames: true,
  },
  bytecode: !aot,
  // Embedded in the executable, so logged stack frames name source lines.
  sourcemap: 'linked',
  // Configuration comes from the environment alone, never from a `.env` or
  // `bunfig.toml` that happens to sit in the working directory.
  compile: {
    target,
    outfile,
    aot,
    disallowCodeGenerationFromStrings: aot ? 'strict' : false,
    trim: !aot,
    autoloadBunfig: false,
    autoloadDotenv: false,
  },
});
report(executable, 'compile');
console.log(
  `${outfile} (${target}) in ${Math.round(performance.now() - started)} ms`
);
