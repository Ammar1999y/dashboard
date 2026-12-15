import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';

import { sanitizeFilename } from '@app/shared/filename';
import {
  MSG_IMAGE_TARGET_UNREACHABLE,
  MSG_IMAGE_TOO_MANY_PIXELS,
} from '@app/shared/messages/media';
import { MAX_IMAGE_SIZE, MIB } from '@app/shared/validation/constants';
import {
  MSG_FOR_FILE,
  MSG_IMAGE_UNSUPPORTED,
  MSG_TIFF_UNREADABLE,
} from '@/constants/messages';

import {
  jpegHeader,
  pngHeader,
  STATIC_PNG,
} from '@/components/dev/file-upload-lab/fixtures';

import { tiffBytes } from './tiff-fixtures';

/**
 * What the compressor answers for an asked type. The default throws, as the
 * real library does without a canvas: Bun keeps a module mock for every later
 * test file, and those expect that failure.
 */
type Encoder = (fileType: string) => Blob;
const noCanvas: Encoder = () => {
  throw new Error('no canvas');
};
let encode = noCanvas;
const asked: string[] = [];
const libURLs: string[] = [];
const compressed: { name: string; type: string }[] = [];

void mock.module('browser-image-compression', () => ({
  default: (
    file: File,
    { fileType, libURL }: { fileType: string; libURL: string }
  ) => {
    asked.push(fileType);
    libURLs.push(libURL);
    compressed.push({ name: file.name, type: file.type });
    return Promise.resolve(encode(fileType));
  },
}));

/**
 * What the browser's canvas draws a big image or a decoded TIFF down to. The
 * default throws, as there is no canvas here: what these tests cover is what
 * reaches it, in which order and under which name.
 */
const noDrawing = (): Blob => {
  throw new Error('no canvas');
};
let draw = noDrawing;
/** Each drawing: the picked file's name, or a decoded TIFF's size. */
const drawn: string[] = [];
let drawing = 0;
let mostDrawing = 0;

const shrink = await import('@/lib/files/shrink');
async function drawOne() {
  drawing += 1;
  mostDrawing = Math.max(mostDrawing, drawing);
  try {
    await Bun.sleep(5);
    return draw();
  } finally {
    drawing -= 1;
  }
}
void mock.module('@/lib/files/shrink', () => ({
  ...shrink,
  shrinkRaster: (file: File) => {
    drawn.push(file.name);
    return drawOne();
  },
  pixelsToPng: ({ width, height }: { width: number; height: number }) => {
    drawn.push(`${width}x${height}`);
    return drawOne();
  },
}));

// The library's script URL is made absolute against the page, which Bun has none of.
// Put back afterwards: test files share one process, and a later file installs
// its own `location`.
const realLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
Object.defineProperty(globalThis, 'location', {
  value: new URL('http://localhost:3000/'),
  configurable: true,
  writable: true,
});
afterAll(() => {
  if (realLocation) Object.defineProperty(globalThis, 'location', realLocation);
  else Reflect.deleteProperty(globalThis, 'location');
});

const { FileError, prepareFile } = await import('@/lib/files/prepare');

const still = () => new File([STATIC_PNG], 'photo.png', { type: 'image/png' });

/** Safari's canvas: any type asked for, a PNG back (WebKit bug 226950). */
const safari: Encoder = () =>
  new Blob([new Uint8Array(64)], { type: 'image/png' });

const png = () => new Blob([STATIC_PNG], { type: 'image/png' });
const webp: Encoder = (type) => new Blob([new Uint8Array(64)], { type });

afterEach(() => {
  encode = noCanvas;
  draw = noDrawing;
  asked.length = 0;
  libURLs.length = 0;
  compressed.length = 0;
  drawn.length = 0;
  mostDrawing = 0;
});

// A path fails the library's `blob:` worker, which then compresses on the
// main thread without a word.
test('hands the library an absolute script URL', async () => {
  encode = safari;
  await prepareFile(still());
  expect(libURLs).toEqual([
    'http://localhost:3000/js/browser-image-compression.js',
    'http://localhost:3000/js/browser-image-compression.js',
  ]);
});

describe('a browser that cannot encode WebP', () => {
  test('gets a PNG, named as one', async () => {
    encode = safari;
    const output = await prepareFile(still());
    expect(asked).toEqual(['image/webp', 'image/png']);
    expect(output.type).toBe('image/png');
    expect(output.name).toBe('photo.png');
  });

  test('is still held to the server ceiling', async () => {
    encode = () =>
      new Blob([new Uint8Array(MAX_IMAGE_SIZE * MIB + 1)], {
        type: 'image/png',
      });
    const error = await prepareFile(still()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileError);
    expect(error instanceof FileError && error.message).toBe(
      MSG_FOR_FILE(sanitizeFilename('photo.png'), MSG_IMAGE_TARGET_UNREACHABLE)
    );
  });

  test('that cannot encode at all says to convert the file', async () => {
    const error = await prepareFile(still()).catch((e: unknown) => e);
    expect(asked).toEqual(['image/webp', 'image/png']);
    expect(error instanceof FileError && error.reason).toBe('undecodable');
    expect(error instanceof FileError && error.message).toBe(
      MSG_IMAGE_UNSUPPORTED(sanitizeFilename('photo.png'))
    );
  });
});

const RGB_TIFF = tiffBytes([
  {
    width: 2,
    height: 1,
    samplesPerPixel: 3,
    photometric: 2,
    samples: [255, 0, 0, 0, 0, 255],
  },
]);

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.catch((e: unknown) => e);
  if (error instanceof FileError) return error;
  throw error;
};

describe('a TIFF', () => {
  test.each([
    ['declared as one', 'image/tiff'],
    ['with no declared type', ''],
  ])(
    '%s is decoded here and compressed as a PNG, under its own name',
    async (_, type) => {
      encode = webp;
      draw = png;
      const name = 'خريطة 3 – الأمطار.v2.tif';
      const output = await prepareFile(new File([RGB_TIFF], name, { type }));
      expect(drawn).toEqual(['2x1']);
      expect(compressed).toEqual([
        { name: 'خريطة 3 – الأمطار.v2.png', type: 'image/png' },
      ]);
      expect(output.name).toBe('خريطة 3 – الأمطار.v2.webp');
      expect(output.type).toBe('image/webp');
    }
  );

  test('is recognized by its bytes, not its name', async () => {
    encode = webp;
    draw = png;
    const output = await prepareFile(
      new File([RGB_TIFF], 'scan.png', { type: 'image/png' })
    );
    expect(drawn).toHaveLength(1);
    expect(output.name).toBe('scan.webp');
  });

  test('that cannot be read is refused with its own sentence, and nothing is drawn or sent', async () => {
    const header = Uint8Array.from([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
    const error = await refusal(prepareFile(new File([header], 'broken.tif')));
    expect(error.reason).toBe('undecodable');
    expect(error.message).toBe(MSG_TIFF_UNREADABLE('broken'));
    expect(drawn).toEqual([]);
    expect(asked).toEqual([]);
  });

  test('that the browser cannot draw is refused the same way', async () => {
    const error = await refusal(prepareFile(new File([RGB_TIFF], 'scan.tif')));
    expect(error.message).toBe(MSG_TIFF_UNREADABLE('scan'));
    expect(asked).toEqual([]);
  });

  test('past the pixel limit is refused from its header, before it is decoded', async () => {
    const huge = tiffBytes([
      { width: 8000, height: 8000, photometric: 1, samples: [0] },
    ]);
    const error = await refusal(prepareFile(new File([huge], 'huge.tif')));
    expect(error.reason).toBe('too-large');
    expect(error.message).toBe(
      MSG_FOR_FILE('huge', MSG_IMAGE_TOO_MANY_PIXELS(50))
    );
    expect(drawn).toEqual([]);
  });

  test('is not refused for its size in bytes under the raster limit', async () => {
    encode = webp;
    draw = png;
    const scan = new File([RGB_TIFF], 'scan.tif', { type: 'image/tiff' });
    Object.defineProperty(scan, 'size', { value: 45 * MIB });
    await expect(prepareFile(scan)).resolves.toBeInstanceOf(File);
  });
});

describe('an image past the server pixel limit', () => {
  const big = (bytes: BlobPart, name: string, type: string) =>
    new File([bytes], name, { type });

  test.each([
    ['a PNG', pngHeader(6000, 5000), 'خريطة 2.png', 'image/png'],
    ['a JPEG', jpegHeader(10_000, 9000), 'خريطة 2.jpg', 'image/jpeg'],
  ])(
    '%s is drawn down first, then compressed, under its own name',
    async (_, bytes, name, type) => {
      encode = webp;
      draw = png;
      const output = await prepareFile(big(bytes, name, type));
      expect(drawn).toHaveLength(1);
      expect(compressed).toEqual([{ name: 'خريطة 2.png', type: 'image/png' }]);
      expect(output.name).toBe('خريطة 2.webp');
      expect(output.type).toBe('image/webp');
    }
  );

  test('is told apart from a bomb at the browser limit', async () => {
    encode = webp;
    draw = png;
    await prepareFile(
      big(jpegHeader(10_000, 10_000), 'edge.jpg', 'image/jpeg')
    );
    expect(drawn).toEqual(['edge.jpg']);

    const error = await refusal(
      prepareFile(big(jpegHeader(10_001, 10_000), 'bomb.jpg', 'image/jpeg'))
    );
    expect(error.reason).toBe('too-large');
    expect(error.message).toBe(
      MSG_FOR_FILE('bomb', MSG_IMAGE_TOO_MANY_PIXELS(100))
    );
    expect(drawn).toHaveLength(1);
  });

  test('that the browser cannot draw says to convert the file', async () => {
    const error = await refusal(
      prepareFile(big(pngHeader(6000, 5000), 'photo.png', 'image/png'))
    );
    expect(error.reason).toBe('undecodable');
    expect(error.message).toBe(MSG_IMAGE_UNSUPPORTED('photo'));
    expect(asked).toEqual([]);
  });

  test('one at a time: two together are never in the canvas together', async () => {
    encode = webp;
    draw = png;
    await Promise.all([
      prepareFile(big(pngHeader(6000, 5000), 'a.png', 'image/png')),
      prepareFile(big(pngHeader(6000, 5000), 'b.png', 'image/png')),
      prepareFile(new File([RGB_TIFF], 'c.tif')),
    ]);
    expect(drawn).toHaveLength(3);
    expect(mostDrawing).toBe(1);
  });

  test('a failed one does not hold up the next', async () => {
    encode = webp;
    let calls = 0;
    draw = () => {
      calls += 1;
      if (calls === 1) throw new Error('no canvas');
      return png();
    };
    const [first, second] = await Promise.allSettled([
      prepareFile(big(pngHeader(6000, 5000), 'a.png', 'image/png')),
      prepareFile(big(pngHeader(6000, 5000), 'b.png', 'image/png')),
    ]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
  });

  test('is not drawn when the upload is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await prepareFile(
      big(pngHeader(6000, 5000), 'a.png', 'image/png'),
      { signal: controller.signal }
    ).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(FileError);
    expect(drawn).toEqual([]);
  });
});
