/**
 * Patches the hooks `lefthook install` writes, after it (the root `prepare`).
 * `no_auto_install` in `lefthook.yml` keeps lefthook from regenerating them
 * without the patches.
 *
 * pre-commit: `--no-stage-fixed`. Without it, lefthook hides the unstaged half
 * of every partially staged file for the duration of the hook and saves it with
 * `git diff --output <patch>`, run once per command-line batch. Each batch
 * overwrites the same patch, so when the file list outgrows one batch — about a
 * hundred paths on Windows — only the last batch is restored and the rest of the
 * unstaged work is reset to the index (`saveUnstaged` in lefthook's
 * `internal/git/repo.go`). The flag turns that hiding off; no job here uses
 * `stage_fixed`, so it turns off nothing else. The trade: pre-commit checks read
 * the working tree, not the staged snapshot, as pre-push does. CI reads what is
 * committed: the tests and images on every push that can affect them, the rest
 * on pull requests and every Monday (`checks.yml`).
 *
 * pre-push: git's ref lines in `PUSH_SCOPE_REFS`, and `--force`, for
 * `scripts/push-scope.mjs` (its header says why). The hook's stdin is git's
 * ref list and nothing else, so reading it here takes nothing from lefthook. A
 * failed read refuses the push; a list too long for an environment variable on
 * Windows (32,767 characters) is replaced by a value the script reads as
 * unknown, which runs every check.
 *
 * Changing a patch here takes `bun run prepare` in every existing checkout.
 */
/* eslint-disable unicorn/no-process-exit -- a hook that silently lacks its
   patch is the failure this script exists to prevent, so it must fail the
   install. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PATCHES = [
  {
    hook: 'pre-commit',
    invocation: 'call_lefthook run "pre-commit" "$@"',
    patched: 'call_lefthook run "pre-commit" --no-stage-fixed "$@"',
  },
  {
    hook: 'pre-push',
    invocation: 'call_lefthook run "pre-push" "$@"',
    patched: [
      'PUSH_SCOPE_REFS=$(cat) || exit 1',
      '[ ${#PUSH_SCOPE_REFS} -le 30000 ] || PUSH_SCOPE_REFS=overflow',
      'export PUSH_SCOPE_REFS',
      'call_lefthook run "pre-push" --force "$@"',
    ].join('\n'),
  },
];

let hooksDir;
try {
  hooksDir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
    encoding: 'utf8',
  }).trim();
} catch {
  // Not a git checkout (an extracted archive, a container build): no hooks.
  process.exit(0);
}

for (const { hook: name, invocation, patched } of PATCHES) {
  const hook = path.resolve(hooksDir, name);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- git's own hooks directory
  if (!existsSync(hook)) {
    console.error(`${hook} is missing; run \`lefthook install\` first.`);
    process.exit(1);
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same path
  const source = readFileSync(hook, 'utf8');
  if (source.includes(patched)) continue;
  if (!source.includes(invocation)) {
    console.error(
      `${hook} no longer contains \`${invocation}\`; lefthook changed its hook ` +
        'template, so update scripts/install-git-hooks.mjs to match.'
    );
    process.exit(1);
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same path
  writeFileSync(
    hook,
    source.replace(invocation, () => patched)
  );
}
