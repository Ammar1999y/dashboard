/**
 * Subprocess body for `operations-health.test.ts`: `OPERATIONS_MONITOR` is read
 * at module load. Prints ONE line of JSON.
 */
import { MAINTENANCE_TOKEN_HEADER } from '@app/shared/validation/health';

import { installEgressGuard } from '../helpers/egress';

installEgressGuard();
const { app } = await import('@/app');
const { closeDatabase } = await import('@/db');
const { recentTraffic } = await import('@/lib/http/traffic');
const { registeredBindings } = await import('@/modules');

async function ask(path: string, method = 'GET', token = true) {
  const response = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        'cf-connecting-ip': '203.0.113.7',
        ...(token && {
          [MAINTENANCE_TOKEN_HEADER]:
            process.env.SQLITE_MAINTENANCE_TOKEN ?? '',
        }),
      },
    })
  );
  const headers = Object.fromEntries(response.headers);
  // One of a kind for each answer.
  delete headers['server-timing'];
  return { status: response.status, headers, body: await response.text() };
}

const PATHS = ['/api/health/operations', '/api/health/unknown'] as const;
const answers = [];
for (const path of PATHS)
  answers.push([
    await ask(path),
    await ask(path, 'GET', false),
    await ask(path, 'POST'),
    await ask(path, 'OPTIONS'),
    await ask(`${path}/`),
  ]);
await ask('/api/unknown');
await Bun.sleep(50);

const result = {
  answers,
  registered: registeredBindings().some(({ entry }) => entry.path === PATHS[0]),
  answered: recentTraffic().answered,
};
await closeDatabase();
console.log(JSON.stringify(result));
