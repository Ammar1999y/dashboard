import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import * as z from 'zod';

import { SIGN_IN_PATH } from '@/components/dash/auth/paths';

const FIXTURE = path.join(
  import.meta.dir,
  'fixtures',
  '_session-reread-child.tsx'
);

const standing = z.object({
  typed: z.string().nullable(),
  mounts: z.number(),
  cached: z.string().nullable(),
  sameSignIn: z.boolean(),
  failed: z.boolean(),
});
const outcome = z.object({
  failedFirst: standing,
  unavailable: standing,
  offline: standing,
  back: standing,
  refused: standing,
  replaced: z.array(z.string()),
});

function walk() {
  const child = Bun.spawnSync({
    cmd: [process.execPath, '--react-compiler', FIXTURE],
    cwd: path.join(import.meta.dir, '..'),
    env: process.env,
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const lines = child.stdout.toString().trim().split('\n');
  return outcome.parse(JSON.parse(lines.at(-1) ?? ''));
}

// The session is read again each time the window gets the focus.
describe('a page whose session is read again', () => {
  const result = walk();
  const untouched = {
    typed: 'نصف نموذج',
    mounts: 1,
    cached: 'cached',
    sameSignIn: true,
    failed: false,
  };

  test('a first read that fails is told, with a retry', () => {
    expect(result.failedFirst).toMatchObject({ failed: true, mounts: 0 });
  });

  test.each(['unavailable', 'offline', 'back'] as const)(
    '%s: the page, what was typed on it and its cache stay',
    (read) => expect(result[read]).toEqual(untouched)
  );

  test('a 401 ends the session and leads to sign-in', () => {
    expect(result.refused).toMatchObject({
      typed: null,
      sameSignIn: false,
      failed: false,
    });
    expect(result.replaced).toEqual([SIGN_IN_PATH]);
  });
});
