import { deflateSync } from 'node:zlib';

/**
 * Minimal TIFF writer for tests: strips or tiles, in either byte order, with
 * the tags the decoder reads. Not a general encoder.
 */
export interface TiffPage {
  width: number;
  height: number;
  bitsPerSample?: number;
  samplesPerPixel?: number;
  /** 0 WhiteIsZero, 1 BlackIsZero, 2 RGB, 3 palette, 5 CMYK, 6 YCbCr. */
  photometric: number;
  /** Interleaved samples in reading order: 0 to 2^bits - 1; packed per row below 8 bits. */
  samples: readonly number[];
  /** 1 none, 5 LZW, 8 Deflate, 32773 PackBits; any other is written with `chunks`. */
  compression?: number;
  /** Each strip's or tile's stored bytes, replacing what `samples` would give. */
  chunks?: readonly Uint8Array[];
  /** ExtraSamples: 0 unspecified, 1 associated alpha, 2 unassociated alpha. */
  extraSamples?: number | readonly number[];
  /** 3 × 2^bits entries, 16 bits each: the reds, then the greens, then the blues. */
  colorMap?: readonly number[];
  /** 1 interleaved, 2 one plane per channel. */
  planar?: number;
  /** NewSubfileType: 1 marks a reduced-resolution copy. */
  subfileType?: number;
  /** Orientation, 1 to 8 as in EXIF. */
  orientation?: number;
  rowsPerStrip?: number;
  tile?: { width: number; height: number };
  /** Further tags, written as given. */
  tags?: readonly { tag: number; type: number; values: readonly number[] }[];
  /** Tags to leave out. */
  omit?: readonly number[];
}

interface Options {
  littleEndian?: boolean;
  /** Replaces the version word (42), as BigTIFF's 43 does. */
  version?: number;
}

export const BYTE = 1;
export const SHORT = 3;
export const LONG = 4;
export const UNDEFINED = 7;

const TYPE_BYTES: Readonly<Record<number, number>> = {
  [BYTE]: 1,
  [SHORT]: 2,
  [LONG]: 4,
  [UNDEFINED]: 1,
};

function packBits(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let at = 0; at < bytes.length; at += 128) {
    const run = bytes.subarray(at, at + 128);
    out.push(run.length - 1, ...run);
  }
  return Uint8Array.from(out);
}

/** One row's samples as stored: big-endian bits below 8, padded to a byte. */
function packRow(
  row: readonly number[],
  bits: number,
  u16: (n: number) => number[]
) {
  if (bits === 8) return row;
  if (bits === 16) return row.flatMap(u16);
  const out = new Uint8Array(Math.ceil((row.length * bits) / 8));
  for (const [index, value] of row.entries()) {
    const bit = index * bits;
    out[bit >> 3] = (out[bit >> 3] ?? 0) | (value << (8 - bits - (bit & 7)));
  }
  return [...out];
}

/** One strip's or tile's samples as stored, zero past the page's edge. */
function region(
  page: TiffPage,
  {
    left,
    top,
    columns,
    rows,
  }: { left: number; top: number; columns: number; rows: number },
  u16: (n: number) => number[]
) {
  const bits = page.bitsPerSample ?? 8;
  const channels = page.samplesPerPixel ?? 1;
  const out: number[] = [];
  for (let y = top; y < top + rows; y += 1) {
    const row: number[] = [];
    for (let x = left; x < left + columns; x += 1)
      for (let c = 0; c < channels; c += 1)
        row.push(
          y < page.height && x < page.width
            ? (page.samples[(y * page.width + x) * channels + c] ?? 0)
            : 0
        );
    out.push(...packRow(row, bits, u16));
  }
  return Uint8Array.from(out);
}

/** TIFF's LZW: MSB-first codes, the width growing one code early, a clear code before the table fills. */
export function lzw(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  let width = 9;
  const put = (code: number) => {
    buffer = (buffer << width) | code;
    bits += width;
    while (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
      buffer &= (1 << bits) - 1;
    }
  };
  let table = new Map<number, number>();
  let next = 258;
  put(256);
  let prefix = -1;
  for (const byte of bytes) {
    if (prefix < 0) {
      prefix = byte;
      continue;
    }
    const key = prefix * 256 + byte;
    const known = table.get(key);
    if (known !== undefined) {
      prefix = known;
      continue;
    }
    put(prefix);
    table.set(key, next);
    next += 1;
    if (next === 1 << width && width < 12) width += 1;
    if (next === 4094) {
      put(256);
      table = new Map();
      next = 258;
      width = 9;
    }
    prefix = byte;
  }
  if (prefix >= 0) {
    put(prefix);
    // The reader adds an entry for this code too, before it reads the end.
    next += 1;
    if (next === 1 << width && width < 12) width += 1;
  }
  put(257);
  if (bits > 0) out.push((buffer << (8 - bits)) & 0xff);
  return Uint8Array.from(out);
}

function encodeChunk(raw: Uint8Array, compression: number) {
  if (compression === 32_773) return packBits(raw);
  if (compression === 5) return lzw(raw);
  if (compression === 8) return new Uint8Array(deflateSync(raw));
  return raw;
}

export function tiffBytes(
  pages: readonly TiffPage[],
  { littleEndian = true, version = 42 }: Options = {}
): Uint8Array<ArrayBuffer> {
  const u16 = (value: number) =>
    littleEndian
      ? [value & 0xff, (value >> 8) & 0xff]
      : [(value >> 8) & 0xff, value & 0xff];
  const u32 = (value: number) =>
    littleEndian
      ? [...u16(value & 0xff_ff), ...u16(Math.floor(value / 0x1_00_00))]
      : [...u16(Math.floor(value / 0x1_00_00)), ...u16(value & 0xff_ff)];
  const encode = (type: number, values: readonly number[]) =>
    values.flatMap((value) =>
      type === SHORT ? u16(value) : type === LONG ? u32(value) : [value & 0xff]
    );

  const out: number[] = [
    ...(littleEndian ? [0x49, 0x49] : [0x4d, 0x4d]),
    ...u16(version),
    ...u32(8),
  ];
  let nextPointer = 4;

  for (const page of pages) {
    const samplesPerPixel = page.samplesPerPixel ?? 1;
    const compression = page.compression ?? 1;
    const tile = page.tile;
    const rowsPerStrip = page.rowsPerStrip ?? page.height;
    const areas = tile
      ? Array.from(
          {
            length:
              Math.ceil(page.width / tile.width) *
              Math.ceil(page.height / tile.height),
          },
          (_, index) => {
            const across = Math.ceil(page.width / tile.width);
            return {
              left: (index % across) * tile.width,
              top: Math.floor(index / across) * tile.height,
              columns: tile.width,
              rows: tile.height,
            };
          }
        )
      : Array.from(
          { length: Math.ceil(page.height / rowsPerStrip) },
          (_, index) => ({
            left: 0,
            top: index * rowsPerStrip,
            columns: page.width,
            rows: Math.min(rowsPerStrip, page.height - index * rowsPerStrip),
          })
        );
    // Samples short of the page (one for a page past a limit) are written as
    // they are, in one chunk: expanding them would build the whole page here.
    const complete =
      page.samples.length >= page.width * page.height * samplesPerPixel;
    const chunks =
      page.chunks ??
      (complete
        ? areas.map((area) => encodeChunk(region(page, area, u16), compression))
        : [
            encodeChunk(
              Uint8Array.from(
                packRow(page.samples, page.bitsPerSample ?? 8, u16)
              ),
              compression
            ),
          ]);

    const tags = new Map<number, { type: number; values: readonly number[] }>();
    const set = (tag: number, type: number, values: readonly number[]) =>
      tags.set(tag, { type, values });
    if (page.subfileType !== undefined) set(254, LONG, [page.subfileType]);
    set(256, LONG, [page.width]);
    set(257, LONG, [page.height]);
    set(
      258,
      SHORT,
      Array.from({ length: samplesPerPixel }, () => page.bitsPerSample ?? 8)
    );
    set(259, SHORT, [compression]);
    set(262, SHORT, [page.photometric]);
    if (page.orientation !== undefined) set(274, SHORT, [page.orientation]);
    set(277, SHORT, [samplesPerPixel]);
    set(284, SHORT, [page.planar ?? 1]);
    if (page.colorMap) set(320, SHORT, page.colorMap);
    if (page.extraSamples !== undefined)
      set(
        338,
        SHORT,
        typeof page.extraSamples === 'number'
          ? [page.extraSamples]
          : page.extraSamples
      );
    if (tile) {
      set(322, SHORT, [tile.width]);
      set(323, SHORT, [tile.height]);
      set(
        324,
        LONG,
        chunks.map(() => 0)
      );
      set(
        325,
        LONG,
        chunks.map((chunk) => chunk.length)
      );
    } else {
      set(
        273,
        LONG,
        chunks.map(() => 0)
      );
      set(278, LONG, [rowsPerStrip]);
      set(
        279,
        LONG,
        chunks.map((chunk) => chunk.length)
      );
    }
    for (const { tag, type, values } of page.tags ?? []) set(tag, type, values);
    for (const tag of page.omit ?? []) tags.delete(tag);

    const entries = [...tags.entries()].sort(([a], [b]) => a - b);
    const ifdStart = out.length;
    const extrasStart = ifdStart + 2 + entries.length * 12 + 4;
    const extras: number[] = [];
    const placed = new Map<number, number>();
    for (const [tag, { type, values }] of entries) {
      const size = values.length * (TYPE_BYTES[type] ?? 1);
      if (size <= 4) continue;
      placed.set(tag, extrasStart + extras.length);
      for (const byte of encode(type, values)) extras.push(byte);
      if (extras.length % 2 === 1) extras.push(0);
    }
    // Chunks follow the extras; their offsets are known only now.
    let chunkAt = extrasStart + extras.length;
    const offsets = chunks.map((chunk) => {
      const at = chunkAt;
      chunkAt += chunk.length;
      return at;
    });
    const offsetsTag = tile ? 324 : 273;
    const offsetsEntry = tags.get(offsetsTag);
    if (offsetsEntry) {
      offsetsEntry.values = offsets;
      const at = placed.get(offsetsTag);
      if (at !== undefined)
        extras.splice(
          at - extrasStart,
          offsets.length * 4,
          ...encode(LONG, offsets)
        );
    }

    const ifd = [
      ...u16(entries.length),
      ...entries.flatMap(([tag, { type, values }]) => {
        const at = placed.get(tag);
        const slot =
          at === undefined
            ? [...encode(type, values), 0, 0, 0, 0].slice(0, 4)
            : u32(at);
        return [...u16(tag), ...u16(type), ...u32(values.length), ...slot];
      }),
      ...u32(0),
    ];
    const pointer = u32(ifdStart);
    for (const [index, byte] of pointer.entries())
      out[nextPointer + index] = byte;
    nextPointer = ifdStart + ifd.length - 4;
    for (const byte of ifd) out.push(byte);
    for (const byte of extras) out.push(byte);
    for (const chunk of chunks) for (const byte of chunk) out.push(byte);
  }
  return Uint8Array.from(out);
}
