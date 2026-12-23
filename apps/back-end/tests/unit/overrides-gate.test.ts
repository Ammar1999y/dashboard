/* eslint-disable security/detect-non-literal-fs-filename -- fixture lockfiles under a temp directory this test creates and removes */
/**
 * The stale-override gate (`scripts/check-overrides.mjs`): it stays silent
 * while a package still asks for the older version, and fails once none does.
 *
 * Fixture lockfiles rather than this repository's, so an override that really
 * goes stale fails the gate and not this test as well.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(
  import.meta.dir,
  '../../../../scripts/check-overrides.mjs'
);

const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** Runs the gate over a lockfile forcing `inner` 4.1.2 on packages asking for `ranges`. */
function run(ranges: readonly string[], packages: object = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'overrides-gate-'));
  fixtures.push(dir);
  const lock = JSON.stringify({
    workspaces: { '': { name: 'fixture' } },
    overrides: { inner: '4.1.2' },
    packages: {
      inner: ['inner@4.1.2', '', {}, 'sha512-x'],
      '@app/a': ['@app/a@workspace:apps/a'],
      ...Object.fromEntries(
        ranges.map((range, index) => [
          `outer${index}`,
          [`outer${index}@1.0.0`, '', { dependencies: { inner: range } }, 'x'],
        ])
      ),
      ...packages,
    },
  });
  // Bun writes trailing commas.
  writeFileSync(path.join(dir, 'bun.lock'), lock.replace(/\}$/, ',}'));
  const child = Bun.spawnSync([process.execPath, SCRIPT, dir], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { exitCode: child.exitCode, stderr: child.stderr.toString() };
}

test('one package still asking for the older version keeps the override', () => {
  expect(run(['^4.0.0', '^3.1.0'])).toEqual({ exitCode: 0, stderr: '' });
});

test.each([
  ['every range accepts the forced version', ['^4.0.0', '^3.1.0 || ^4.1.0']],
  ['a range asks for a later version, which the override holds back', ['^5']],
  ['nothing depends on it', []],
])('%s: the override fails the gate by name', (_label, ranges) => {
  const { exitCode, stderr } = run(ranges);
  expect(exitCode).toBe(1);
  expect(stderr).toInclude('inner (forced to 4.1.2)');
});

test('an override of a package that is no longer installed fails the gate', () => {
  const { exitCode, stderr } = run([], { inner: undefined });
  expect(exitCode).toBe(1);
  expect(stderr).toInclude('inner (nothing installs it)');
});
