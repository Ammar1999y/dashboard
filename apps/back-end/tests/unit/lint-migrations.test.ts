/**
 * `scripts/lint-migrations.ts` over a copy of the migrations. Only what it
 * refuses before Squawk starts, so the tool need not be installed.
 */
import { afterEach, expect, test } from 'bun:test';
import { appendFile, cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { processOutput } from '@/scripts/process-output';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function copyOfMigrations(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lint-migrations-'));
  dirs.push(root);
  await cp('db/drizzle', path.join(root, 'db/drizzle'), { recursive: true });
  await cp('db/migrations', path.join(root, 'db/migrations'), {
    recursive: true,
  });
  return root;
}

const lint = (root: string) =>
  processOutput(
    Bun.spawn(
      [process.execPath, '--no-env-file', 'scripts/lint-migrations.ts', root],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }
    )
  );

test('a migration saved with CRLF is refused by name', async () => {
  const root = await copyOfMigrations();
  await Bun.write(
    path.join(root, 'db/migrations/999_probe.sql'),
    'select 1;\r\nselect 2;\r\n'
  );
  const { stderr, code } = await lint(root);
  expect(code).toBe(1);
  expect(stderr.trim()).toBe(
    'db/migrations/999_probe.sql holds a carriage return. Save it with LF line endings before any database applies it.'
  );
});

test('an edited applied migration is still named as edited', async () => {
  const root = await copyOfMigrations();
  const file = 'db/migrations/001_add_trgm_indexes.sql';
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed name under this test's mkdtemp directory
  await appendFile(path.join(root, file), '\nselect 1;\n');
  const { stderr, code } = await lint(root);
  expect(code).toBe(1);
  expect(stderr).toContain(`${file} changed after it was applied`);
  expect(stderr).not.toContain('carriage return');
});
