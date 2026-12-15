import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import { SEED_VERSION } from '@/mocks/seed';
import * as z from 'zod';

const FIXTURE = path.join(
  import.meta.dir,
  'fixtures',
  '_mock-storage-child.ts'
);
const PREFIX = `mock-api:v${SEED_VERSION}:`;

const loaded = z.object({
  storage: z.record(z.string(), z.string()),
  settings: z.object({
    id: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  ids: z.array(z.string()),
});

/** One page load of the mocks over `storage`. */
function load(storage: Record<string, string>) {
  const child = Bun.spawnSync({
    cmd: [process.execPath, FIXTURE],
    cwd: path.join(import.meta.dir, '..'),
    env: { ...process.env, MOCK_STORAGE: JSON.stringify(storage) },
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const lines = child.stdout.toString().trim().split('\n');
  return loaded.parse(JSON.parse(lines.at(-1) ?? ''));
}

describe('mock storage', () => {
  test('drops what an older seed version saved, and nothing else', () => {
    const { storage } = load({
      'mock-api:v1:users': '[]',
      'mock-api:v2:settings': '{}',
      [`${PREFIX}session`]: 'null',
      'another-app': 'kept',
    });
    expect(
      Object.keys(storage).filter((key) => !key.startsWith(PREFIX))
    ).toEqual(['another-app']);
    expect(storage[`${PREFIX}session`]).toBe('null');
  });

  test('saves the settings seed on first load, so a reload keeps it', () => {
    const first = load({});
    expect(first.storage[`${PREFIX}settings`]).toBeDefined();
    const second = load(first.storage);
    expect(second.settings).toEqual(first.settings);
  });

  test('gives every seeded row an id of its own', () => {
    const { ids } = load({});
    expect(new Set(ids).size).toBe(ids.length);
  });
});
