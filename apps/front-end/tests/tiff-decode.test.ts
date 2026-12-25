import { describe, expect, spyOn, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import type { TiffPage } from './tiff-fixtures';

import sharp from 'sharp';
import { decodeTiff } from '@/lib/files/decode-tiff';
import { orientationTransform } from '@/lib/files/shrink';
import { isTiff, MAX_TIFF_PIXELS, readTiff, TiffError } from '@/lib/files/tiff';

import { BYTE, LONG, lzw, SHORT, tiffBytes, UNDEFINED } from './tiff-fixtures';

const bufferOf = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;

const decode = async (
  pages: readonly TiffPage[],
  options?: Parameters<typeof tiffBytes>[1]
) => {
  const { rgba, width, height } = await readTiff(
    bufferOf(tiffBytes(pages, options))
  );
  return { width, height, pixels: [...rgba] };
};

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TiffError) return error.reason;
    throw error;
  }
  throw new Error('decoded');
}

const refusal = (page: TiffPage) =>
  failure(readTiff(bufferOf(tiffBytes([page]))));

/** A gentle gradient, a whole number of JPEG blocks and tiles across. */
function smoothImage() {
  const pixels = Buffer.alloc(48 * 32 * 3);
  for (let at = 0; at < 48 * 32; at += 1) {
    pixels[at * 3] = (at % 48) * 2;
    pixels[at * 3 + 1] = Math.floor(at / 48) * 3;
    pixels[at * 3 + 2] = 128;
  }
  return sharp(pixels, { raw: { width: 48, height: 32, channels: 3 } });
}

const RGB = [255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30];
const RGB_AS_RGBA = [
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 10, 20, 30, 255,
];

describe('isTiff', () => {
  test.each([
    ['little-endian', [0x49, 0x49, 42, 0], true],
    ['big-endian', [0x4d, 0x4d, 0, 42], true],
    ['BigTIFF, which is read as unreadable', [0x49, 0x49, 43, 0], true],
    ['a PNG', [0x89, 0x50, 0x4e, 0x47], false],
    ['a JPEG', [0xff, 0xd8, 0xff, 0xe0], false],
    ['a mixed byte order', [0x49, 0x4d, 42, 0], false],
    ['too short', [0x49, 0x49], false],
  ])('%s', (_, bytes, expected) => {
    expect(isTiff(Uint8Array.from(bytes))).toBe(expected);
  });
});

/**
 * Files libtiff writes (through sharp), decoded here and by libtiff itself:
 * the two must agree pixel for pixel, transparency included. A smooth
 * gradient with three alpha bands, over a page that leaves partial tiles.
 */
describe('agrees with libtiff on every combination it accepts', () => {
  const WIDTH = 40;
  const HEIGHT = 36;
  const source = Buffer.alloc(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y += 1)
    for (let x = 0; x < WIDTH; x += 1) {
      const at = (y * WIDTH + x) * 4;
      source[at] = x * 6;
      source[at + 1] = y * 7;
      source[at + 2] = 255 - x * 6;
      source[at + 3] = x < 8 ? 0 : x < 20 ? 128 : 255;
    }
  const base = () =>
    sharp(source, { raw: { width: WIDTH, height: HEIGHT, channels: 4 } });

  const models = {
    'RGB, 8 bits': () => base().removeAlpha(),
    'RGB and alpha, 8 bits': () => base(),
    'RGB, 16 bits': () => base().removeAlpha().toColourspace('rgb16'),
    'RGB and alpha, 16 bits': () => base().toColourspace('rgb16'),
    'grey, 8 bits': () => base().removeAlpha().toColourspace('b-w'),
    'grey, 16 bits': () => base().removeAlpha().toColourspace('grey16'),
  };
  const compressions = ['none', 'lzw', 'deflate', 'packbits'] as const;
  const layouts = {
    strips: {},
    tiles: { tile: true, tileWidth: 16, tileHeight: 16 },
  };

  async function compare(tiff: Buffer, tolerance = 0) {
    const ours = await readTiff(bufferOf(tiff));
    const theirs = await sharp(tiff)
      .toColourspace('srgb')
      .ensureAlpha()
      .raw({ depth: 'uchar' })
      .toBuffer();
    expect(ours.rgba.length).toBe(theirs.length);
    let worst = 0;
    for (const [index, value] of ours.rgba.entries())
      worst = Math.max(worst, Math.abs(value - (theirs[index] ?? 0)));
    expect(worst).toBeLessThanOrEqual(tolerance);
  }

  for (const [model, make] of Object.entries(models))
    for (const compression of compressions)
      for (const [layout, options] of Object.entries(layouts))
        test(`${model}, ${compression}, ${layout}`, async () => {
          await compare(
            await make()
              .tiff({ compression, ...options })
              .toBuffer()
          );
        });

  test.each([1, 2] as const)(
    'grey, %p bits, uncompressed and PackBits',
    async (bitdepth) => {
      const grey = () => base().removeAlpha().toColourspace('b-w');
      for (const compression of ['none', 'packbits'] as const)
        await compare(await grey().tiff({ compression, bitdepth }).toBuffer());
    }
  );

  test('several strips', async () => {
    const tall = Buffer.alloc(30 * 700 * 3).map(
      (_, index) => (index * 7) & 255
    );
    const image = () =>
      sharp(tall, { raw: { width: 30, height: 700, channels: 3 } });
    for (const compression of compressions)
      await compare(await image().tiff({ compression }).toBuffer());
  });

  // JPEG decoders differ in rounding, and in how they spread subsampled
  // chroma back over its pixels (libjpeg interpolates, this one repeats).
  test.each([
    ['RGB', 95, 2],
    ['YCbCr, chroma subsampled', 75, 8],
  ])('JPEG, %s, strips and tiles', async (_, quality, tolerance) => {
    for (const options of Object.values(layouts))
      await compare(
        await smoothImage()
          .tiff({ compression: 'jpeg', quality, ...options })
          .toBuffer(),
        tolerance
      );
  });
});

describe('readTiff', () => {
  test.each([true, false])(
    'reads 8-bit RGB (little-endian %p)',
    async (littleEndian) => {
      const decoded = await decode(
        [
          {
            width: 2,
            height: 2,
            samplesPerPixel: 3,
            photometric: 2,
            samples: RGB,
          },
        ],
        { littleEndian }
      );
      expect(decoded).toEqual({ width: 2, height: 2, pixels: RGB_AS_RGBA });
    }
  );

  test.each([
    ['PackBits', 32_773],
    ['Deflate', 8],
  ])('reads %s-compressed RGB in several strips', async (_, compression) => {
    const decoded = await decode([
      {
        width: 2,
        height: 2,
        samplesPerPixel: 3,
        photometric: 2,
        samples: RGB,
        compression,
        rowsPerStrip: 1,
      },
    ]);
    expect(decoded.pixels).toEqual(RGB_AS_RGBA);
  });

  test('keeps unassociated alpha as it is', async () => {
    const decoded = await decode([
      {
        width: 2,
        height: 1,
        samplesPerPixel: 4,
        photometric: 2,
        samples: [255, 0, 0, 128, 0, 0, 255, 0],
        extraSamples: 2,
      },
    ]);
    expect(decoded.pixels).toEqual([255, 0, 0, 128, 0, 0, 255, 0]);
  });

  test('undoes associated (premultiplied) alpha', async () => {
    const decoded = await decode([
      {
        width: 3,
        height: 1,
        samplesPerPixel: 4,
        photometric: 2,
        samples: [100, 50, 0, 128, 0, 0, 0, 0, 10, 20, 30, 255],
        extraSamples: 1,
      },
    ]);
    expect(decoded.pixels).toEqual([
      199, 100, 0, 128, 0, 0, 0, 0, 10, 20, 30, 255,
    ]);
  });

  test('undoes 16-bit associated alpha before reducing to 8 bits', async () => {
    // Red 383 over alpha 511 is straight red 49 119 of 65 535; reduced first, 1 over 1.
    const decoded = await decode([
      {
        width: 1,
        height: 1,
        samplesPerPixel: 4,
        bitsPerSample: 16,
        photometric: 2,
        samples: [383, 0, 0, 511],
        extraSamples: 1,
      },
    ]);
    expect(decoded.pixels).toEqual([191, 0, 0, 1]);
  });

  test.each([
    [1, [1, 0, 1, 0], [255, 0, 255, 0]],
    [4, [0, 5, 15, 10], [0, 85, 255, 170]],
    [8, [0, 100, 255, 7], [0, 100, 255, 7]],
    [16, [0, 0x80_00, 0xff_ff, 0x07_ff], [0, 128, 255, 7]],
  ])(
    'reads %p-bit WhiteIsZero, inverted',
    async (bitsPerSample, samples, black) => {
      const decoded = await decode([
        { width: 4, height: 1, photometric: 0, bitsPerSample, samples },
      ]);
      expect(decoded.pixels).toEqual(
        black.flatMap((value) => [255 - value, 255 - value, 255 - value, 255])
      );
    }
  );

  test.each([
    [1, [1, 0, 1, 0], [255, 0, 255, 0]],
    [2, [0, 1, 2, 3], [0, 85, 170, 255]],
    [8, [0, 100, 255, 7], [0, 100, 255, 7]],
  ])('reads %p-bit BlackIsZero', async (bitsPerSample, samples, grey) => {
    const decoded = await decode([
      { width: 4, height: 1, photometric: 1, bitsPerSample, samples },
    ]);
    expect(decoded.pixels).toEqual(
      grey.flatMap((value) => [value, value, value, 255])
    );
  });

  test.each([true, false])(
    'reads 16-bit grey and RGB by their high bytes (little-endian %p)',
    async (littleEndian) => {
      const grey = await decode(
        [
          {
            width: 3,
            height: 1,
            bitsPerSample: 16,
            photometric: 1,
            samples: [0, 0x80_00, 0xff_ff],
          },
        ],
        { littleEndian }
      );
      expect(grey.pixels).toEqual([
        0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255,
      ]);
      const rgb = await decode(
        [
          {
            width: 2,
            height: 1,
            bitsPerSample: 16,
            samplesPerPixel: 3,
            photometric: 2,
            samples: [0xff_ff, 0x80_00, 0, 0, 0x40_00, 0xff_ff],
          },
        ],
        { littleEndian }
      );
      expect(rgb.pixels).toEqual([255, 128, 0, 255, 0, 64, 255, 255]);
    }
  );

  test.each([1, 2, 4, 8])(
    'reads a %p-bit palette page through its color map',
    async (bitsPerSample) => {
      const entries = 1 << bitsPerSample;
      // Red, green, blue and white at 0 to 3; a 1-bit map holds the first two.
      const channel = (on: readonly number[]) =>
        Array.from({ length: entries }, (_, index) =>
          on.includes(index) ? 0xff_ff : 0
        );
      const colorMap = [
        ...channel([0, 3]),
        ...channel([1, 3]),
        ...channel([2, 3]),
      ];
      const indexes = [0, 1, 2, 3].filter((index) => index < entries);
      const decoded = await decode([
        {
          width: indexes.length,
          height: 1,
          photometric: 3,
          bitsPerSample,
          samples: indexes,
          colorMap,
        },
      ]);
      const colors = [
        [255, 0, 0, 255],
        [0, 255, 0, 255],
        [0, 0, 255, 255],
        [255, 255, 255, 255],
      ];
      expect(decoded.pixels).toEqual(
        indexes.flatMap((index) => colors[index] ?? [])
      );
    }
  );

  test('reads 8-bit CMYK by the plain formula, with and without alpha', async () => {
    const cmyk = await decode([
      {
        width: 3,
        height: 1,
        samplesPerPixel: 4,
        photometric: 5,
        samples: [0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 255, 0],
      },
    ]);
    expect(cmyk.pixels).toEqual([
      255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 0, 255,
    ]);
    const withAlpha = await decode([
      {
        width: 2,
        height: 1,
        samplesPerPixel: 5,
        photometric: 5,
        samples: [0, 0, 0, 0, 0, 0, 255, 0, 128, 77],
        extraSamples: 2,
      },
    ]);
    expect(withAlpha.pixels).toEqual([255, 255, 255, 0, 127, 0, 127, 77]);
  });

  test('reads a JPEG-compressed YCbCr page wrapped around a plain JPEG', async () => {
    const jpeg = new Uint8Array(await smoothImage().jpeg().toBuffer());
    const theirs = await sharp(jpeg).ensureAlpha().raw().toBuffer();
    const page = {
      width: 48,
      height: 32,
      samplesPerPixel: 3,
      photometric: 6,
      compression: 7,
      samples: [],
      chunks: [jpeg],
    };
    const ours = await decode([page]);
    expect(ours.pixels.length).toBe(theirs.length);
    expect(
      ours.pixels.every(
        (value, index) => Math.abs(value - (theirs[index] ?? 0)) <= 8
      )
    ).toBe(true);
    // The frame must be the page's size, and transformed as the model says.
    expect(await refusal({ ...page, width: 64 })).toBe('unreadable');
    expect(await refusal({ ...page, height: 16 })).toBe('unreadable');
    expect(await refusal({ ...page, photometric: 2 })).toBe('unreadable');
  });

  test('reads the full-resolution page, not a reduced copy ahead of it', async () => {
    const decoded = await decode([
      { width: 1, height: 1, photometric: 1, samples: [9], subfileType: 1 },
      { width: 2, height: 1, photometric: 1, samples: [1, 2] },
    ]);
    expect(decoded.width).toBe(2);
    expect(decoded.pixels).toEqual([1, 1, 1, 255, 2, 2, 2, 255]);
  });

  test('reads only the first page of several', async () => {
    const decoded = await decode([
      { width: 1, height: 1, photometric: 1, samples: [7] },
      { width: 2, height: 1, photometric: 1, samples: [1, 2] },
    ]);
    expect(decoded).toEqual({ width: 1, height: 1, pixels: [7, 7, 7, 255] });
  });

  test('refuses a size past the limit from its header, before decoding', async () => {
    const side = Math.ceil(Math.sqrt(MAX_TIFF_PIXELS)) + 1;
    expect(
      await refusal({ width: side, height: side, photometric: 1, samples: [0] })
    ).toBe('too-many-pixels');
  });
});

/** Combinations the decoder returns a buffer for without converting it correctly. */
describe('refuses what it would convert wrongly', () => {
  const one = { width: 1, height: 1 };
  test.each<[string, TiffPage]>([
    // The three the review measured: blank, opaque, and white.
    [
      '4-bit BlackIsZero',
      { ...one, photometric: 1, bitsPerSample: 4, samples: [15] },
    ],
    [
      '8-bit grey with alpha',
      {
        ...one,
        photometric: 1,
        samplesPerPixel: 2,
        extraSamples: 2,
        samples: [200, 0],
      },
    ],
    [
      '16-bit CMYK',
      {
        ...one,
        photometric: 5,
        samplesPerPixel: 4,
        bitsPerSample: 16,
        samples: [0, 0, 0xff_ff, 0],
      },
    ],
    [
      '2-bit WhiteIsZero',
      { ...one, photometric: 0, bitsPerSample: 2, samples: [3] },
    ],
    [
      '16-bit grey with alpha',
      {
        ...one,
        photometric: 1,
        bitsPerSample: 16,
        samplesPerPixel: 2,
        extraSamples: 2,
        samples: [9, 9],
      },
    ],
    [
      'RGB with an unspecified fourth sample',
      {
        ...one,
        photometric: 2,
        samplesPerPixel: 4,
        extraSamples: 0,
        samples: [1, 2, 3, 4],
      },
    ],
    [
      'RGB with a fourth sample and no ExtraSamples',
      { ...one, photometric: 2, samplesPerPixel: 4, samples: [1, 2, 3, 4] },
    ],
    [
      'RGB with two extra samples',
      {
        ...one,
        photometric: 2,
        samplesPerPixel: 5,
        extraSamples: [2, 0],
        samples: [1, 2, 3, 4, 5],
      },
    ],
    ['RGB with one sample', { ...one, photometric: 2, samples: [1] }],
    [
      '32-bit RGB',
      {
        ...one,
        photometric: 2,
        samplesPerPixel: 3,
        bitsPerSample: 32,
        samples: [],
        chunks: [new Uint8Array(12)],
      },
    ],
    [
      'floating-point samples',
      {
        ...one,
        photometric: 1,
        bitsPerSample: 16,
        samples: [0],
        tags: [{ tag: 339, type: SHORT, values: [3] }],
      },
    ],
    [
      'signed samples',
      {
        ...one,
        photometric: 1,
        samples: [0],
        tags: [{ tag: 339, type: SHORT, values: [2] }],
      },
    ],
    [
      'mixed depths',
      {
        ...one,
        photometric: 2,
        samplesPerPixel: 3,
        samples: [1, 2, 3],
        tags: [{ tag: 258, type: SHORT, values: [8, 8, 16] }],
      },
    ],
    [
      'CMYK with associated alpha',
      {
        ...one,
        photometric: 5,
        samplesPerPixel: 5,
        extraSamples: 1,
        samples: [0, 0, 0, 0, 9],
      },
    ],
    [
      'inks other than CMYK',
      {
        ...one,
        photometric: 5,
        samplesPerPixel: 4,
        samples: [0, 0, 0, 0],
        tags: [{ tag: 332, type: SHORT, values: [2] }],
      },
    ],
    [
      'uncompressed YCbCr',
      { ...one, photometric: 6, samplesPerPixel: 3, samples: [1, 2, 3] },
    ],
    [
      'a transparency mask',
      { ...one, photometric: 4, bitsPerSample: 1, samples: [1] },
    ],
    [
      'CIE L*a*b*',
      { ...one, photometric: 8, samplesPerPixel: 3, samples: [1, 2, 3] },
    ],
    [
      'planes stored apart',
      {
        ...one,
        photometric: 2,
        samplesPerPixel: 3,
        samples: [1, 2, 3],
        planar: 2,
      },
    ],
    [
      'bits in reverse order',
      {
        ...one,
        photometric: 1,
        bitsPerSample: 1,
        samples: [1],
        tags: [{ tag: 266, type: SHORT, values: [2] }],
      },
    ],
    [
      'horizontal differencing below 8 bits',
      {
        ...one,
        photometric: 1,
        bitsPerSample: 1,
        samples: [1],
        tags: [{ tag: 317, type: SHORT, values: [2] }],
      },
    ],
    [
      'floating-point prediction',
      {
        ...one,
        photometric: 1,
        samples: [1],
        tags: [{ tag: 317, type: SHORT, values: [3] }],
      },
    ],
    [
      'a palette shorter than its depth needs',
      { ...one, photometric: 3, samples: [0], colorMap: [0, 0, 0] },
    ],
    [
      'a palette page with alpha',
      {
        ...one,
        photometric: 3,
        samplesPerPixel: 2,
        extraSamples: 2,
        samples: [0, 9],
        colorMap: Array.from({ length: 768 }, () => 0),
      },
    ],
  ])('%s', async (_, page) => {
    expect(await refusal(page)).toBe('unreadable');
  });

  test.each([
    ['CCITT Group 4', 4],
    ['CCITT Group 3', 3],
    ['old-style JPEG', 6],
    ['JBIG', 34_661],
    ['an unknown coding', 60_000],
  ])('%s compression', async (_, compression) => {
    expect(
      await refusal({
        width: 8,
        height: 1,
        photometric: 1,
        bitsPerSample: 1,
        samples: [],
        compression,
        chunks: [Uint8Array.from([0, 1, 2, 3])],
      })
    ).toBe('unreadable');
  });

  test('JPEG-compressed grey, which the JPEG decoder widens to RGB', async () => {
    const grey = await smoothImage()
      .toColourspace('b-w')
      .tiff({ compression: 'jpeg' })
      .toBuffer();
    expect(await failure(readTiff(bufferOf(grey)))).toBe('unreadable');
  });
});

/** The decoder trusts the file's structure; each of these it would allocate, loop or read past for. */
describe('checks the structure before the decoder runs', () => {
  const grey = {
    width: 16,
    height: 16,
    photometric: 1,
    samples: Array.from({ length: 256 }, (_, i) => i),
  };

  test('refuses a directory chain that loops or leaves the file', async () => {
    // Header, first directory at 8: no entries, and the next one at 8 again.
    const looped = new Uint8Array([
      0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 8, 0, 0, 0,
    ]);
    expect(await failure(readTiff(looped.buffer))).toBe('unreadable');
    const outside = new Uint8Array([0x49, 0x49, 42, 0, 200, 0, 0, 0]);
    expect(await failure(readTiff(outside.buffer))).toBe('unreadable');
  });

  test('refuses a strip list declaring more values than the file holds', async () => {
    const counted = new Uint8Array([
      0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x11, 1, 4, 0, 0xff, 0xff, 0xff,
      0xff, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    expect(await failure(readTiff(counted.buffer))).toBe('unreadable');
  });

  test('never follows a private, Exif, SubIFD or MakerNote directory', async () => {
    // Each points at the page's own directory: a loop, if anything walked it.
    const decoded = await decode([
      {
        ...grey,
        tags: [330, 34_665, 34_853, 50_740, 61_440].map((tag) => ({
          tag,
          type: LONG,
          values: [8, 8],
        })),
      },
    ]);
    expect(decoded.pixels.slice(0, 8)).toEqual([0, 0, 0, 255, 1, 1, 1, 255]);
    const withMakerNote = await decode([
      {
        ...grey,
        tags: [
          {
            tag: 37_500,
            type: UNDEFINED,
            values: [0x4e, 0x69, 0x6b, 0x6f, 0x6e, 0, 0, 0, 0, 0, 0xff],
          },
        ],
      },
    ]);
    expect(withMakerNote.width).toBe(16);
  });

  test.each<[string, Partial<TiffPage>]>([
    ['not a multiple of 16', { tile: { width: 20, height: 16 } }],
    [
      'larger than the page needs',
      {
        tile: { width: 16, height: 16 },
        tags: [
          { tag: 322, type: LONG, values: [40_000] },
          { tag: 323, type: LONG, values: [40_000] },
        ],
      },
    ],
    [
      'with one dimension missing',
      { tile: { width: 16, height: 16 }, omit: [323] },
    ],
    [
      'fewer than the page needs',
      {
        tile: { width: 16, height: 16 },
        tags: [
          { tag: 324, type: LONG, values: [8] },
          { tag: 325, type: LONG, values: [8] },
        ],
        width: 32,
      },
    ],
  ])('refuses tiles %s', async (_, layout) => {
    expect(await refusal({ ...grey, ...layout, samples: grey.samples })).toBe(
      'unreadable'
    );
  });

  test('refuses strips that do not cover the page, or lie past the file', async () => {
    expect(
      await refusal({
        ...grey,
        rowsPerStrip: 8,
        tags: [
          { tag: 273, type: LONG, values: [8] },
          { tag: 279, type: LONG, values: [8] },
        ],
      })
    ).toBe('unreadable');
    expect(
      await refusal({
        ...grey,
        tags: [{ tag: 279, type: LONG, values: [1_000_000] }],
      })
    ).toBe('unreadable');
    expect(
      await refusal({ ...grey, tags: [{ tag: 278, type: LONG, values: [0] }] })
    ).toBe('unreadable');
  });

  test('refuses uncompressed data shorter than its strip or tile', async () => {
    expect(await refusal({ ...grey, chunks: [new Uint8Array(255)] })).toBe(
      'unreadable'
    );
    expect(
      await refusal({
        ...grey,
        rowsPerStrip: 8,
        chunks: [new Uint8Array(128), new Uint8Array(127)],
      })
    ).toBe('unreadable');
    expect(
      await refusal({
        ...grey,
        tile: { width: 16, height: 16 },
        chunks: [new Uint8Array(200)],
      })
    ).toBe('unreadable');
  });

  test('refuses a Deflate bomb without inflating it whole', async () => {
    // 256 MiB of zeros in about 250 KiB, for a strip of 256 bytes.
    const bomb = new Uint8Array(deflateSync(new Uint8Array(256 * 2 ** 20)));
    const sound = new Uint8Array(deflateSync(new Uint8Array(256)));
    const utif = await import('utif2');
    const decoder = spyOn(utif, 'decodeImage');
    let inflated = 0;
    const Inflate = globalThis.DecompressionStream;
    globalThis.DecompressionStream = class {
      readonly writable;
      readonly readable;
      constructor(format: CompressionFormat) {
        const { readable, writable } = new Inflate(format);
        this.writable = writable;
        this.readable = readable.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              inflated += chunk.byteLength;
              controller.enqueue(chunk);
            },
          })
        );
      }
    } as unknown as typeof DecompressionStream;
    try {
      expect(
        await refusal({ ...grey, samples: [], compression: 8, chunks: [bomb] })
      ).toBe('unreadable');
      expect(decoder).not.toHaveBeenCalled();
      await decode([{ ...grey, compression: 8, chunks: [sound] }]);
      expect(decoder).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.DecompressionStream = Inflate;
      decoder.mockRestore();
    }
    // A few blocks of the stream, of its 256 MiB.
    expect(inflated).toBeGreaterThan(256);
    expect(inflated).toBeLessThan(2 ** 20);
  });

  test('refuses Deflate data that would leave its strip short or overflow the page', async () => {
    const zeros = (length: number) =>
      new Uint8Array(deflateSync(new Uint8Array(length)));
    expect(
      await refusal({ ...grey, compression: 8, chunks: [zeros(255)] })
    ).toBe('unreadable');
    // A last strip padded to full height, which the decoder would drop.
    expect(
      await refusal({
        ...grey,
        height: 12,
        rowsPerStrip: 8,
        compression: 8,
        chunks: [zeros(128), zeros(128)],
      })
    ).toBe('unreadable');
    expect(
      await refusal({
        ...grey,
        compression: 8,
        chunks: [Uint8Array.from([0x78, 0x9c, 1, 2, 3, 4, 5, 6])],
      })
    ).toBe('unreadable');
  });

  test('refuses PackBits data that runs past its strip or leaves it short', async () => {
    expect(
      await refusal({
        ...grey,
        compression: 32_773,
        chunks: [Uint8Array.from([127, 1, 2])],
      })
    ).toBe('unreadable');
    expect(
      await refusal({
        ...grey,
        compression: 32_773,
        chunks: [Uint8Array.from([0x81, 0])],
      })
    ).toBe('unreadable');
  });

  test('refuses a sample count past any accepted model before reading its per-sample tags', async () => {
    const declared = 5_000_000;
    const file = bufferOf(
      tiffBytes([
        {
          width: 1,
          height: 1,
          photometric: 1,
          samples: [0],
          tags: [
            { tag: 277, type: LONG, values: [declared] },
            {
              tag: 258,
              type: SHORT,
              values: Array.from({ length: declared }, () => 8),
            },
          ],
        },
      ])
    );
    const reads = spyOn(DataView.prototype, 'getUint16');
    try {
      expect(await failure(readTiff(file))).toBe('unreadable');
      expect(reads.mock.calls.length).toBeGreaterThan(0);
      expect(reads.mock.calls.length).toBeLessThan(100);
    } finally {
      reads.mockRestore();
    }
    expect(
      await refusal({ ...grey, tags: [{ tag: 277, type: SHORT, values: [0] }] })
    ).toBe('unreadable');
    // Two depths for three samples.
    expect(
      await refusal({
        width: 1,
        height: 1,
        photometric: 2,
        samplesPerPixel: 3,
        samples: [1, 2, 3],
        tags: [{ tag: 258, type: SHORT, values: [8, 8] }],
      })
    ).toBe('unreadable');
  });

  test('reads LZW in several strips, and refuses a strip that decodes short or long', async () => {
    const decoded = await decode([
      { ...grey, compression: 5, rowsPerStrip: 5 },
    ]);
    expect(decoded.pixels.slice(-8)).toEqual([
      254, 254, 254, 255, 255, 255, 255, 255,
    ]);
    // Four pixels' worth for a row of six: the decoder would leave two black.
    const row = {
      width: 6,
      height: 1,
      photometric: 1,
      samples: [],
      compression: 5,
    };
    expect(
      await refusal({ ...row, chunks: [lzw(Uint8Array.from([1, 2, 3, 4]))] })
    ).toBe('unreadable');
    expect(await refusal({ ...row, chunks: [lzw(new Uint8Array(8))] })).toBe(
      'unreadable'
    );
    expect(
      (
        await decode([
          { ...row, chunks: [lzw(Uint8Array.from([1, 2, 3, 4, 5, 6]))] },
        ])
      ).pixels
    ).toEqual(
      [1, 2, 3, 4, 5, 6].flatMap((value) => [value, value, value, 255])
    );
  });

  test('bounds each strip to its own rows, not the rest of the page', async () => {
    // Two rows of two, one row a strip: a first strip holding both rows would be
    // overwritten by the second rather than refused.
    const page = {
      width: 2,
      height: 2,
      photometric: 1,
      samples: [],
      rowsPerStrip: 1,
    };
    const deflate = (values: number[]) =>
      new Uint8Array(deflateSync(Uint8Array.from(values)));
    expect(
      await refusal({
        ...page,
        compression: 8,
        chunks: [deflate([10, 20, 30, 40]), deflate([50, 60])],
      })
    ).toBe('unreadable');
    expect(
      await refusal({
        ...page,
        compression: 32_773,
        chunks: [
          Uint8Array.from([3, 10, 20, 30, 40]),
          Uint8Array.from([1, 50, 60]),
        ],
      })
    ).toBe('unreadable');
    expect(
      (
        await decode([
          {
            ...page,
            compression: 8,
            chunks: [deflate([10, 20]), deflate([50, 60])],
          },
        ])
      ).pixels
    ).toEqual([10, 20, 50, 60].flatMap((value) => [value, value, value, 255]));
  });

  test('refuses LZW in the pre-1992 coding', async () => {
    expect(
      await refusal({
        ...grey,
        compression: 5,
        chunks: [Uint8Array.from([0, 1, 0, 0])],
      })
    ).toBe('unreadable');
  });

  test.each([
    [
      'BigTIFF',
      () =>
        tiffBytes([{ width: 1, height: 1, photometric: 1, samples: [0] }], {
          version: 43,
        }),
    ],
    [
      'a truncated file',
      () =>
        tiffBytes([
          { width: 1, height: 1, photometric: 1, samples: [0] },
        ]).slice(0, 10),
    ],
    ['no pages', () => tiffBytes([])],
    ['header only', () => Uint8Array.from([0x49, 0x49, 42, 0, 8, 0, 0, 0])],
    [
      'no width',
      () =>
        tiffBytes([
          { width: 1, height: 1, photometric: 1, samples: [0], omit: [256] },
        ]),
    ],
    [
      'no strip offsets',
      () =>
        tiffBytes([
          { width: 1, height: 1, photometric: 1, samples: [0], omit: [273] },
        ]),
    ],
    [
      'width as a byte list',
      () =>
        tiffBytes([
          {
            width: 1,
            height: 1,
            photometric: 1,
            samples: [0],
            tags: [{ tag: 256, type: 5, values: [1] }],
          },
        ]),
    ],
  ])('is unreadable: %s', async (_, make) => {
    expect(await failure(readTiff(bufferOf(make())))).toBe('unreadable');
  });

  test('reads tags stored as bytes', async () => {
    const decoded = await decode([
      {
        width: 2,
        height: 1,
        photometric: 1,
        samples: [3, 4],
        tags: [{ tag: 262, type: BYTE, values: [1] }],
      },
    ]);
    expect(decoded.pixels).toEqual([3, 3, 3, 255, 4, 4, 4, 255]);
  });
});

describe('decodeTiff, in a worker', () => {
  const page = tiffBytes([
    { width: 2, height: 2, samplesPerPixel: 3, photometric: 2, samples: RGB },
  ]);

  test('decodes, and takes the buffer', async () => {
    const buffer = bufferOf(page);
    const decoded = await decodeTiff(buffer);
    expect(buffer.byteLength).toBe(0);
    expect([...decoded.rgba]).toEqual(RGB_AS_RGBA);
    expect(decoded).toMatchObject({ width: 2, height: 2, orientation: 1 });
  });

  test('passes a refusal back as the file’s', async () => {
    const broken = Uint8Array.from([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
    expect(await failure(decodeTiff(bufferOf(broken)))).toBe('unreadable');
  });

  test('stops at an abort, with its reason', async () => {
    const controller = new AbortController();
    const decoding = decodeTiff(bufferOf(page), controller.signal);
    const reason = new Error('stopped');
    controller.abort(reason);
    expect(await decoding.catch((error: unknown) => error)).toBe(reason);
    const aborted = AbortSignal.abort(reason);
    expect(
      await decodeTiff(bufferOf(page), aborted).catch((e: unknown) => e)
    ).toBe(reason);
  });
});

describe('orientation', () => {
  const page = { width: 2, height: 1, photometric: 1, samples: [1, 2] };
  const orientationOf = async (orientation?: number) =>
    (await readTiff(bufferOf(tiffBytes([{ ...page, orientation }]))))
      .orientation;

  test('is read from the page, and 1 when absent or out of range', async () => {
    expect(await orientationOf()).toBe(1);
    expect(await orientationOf(6)).toBe(6);
    expect(await orientationOf(9)).toBe(1);
    expect(await orientationOf(0)).toBe(1);
  });

  /** Where the stored image's corners land on the canvas. */
  const corners = (orientation: number, width: number, height: number) => {
    const { canvas, matrix } = orientationTransform(orientation, {
      width,
      height,
    });
    const [a, b, c, d, e, f] = matrix;
    const at = (x: number, y: number) => [a * x + c * y + e, b * x + d * y + f];
    return {
      canvas,
      topLeft: at(0, 0),
      topRight: at(width, 0),
      bottomLeft: at(0, height),
    };
  };

  // The stored 4 x 2 image's top-left, top-right and bottom-left corners as
  // each EXIF orientation displays them.
  test.each([
    [1, { width: 4, height: 2 }, [0, 0], [4, 0], [0, 2]],
    [2, { width: 4, height: 2 }, [4, 0], [0, 0], [4, 2]],
    [3, { width: 4, height: 2 }, [4, 2], [0, 2], [4, 0]],
    [4, { width: 4, height: 2 }, [0, 2], [4, 2], [0, 0]],
    [5, { width: 2, height: 4 }, [0, 0], [0, 4], [2, 0]],
    [6, { width: 2, height: 4 }, [2, 0], [2, 4], [0, 0]],
    [7, { width: 2, height: 4 }, [2, 4], [2, 0], [0, 4]],
    [8, { width: 2, height: 4 }, [0, 4], [0, 0], [2, 4]],
  ])(
    'orientation %p draws upright',
    (orientation, canvas, topLeft, topRight, bottomLeft) => {
      expect(corners(orientation, 4, 2)).toEqual({
        canvas,
        topLeft,
        topRight,
        bottomLeft,
      });
    }
  );
});
