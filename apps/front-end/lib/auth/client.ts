import { createAuthClient } from 'better-auth/react';
import * as z from 'zod';
import { CustomError } from '@app/shared/error-class';
import { MSG_UNEXPECTED_ERROR } from '@/constants/messages';
import {
  failureMessage,
  fetchOnline,
  RETRY_AFTER_HEADER,
} from '@/lib/api/fetch';
import { API_URL } from '@/lib/env';

/**
 * The auth client builds its error object from the body alone, so a stated
 * wait is copied into the body as `clientRetryAfter` for `toAuthError` to read
 * back.
 */
async function withRetryAfter({ response }: { response: Response }) {
  const retryAfter = response.headers.get(RETRY_AFTER_HEADER);
  if (retryAfter === null || response.ok) return;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return;
  // Not `Response.json`: Chrome 105 and Safari 17 are the first to have it.
  const headers = new Headers(response.headers);
  if (!headers.has('content-type'))
    headers.set('content-type', 'application/json');
  return new Response(
    JSON.stringify({ ...body, clientRetryAfter: retryAfter }),
    { status: response.status, statusText: response.statusText, headers }
  );
}

export const authClient = createAuthClient({
  baseURL: API_URL,
  fetchOptions: {
    credentials: 'include',
    customFetchImpl: fetchOnline,
    onResponse: withRetryAfter,
  },
});

/**
 * Makes every `useSession` subscriber read the session again. The auth client
 * does it itself only after its own sign-in and sign-out; `api()` calls this
 * after an entry that `changesSession`.
 */
export const refreshSession = () => authClient.$store.notify('$sessionSignal');

// The client types its atoms `any`; `refetch` is what `useSession` itself
// exposes, and unlike `notify` it says when the answer landed.
const sessionAtomState = z.object({
  refetch: z.custom<() => unknown>((value) => typeof value === 'function'),
});

let recheck: Promise<unknown> | null = null;

/**
 * For a read the server answered as signed out: reads the session again, once
 * for every such answer that arrives while it is on its way, so a tab whose
 * session ended elsewhere goes to sign-in rather than asking per query.
 */
export function recheckSession() {
  if (recheck) return;
  const { refetch } = sessionAtomState.parse(
    authClient.$store.atoms.session?.get()
  );
  // A failed read is the session state's own `error`, which `useSession` shows.
  const settle = () => {
    recheck = null;
  };
  recheck = Promise.resolve(refetch()).then(settle).catch(settle);
}

/** The plain object the auth client answers a refused request with. */
const authErrorSchema = z.object({
  status: z.number(),
  message: z.string().optional(),
  code: z.string().optional(),
  clientRetryAfter: z.string().optional(),
});

/**
 * The app branches on `CustomError`. The auth client answers a refusal with a
 * plain object, and its session state holds that or whatever its fetch threw.
 */
export function toAuthError(error: unknown): CustomError {
  if (error instanceof CustomError) return error;
  const parsed = authErrorSchema.safeParse(error);
  if (!parsed.success) {
    console.error(error);
    return new CustomError(MSG_UNEXPECTED_ERROR);
  }
  const { message, status, code, clientRetryAfter: retryAfter } = parsed.data;
  const refusal = new CustomError(
    message || failureMessage(status),
    status,
    code
  );
  if (retryAfter !== undefined)
    refusal.responseHeaders = { [RETRY_AFTER_HEADER]: retryAfter };
  return refusal;
}
