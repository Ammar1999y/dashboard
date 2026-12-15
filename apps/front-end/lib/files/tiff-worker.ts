import type { TiffReply } from './tiff';

import { readTiff, TiffError } from './tiff';

/** Runs in the worker `decodeTiff` starts, one file per worker. */
async function decode(buffer: unknown): Promise<TiffReply> {
  try {
    if (!(buffer instanceof ArrayBuffer)) throw new TiffError('unreadable');
    return { tiff: await readTiff(buffer) };
  } catch (error) {
    return { failure: error instanceof TiffError ? error.reason : null };
  }
}

addEventListener('message', (event: MessageEvent<unknown>) => {
  void decode(event.data).then((reply) =>
    postMessage(reply, {
      transfer: 'tiff' in reply ? [reply.tiff.rgba.buffer] : [],
    })
  );
});
