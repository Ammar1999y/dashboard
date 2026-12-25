/** Running one of `scripts/` as an operator does, in a process of its own. */
import { roomForChild } from './connections';

export interface ScriptRun {
  exit: number;
  stdout: string;
  stderr: string;
}

export async function runScript(
  script: string,
  args: readonly string[],
  env: Record<string, string | undefined> = process.env
): Promise<ScriptRun> {
  if (env.DATABASE_URL) await roomForChild(env.DATABASE_URL);
  const child = Bun.spawn(
    [process.execPath, '--no-env-file', script, ...args],
    { env, stdout: 'pipe', stderr: 'pipe' }
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exit, stdout, stderr };
}

/** `text` without a password, its hash or a connection string. */
export const masked = (text: string): string =>
  text
    .replaceAll(/\bpostgres(?:ql)?:\/\/[^\s"']+/gi, 'postgres://***')
    .replaceAll(/\$argon2[^\s"',]+/g, '$argon2***')
    .replaceAll(/(password["']?\s*[:=]\s*)\S+/gi, '$1***');

/**
 * What each run said and how it ended, for the message of a failed
 * expectation: runs started together leave nothing else to go by.
 */
export const saidBy = (runs: readonly ScriptRun[]): string =>
  runs
    .map(
      ({ exit, stdout, stderr }, index) =>
        `run ${index + 1} exited ${exit}\n${masked(stdout)}${masked(stderr)}`
    )
    .join('\n');
