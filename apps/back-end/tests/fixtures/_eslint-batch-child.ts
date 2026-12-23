/**
 * Child runner for `lint-security-gate.test.ts`: runs several ESLint command
 * lines in ONE process, so they share the TypeScript program each separate
 * process would rebuild. It calls the function ESLint's own executable calls,
 * with an argument vector, so every run keeps the CLI's option handling,
 * warning budget and exit code.
 *
 * Reads `[{ args, source? }]` on stdin; `source` stands for `--stdin` input.
 * Prints `[{ exitCode, stdout }]`, in order, as ONE line of JSON.
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as z from 'zod';

const ESLINT_ROOT = path.dirname(
  fileURLToPath(import.meta.resolve('eslint/package.json'))
);

const runs = z
  .array(z.object({ args: z.array(z.string()), source: z.string().optional() }))
  .parse(await Bun.stdin.json());

// eslint-disable-next-line no-unsanitized/method -- a fixed file of the installed package
const { default: cli } = await import(
  pathToFileURL(path.join(ESLINT_ROOT, 'lib', 'cli.js')).href
);

// The CLI prints its report through `console.log`.
const print = console.log;
let printed: unknown[] = [];
console.log = (...values: unknown[]) => {
  printed.push(...values);
};

const results: { exitCode: unknown; stdout: string }[] = [];
for (const { args, source } of runs) {
  printed = [];
  // In order: each run opens its sources in the program the next one reads.
  const exitCode: unknown = await cli.execute(
    [process.execPath, path.join(ESLINT_ROOT, 'bin', 'eslint.js'), ...args],
    source
  );
  results.push({ exitCode, stdout: printed.join('\n') });
}

print(JSON.stringify(results));
