/* eslint-disable unicorn/no-process-exit -- the hook's answer is this exit
   code: the checks' own, or 1 when they could not be started. */
/**
 * The pre-push hook: works out which of `verify`'s checks this push needs, then
 * runs `lefthook run verify` without the rest. Lefthook's own pushed-file list
 * cannot decide that: it measures the checked-out branch against `@{push}`,
 * whatever is being pushed, and leaves out deleted paths. So the installed hook
 * (patched by `scripts/install-git-hooks.mjs`) hands git's ref lines
 * (`<local ref> <local sha> <remote ref> <remote sha>`) over in `PUSH_SCOPE_REFS`
 * and runs this with `--force`, which stops lefthook dropping it when that list
 * is empty. Not `use_stdin`: lefthook then waits for its own stdin to end, so a
 * manual run from a terminal never starts.
 *
 * Every pushed ref must update an existing branch with an object this clone
 * has; its paths are the net change between the two. Anything else runs every
 * check: a new ref (git gives it no base, and guessing one could leave code
 * out), a deletion, a tag, a malformed line, a git error, a ref that changes no
 * path, or a hook that received no line. Without the variable (a manual run,
 * `bun run verify:push`, how a push is checked while `git push` cannot outlive
 * the hook) it measures `@{push}` against `HEAD`: what the branch is about to
 * push.
 *
 * Then, by the `tags` in `lefthook.yml`:
 * - every path inert (list below): only `secrets` and `doc-references` run;
 * - no path outside `apps/back-end`: the `front-end` jobs are left out, and the
 *   reverse for `back-end`. A path in neither app (`packages/shared`, the
 *   lockfile, a root config) keeps both, unless only root checks read it
 *   (`ROOT_CHECKS_ONLY`).
 *
 * This picks the checks; they still read the working tree, so a push of a ref
 * other than the checked-out one is checked against the checked-out source.
 * `bun run verify` (in apps/back-end) runs `verify` without this: everything.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

/**
 * Paths no typecheck, lint, format check, scan or test reads:
 *
 * - root `docs/` and `design-prototypes/`: outside every workspace and every
 *   root check. A document elsewhere may cite one of their files, which is why
 *   `doc-references` runs on every push.
 * - `.claude/`: no check reads it.
 * - root Markdown except `README.md` (`format:check:root` reads that one), and
 *   root images and text notes.
 *
 * Not here, on purpose: anything inside a workspace (its format check reads its
 * Markdown, its TypeScript reads `apps/front-end/read.tsx`, its scan reads
 * `read/`), and root scripts or source of any kind.
 */
export const INERT = [
  /^docs\//,
  /^design-prototypes\//,
  /^\.claude\//,
  /^(?!README\.md$)[^/]+\.md$/,
  /^[^/]+\.(?:png|jpe?g|txt)$/,
];

/**
 * Paths read by the root format check, the workflow linters and the document
 * references, and by no tagged job. An integration test reads
 * `back-end.yml`, but that tier runs in CI alone. The path filters of the
 * workflows follow the rule above, except that a workflow starts both apps.
 */
const ROOT_CHECKS_ONLY = [/^\.github\//, /^README\.md$/];

const OBJECT_ID = /^(?:[\da-f]{40}|[\da-f]{64})$/;
const ZERO = /^0+$/;

/**
 * A ref line as git writes it for an update of an existing branch; `null` for anything else.
 *
 * @param {string} line
 */
export function parseRefLine(line) {
  const parts = line.split(' ');
  const [localRef, local, remoteRef, remote] = parts;
  if (
    !localRef ||
    !local ||
    !remoteRef ||
    !remote ||
    parts.length !== 4 ||
    !remoteRef.startsWith('refs/heads/') ||
    !OBJECT_ID.test(local) ||
    !OBJECT_ID.test(remote) ||
    ZERO.test(local) ||
    ZERO.test(remote)
  )
    return null;
  return { local, remote };
}

/**
 * The `lefthook.yml` tags a push changing `paths` can leave out; none when they are unknown.
 *
 * @param {readonly string[] | null} paths
 */
export function excludedTags(paths) {
  if (!paths || paths.length === 0) return [];
  const read = paths.filter((file) => !INERT.some((rule) => rule.test(file)));
  if (read.length === 0) return ['checks'];
  const source = read.filter(
    (file) => !ROOT_CHECKS_ONLY.some((rule) => rule.test(file))
  );
  const tags = [];
  if (source.every((file) => file.startsWith('apps/back-end/')))
    tags.push('front-end');
  if (source.every((file) => file.startsWith('apps/front-end/')))
    tags.push('back-end');
  return tags;
}

/** @param {string[]} args */
function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** @type {(base: string, tip: string) => string[]} */
const pathsBetween = (base, tip) =>
  git('diff', '--name-only', '--no-renames', '-z', base, tip, '--')
    .split('\0')
    .filter(Boolean);

/**
 * Every path the push changes; `null` when it cannot be known.
 *
 * @param {string | undefined} refs
 */
function pushedPaths(refs) {
  try {
    if (refs === undefined)
      return pathsBetween(
        git('rev-parse', '--verify', '--quiet', '@{push}').trim(),
        'HEAD'
      );
    const lines = refs.split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) return null;
    const all = [];
    for (const line of lines) {
      const range = parseRefLine(line);
      if (!range) return null;
      const paths = pathsBetween(range.remote, range.local);
      if (paths.length === 0) return null;
      all.push(...paths);
    }
    return all;
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const tags = excludedTags(pushedPaths(process.env.PUSH_SCOPE_REFS));
  console.log(
    tags.length > 0
      ? `push-scope: leaving out ${tags.join(', ')}`
      : 'push-scope: every check runs'
  );

  const inherited = process.env.LEFTHOOK_EXCLUDE?.trim();
  const result = spawnSync(
    process.execPath,
    [
      createRequire(import.meta.url).resolve('lefthook/bin/index.js'),
      'run',
      'verify',
      '--no-auto-install',
    ],
    {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...process.env,
        LEFTHOOK_EXCLUDE: [inherited, ...tags].filter(Boolean).join(','),
      },
    }
  );
  process.exit(result.status ?? 1);
}
