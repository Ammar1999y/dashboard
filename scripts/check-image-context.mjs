/* eslint-disable unicorn/no-process-exit -- a gate: a hidden source file must
   fail the push, not print and continue. */
/**
 * No source file is left out of the images by a folder's name.
 *
 * `.dockerignore` drops some folders wherever they are (`**` + `/data`), and a
 * source folder that takes such a name disappears from the build. The back end
 * then fails to build, on the server. The front end may build without the page
 * and say nothing. Nothing earlier shows it: every check reads the checkout,
 * where the folder is present.
 *
 * Only `tests` may hold source and be dropped. A rule meant for one place names
 * that place (`apps/*` + `/reports`), and this reads only the by-name ones.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const dropped = new Set(
  readFileSync('.dockerignore', 'utf8')
    .split(/\r?\n/)
    .map((line) => /^\*\*\/([\w.-]+)$/.exec(line.trim())?.[1])
    .filter((name) => name !== undefined && name !== 'tests')
);

const hidden = execFileSync('git', ['ls-files', '-z', 'apps', 'packages'], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
})
  .split('\0')
  .filter(
    (file) =>
      /\.(?:[cm]?[jt]sx?|css|sql)$/.test(file) &&
      !file.includes('/tests/') &&
      file.split('/').some((part) => dropped.has(part))
  );

if (hidden.length > 0) {
  console.error(
    `.dockerignore leaves these source files out of the images:\n  ${hidden.join('\n  ')}\nRename the folder, or anchor the rule to the place it is meant for.`
  );
  process.exit(1);
}
