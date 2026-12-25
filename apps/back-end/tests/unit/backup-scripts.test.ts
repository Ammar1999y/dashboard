/* eslint-disable security/detect-non-literal-fs-filename -- files of a temp directory this test creates and removes */
/**
 * `scripts/backup/*.sh`, whole, with stand-ins for docker, age and rclone
 * (`tests/fixtures/_backup-tools`): what they refuse, what a failure leaves, what
 * is kept and for how long. That the real tools accept these commands is for the
 * rehearsal on the server (reports/coolify-deployment.md §10).
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { compareCodeUnits } from '@/utils/text';

// A Windows shell starts a process a line, slowly.
setDefaultTimeout(60_000);

const ROOT = path.join(import.meta.dir, '..', '..');
const SCRIPTS = path.join(ROOT, 'scripts', 'backup');
const TOOLS = path.join(ROOT, 'tests', 'fixtures', '_backup-tools');
const posix = (file: string) => file.replaceAll('\\', '/');

/** Git's own on Windows, where a bare `bash` may be the one of WSL. */
function findBash(): string {
  const git = process.platform === 'win32' ? Bun.which('git') : null;
  const beside = git && path.join(git, '..', '..', 'bin', 'bash.exe');
  const bash = beside && existsSync(beside) ? beside : Bun.which('bash');
  if (!bash) throw new Error('bash is needed to run the backup scripts');
  return bash;
}
const BASH = findBash();

const DAY_MS = 86_400_000;
const stampOf = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * DAY_MS)
    .toISOString()
    .replaceAll(/[-:]|\.\d+/g, '');
const dumpOf = (daysAgo: number) => `db-${stampOf(daysAgo)}.dump.age`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** A server with its two buckets, an empty store for the backups, and the settings. */
function server(settings: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'backup-'));
  dirs.push(dir);
  const store = path.join(dir, 'store');
  const put = (file: string, text = file) => {
    mkdirSync(path.dirname(path.join(store, file)), { recursive: true });
    writeFileSync(path.join(store, file), text);
  };
  put('r2/dash-private/a.pdf');
  put('r2/dash-public/logo.png');
  // Copied, so that they are executable whatever the checkout's modes say.
  const tools = path.join(dir, 'tools');
  mkdirSync(tools);
  for (const tool of readdirSync(TOOLS)) {
    copyFileSync(path.join(TOOLS, tool), path.join(tools, tool));
    chmodSync(path.join(tools, tool), 0o755);
  }
  const config = path.join(dir, 'clinic.env');
  const values = {
    PG_CONTAINER: 'pg',
    PG_USER: 'postgres',
    PG_DATABASE: 'clinic',
    AGE_RECIPIENT: 'age1public',
    DATABASE_TARGET: 'far:db',
    FILES_TARGET: 'far:files',
    FILES_SOURCES: '"private=r2:dash-private public=r2:dash-public"',
    WORK_DIR: posix(path.join(dir, 'work')),
    ...settings,
  };
  writeFileSync(
    config,
    Object.entries(values)
      .map(([name, value]) => `${name}=${value}\n`)
      .join('')
  );
  const log = path.join(dir, 'log');
  writeFileSync(log, '');
  const run = (
    script: 'backup' | 'restore',
    args: readonly string[],
    {
      env = {},
      input = '',
    }: { env?: Record<string, string>; input?: string } = {}
  ) => {
    writeFileSync(log, '');
    const child = Bun.spawnSync(
      [BASH, posix(path.join(SCRIPTS, `${script}.sh`)), ...args],
      {
        env: {
          ...process.env,
          PATH: `${tools}${path.delimiter}${process.env.PATH ?? ''}`,
          FAKE_STORE: posix(store),
          FAKE_LOG: posix(log),
          ...env,
        },
        stdin: Buffer.from(input),
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    return {
      code: child.exitCode,
      said: child.stdout.toString() + child.stderr.toString(),
      log: readFileSync(log, 'utf8'),
    };
  };
  const list = (folder: string) => {
    const at = path.join(store, folder);
    return existsSync(at) ? readdirSync(at).toSorted(compareCodeUnits) : [];
  };
  return {
    config: posix(config),
    put,
    list,
    read: (file: string) => readFileSync(path.join(store, file), 'utf8'),
    remove: (file: string) => rmSync(path.join(store, file)),
    leftovers: () => {
      const work = path.join(dir, 'work');
      return existsSync(work) ? readdirSync(work) : [];
    },
    run,
  };
}

const recorded = (log: string) => /-v status=(\w+)/.exec(log)?.[1];

describe('backup.sh refuses', () => {
  test.each([
    ['no command', []],
    ['an unknown command', ['prune', 'x']],
    ['no settings', ['run']],
    ['settings that do not exist', ['run', '/nowhere.env']],
  ])('%s, and touches nothing', (_label, args) => {
    const outcome = server().run('backup', args);
    expect(outcome.code).toBe(1);
    expect(outcome.log).toBe('');
  });

  test.each([
    ['a missing setting', { PG_CONTAINER: '' }, 'PG_CONTAINER is not set'],
    ['a period of nothing', { KEEP_DAYS: '0' }, 'KEEP_DAYS must be'],
    ['a period with a unit', { KEEP_DAYS: '30d' }, 'KEEP_DAYS must be'],
    [
      'a private key in the place of the public one',
      { AGE_RECIPIENT: 'AGE-SECRET-KEY-1' },
      'must be the PUBLIC key',
    ],
  ])('%s', (_label, settings, reason) => {
    const { run, config } = server(settings);
    const outcome = run('backup', ['run', config]);
    expect(outcome.code).toBe(1);
    expect(outcome.said).toContain(reason);
    expect(outcome.log).toBe('');
  });
});

describe('a run', () => {
  test('sends an encrypted dump and both buckets, and says so to the application', () => {
    const { run, config, list, read, leftovers } = server();
    const outcome = run('backup', ['run', config]);
    expect(outcome.said).toContain('backup: done');
    expect(outcome.code).toBe(0);

    const [dump, ...others] = list('far/db');
    expect(others).toEqual([]);
    expect(dump).toMatch(/^db-\d{8}T\d{6}Z\.dump\.age$/);
    expect(read(`far/db/${dump}`)).toBe('sealed for age1public:PGDMP of today');
    expect(list('far/files/private/current')).toEqual(['a.pdf']);
    expect(list('far/files/public/current')).toEqual(['logo.png']);
    expect(recorded(outcome.log)).toBe('ok');
    expect(leftovers()).toEqual([]);
  });

  test('keeps what is inside the period, dumps and deleted files alike', () => {
    const { run, config, put, list, remove } = server();
    for (const days of [1, 29, 31, 90]) {
      put(`far/db/${dumpOf(days)}`);
      put(`far/files/private/removed/${stampOf(days)}/old-${days}.pdf`);
    }
    put('far/db/notes.txt');
    put('far/files/private/current/a.pdf', 'r2/dash-private/a.pdf');
    put('far/files/private/current/deleted-today.pdf');

    expect(run('backup', ['run', config]).code).toBe(0);
    expect(list('far/db')).toHaveLength(4);
    expect(list('far/db')).toContain('notes.txt');
    const removed = list('far/files/private/removed');
    expect(removed).toHaveLength(3);
    const today = removed.at(-1) ?? '';
    expect(list(`far/files/private/removed/${today}`)).toEqual([
      'deleted-today.pdf',
    ]);
    expect(list('far/files/private/current')).toEqual(['a.pdf']);
    remove('r2/dash-private/a.pdf');
  });

  test('follows another period', () => {
    const { run, config, put, list } = server({ KEEP_DAYS: '60' });
    for (const days of [31, 90]) put(`far/db/${dumpOf(days)}`);
    expect(run('backup', ['run', config]).code).toBe(0);
    expect(list('far/db')).toHaveLength(2);
  });

  test.each([
    ['the dump stops half way', { FAKE_DUMP_FAILS: '1' }, 0],
    ['the store refuses the dump', { FAKE_RCLONE_FAILS: 'copyto' }, 0],
    ['the dump arrives cut', { FAKE_CUT: '1' }, 1],
    ['the files cannot be copied', { FAKE_RCLONE_FAILS: 'sync' }, 1],
  ])(
    'when %s, fails, says so, and deletes no older backup',
    (_label, env, arrived) => {
      const { run, config, put, list, leftovers } = server();
      put(`far/db/${dumpOf(90)}`);
      const outcome = run('backup', ['run', config], { env });
      expect(outcome.code).not.toBe(0);
      expect(outcome.said).toContain('backup: FAILED');
      expect(recorded(outcome.log)).toBe('failed');
      expect(list('far/db')).toHaveLength(1 + arrived);
      expect(leftovers()).toEqual([]);
    }
  );

  test('stops before it sets aside a whole bucket', () => {
    const { run, config, put, list, remove } = server({
      MAX_REMOVED_FILES: '2',
    });
    const kept = ['a.pdf', 'b.pdf', 'c.pdf'];
    for (const file of kept) put(`far/files/private/current/${file}`);
    remove('r2/dash-private/a.pdf');

    const outcome = run('backup', ['run', config]);
    expect(outcome.code).not.toBe(0);
    expect(recorded(outcome.log)).toBe('failed');
    expect(list('far/files/private/current')).toEqual(kept);
  });

  test('is a failure when the application cannot be told', () => {
    const { run, config } = server();
    const outcome = run('backup', ['run', config], {
      env: { FAKE_PSQL_FAILS: '1' },
    });
    expect(outcome.code).not.toBe(0);
    expect(outcome.said).toContain('could not be recorded');
  });
});

describe('the age check', () => {
  test.each([
    ['none at all', [], {}, 1, 'there is no backup'],
    ['one of two days ago', [2], {}, 1, 'is older than 26 hours'],
    ['one of today beside an old one', [40, 0.5], {}, 0, 'the newest is'],
    ['one of two days ago, allowed', [2], { MAX_AGE_HOURS: '72' }, 0, 'newest'],
  ])('%s', (_label, ages, settings, code, said) => {
    const { run, config, put } = server(settings);
    for (const days of ages) put(`far/db/${dumpOf(days)}`);
    const outcome = run('backup', ['check', config]);
    expect(outcome.said).toContain(said);
    expect(outcome.code).toBe(code);
  });

  test('a store that cannot be asked is a failure, not an empty one', () => {
    const { run, config } = server();
    const outcome = run('backup', ['check', config], {
      env: { FAKE_RCLONE_FAILS: 'lsf' },
    });
    expect(outcome.code).toBe(1);
    expect(outcome.said).toContain('refused');
  });
});

describe('restore.sh', () => {
  const KEY = '# created\nAGE-SECRET-KEY-RIGHT\n';
  const sealed = 'sealed for age1public:PGDMP of then';

  test('brings the newest dump into a new database, with a key it never writes', () => {
    const { run, config, put, read, leftovers } = server();
    put(`far/db/${dumpOf(3)}`, 'sealed for age1public:older');
    put(`far/db/${dumpOf(1)}`, sealed);
    const outcome = run('restore', ['database', config, 'latest', 'check_1'], {
      input: KEY,
    });
    expect(outcome.said).toContain('restored in');
    expect(outcome.code).toBe(0);
    expect(read('restored')).toBe('PGDMP of then');
    expect(outcome.log).toContain('CREATE DATABASE check_1');
    expect(outcome.log + outcome.said).not.toContain('AGE-SECRET-KEY');
    expect(leftovers()).toEqual([]);
  });

  test.each([
    ['the database in use', 'clinic', KEY, {}, 'is the database in use'],
    ['a name that is not one', 'x; drop', KEY, {}, 'name the new database'],
    ['a database that exists', 'busy', KEY, { FAKE_EXISTS: '1' }, 'exists'],
    ['a run without the key', 'check_1', '', {}, 'give the private key'],
  ])('refuses %s, and creates nothing', (_label, name, input, env, reason) => {
    const { run, config, put, list } = server();
    put(`far/db/${dumpOf(1)}`, sealed);
    const outcome = run('restore', ['database', config, 'latest', name], {
      input,
      env,
    });
    expect(outcome.code).toBe(1);
    expect(outcome.said).toContain(reason);
    expect(outcome.log).not.toContain('CREATE DATABASE');
    expect(list('')).not.toContain('restored');
  });

  test('a key of another backup fails, and says what to drop', () => {
    const { run, config, put } = server();
    put(`far/db/${dumpOf(1)}`, sealed);
    const outcome = run('restore', ['database', config, 'latest', 'check_1'], {
      input: 'AGE-SECRET-KEY-OTHER',
    });
    expect(outcome.code).toBe(1);
    expect(outcome.said).toContain('drop check_1');
  });

  test('files: puts back what the dump may name, and nothing deleted before it', () => {
    const { run, config, put, list } = server();
    put('far/files/private/current/kept.pdf');
    put(`far/files/private/removed/${stampOf(1)}/deleted-after.pdf`);
    put(`far/files/private/removed/${stampOf(9)}/deleted-before.pdf`);
    put('far/files/public/current/logo.png');
    const dump = dumpOf(5);

    const dry = run('restore', ['files', config, dump, '--dry-run']);
    expect(dry.code).toBe(0);
    expect(list('r2/dash-private')).toEqual(['a.pdf']);

    expect(run('restore', ['files', config, dump]).code).toBe(0);
    expect(list('r2/dash-private')).toEqual([
      'a.pdf',
      'deleted-after.pdf',
      'kept.pdf',
    ]);
  });
});

test('the example settings name every setting the scripts read', () => {
  const example = readFileSync(
    path.join(SCRIPTS, 'backup.env.example'),
    'utf8'
  );
  const named = new Set(
    example.matchAll(/^([A-Z_]+)=/gm).map(([, name = '']) => name)
  );
  const script = readFileSync(path.join(SCRIPTS, 'backup.sh'), 'utf8');
  const asked = /for name in ([^;]+);/.exec(script)?.[1] ?? '';
  const required = asked.match(/[A-Z_]+/g) ?? [];
  expect(required.length).toBeGreaterThan(5);
  expect(required.filter((name) => !named.has(name))).toEqual([]);
  expect(example).toContain('KEEP_DAYS=30');
});
