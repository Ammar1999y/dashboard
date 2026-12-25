/** What a failed run of a script may show (`tests/helpers/script.ts`). */
import { expect, test } from 'bun:test';

import { saidBy } from '../helpers/script';

test('a run is told by its exit and its words, without a password, a hash or a connection string', () => {
  const said = saidBy([
    {
      exit: 0,
      stdout: '  email:    a@b.c\n  password: S3cret!word\n',
      stderr: '',
    },
    {
      exit: 1,
      stdout: '',
      stderr:
        '{"url":"postgres://me:pw@host/db","password":"p1:g:$argon2id$v=19$m=1,t=2,p=1$ab$cd"} too many clients\n',
    },
  ]);
  expect(said).toContain('run 1 exited 0\n  email:    a@b.c');
  expect(said).toContain('run 2 exited 1');
  expect(said).toContain('too many clients');
  for (const secret of ['S3cret', 'me:pw', 'host/db', 'argon2id', '$ab$cd'])
    expect(said).not.toContain(secret);
});
