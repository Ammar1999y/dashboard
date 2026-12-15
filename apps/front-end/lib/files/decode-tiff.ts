import type { DecodedTiff, TiffFailure } from './tiff';

import { TiffError } from './tiff';

/**
 * How long a decode may run. A 50-megapixel LZW page takes seconds; past
 * this the stream is hostile or the device too slow, and either way the user
 * is better served converting the file elsewhere.
 */
const TIFF_DECODE_TIMEOUT_MS = 60_000;

const FAILURES: ReadonlySet<unknown> = new Set<TiffFailure>([
  'unreadable',
  'too-many-pixels',
  'timed-out',
]);

const isFailure = (value: unknown): value is TiffFailure => FAILURES.has(value);

function isDecoded(value: unknown): value is DecodedTiff {
  if (typeof value !== 'object' || value === null) return false;
  const width: unknown = Reflect.get(value, 'width');
  const height: unknown = Reflect.get(value, 'height');
  const rgba: unknown = Reflect.get(value, 'rgba');
  return (
    typeof width === 'number' &&
    typeof height === 'number' &&
    typeof Reflect.get(value, 'orientation') === 'number' &&
    rgba instanceof Uint8ClampedArray &&
    rgba.length === width * height * 4
  );
}

/** The worker's `TiffReply`, or the decoder's own failure as a plain `Error`. */
function readReply(reply: unknown): DecodedTiff {
  if (typeof reply === 'object' && reply !== null) {
    const tiff: unknown = Reflect.get(reply, 'tiff');
    if (isDecoded(tiff)) return tiff;
    const failure: unknown = Reflect.get(reply, 'failure');
    if (isFailure(failure)) throw new TiffError(failure);
  }
  throw new Error('the TIFF decoder failed');
}

/**
 * `readTiff` in a worker of its own, so a long decode neither freezes the tab
 * nor outlives an abort or `TIFF_DECODE_TIMEOUT_MS`: either terminates it.
 * `buffer` is transferred. Rejects with a `TiffError` for the file, the
 * signal's reason on abort, and a plain `Error` when the decoder itself fails.
 */
export function decodeTiff(
  buffer: ArrayBuffer,
  signal?: AbortSignal
): Promise<DecodedTiff> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const worker = new Worker(
      // eslint-disable-next-line unicorn/relative-url-style -- the form Next documents for a bundled worker
      new URL('./tiff-worker.ts', import.meta.url)
    );
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.terminate();
      finish();
    };
    const abort = () => settle(() => reject(signal?.reason));
    const timer = setTimeout(
      () => settle(() => reject(new TiffError('timed-out'))),
      TIFF_DECODE_TIMEOUT_MS
    );
    signal?.addEventListener('abort', abort, { once: true });
    worker.addEventListener('message', (event: MessageEvent<unknown>) =>
      settle(() => {
        try {
          resolve(readReply(event.data));
        } catch (error) {
          reject(error);
        }
      })
    );
    const fail = (event: Event) => {
      event.preventDefault();
      settle(() => reject(new Error('the TIFF decoder failed to run')));
    };
    worker.addEventListener('error', fail);
    worker.addEventListener('messageerror', fail);
    worker.postMessage(buffer, [buffer]);
  });
}
