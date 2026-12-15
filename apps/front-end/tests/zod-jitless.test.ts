import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import * as z from 'zod';

const FIXTURE = path.join(import.meta.dir, 'fixtures', '_zod-jitless-child.ts');

function constructedBy(mode: 'app' | 'bare') {
  const child = Bun.spawnSync({
    cmd: [process.execPath, FIXTURE, mode],
    cwd: path.join(import.meta.dir, '..'),
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const lines = child.stdout.toString().trim().split('\n');
  return z
    .object({ constructed: z.number() })
    .parse(JSON.parse(lines.at(-1) ?? '')).constructed;
}

describe('zod in the browser bundle', () => {
  test('never compiles, so a CSP without eval has nothing to report', () => {
    expect(constructedBy('app')).toBe(0);
  });

  test('would, without the app’s first import', () => {
    expect(constructedBy('bare')).toBeGreaterThan(0);
  });
});
