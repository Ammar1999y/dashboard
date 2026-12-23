import type { Subprocess } from 'bun';

/** Drain both pipes while the child runs so a full pipe cannot block exit. */
export function processOutput(child: Subprocess<'ignore', 'pipe', 'pipe'>) {
  // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties -- Bun provides the keyed Promise API.
  return Promise.allKeyed({
    stdout: new Response(child.stdout).text(),
    stderr: new Response(child.stderr).text(),
    code: child.exited,
  });
}
