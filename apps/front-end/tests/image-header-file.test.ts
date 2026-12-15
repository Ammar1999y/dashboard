import { describe, expect, test } from 'bun:test';

import { MIB } from '@app/shared/validation/constants';
import { readFileHeader, readImageHeader } from '@/lib/files/image-header';

import {
  jpegHeader,
  pngHeader,
} from '@/components/dev/file-upload-lab/fixtures';

const LIMIT = 100_000_000;

const u32be = (n: number) =>
  Uint8Array.from([n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
const ascii = (text: string) =>
  Uint8Array.from([...text].map((c) => c.codePointAt(0) ?? 0));

/** A chunk with a zero CRC, as the fixtures write them. */
const pngChunk = (type: string, data = new Uint8Array(0)) => [
  u32be(data.length),
  ascii(type),
  data,
  new Uint8Array(4),
];

/** Signature and IHDR of `pngHeader`, then `chunks`. */
const pngWith = (
  width: number,
  height: number,
  ...chunks: BlobPart[][]
): BlobPart[] => [
  pngHeader(width, height).subarray(0, 33),
  ...chunks.flat(),
  ...pngChunk('IDAT'),
  ...pngChunk('IEND'),
];

/** Metadata the size of a camera's largest, past the head. */
const bigText = () => pngChunk('tEXt', new Uint8Array(MIB + 512));

/** APP1 segments past the head, then the frame header. */
function jpegPastHead(width: number, height: number): BlobPart[] {
  const segment = new Uint8Array(65_535 + 2);
  segment.set([0xff, 0xe1, 0xff, 0xff]);
  const count = Math.ceil(MIB / segment.length) + 1;
  return [
    Uint8Array.from([0xff, 0xd8]),
    ...Array.from({ length: count }, () => segment),
    jpegHeader(width, height).subarray(2),
  ];
}

/** `parts` as a file that counts how often it is read whole. */
function counted(parts: BlobPart[]) {
  const file = new File(parts, 'image');
  const reads = { whole: 0 };
  const read = file.arrayBuffer.bind(file);
  file.arrayBuffer = () => {
    reads.whole += 1;
    return read();
  };
  return { file, reads };
}

describe('readFileHeader', () => {
  test('answers as readImageHeader does for a file within the head', async () => {
    const bytes = pngHeader(4000, 3000);
    const { file, reads } = counted([bytes]);
    expect(await readFileHeader(file, LIMIT)).toEqual(readImageHeader(bytes));
    expect(reads.whole).toBe(0);
  });

  test('refuses a pixel bomb from its head, without reading the rest', async () => {
    const { file, reads } = counted(pngWith(20_000, 20_000, bigText()));
    expect(await readFileHeader(file, LIMIT)).toEqual({
      animated: false,
      size: { width: 20_000, height: 20_000 },
    });
    expect(reads.whole).toBe(0);
  });

  test('settles a JPEG from its head once the frame header is found', async () => {
    const { file, reads } = counted([
      jpegHeader(6000, 4000),
      new Uint8Array(MIB * 2),
    ]);
    expect((await readFileHeader(file, LIMIT))?.size).toEqual({
      width: 6000,
      height: 4000,
    });
    expect(reads.whole).toBe(0);
  });

  test('reads the whole JPEG when its frame header is past the head', async () => {
    const { file, reads } = counted(jpegPastHead(6000, 4000));
    expect((await readFileHeader(file, LIMIT))?.size).toEqual({
      width: 6000,
      height: 4000,
    });
    expect(reads.whole).toBe(1);
  });

  test('finds an animation past the head of a PNG', async () => {
    const acTL = pngChunk('acTL', Uint8Array.from([0, 0, 0, 2, 0, 0, 0, 0]));
    const { file, reads } = counted(pngWith(4000, 3000, bigText(), acTL));
    expect((await readFileHeader(file, LIMIT))?.animated).toBe(true);
    expect(reads.whole).toBe(1);
  });

  test('still refuses no-image bytes from the head', async () => {
    const { file, reads } = counted([ascii('GIF89a'), new Uint8Array(MIB * 2)]);
    expect(await readFileHeader(file, LIMIT)).toBeNull();
    expect(reads.whole).toBe(0);
  });
});
