/**
 * The environment for a child `bun test` whose output a test reads as text.
 *
 * Bun 1.4.5's `--parallel` coordinator sets `FORCE_COLOR=1` in its workers when
 * its own stderr is a colour terminal, and a child spawned from a worker
 * inherits it even with its stdout piped. The child then prints ANSI codes
 * inside `--flag=<val>` and `✗` instead of `(fail)`, so a test matching that
 * text passes when the tier's output is redirected and fails when a developer
 * runs it in a terminal, which is how `git push` runs the pre-push hook.
 */
export const PLAIN_OUTPUT_ENV: Readonly<Record<string, string | undefined>> = {
  ...process.env,
  FORCE_COLOR: '0',
  NO_COLOR: '1',
};
