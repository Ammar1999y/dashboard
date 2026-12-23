/**
 * The pre-push hook's choice of checks (`scripts/push-scope.mjs`): which pushed
 * paths may leave a check out, and which ref lines it trusts to measure. The
 * hook runs `verify` with what this leaves out, so a wrong answer here skips a
 * check that should have run.
 */
import { describe, expect, test } from 'bun:test';

// Importing it must not run the hook: its entry point is behind `import.meta.main`.
import { excludedTags, parseRefLine } from '../../../../scripts/push-scope.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const ZERO = '0'.repeat(40);

describe('which checks a push leaves out', () => {
  const cases: readonly (readonly [
    string,
    readonly string[] | null,
    string[],
  ])[] = [
    ['root notes alone', ['notes.md', 'sessions.png', 'read.txt'], ['checks']],
    [
      'the docs trees and .claude',
      ['docs/a.md', 'design-prototypes/x.html', '.claude/settings.json'],
      ['checks'],
    ],
    [
      'README is checked, by no app job',
      ['README.md'],
      ['front-end', 'back-end'],
    ],
    [
      'README beside notes',
      ['README.md', 'notes.md'],
      ['front-end', 'back-end'],
    ],
    ['root source is not prose', ['read.tsx'], []],
    ['a root script', ['scripts/push-scope.mjs'], []],
    [
      'back-end alone, with notes',
      ['apps/back-end/a.ts', 'notes.md'],
      ['front-end'],
    ],
    [
      'back-end notes are read by its scan',
      ['apps/back-end/read/x.ini'],
      ['front-end'],
    ],
    ['front-end alone', ['apps/front-end/a.tsx'], ['back-end']],
    [
      'a move across the apps',
      ['apps/back-end/a.ts', 'apps/front-end/a.ts'],
      [],
    ],
    ['shared code', ['packages/shared/src/x.ts'], []],
    ['the lockfile', ['bun.lock'], []],
    ['a workflow', ['.github/workflows/ci.yml'], ['front-end', 'back-end']],
    [
      'a workflow beside back-end code',
      ['.github/workflows/ci.yml', 'apps/back-end/a.ts'],
      ['front-end'],
    ],
    [
      'a workflow beside shared code',
      ['.github/workflows/ci.yml', 'packages/shared/src/x.ts'],
      [],
    ],
    ['the hooks', ['lefthook.yml'], []],
    ['nothing known', null, []],
    ['no path', [], []],
  ];
  for (const [label, paths, tags] of cases)
    test(label, () => {
      expect(excludedTags(paths)).toEqual(tags);
    });
});

describe('which ref lines it measures', () => {
  test('an update of an existing branch', () => {
    expect(
      parseRefLine(`refs/heads/side ${SHA_A} refs/heads/main ${SHA_B}`)
    ).toEqual({ local: SHA_A, remote: SHA_B });
    // git allows an expression on the local side; the object id is what counts.
    expect(parseRefLine(`HEAD~1 ${SHA_A} refs/heads/main ${SHA_B}`)).toEqual({
      local: SHA_A,
      remote: SHA_B,
    });
  });

  const refused: readonly (readonly [string, string])[] = [
    ['a new branch', `refs/heads/new ${SHA_A} refs/heads/new ${ZERO}`],
    ['a deleted branch', `(delete) ${ZERO} refs/heads/old ${SHA_B}`],
    ['a tag', `refs/tags/v1 ${SHA_A} refs/tags/v1 ${SHA_B}`],
    ['revision expressions for ids', 'invalid HEAD refs/heads/main HEAD~1'],
    ['a short id', `refs/heads/a ${SHA_A.slice(0, 7)} refs/heads/a ${SHA_B}`],
    ['three fields', `refs/heads/a ${SHA_A} refs/heads/a`],
    ['five fields', `refs/heads/a ${SHA_A} refs/heads/a ${SHA_B} x`],
    ['the overflow marker', 'overflow'],
  ];
  for (const [label, line] of refused)
    test(`refuses ${label}`, () => {
      expect(parseRefLine(line)).toBeNull();
    });
});
