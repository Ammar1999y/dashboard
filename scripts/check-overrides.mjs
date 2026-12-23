/* eslint-disable unicorn/no-process-exit -- this IS a gate: a stale override
   must fail the commit, the push and the CI job, not print and continue. */
/**
 * Every root `overrides` entry still has a dependent that needs it.
 *
 * An override forces one version on packages whose own ranges ask for an older
 * one, usually because the older one has a published advisory. Once those
 * packages are updated and ask for the forced version themselves, the entry
 * does nothing but hold later releases back, and `package.json` has no room for
 * a comment saying so. `bun.lock` keeps the range each package declares, so
 * the entry is stale when none of them asks for an older version any more.
 *
 * It reads what is installed: a release that would free an override is noticed
 * by the update that brings it in, not before.
 *
 *     bun scripts/check-overrides.mjs          # this repository
 *     bun scripts/check-overrides.mjs <root>   # another checkout
 */
import { JSONC, semver } from 'bun';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

/**
 * @typedef {Record<string, Record<string, string> | undefined>} Manifest
 * @typedef {{
 *   overrides?: Record<string, string>,
 *   packages: Record<string, unknown[]>,
 *   workspaces: Record<string, Manifest>,
 * }} Lockfile
 */

/**
 * Does `range` ask for something older than `version`? A range that only
 * starts later is held back by the override, not served by it.
 *
 * @param {string} range
 * @param {string} version
 */
function asksForOlder(range, version) {
  if (semver.satisfies(version, range)) return false;
  const lowest = /[\d.]*\d/.exec(range)?.[0];
  if (!lowest) return true;
  const [major, minor = '0', patch = '0'] = lowest.split('.', 3);
  return semver.order(`${major}.${minor}.${patch}`, version) < 0;
}

/**
 * The overrides no installed package needs, each with the version it forces.
 *
 * @param {Lockfile} lock
 */
function staleOverrides(lock) {
  const manifests = [
    ...Object.values(lock.workspaces),
    // `[name@version, registry, manifest, integrity]`, shorter for a workspace.
    ...Object.values(lock.packages).map(
      (entry) => /** @type {Manifest | undefined} */ (entry[2])
    ),
  ];
  return Object.keys(lock.overrides ?? {}).flatMap((name) => {
    const resolved = lock.packages[name]?.[0];
    if (typeof resolved !== 'string') return `${name} (nothing installs it)`;
    const version = resolved.slice(name.length + 1);
    const needed = manifests.some((manifest) =>
      DEPENDENCY_FIELDS.some((field) => {
        const range = manifest?.[field]?.[name];
        return range !== undefined && asksForOlder(range, version);
      })
    );
    return needed ? [] : `${name} (forced to ${version})`;
  });
}

const root = process.argv[2] ?? path.join(import.meta.dirname, '..');
// eslint-disable-next-line security/detect-non-literal-fs-filename -- the lockfile of the checkout named on the command line
const text = readFileSync(path.join(root, 'bun.lock'), 'utf8');
const stale = staleOverrides(/** @type {Lockfile} */ (JSONC.parse(text)));

if (stale.length > 0) {
  console.error(
    [
      '',
      'No installed package asks for an older version of these any more, so their',
      'entries in the root `overrides` can go:',
      '',
      ...stale.map((line) => `    ${line}`),
      '',
      'Remove each from the root package.json, with its patch and notes if it has',
      'them (`patches/`, and the Dependencies section of README.md). Then run:',
      '',
      '    bun install',
      '    cd apps/back-end && bun run audit',
      '',
    ].join('\n')
  );
  process.exit(1);
}
