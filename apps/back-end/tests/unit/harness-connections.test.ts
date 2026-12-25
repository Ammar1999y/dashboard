/** How the harness waits for a connection (`tests/helpers/connections.ts`). */
import { SQL } from 'bun';
import { expect, test } from 'bun:test';

import { onceConnected } from '../helpers/connections';

const refusal = (errno: string) =>
  new SQL.PostgresError('refused', {
    code: 'ERR_POSTGRES_SERVER_ERROR',
    errno,
    detail: '',
    hint: '',
    severity: 'FATAL',
  });

/** Refuses with `errno` for the first `times` asks. */
function asking(times: number, errno = '53300') {
  const asked = { count: 0 };
  return {
    asked,
    ask: () => {
      asked.count += 1;
      return asked.count <= times
        ? Promise.reject(refusal(errno))
        : Promise.resolve('answer');
    },
  };
}

test('a full server is asked again until it has room', async () => {
  const { ask, asked } = asking(2);
  expect(await onceConnected(ask)).toBe('answer');
  expect(asked.count).toBe(3);
});

test('one that stays full fails with a sentence that names the cause', async () => {
  const { ask } = asking(Infinity);
  await expect(onceConnected(ask, 300)).rejects.toThrow(
    'PostgreSQL had no connection free for 0.3 s'
  );
});

test('any other error is thrown at once, as it came', async () => {
  const { ask, asked } = asking(Infinity, '42P01');
  await expect(onceConnected(ask)).rejects.toMatchObject({ errno: '42P01' });
  expect(asked.count).toBe(1);
});
