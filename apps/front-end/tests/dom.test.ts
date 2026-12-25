import { expect, test } from 'bun:test';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

// Each in a process of its own (`fixtures/_page.ts`), through the React
// Compiler as the app is built: a compiled input that never renders again has
// bugs the plain one has not.
test.each(['_forms-child.tsx', '_controls-child.tsx'])(
  '%s',
  async (file) => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        'test',
        '--react-compiler',
        `./tests/fixtures/${file}`,
      ],
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, report] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    expect(code, report).toBe(0);
  },
  60_000
);
