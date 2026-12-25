import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import * as z from 'zod';

const FIXTURE = path.join(import.meta.dir, 'fixtures', '_next-config-child.ts');
const SIGNED = 'https://account.r2.cloudflarestorage.com';

const served = z.object({
  source: z.string().nullable(),
  headers: z.record(z.string(), z.string()),
  rewrites: z.array(z.object({ source: z.string(), destination: z.string() })),
});

/** What `next.config.js` serves in a build made with `env`. */
function configOf(env: Record<string, string>) {
  const child = Bun.spawnSync({
    cmd: [process.execPath, FIXTURE],
    cwd: path.join(import.meta.dir, '..'),
    env: {
      ...process.env,
      NEXT_PUBLIC_API_MOCKING: '',
      DEV_API_URL: '',
      NEXT_PUBLIC_URL: 'https://dash.example.com',
      NEXT_PUBLIC_API_URL: 'https://dash.example.com',
      R2_PUBLIC_URL: 'https://media.example.com',
      R2_SIGNED_ORIGIN: SIGNED,
      ...env,
    },
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return served.parse(
    JSON.parse(child.stdout.toString().trim().split('\n').at(-1) ?? '')
  );
}

describe('the production headers', () => {
  const { source, headers } = configOf({ NODE_ENV: 'production' });
  const csp = headers['content-security-policy'] ?? '';

  test('the PDF preview’s frame may load, and only from the signed storage origin', () => {
    expect(source).toBe('/(.*?)');
    // Any value but `unsafe-none` asks the framed answer for headers the
    // storage never sends.
    expect(headers['cross-origin-embedder-policy'] ?? 'unsafe-none').toBe(
      'unsafe-none'
    );
    const frames = csp
      .split(';')
      .map((directive) => directive.trim().split(' '))
      .find(([name]) => name === 'frame-src');
    expect(frames?.slice(1)).toEqual([
      "'self'",
      'https://challenges.cloudflare.com/',
      SIGNED,
    ]);
  });

  test('the rest of what guards the page stays', () => {
    expect(headers).toMatchObject({
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin',
      'origin-agent-cluster': '?1',
    });
    for (const directive of [
      "default-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
    ])
      expect(csp).toContain(directive);
    expect(csp).not.toContain('unsafe-eval');
  });
});

describe('the way to the API', () => {
  test('in development it goes through the dashboard’s own origin', () => {
    expect(configOf({ NODE_ENV: 'development' }).rewrites).toEqual([
      {
        source: '/api/:path*',
        destination: 'http://localhost:3001/api/:path*',
      },
    ]);
    expect(
      configOf({
        NODE_ENV: 'development',
        DEV_API_URL: 'http://localhost:4000',
      }).rewrites[0]?.destination
    ).toBe('http://localhost:4000/api/:path*');
  });

  test('a production or a mock build has no such rewrite', () => {
    expect(configOf({ NODE_ENV: 'production' }).rewrites).toEqual([]);
    expect(
      configOf({
        NODE_ENV: 'development',
        NEXT_PUBLIC_API_MOCKING: 'enabled',
      }).rewrites
    ).toEqual([]);
  });
});
