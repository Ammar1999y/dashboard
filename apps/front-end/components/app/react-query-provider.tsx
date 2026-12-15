import type { ReactNode } from 'react';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

import {
  QueryCache,
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query';
import { CustomError } from '@app/shared/error-class';
import { INVALID_RESPONSE_CODE } from '@app/shared/error-codes';
import { retryAfterMs } from '@/lib/api/fetch';
import { dropWithdrawn } from '@/lib/api/query-cache';
import { enterSession } from '@/lib/auth/session-scope';

const MAX_RETRIES = 5;
const MAX_RETRY_DELAY_MS = 7000;
const FRESH_MS = 30 * 60 * 1000;

const createQueryClient = () =>
  new QueryClient({
    queryCache: new QueryCache({ onError: dropWithdrawn }),
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: true,
        refetchOnMount: true,
        refetchOnReconnect: true,
        // Only a server-side failure is worth repeating; a 4xx answers the same
        // way again. Development fails fast so an error shows at once. A
        // `Retry-After` longer than the cap fails now rather than retrying early.
        retry: (failureCount, error) =>
          failureCount < MAX_RETRIES &&
          process.env.NODE_ENV !== 'development' &&
          error instanceof CustomError &&
          !!error.status &&
          error.status >= 500 &&
          error.code !== INVALID_RESPONSE_CODE &&
          (retryAfterMs(error) ?? 0) <= MAX_RETRY_DELAY_MS,
        retryDelay: (attemptIndex, error) =>
          retryAfterMs(error) ??
          Math.min(1000 * 2 ** attemptIndex, MAX_RETRY_DELAY_MS),
        staleTime: FRESH_MS,
        // Not below `staleTime`: an unused query collected sooner is fetched
        // again on its next mount although its data was still fresh.
        gcTime: FRESH_MS,
      },
    },
  });

/** Before the first account the cache was read for. */
const NOBODY_YET = Symbol('nobody-yet');
type Owner = string | null | typeof NOBODY_YET;

interface Cache {
  client: QueryClient;
  owner: Owner;
}

interface Ownership {
  owner: Owner;
  /** Gives the cache to `owner`, in a new client when `fresh`. */
  claim: (owner: string | null, fresh: boolean) => void;
}

const OwnershipContext = createContext<Ownership | null>(null);

const ReactQueryProvider = ({ children }: { children: ReactNode }) => {
  const [cache, setCache] = useState<Cache>(() => ({
    client: createQueryClient(),
    owner: NOBODY_YET,
  }));
  const claim = useCallback((owner: string | null, fresh: boolean) => {
    const next = fresh ? createQueryClient() : undefined;
    setCache(({ client }) => ({ client: next ?? client, owner }));
  }, []);
  const ownership = useMemo<Ownership>(
    () => ({ owner: cache.owner, claim }),
    [cache.owner, claim]
  );
  return (
    <OwnershipContext.Provider value={ownership}>
      <QueryClientProvider client={cache.client}>
        {children}
      </QueryClientProvider>
    </OwnershipContext.Provider>
  );
};

export default ReactQueryProvider;

/**
 * What the cache does when `owner` (a sign-in and its grants) is signed in and
 * it holds `current`'s answers: nothing while the session is unknown or
 * unchanged, takes the first owner as its own, and is replaced for any other.
 */
export function cacheOwnerChange(
  current: string | null | undefined,
  owner: string | null | undefined,
  first: boolean
): 'keep' | 'claim' | 'clear' {
  if (owner === undefined || (!first && current === owner)) return 'keep';
  return first ? 'claim' : 'clear';
}

const ownerKey = (identity: string | null, grants: string) =>
  identity === null ? null : `${identity} ${grants}`;

/**
 * Settles the dashboard on the sign-in `identity` (`sessionIdentity`) holding
 * `grants` (`grantsKey`), `null` for nobody signed in, `undefined` while the
 * session is unknown, which changes nothing. True once the cache answers for
 * exactly that.
 *
 * Keys name what was asked, not who asked or under which grants, so another
 * account's volumes, users and files, or what a withdrawn grant used to show,
 * would otherwise be shown. On a change the cache moves to a new client and
 * the old one is emptied: work still holding it, such as a write whose answer
 * is on its way, patches nothing anyone reads. A change of sign-in, the same
 * account signed in again included, also calls off the old one's work
 * (`enterSession`).
 */
export function useSessionScope(
  identity: string | null | undefined,
  grants: string
): boolean {
  const queryClient = useQueryClient();
  const ownership = useContext(OwnershipContext);
  if (!ownership)
    throw new Error('useSessionScope must be used inside ReactQueryProvider');
  const { owner, claim } = ownership;
  useEffect(() => {
    if (identity === undefined) return;
    const next = ownerKey(identity, grants);
    const first = owner === NOBODY_YET;
    const change = cacheOwnerChange(first ? undefined : owner, next, first);
    if (change === 'keep') return;
    enterSession(identity);
    if (change === 'clear') queryClient.clear();
    claim(next, change === 'clear');
  }, [claim, grants, owner, queryClient, identity]);
  return identity !== undefined && owner === ownerKey(identity, grants);
}
