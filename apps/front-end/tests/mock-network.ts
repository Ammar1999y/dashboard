import type { AnyHandler } from 'msw';

import { FetchInterceptor } from '@mswjs/interceptors/fetch/web';
import { defineNetwork, InterceptorSource } from 'msw/experimental';

type SourceInterceptor = ConstructorParameters<
  typeof InterceptorSource
>[0]['interceptors'][number];

/**
 * `msw/node`'s `setupServer` answers below `fetch`, on `node:net` sockets,
 * which Bun's native `fetch` never opens (mswjs/msw#2811); msw has no Bun
 * entry (mswjs/msw#2812). The web interceptor patches `fetch` itself.
 * An unhandled request fails, as `onUnhandledFrame: 'error'` does.
 */
export const mockNetwork = (handlers: AnyHandler[]) =>
  defineNetwork({
    sources: [
      new InterceptorSource({
        // The web build declares its own copy of `Interceptor`, whose
        // `#private` brand msw's Node-build type does not share.
        interceptors: [new FetchInterceptor() as unknown as SourceInterceptor],
      }),
    ],
    handlers,
    onUnhandledFrame: 'error',
  });
