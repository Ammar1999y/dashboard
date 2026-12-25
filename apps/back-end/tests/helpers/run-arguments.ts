/**
 * `bun test` flags that take a value, as `bun test --help` lists them
 * (`tests/unit/run-arguments.test.ts` fails when the two drift).
 */
export const BUN_TEST_VALUE_FLAGS: readonly string[] = [
  '--bail',
  '--changed',
  '--coverage-dir',
  '--coverage-reporter',
  '--environment',
  '--files-from',
  '--globals',
  '--isolate',
  '--max-concurrency',
  '--parallel',
  '--parallel-delay',
  '--path-ignore-patterns',
  '--reporter',
  '--reporter-junit-suites',
  '--reporter-outfile',
  '--rerun-each',
  '--retry',
  '--seed',
  '--shard',
  '--test-name-pattern',
  '--timeout',
  '--timings',
  '-t',
];

export type ForwardedArguments =
  { flags: string[]; names: string[] } | { refused: string };

/**
 * The tier's files the given names pick, by any part of the file's name, or its
 * whole path. A name that picks none is refused: left to `bun test` it would be
 * a filter that matches nothing beside others that do.
 */
export function narrowedFiles(
  names: readonly string[],
  tier: string,
  testFiles: Iterable<string>
): { files: string[] } | { refused: string } {
  const files = [...testFiles].map((file) => file.replaceAll('\\', '/'));
  const root = `tests/${tier}/`;
  const wanted = names.map((name) => {
    const plain = name.replaceAll('\\', '/');
    return plain.includes(root)
      ? plain.slice(plain.lastIndexOf(root))
      : root + plain;
  });
  const missing = names.filter(
    (_, index) => !files.some((file) => file.includes(wanted[index] ?? ''))
  );
  if (missing.length > 0)
    return { refused: `no file of ${root} matches: ${missing.join(', ')}` };
  return {
    files: files.filter((file) => wanted.some((one) => file.includes(one))),
  };
}

/**
 * Forwarded arguments split into `bun test` flags and file names.
 *
 * A value-taking flag must carry its value as `--flag=value`. Given apart, the
 * value would read as a file name, and a bare optional one such as `--changed`
 * would take the tier path `run.ts` appends after the flags as its value.
 */
export function splitForwardedArguments(
  forwarded: readonly string[]
): ForwardedArguments {
  if (forwarded.some((argument) => argument.startsWith('--files-from=')))
    return {
      refused:
        'run.ts selects files by tier. Pass file names to narrow the selection.',
    };
  const bare = forwarded.filter((argument) =>
    BUN_TEST_VALUE_FLAGS.includes(argument)
  );
  if (bare.length > 0)
    return {
      refused: `pass ${bare.map((flag) => `${flag}=<value>`).join(', ')}: run.ts reads a separate value as a file name`,
    };
  return {
    flags: forwarded.filter((argument) => argument.startsWith('-')),
    names: forwarded.filter((argument) => !argument.startsWith('-')),
  };
}
