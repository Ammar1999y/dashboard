import { describe, expect, test } from 'bun:test';
import type { Preparation } from '@/lib/files/accept';

import { sanitizeFilename } from '@app/shared/filename';
import { SVG_MAX_SIZE } from '@app/shared/images/config';
import {
  MSG_ANIMATED_NOT_ALLOWED,
  MSG_DOCUMENT_TOO_LARGE,
  MSG_FILE_TOO_LARGE,
  MSG_FILE_TYPE_NOT_ALLOWED,
  MSG_IMAGE_TOO_MANY_PIXELS,
  MSG_KIND_NOT_ALLOWED_HERE,
  uploadMsg,
} from '@app/shared/messages/media';
import { MAX_DOCUMENT_SIZE_MB, MIB } from '@app/shared/validation/constants';
import {
  DOC_MIME_TYPE,
  DOCX_MIME_TYPE,
} from '@app/shared/validation/media-types';
import { MSG_FOR_FILE } from '@/constants/messages';
import {
  ACCEPT_DOCUMENTS,
  ACCEPT_IMAGES,
  ACCEPT_IMAGES_WITH_SVG,
  INPUT_MAX_SIZE_MB,
  resolveFileType,
} from '@/lib/files/accept';
import { readImageHeader } from '@/lib/files/image-header';
import { admitFile, FileError, prepareFile } from '@/lib/files/prepare';
import {
  isIntrinsicLength,
  scaledSize,
  viewBoxSize,
} from '@/lib/files/render-svg';
import { MAX_RASTER_PIXELS } from '@/lib/files/shrink';

import {
  ANIMATED_PNG,
  ANIMATED_WEBP,
  FRAMELESS_JPEG,
  GIF,
  HEADLESS_PNG,
  heicHeader,
  jpegHeader,
  pngHeader,
  STATIC_PNG,
} from '@/components/dev/file-upload-lab/fixtures';

const MAX_MEGAPIXELS = Math.floor(MAX_RASTER_PIXELS / 1_000_000);

const file = (bytes: BlobPart, name: string, type = '') =>
  new File([bytes], name, { type });
/** A file that states `size` bytes without holding them: the limits are in the hundreds of MiB. */
const sized = (size: number, name: string, type = '') =>
  Object.defineProperty(file('x', name, type), 'size', { value: size });

function refusal(run: () => unknown): FileError {
  try {
    run();
  } catch (error) {
    if (error instanceof FileError) return error;
    throw error;
  }
  throw new Error('admitted');
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('resolved');
}

async function fileRefusal(promise: Promise<unknown>): Promise<FileError> {
  const error = await rejection(promise);
  if (error instanceof FileError) return error;
  throw error;
}

describe('resolveFileType', () => {
  test.each([
    ['report.docx', '', DOCX_MIME_TYPE],
    ['IMG_1.HEIC', '', 'image/heic'],
    ['scan.TIF', '', 'image/tiff'],
    ['scan.tiff', '', 'image/tiff'],
    ['logo.svg', '', 'image/svg+xml'],
    ['logo.svg', 'image/png', 'image/png'],
    ['a.pdf', 'Application/PDF; charset=x', 'application/pdf'],
    ['notes', '', ''],
    ['clip.mp4', '', ''],
  ])('%s declared %p is %p', (name, type, expected) => {
    expect(resolveFileType(file('x', name, type))).toBe(expected);
  });
});

describe('accept maps', () => {
  test('list only what the server stores or prepareFile converts', () => {
    expect(Object.keys(ACCEPT_IMAGES)).toEqual([
      'image/png',
      'image/webp',
      'image/jpeg',
      'image/heif',
      'image/heic',
      'image/tiff',
    ]);
    expect(Object.keys(ACCEPT_IMAGES_WITH_SVG)).toContain('image/svg+xml');
    expect(Object.keys(ACCEPT_DOCUMENTS)).not.toContain(DOC_MIME_TYPE);
  });
});

describe('admitFile', () => {
  test.each<[string, string, Preparation, string]>([
    ['logo.svg', '', 'svg', 'image/svg+xml'],
    ['logo.svg', 'image/png', 'raster', 'image/png'],
    ['photo.heic', '', 'raster', 'image/heic'],
    ['map.tif', '', 'raster', 'image/tiff'],
    ['map.tiff', 'image/tiff', 'raster', 'image/tiff'],
    ['report.docx', '', 'document', DOCX_MIME_TYPE],
  ])('routes %s declared %p to %p', (name, type, preparation, mimeType) => {
    const admitted = admitFile(file('x', name, type));
    expect(admitted.spec.preparation).toBe(preparation);
    expect(admitted.mimeType).toBe(mimeType);
  });

  test.each([
    ['clip.mp4', 'video/mp4'],
    ['old.doc', ''],
    ['notes', ''],
  ])('refuses the type of %s as the server words it', (name, type) => {
    const error = refusal(() => admitFile(file('x', name, type)));
    expect(error.reason).toBe('unsupported-type');
    expect(error.message).toBe(
      MSG_FILE_TYPE_NOT_ALLOWED(sanitizeFilename(name))
    );
  });

  test('checks type, then kind, then size, as the server does', () => {
    const huge = (INPUT_MAX_SIZE_MB.raster + 50) * MIB;
    expect(refusal(() => admitFile(sized(huge, 'a.exe'))).reason).toBe(
      'unsupported-type'
    );
    const kind = refusal(() =>
      admitFile(sized(huge, 'my logo.png', 'image/png'), ['document'])
    );
    expect(kind.reason).toBe('kind-not-allowed');
    expect(kind.message).toBe(
      MSG_FOR_FILE(sanitizeFilename('my logo.png'), MSG_KIND_NOT_ALLOWED_HERE)
    );
    expect(
      refusal(() => admitFile(sized(huge, 'a.png', 'image/png'), ['image']))
        .reason
    ).toBe('too-large');
  });

  test.each([
    ['icon.svg', '', SVG_MAX_SIZE, MSG_FILE_TOO_LARGE],
    ['photo.png', 'image/png', INPUT_MAX_SIZE_MB.raster, MSG_FILE_TOO_LARGE],
    ['report.docx', '', MAX_DOCUMENT_SIZE_MB, MSG_DOCUMENT_TOO_LARGE],
  ])('holds %s to its own limit', (name, type, maxMB, message) => {
    expect(() =>
      admitFile(sized(Math.floor(maxMB * MIB), name, type))
    ).not.toThrow();
    const error = refusal(() =>
      admitFile(sized(Math.floor(maxMB * MIB) + 1, name, type))
    );
    expect(error.reason).toBe('too-large');
    expect(error.message).toBe(message(sanitizeFilename(name), maxMB));
  });
});

describe('readImageHeader', () => {
  test.each([
    ['a baseline JPEG', jpegHeader(640, 480), 640, 480],
    [
      'a progressive JPEG',
      jpegHeader(640, 480, { progressive: true }),
      640,
      480,
    ],
    [
      'a JPEG past its EXIF thumbnail',
      jpegHeader(4032, 3024, { thumbnail: true }),
      4032,
      3024,
    ],
    ['a HEIC', heicHeader([[4032, 3024]]), 4032, 3024],
    [
      'a HEIC by its largest item, not its first',
      heicHeader([
        [512, 512],
        [8000, 6000],
        [320, 240],
      ]),
      8000,
      6000,
    ],
  ])('reads %s', (_, bytes, width, height) => {
    expect(readImageHeader(bytes)).toEqual({
      animated: false,
      size: { width, height },
    });
  });

  test('reads a HEIC sequence as animated', () => {
    expect(
      readImageHeader(heicHeader([[10, 10]], { sequence: true }))?.animated
    ).toBe(true);
  });

  test('is null for bytes that are no image the pipeline decodes', () => {
    expect(readImageHeader(GIF)).toBeNull();
    expect(readImageHeader(new Uint8Array())).toBeNull();
  });

  test('stops at a box that does not fit, never past the bytes', () => {
    const truncated = heicHeader([[4032, 3024]]).slice(0, 40);
    expect(readImageHeader(truncated)).toEqual({ animated: false, size: null });
  });

  // Real encoders' output (`fixtures/images/README.md`). The orientation files
  // store their pixels landscape and rotate on display: the header is the
  // stored size, which is what a decoder allocates.
  test.each([
    ['a camera HEIC', 'heic-camera.heic', 1596, 1064],
    ['a JPEG with EXIF orientation 6', 'jpeg-orientation-6.jpg', 1800, 1200],
    ['a JPEG with EXIF orientation 3', 'jpeg-orientation-3.jpg', 1800, 1200],
  ])('reads %s', async (_, name, width, height) => {
    const bytes = await Bun.file(
      new URL(`fixtures/images/${name}`, import.meta.url)
    ).bytes();
    expect(readImageHeader(bytes)).toEqual({
      animated: false,
      size: { width, height },
    });
  });
});

describe('prepareFile', () => {
  test('sends an empty-typed document under its resolved type, once', async () => {
    const original = file('PK', 'report.docx');
    const prepared = await prepareFile(original);
    expect(prepared.type).toBe(DOCX_MIME_TYPE);
    expect(prepared.name).toBe('report.docx');
    expect(await prepared.text()).toBe('PK');
    expect(await prepareFile(prepared)).toBe(prepared);
  });

  test('still applies the kind check to a prepared file', async () => {
    const prepared = await prepareFile(file('PK', 'report.docx'));
    const error = await fileRefusal(
      prepareFile(prepared, { kinds: ['image'] })
    );
    expect(error.reason).toBe('kind-not-allowed');
  });

  test.each([
    ['an APNG', ANIMATED_PNG, 'anim.png', 'image/png'],
    ['an empty-typed APNG', ANIMATED_PNG, 'anim.png', ''],
    ['an APNG named as a JPEG', ANIMATED_PNG, 'anim.jpg', 'image/jpeg'],
    ['an animated WebP', ANIMATED_WEBP, 'anim.webp', 'image/webp'],
  ])(
    'refuses %s before the canvas flattens it',
    async (_, bytes, name, type) => {
      const error = await fileRefusal(prepareFile(file(bytes, name, type)));
      expect(error.reason).toBe('animated');
      expect(error.message).toBe(
        MSG_ANIMATED_NOT_ALLOWED(sanitizeFilename(name))
      );
    }
  );

  test('refuses an animated HEIC before the canvas flattens it', async () => {
    const error = await fileRefusal(
      prepareFile(file(heicHeader([[10, 10]], { sequence: true }), 'a.heic'))
    );
    expect(error.reason).toBe('animated');
    expect(error.message).toBe(MSG_ANIMATED_NOT_ALLOWED('a'));
  });

  test.each([
    ['a PNG', pngHeader(12_000, 10_000), 'huge photo.png', 'image/png'],
    ['a JPEG', jpegHeader(12_000, 10_000), 'huge photo.jpg', 'image/jpeg'],
    [
      'an empty-typed HEIC',
      heicHeader([[12_000, 10_000]]),
      'huge photo.heic',
      '',
    ],
  ])('refuses %s pixel bomb from its header', async (_, bytes, name, type) => {
    const error = await fileRefusal(prepareFile(file(bytes, name, type)));
    expect(error.reason).toBe('too-large');
    expect(error.message).toBe(
      MSG_FOR_FILE(
        sanitizeFilename(name),
        MSG_IMAGE_TOO_MANY_PIXELS(MAX_MEGAPIXELS)
      )
    );
  });

  test.each([
    ['a PNG', pngHeader(5000, 5000), 'limit.png', 'image/png'],
    ['a JPEG', jpegHeader(5000, 5000), 'limit.jpg', 'image/jpeg'],
    ['a HEIC', heicHeader([[5000, 5000]]), 'limit.heic', 'image/heic'],
  ])(
    'lets %s at the pixel limit reach the decoder',
    async (_, bytes, name, type) => {
      const error = await rejection(prepareFile(file(bytes, name, type)));
      // No canvas outside the browser: the decoder is what refuses it here.
      expect(error instanceof FileError && error.reason).toBe('undecodable');
    }
  );

  test.each([
    ['a PNG', HEADLESS_PNG, 'broken.png', 'image/png'],
    ['a JPEG', FRAMELESS_JPEG, 'broken.jpg', 'image/jpeg'],
    ['a HEIC', heicHeader([]), 'broken.heic', 'image/heic'],
  ])('refuses %s whose size cannot be read', async (_, bytes, name, type) => {
    const error = await fileRefusal(prepareFile(file(bytes, name, type)));
    expect(error.reason).toBe('undecodable');
    expect(error.message).toBe(
      MSG_FOR_FILE(sanitizeFilename(name), uploadMsg.undecodable)
    );
  });

  test.each([
    ['a GIF named as a JPEG', GIF, 'cat.jpg', 'image/jpeg'],
    ['text named as a PNG', new TextEncoder().encode('hello'), 'x.png', ''],
  ])('refuses %s: the canvas would decode it', async (_, bytes, name, type) => {
    const error = await fileRefusal(prepareFile(file(bytes, name, type)));
    expect(error.reason).toBe('unsupported-type');
    expect(error.message).toBe(
      uploadMsg.contentMismatch(sanitizeFilename(name))
    );
  });

  test('does not refuse a still PNG as animated', async () => {
    const outcome = await prepareFile(
      file(STATIC_PNG, 'still.png', 'image/png')
    ).then(
      () => 'prepared',
      (error: unknown) => (error instanceof FileError ? error.reason : error)
    );
    expect(outcome).not.toBe('animated');
  });

  test('settles for a signal aborted before compression', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await rejection(
      prepareFile(file(STATIC_PNG, 'still.png', 'image/png'), {
        signal: controller.signal,
      })
    );
    expect(error).not.toBeInstanceOf(FileError);
  });
});

// The size an SVG outside the native form is rendered at before upload. The
// render itself needs a browser canvas, which these tests do not have.
describe('the size an SVG is rendered at', () => {
  test.each([
    ['0 0 24 24', { width: 24, height: 24 }],
    ['-5,-5,10.5,20', { width: 10.5, height: 20 }],
    [' 0 0  100\n50 ', { width: 100, height: 50 }],
  ])('viewBox %p is %p', (viewBox, size) => {
    expect(viewBoxSize(viewBox)).toEqual(size);
  });

  test.each([null, '', '0 0 24', '0 0 0 24', '0 0 -1 24', '0 0 a 24'])(
    'viewBox %p gives no size',
    (viewBox) => {
      expect(viewBoxSize(viewBox)).toBeNull();
    }
  );

  test.each(['24', '24px', '1.5in', ' 10mm ', '.5e2', '+3pt'])(
    '%p renders at its own size',
    (value) => {
      expect(isIntrinsicLength(value)).toBe(true);
    }
  );

  test.each([null, '', '100%', '2em', 'auto', '-24', '24 px'])(
    '%p leaves the size to the browser',
    (value) => {
      expect(isIntrinsicLength(value)).toBe(false);
    }
  );

  // A converted SVG is a vector: drawn up to the floor, down to the ceiling.
  test.each([
    [24, 24, { width: 1024, height: 1024 }],
    [300, 150, { width: 1024, height: 512 }],
    [1500, 750, { width: 1500, height: 750 }],
    [6000, 3000, { width: 2048, height: 1024 }],
    [1, 10_000, { width: 1, height: 2048 }],
  ])('%p × %p is drawn at %p', (width, height, size) => {
    expect(scaledSize(width, height, 2048, 1024)).toEqual(size);
  });

  test('with no floor, a small drawing keeps its size', () => {
    expect(scaledSize(24, 12, 100)).toEqual({ width: 24, height: 12 });
  });
});
