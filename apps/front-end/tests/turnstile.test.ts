import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import * as z from 'zod';
import { MSG_CAPTCHA_FAILED, MSG_RETRY } from '@/constants/messages';

const FIXTURE = path.join(import.meta.dir, 'fixtures', '_turnstile-child.tsx');
const SAID = `${MSG_CAPTCHA_FAILED}${MSG_RETRY}`;

const outcome = z.object({
  scriptless: z.object({ waited: z.string(), widgets: z.number() }),
  back: z.string(),
  refused: z.array(z.string()),
  heldWhenRefused: z.string(),
  takenDown: z.boolean(),
  afterRetry: z.array(z.string()),
  token: z.string(),
  afterToken: z.array(z.string()),
});

function walk() {
  const child = Bun.spawnSync({
    cmd: [process.execPath, FIXTURE],
    cwd: path.join(import.meta.dir, '..'),
    env: process.env,
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const lines = child.stdout.toString().trim().split('\n');
  return outcome.parse(JSON.parse(lines.at(-1) ?? ''));
}

describe('the human check, when the browser cannot pass it', () => {
  const result = walk();

  test('a script that never arrives ends in the line, not in silence', () => {
    expect(result.scriptless).toEqual({ waited: SAID, widgets: 0 });
  });

  test('two failures reload in silence, and the third is said in place of the widget', () => {
    expect(result.refused).toEqual(['', '', SAID]);
    expect(result.takenDown).toBe(true);
  });

  test('a form is given no token by a failure', () => {
    expect(result.heldWhenRefused).toBe('');
  });

  test('a retry brings the widget back and counts afresh', () => {
    expect(result.back).toBe('');
    expect(result.afterRetry).toEqual(['', '']);
  });

  test('a token clears the count', () => {
    expect(result.token).toBe('a-token');
    expect(result.afterToken).toEqual(['', '', SAID]);
  });
});
