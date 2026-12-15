import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { passkeyCreationOptionsSchema } from '@/lib/auth/library-endpoints';
import type * as z from 'zod';

import { CustomError } from '@app/shared/error-class';
import { INVALID_RESPONSE_CODE } from '@app/shared/error-codes';
import { twoFactorMsg } from '@app/shared/messages/auth';
import {
  MSG_BROWSER_UNSUPPORTED,
  MSG_PASSKEY_ALREADY_REGISTERED,
  MSG_PASSKEY_CANCELLED,
  MSG_PASSKEY_FAILED,
} from '@/constants/messages';

// `lib/env.js` reads these at load; a real build gets them from the environment.
process.env.NEXT_PUBLIC_API_URL ??= 'https://api.test.invalid';
process.env.NEXT_PUBLIC_URL ??= 'http://localhost:3000';

const {
  authenticateWithPasskey,
  PASSKEY_ERROR,
  registerPasskey,
  registerWithPasskey,
} = await import('@/lib/auth/passkey');

const requestOptions = { challenge: 'Y2hhbGxlbmdl', rpId: 'localhost' };
const creationOptions: z.output<typeof passkeyCreationOptionsSchema> = {
  challenge: 'Y2hhbGxlbmdl',
  rp: { name: 'App', id: 'localhost' },
  user: { id: 'dXNlcg', name: 'a@b.co', displayName: 'A' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  authenticatorSelection: { userVerification: 'required' },
};

const bytes = (...values: number[]) => new Uint8Array(values).buffer;

const assertion = {
  id: 'abc',
  rawId: bytes(1, 2, 3),
  type: 'public-key',
  authenticatorAttachment: 'platform',
  response: {
    authenticatorData: bytes(4),
    clientDataJSON: bytes(5),
    signature: bytes(6),
    userHandle: null,
  },
  getClientExtensionResults: () => ({ appid: true }),
};

const attestation = {
  id: 'abc',
  rawId: bytes(1, 2, 3),
  type: 'public-key',
  authenticatorAttachment: 'platform',
  response: {
    clientDataJSON: bytes(5),
    attestationObject: bytes(6),
    getTransports: () => ['internal'],
    getAuthenticatorData: () => bytes(7),
    getPublicKey: () => bytes(8),
    getPublicKeyAlgorithm: () => -7,
  },
  getClientExtensionResults: () => ({}),
};

const realCredential = Reflect.get(globalThis, 'PublicKeyCredential');
const realCredentials = Object.getOwnPropertyDescriptor(
  globalThis.navigator,
  'credentials'
);
const realConsoleError = console.error;

/** A browser whose credential calls answer with `outcome`. */
const browser = (outcome: () => unknown) => {
  Reflect.set(
    globalThis,
    'PublicKeyCredential',
    function PublicKeyCredential() {}
  );
  Object.defineProperty(globalThis.navigator, 'credentials', {
    configurable: true,
    value: {
      get: async () => outcome(),
      create: async () => outcome(),
    },
  });
};

const failing = (name: string) => () => {
  throw new DOMException('refused', name);
};

const caught = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

const failureOf = async (run: () => Promise<unknown>) => {
  const error = await caught(run);
  expect(error).toBeInstanceOf(CustomError);
  return error as CustomError;
};

let logged: unknown[] = [];
beforeEach(() => {
  logged = [];
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
});
afterEach(() => {
  console.error = realConsoleError;
  Reflect.set(globalThis, 'PublicKeyCredential', realCredential);
  if (realCredentials)
    Object.defineProperty(globalThis.navigator, 'credentials', realCredentials);
  else Reflect.deleteProperty(globalThis.navigator, 'credentials');
});

describe('authenticateWithPasskey', () => {
  test('returns the assertion for the verify endpoint, without the client extension results', async () => {
    browser(() => assertion);

    const response = await authenticateWithPasskey(requestOptions);

    expect(response).toMatchObject({
      id: 'abc',
      type: 'public-key',
      response: { authenticatorData: 'BA', clientDataJSON: 'BQ' },
    });
    expect(response).not.toHaveProperty('clientExtensionResults');
  });

  test('a browser without WebAuthn is the unsupported-browser failure', async () => {
    Reflect.deleteProperty(globalThis, 'PublicKeyCredential');

    const error = await failureOf(() =>
      authenticateWithPasskey(requestOptions)
    );

    expect([error.code, error.message]).toEqual([
      PASSKEY_ERROR.unsupported,
      MSG_BROWSER_UNSUPPORTED,
    ]);
  });

  test('a dismissed prompt, a timeout and a missing credential are one cancel', async () => {
    browser(failing('NotAllowedError'));

    const error = await failureOf(() =>
      authenticateWithPasskey(requestOptions)
    );

    expect([error.code, error.message]).toEqual([
      PASSKEY_ERROR.cancelled,
      MSG_PASSKEY_CANCELLED,
    ]);
    expect(logged).toHaveLength(0);
  });

  test('anything else is a failed ceremony that keeps its cause and is logged', async () => {
    browser(failing('UnknownError'));

    const error = await failureOf(() =>
      authenticateWithPasskey(requestOptions)
    );

    expect([error.code, error.message]).toEqual([
      PASSKEY_ERROR.failed,
      MSG_PASSKEY_FAILED,
    ]);
    expect(error.cause).toBeDefined();
    expect(logged).toHaveLength(1);
  });
});

describe('registerWithPasskey', () => {
  test('returns the attestation for the verify-registration endpoint', async () => {
    browser(() => attestation);

    const response = await registerWithPasskey(creationOptions);

    expect(response).toMatchObject({ id: 'abc', type: 'public-key' });
    expect(response).not.toHaveProperty('clientExtensionResults');
  });

  test('a device that already holds a credential is named as such', async () => {
    browser(failing('InvalidStateError'));

    const error = await failureOf(() => registerWithPasskey(creationOptions));

    expect([error.code, error.message]).toEqual([
      PASSKEY_ERROR.alreadyRegistered,
      MSG_PASSKEY_ALREADY_REGISTERED,
    ]);
  });

  test('a device that cannot verify its user is refused with the server’s own wording', async () => {
    browser(failing('ConstraintError'));

    const error = await failureOf(() => registerWithPasskey(creationOptions));

    expect([error.code, error.message]).toEqual([
      PASSKEY_ERROR.noUserVerification,
      twoFactorMsg.passkeyNotUserVerifying,
    ]);
  });
});

describe('registerPasskey', () => {
  // The server's grants are 24 random bytes, unpadded base64url.
  const GRANT = 'A'.repeat(32);
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const serve = (answers: Record<string, () => Response>) => {
    const sent: { path: string; search: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const path = url.pathname.replace('/api/auth', '');
      sent.push({
        path,
        search: url.search,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      });
      const answer = answers[path];
      if (!answer) throw new Error(`unexpected request ${path}`);
      return answer();
    }) as typeof fetch;
    return sent;
  };

  const answers = {
    '/two-factor/passkey/grant': () =>
      Response.json({ data: { grant: GRANT } }),
    '/passkey/generate-register-options': () => Response.json(creationOptions),
    '/passkey/verify-registration': () => Response.json({ id: 'p-1' }),
  };

  test('mints the grant, runs the ceremony, and spends the grant on the registration', async () => {
    browser(() => attestation);
    const sent = serve(answers);

    const id = await registerPasskey({ name: 'Laptop' });

    expect(id).toBe('p-1');
    expect(sent.map(({ path }) => path)).toEqual([
      '/two-factor/passkey/grant',
      '/passkey/generate-register-options',
      '/passkey/verify-registration',
    ]);
    expect(sent[0]?.body).toEqual({});
    expect(sent[1]?.search).toBe('?name=Laptop');
    expect(sent[2]?.body).toMatchObject({
      name: 'Laptop',
      grant: GRANT,
      response: { id: 'abc' },
    });
    expect(sent[2]?.body).not.toHaveProperty('response.clientExtensionResults');
  });

  test('sends the password with the grant request when given one', async () => {
    browser(() => attestation);
    const sent = serve(answers);

    await registerPasskey({ password: 'Admin@1234' });

    expect(sent[0]?.body).toEqual({ password: 'Admin@1234' });
  });

  test('options missing the relying party are an invalid response, and no ceremony starts', async () => {
    let ceremonies = 0;
    browser(() => {
      ceremonies++;
      return attestation;
    });
    const { rp: _, ...withoutRp } = creationOptions;
    const sent = serve({
      ...answers,
      '/passkey/generate-register-options': () => Response.json(withoutRp),
    });

    const error = await failureOf(() => registerPasskey());

    expect(error.code).toBe(INVALID_RESPONSE_CODE);
    expect(ceremonies).toBe(0);
    expect(sent.map(({ path }) => path)).not.toContain(
      '/passkey/verify-registration'
    );
  });

  test('a cancelled ceremony never registers anything', async () => {
    browser(failing('NotAllowedError'));
    const sent = serve(answers);

    const error = await failureOf(() => registerPasskey());

    expect(error.code).toBe(PASSKEY_ERROR.cancelled);
    expect(sent.map(({ path }) => path)).not.toContain(
      '/passkey/verify-registration'
    );
  });
});
