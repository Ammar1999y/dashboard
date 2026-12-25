/**
 * What a password costs to hash on the tiers with a database: every seeded
 * account that signs in would pay the production Argon2id twice, to prove
 * nothing about hashing. The stored hash names its own parameters, so verifying
 * one costs what it was made with, and `lib/` reads nothing here: a server has
 * no way to be told to hash cheaply.
 */
import { afterAll, beforeAll, mock } from 'bun:test';

import * as argon2 from 'argon2';

/** The least `argon2` accepts, or near it; the hash is still an argon2id one. */
const CHEAP = { memoryCost: 1024, timeCost: 2, parallelism: 1 };

const cost = { isReal: false };

/** Before the application loads, from the preload alone. */
export function hashPasswordsCheaply(): void {
  const { hash } = argon2;
  void mock.module('argon2', () => ({
    ...argon2,
    hash: (password: string, options?: argon2.HashOptions) =>
      hash(password, cost.isReal ? options : { ...options, ...CHEAP }),
  }));
}

/** At the top of a file about hashing itself: its cases pay what production does. */
export function payProductionPasswordCost(): void {
  beforeAll(() => {
    cost.isReal = true;
  });
  afterAll(() => {
    cost.isReal = false;
  });
}
