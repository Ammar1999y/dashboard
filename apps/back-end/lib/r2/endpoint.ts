/**
 * `R2_ENDPOINT`, parsed once: `lib/env.server.ts` refuses a boot on `invalid`
 * and on any value in production, and `lib/r2/client.ts` sends to `origin`.
 *
 * A stand-in store for a process the test preload cannot reach, such as the
 * compiled server in `tests/process/compiled-server.test.ts`. Production always
 * talks to the account's own endpoint.
 */
type Endpoint =
  | { state: 'unset' }
  | { state: 'invalid' }
  | { state: 'valid'; origin: string };

function parseEndpoint(raw: string | undefined): Endpoint {
  const value = raw?.trim();
  if (!value) return { state: 'unset' };
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash
  )
    return { state: 'invalid' };
  return { state: 'valid', origin: url.origin };
}

export const R2_ENDPOINT = parseEndpoint(process.env.R2_ENDPOINT);
