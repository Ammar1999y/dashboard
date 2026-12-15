import type * as UtifModule from 'utif2';

import { MIB } from '@app/shared/validation/constants';

type Utif = typeof UtifModule;

/**
 * Pixels of a TIFF's first page decoded in the tab. The decoder holds the
 * file, the raw samples and an RGBA copy at once, so the limit is lower than
 * the one for formats the browser decodes natively.
 */
export const MAX_TIFF_PIXELS = 50_000_000;

/** One tile, which the decoder allocates beside the page; a real one is a few hundred KiB. */
const MAX_TILE_BYTES = 64 * MIB;
/** Strips or tiles of one page: their offsets are read into arrays. */
const MAX_CHUNKS = 1 << 20;

export type TiffFailure = 'unreadable' | 'too-many-pixels' | 'timed-out';

/** Why a TIFF was not decoded. Callers branch on `reason`, never on the text. */
export class TiffError extends Error {
  constructor(
    public reason: TiffFailure,
    cause?: unknown
  ) {
    super(reason, { cause });
    this.name = 'TiffError';
  }
}

export interface DecodedTiff {
  width: number;
  height: number;
  /** RGBA, 8 bits a channel, not premultiplied: what `ImageData` takes. */
  rgba: Uint8ClampedArray<ArrayBuffer>;
  /** The page's EXIF-style Orientation, 1 to 8; the decoder leaves the pixels as stored. */
  orientation: number;
}

/** What the decoding worker posts back. `failure: null` is the decoder's own failure, not the file's. */
export type TiffReply = { tiff: DecodedTiff } | { failure: TiffFailure | null };

/** The classic header (42) and BigTIFF's (43): both are TIFFs, only the first is read. */
export function isTiff(bytes: Uint8Array): boolean {
  const [a = 0, b = 0, c = 0, d = 0] = bytes;
  let version = 0;
  if (a === 0x49 && b === 0x49 && d === 0) version = c;
  else if (a === 0x4d && b === 0x4d && c === 0) version = d;
  return version === 42 || version === 43;
}

const isUtif = (value: unknown): value is Utif =>
  typeof value === 'object' &&
  value !== null &&
  typeof Reflect.get(value, 'decodeImage') === 'function' &&
  typeof Reflect.get(value, 'toRGBA8') === 'function';

/**
 * Fetched when the first TIFF is picked. The module is CommonJS, which the
 * bundlers expose either as the namespace itself or under `default`.
 */
async function loadUtif(): Promise<Utif> {
  const loaded: object = await import('utif2');
  const utif = [loaded, Reflect.get(loaded, 'default')].find(isUtif);
  if (!utif) throw new Error('utif2 did not load as a TIFF decoder');
  return utif;
}

const unreadable = () => new TiffError('unreadable');

const TAG = {
  subfileType: 254,
  width: 256,
  height: 257,
  bitsPerSample: 258,
  compression: 259,
  photometric: 262,
  fillOrder: 266,
  stripOffsets: 273,
  orientation: 274,
  samplesPerPixel: 277,
  rowsPerStrip: 278,
  stripByteCounts: 279,
  planar: 284,
  predictor: 317,
  colorMap: 320,
  tileWidth: 322,
  tileLength: 323,
  tileOffsets: 324,
  tileByteCounts: 325,
  inkSet: 332,
  extraSamples: 338,
  sampleFormat: 339,
  jpegTables: 347,
} as const;

const BYTE = 1;
const SHORT = 3;
const LONG = 4;
const UNDEFINED = 7;
const IFD = 13;
/** Bytes a value of each field type takes; an unknown type is read as bytes. */
const TYPE_BYTES: ReadonlyMap<number, number> = new Map([
  [3, 2],
  [4, 4],
  [5, 8],
  [8, 2],
  [9, 4],
  [10, 8],
  [11, 4],
  [12, 8],
  [13, 4],
  [16, 8],
  [17, 8],
  [18, 8],
]);
const MAX_IFDS = 64;
const MAX_IFD_ENTRIES = 4096;

interface Field {
  type: number;
  count: number;
  /** Where the values start. */
  at: number;
}

/** One page's tags, read by this module only: the decoder is handed what was checked here. */
class Directory {
  constructor(
    private view: DataView,
    private little: boolean,
    private fields: ReadonlyMap<number, Field>
  ) {}

  /** A numeric tag's values, at most `max` of them. A tag stated past the file or as another type is unreadable. */
  list(tag: number, max = MAX_CHUNKS, read = max): number[] | undefined {
    const field = this.fields.get(tag);
    if (!field) return undefined;
    const { view, little } = this;
    const { type, count, at } = field;
    const size = TYPE_BYTES.get(type) ?? 1;
    if (count > max || at + count * size > view.byteLength) throw unreadable();
    const values: number[] = [];
    for (let index = 0; index < Math.min(count, read); index += 1) {
      const offset = at + index * size;
      if (type === BYTE || type === UNDEFINED)
        values.push(view.getUint8(offset));
      else if (type === SHORT) values.push(view.getUint16(offset, little));
      else if (type === LONG || type === IFD)
        values.push(view.getUint32(offset, little));
      else throw unreadable();
    }
    return values;
  }

  /** A numeric tag's first value. */
  one(tag: number): number | undefined {
    const field = this.fields.get(tag);
    if (!field || field.count === 0) return undefined;
    return this.list(tag, Infinity, 1)?.[0];
  }

  /** A byte tag's values, in place. */
  bytes(tag: number): Uint8Array | undefined {
    const field = this.fields.get(tag);
    if (!field) return undefined;
    if (
      (field.type !== UNDEFINED && field.type !== BYTE) ||
      field.at + field.count > this.view.byteLength
    )
      throw unreadable();
    return new Uint8Array(this.view.buffer, field.at, field.count);
  }
}

/** A directory's entries, with the offset of the next directory's pointer. */
function readDirectory(view: DataView, little: boolean, offset: number) {
  if (offset + 2 > view.byteLength) throw unreadable();
  const count = view.getUint16(offset, little);
  const end = offset + 2 + count * 12;
  if (count > MAX_IFD_ENTRIES || end + 4 > view.byteLength) throw unreadable();
  const fields = new Map<number, Field>();
  for (let entry = offset + 2; entry < end; entry += 12) {
    const type = view.getUint16(entry + 2, little);
    const values = view.getUint32(entry + 4, little);
    const at =
      values * (TYPE_BYTES.get(type) ?? 1) <= 4
        ? entry + 8
        : view.getUint32(entry + 8, little);
    fields.set(view.getUint16(entry, little), { type, count: values, at });
  }
  return { directory: new Directory(view, little, fields), next: end };
}

/**
 * The first full-resolution page of the main chain, else its first page.
 * Only that chain is walked: the decoder never parses a directory itself, so
 * SubIFDs, Exif, MakerNotes and private directories are never followed. A
 * chain that loops, leaves the file or is longer than a scan's is unreadable.
 */
function firstPage(view: DataView, little: boolean): Directory {
  const seen = new Set<number>();
  let offset = view.getUint32(4, little);
  let first: Directory | undefined;
  while (offset !== 0) {
    if (seen.has(offset) || seen.size >= MAX_IFDS) throw unreadable();
    seen.add(offset);
    const { directory, next } = readDirectory(view, little, offset);
    first ??= directory;
    // `NewSubfileType` bit 0 marks a reduced-resolution copy of another page.
    if (((directory.one(TAG.subfileType) ?? 0) & 1) === 0) return directory;
    offset = view.getUint32(next, little);
  }
  if (!first) throw unreadable();
  return first;
}

const COMPRESSION = {
  none: 1,
  lzw: 5,
  jpeg: 7,
  deflate: 8,
  deflateLegacy: 32_946,
  packBits: 32_773,
} as const;

const PHOTOMETRIC = {
  whiteIsZero: 0,
  blackIsZero: 1,
  rgb: 2,
  palette: 3,
  cmyk: 5,
  yCbCr: 6,
} as const;

/** ExtraSamples: what the samples past the color model's hold. */
const ASSOCIATED_ALPHA = 1;
const UNASSOCIATED_ALPHA = 2;

/** Bit depths the decoder converts for each one-sample grey model; any other it returns blank. */
const GREY_DEPTHS: ReadonlyMap<number, ReadonlySet<number>> = new Map([
  [PHOTOMETRIC.whiteIsZero, new Set([1, 4, 8, 16])],
  [PHOTOMETRIC.blackIsZero, new Set([1, 2, 8, 16])],
]);
const PALETTE_DEPTHS: ReadonlySet<number> = new Set([1, 2, 4, 8]);
/** Channels of the widest accepted model, CMYK and alpha. */
const MAX_SAMPLES = 5;

interface Model {
  photometric: number;
  bits: number;
  samples: number;
  /** ExtraSamples' first value when there is an alpha channel. */
  alpha?: number;
}

/**
 * The color model, depth and channel combinations the decoder converts
 * correctly, each one pinned by a pixel test. It returns a buffer, blank or
 * with the alpha dropped, for the rest, rather than failing.
 */
function readModel(page: Directory, compression: number): Model {
  const samples = page.one(TAG.samplesPerPixel) ?? 1;
  // Bounded first: the per-sample tags below are read up to this count.
  if (samples < 1 || samples > MAX_SAMPLES) throw unreadable();
  /** A per-sample tag: one value for every sample, or one for them all. */
  const perSample = (tag: number, fallback: number) => {
    const values = page.list(tag, samples) ?? [fallback];
    if (values.length !== 1 && values.length !== samples) throw unreadable();
    return values;
  };
  const depths = perSample(TAG.bitsPerSample, 1);
  const [bits = 1] = depths;
  if (depths.some((depth) => depth !== bits)) throw unreadable();
  const photometric =
    page.one(TAG.photometric) ??
    (bits === 1 ? PHOTOMETRIC.whiteIsZero : PHOTOMETRIC.rgb);
  const formats = perSample(TAG.sampleFormat, 1);
  const extra = page.list(TAG.extraSamples, samples) ?? [];
  const planar = page.one(TAG.planar) ?? 1;
  // Signed or floating-point samples, or each channel in a plane of its own,
  // which the decoder reads as unsigned and interleaved.
  if (formats.some((format) => format !== 1) || (planar !== 1 && samples > 1))
    throw unreadable();
  // Bit order within a byte, which the decoder honours only for fax codings.
  if ((page.one(TAG.fillOrder) ?? 1) !== 1) throw unreadable();

  const withAlpha = (base: number, allowed: readonly number[]) => {
    if (samples === base && extra.length === 0) return undefined;
    const [alpha = 0] = extra;
    if (samples === base + 1 && extra.length === 1 && allowed.includes(alpha))
      return alpha;
    throw unreadable();
  };
  const model = (alpha?: number): Model => ({
    photometric,
    bits,
    samples,
    ...(alpha !== undefined && { alpha }),
  });

  if (compression === COMPRESSION.jpeg) {
    // The JPEG decoder turns each frame to RGB itself.
    if (
      bits !== 8 ||
      samples !== 3 ||
      extra.length > 0 ||
      (photometric !== PHOTOMETRIC.rgb && photometric !== PHOTOMETRIC.yCbCr)
    )
      throw unreadable();
    return model();
  }
  const greyDepths = GREY_DEPTHS.get(photometric);
  if (greyDepths) {
    if (samples !== 1 || extra.length > 0 || !greyDepths.has(bits))
      throw unreadable();
    return model();
  }
  if (photometric === PHOTOMETRIC.palette) {
    if (samples !== 1 || extra.length > 0 || !PALETTE_DEPTHS.has(bits))
      throw unreadable();
    return model();
  }
  if (photometric === PHOTOMETRIC.rgb && (bits === 8 || bits === 16))
    return model(withAlpha(3, [ASSOCIATED_ALPHA, UNASSOCIATED_ALPHA]));
  // Premultiplied CMYK would need unpremultiplying before conversion.
  if (bits === 8 && photometric === PHOTOMETRIC.cmyk) {
    if ((page.one(TAG.inkSet) ?? 1) !== 1) throw unreadable();
    return model(withAlpha(4, [UNASSOCIATED_ALPHA]));
  }
  throw unreadable();
}

interface ChunkShape {
  width: number;
  /** Rows of the page the chunk covers. */
  rows: number;
  /** Rows a JPEG frame may hold: the decoder drops a padded last strip's surplus rows. */
  maxRows: number;
  /** Bytes the chunk decodes to. */
  bytes: number;
}

interface Chunks {
  offsets: number[];
  counts: number[];
  shape: (index: number) => ChunkShape;
  rowBytes: (width: number) => number;
  /** The layout's tags, as the decoder reads them. */
  tags: Record<string, number[]>;
}

const roundUp = (value: number, step: number) => Math.ceil(value / step) * step;

interface Layout {
  count: number;
  shape: Chunks['shape'];
  /** The layout's own tags and the ones its offsets and byte counts go under. */
  tags: Record<string, number[]>;
  offsetsTag: number;
  countsTag: number;
}

/**
 * Tiles a multiple of 16 that fit within the page rounded up to one: the
 * decoder allocates a tile's buffer from its stated size.
 */
function tileLayout(
  page: Directory,
  rowBytes: Chunks['rowBytes'],
  { width, height }: { width: number; height: number }
): Layout | undefined {
  const across = page.one(TAG.tileWidth);
  const down = page.one(TAG.tileLength);
  if (across === undefined && down === undefined) return undefined;
  if (
    !across ||
    !down ||
    across % 16 !== 0 ||
    down % 16 !== 0 ||
    across > roundUp(width, 16) ||
    down > roundUp(height, 16) ||
    rowBytes(across) * down > MAX_TILE_BYTES
  )
    throw unreadable();
  const tile: ChunkShape = {
    width: across,
    rows: down,
    maxRows: down,
    bytes: rowBytes(across) * down,
  };
  return {
    count: Math.ceil(width / across) * Math.ceil(height / down),
    shape: () => tile,
    tags: { t322: [across], t323: [down] },
    offsetsTag: TAG.tileOffsets,
    countsTag: TAG.tileByteCounts,
  };
}

function stripLayout(
  page: Directory,
  rowBytes: Chunks['rowBytes'],
  { width, height }: { width: number; height: number }
): Layout {
  const rowsPerStrip = Math.min(page.one(TAG.rowsPerStrip) ?? height, height);
  if (rowsPerStrip < 1) throw unreadable();
  return {
    count: Math.ceil(height / rowsPerStrip),
    shape: (index) => {
      const rows = Math.min(rowsPerStrip, height - index * rowsPerStrip);
      return {
        width,
        rows,
        maxRows: rowsPerStrip,
        bytes: rows * rowBytes(width),
      };
    },
    tags: { t278: [rowsPerStrip] },
    offsetsTag: TAG.stripOffsets,
    countsTag: TAG.stripByteCounts,
  };
}

/** Strips or tiles, with the geometry checked against the page and the file. */
function readChunks(
  page: Directory,
  model: Model,
  size: { width: number; height: number },
  fileBytes: number
): Chunks {
  const rowBytes = (span: number) =>
    Math.ceil((span * model.bits * model.samples) / 8);
  const layout =
    tileLayout(page, rowBytes, size) ?? stripLayout(page, rowBytes, size);
  if (layout.count > MAX_CHUNKS) throw unreadable();
  const offsets = page.list(layout.offsetsTag, layout.count);
  const counts = page.list(layout.countsTag, layout.count);
  if (offsets?.length !== layout.count || counts?.length !== layout.count)
    throw unreadable();
  for (const [index, offset] of offsets.entries()) {
    const count = counts[index] ?? 0;
    if (count === 0 || offset + count > fileBytes) throw unreadable();
  }
  return {
    offsets,
    counts,
    shape: layout.shape,
    rowBytes,
    tags: {
      ...layout.tags,
      [`t${layout.offsetsTag}`]: offsets,
      [`t${layout.countsTag}`]: counts,
    },
  };
}

/** Bytes PackBits data unpacks to, reading it as the decoder does; a run past the chunk's end is unreadable. */
function packBitsLength(bytes: Uint8Array, start: number, end: number) {
  let length = 0;
  let at = start;
  while (at < end) {
    const header = bytes[at] ?? 0;
    at += 1;
    if (header < 128) {
      length += header + 1;
      at += header + 1;
    } else if (header > 128) {
      length += 257 - header;
      at += 1;
    }
  }
  if (at > end) throw unreadable();
  return length;
}

/**
 * Bytes a zlib stream inflates to, stopping as soon as it passes `limit`: the
 * decoder inflates a chunk whole before it checks the size. Stricter than the
 * decoder, which skips the checksum. Where the browser cannot inflate, the
 * file is refused rather than inflated unchecked.
 */
async function inflatedLength(bytes: Uint8Array<ArrayBuffer>, limit: number) {
  if (typeof DecompressionStream !== 'function') throw unreadable();
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('deflate'))
    .getReader();
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return length;
      length += value.byteLength;
      if (length > limit) throw unreadable();
    }
  } catch (error) {
    throw error instanceof TiffError
      ? error
      : new TiffError('unreadable', error);
  } finally {
    reader.cancel().catch(() => null);
  }
}

interface JpegScan {
  frame?: {
    precision: number;
    height: number;
    width: number;
    ids: number[];
    sampling: number[];
  };
  /** The Adobe segment's color transform, when there is one. */
  adobeTransform?: number;
}

const SOI = 0xd8;
const SOS = 0xda;
const EOI = 0xd9;
const APP14 = 0xee;
/** Baseline, extended and progressive Huffman frames: the ones the JPEG decoder reads. */
const HUFFMAN_FRAMES: ReadonlySet<number> = new Set([0xc0, 0xc1, 0xc2]);
const isFrame = (marker: number) =>
  marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);

/** The markers of a JPEG stream up to its scan: its frame header and any Adobe segment. */
function scanJpeg(bytes: Uint8Array, start: number, end: number): JpegScan {
  if (bytes[start] !== 0xff || bytes[start + 1] !== SOI) throw unreadable();
  const scan: JpegScan = {};
  let at = start + 2;
  while (at + 4 <= end) {
    if (bytes[at] !== 0xff) throw unreadable();
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === SOS || marker === EOI) break;
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0);
    if (length < 2 || at + 2 + length > end) throw unreadable();
    const body = at + 4;
    if (isFrame(marker)) {
      const components = bytes[body + 5] ?? 0;
      if (
        !HUFFMAN_FRAMES.has(marker) ||
        scan.frame ||
        length < 8 + components * 3
      )
        throw unreadable();
      const ids: number[] = [];
      const sampling: number[] = [];
      for (let index = 0; index < components; index += 1) {
        const component = body + 6 + index * 3;
        ids.push(bytes[component] ?? 0);
        sampling.push(bytes[component + 1] ?? 0);
      }
      scan.frame = {
        precision: bytes[body] ?? 0,
        height: ((bytes[body + 1] ?? 0) << 8) | (bytes[body + 2] ?? 0),
        width: ((bytes[body + 3] ?? 0) << 8) | (bytes[body + 4] ?? 0),
        ids,
        sampling,
      };
    }
    const adobe = [0x41, 0x64, 0x6f, 0x62, 0x65];
    if (
      marker === APP14 &&
      length >= 14 &&
      adobe.every((byte, index) => bytes[body + index] === byte)
    )
      scan.adobeTransform = bytes[body + 11];
    at += 2 + length;
  }
  return scan;
}

/** Component ids 'R', 'G', 'B', which the JPEG decoder reads as untransformed RGB. */
const RGB_IDS = [0x52, 0x47, 0x42];

/**
 * Each JPEG chunk's frame matches the chunk the decoder writes it into, and
 * its color transform matches the page's model: the decoder sizes its buffers
 * from the frame, and converts or not by the frame's own markers.
 */
function checkJpegChunk(
  bytes: Uint8Array,
  tables: JpegScan,
  start: number,
  end: number,
  expected: ChunkShape,
  photometric: number
) {
  const { frame, adobeTransform = tables.adobeTransform } = scanJpeg(
    bytes,
    start,
    end
  );
  if (
    !frame ||
    frame.precision !== 8 ||
    frame.ids.length !== 3 ||
    frame.width !== expected.width ||
    frame.height < expected.rows ||
    frame.height > expected.maxRows ||
    frame.sampling.some((factors) => {
      const across = factors >> 4;
      const down = factors & 15;
      return across < 1 || across > 4 || down < 1 || down > 4;
    })
  )
    throw unreadable();
  const transformed =
    adobeTransform === undefined
      ? !RGB_IDS.every((id, index) => frame.ids[index] === id)
      : adobeTransform !== 0;
  if (transformed !== (photometric === PHOTOMETRIC.yCbCr)) throw unreadable();
}

/**
 * Checks every chunk's data against what the decoder will make of it, before
 * it runs: what each inflates or unpacks to must fill its place without
 * overflowing it (the decoder drops an oversized chunk and leaves a short one
 * blank), uncompressed data must be there whole, and LZW must be the current
 * coding, which the decoder reads wrongly otherwise.
 */
async function checkChunkData(
  bytes: Uint8Array<ArrayBuffer>,
  chunks: Chunks,
  compression: number,
  photometric: number,
  jpegTables: Uint8Array | undefined
) {
  const tables = jpegTables ? scanJpeg(jpegTables, 0, jpegTables.length) : {};
  for (const [index, offset] of chunks.offsets.entries()) {
    const end = offset + (chunks.counts[index] ?? 0);
    const shape = chunks.shape(index);
    if (compression === COMPRESSION.jpeg)
      checkJpegChunk(bytes, tables, offset, end, shape, photometric);
    else if (
      (await chunkLength(bytes, offset, end, compression, shape.bytes)) !==
      shape.bytes
    )
      throw unreadable();
  }
}

/**
 * Bytes a chunk decodes to, as the decoder will decode it, counted up to just
 * past `expected`. Each chunk must decode to exactly its own rows: the decoder
 * leaves a short one blank, and lets a long one spill into the next chunk's
 * place or drops it.
 */
async function chunkLength(
  bytes: Uint8Array<ArrayBuffer>,
  offset: number,
  end: number,
  compression: number,
  expected: number
): Promise<number> {
  const count = end - offset;
  switch (compression) {
    case COMPRESSION.none: {
      // A lone strip is copied for the whole page whatever its count says,
      // and bytes past a strip's own are written where the next strip then
      // lands, or past the page: only a short count changes the image.
      if (count < expected) throw unreadable();
      return expected;
    }
    case COMPRESSION.packBits: {
      return packBitsLength(bytes, offset, end);
    }
    case COMPRESSION.deflate:
    case COMPRESSION.deflateLegacy: {
      if (count < 6) throw unreadable();
      return inflatedLength(bytes.subarray(offset, end), expected);
    }
    case COMPRESSION.lzw: {
      return lzwLength(bytes, offset, end, expected);
    }
    default: {
      throw unreadable();
    }
  }
}

const LZW_CLEAR = 256;
const LZW_END = 257;

/**
 * Bytes LZW data decodes to, following the decoder's own reading (MSB-first
 * codes, the width growing one code early, no width past 12) while tracking
 * only each table entry's length: linear in the input, whatever it expands
 * to. Two codings the decoder would read from a stale table are refused: data
 * that does not open with a clear code (the pre-1992 coding) and a clear code
 * followed by anything but a literal.
 */
function lzwLength(
  bytes: Uint8Array,
  start: number,
  end: number,
  limit: number
) {
  const lengths = new Uint32Array(4096).fill(1, 0, LZW_END + 1);
  let bit = start * 8;
  let width = 9;
  let next = LZW_END + 1;
  let previous = 0;
  let length = 0;
  const read = () => {
    const at = bit >>> 3;
    const word =
      ((bytes[at] ?? 0) << 16) |
      ((bytes[at + 1] ?? 0) << 8) |
      (bytes[at + 2] ?? 0);
    const code = (word >>> (24 - (bit & 7) - width)) & ((1 << width) - 1);
    bit += width;
    return code;
  };
  const add = (from: number) => {
    lengths[next] = (lengths[from] ?? 0) + 1;
    next += 1;
    if (width !== 12 && next + 1 === 1 << width) width += 1;
  };
  let opened = false;
  while (bit < end * 8) {
    let code = read();
    if (!opened && code !== LZW_CLEAR) throw unreadable();
    opened = true;
    if (code === LZW_END) break;
    if (code === LZW_CLEAR) {
      width = 9;
      next = LZW_END + 1;
      code = read();
      if (code === LZW_END) break;
      if (code >= LZW_CLEAR) throw unreadable();
      length += 1;
    } else if (code < next) {
      length += lengths[code] ?? 0;
      add(previous);
    } else {
      add(previous);
      length += lengths[next - 1] ?? 0;
    }
    previous = code;
    if (length > limit) throw unreadable();
  }
  return length;
}

/** The palette's 3 × 2^bits entries; the decoder reads past a shorter one as black. */
function readColorMap(page: Directory, model: Model) {
  if (model.photometric !== PHOTOMETRIC.palette) return undefined;
  const entries = 3 << model.bits;
  const colorMap = page.list(TAG.colorMap, entries);
  if (colorMap?.length !== entries) throw unreadable();
  return colorMap;
}

/** The decoder's CMYK path reads `window`, which a worker lacks; this is its conversion, with no ink profile. */
function cmykToRgba(data: Uint8Array, pixels: number, samples: number) {
  const rgba = new Uint8Array(pixels * 4);
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const at = pixel * samples;
    const key = (255 - (data[at + 3] ?? 0)) / 255;
    for (let channel = 0; channel < 3; channel += 1)
      rgba[pixel * 4 + channel] = Math.round(
        (255 - (data[at + channel] ?? 0)) * key
      );
    rgba[pixel * 4 + 3] = samples > 4 ? (data[at + 4] ?? 0) : 255;
  }
  return rgba;
}

/**
 * 16-bit premultiplied RGBA, the decoder's little-endian samples, as straight
 * 8-bit RGBA: undone before the reduction, which would lose most of a faint
 * pixel's color.
 */
function straightFrom16(data: Uint8Array, pixels: number) {
  const rgba = new Uint8Array(pixels * 4);
  const sample = (at: number) => (data[at] ?? 0) | ((data[at + 1] ?? 0) << 8);
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const at = pixel * 8;
    const alpha = sample(at + 6);
    for (let channel = 0; channel < 3; channel += 1) {
      const value = sample(at + channel * 2);
      rgba[pixel * 4 + channel] =
        alpha === 0
          ? 0
          : Math.min(65_535, Math.round((value * 65_535) / alpha)) >> 8;
    }
    rgba[pixel * 4 + 3] = alpha >> 8;
  }
  return rgba;
}

/** `ImageData` takes straight alpha; the decoder copies premultiplied samples as they are. */
function unpremultiply(rgba: Uint8Array) {
  for (let at = 0; at < rgba.length; at += 4) {
    const alpha = rgba[at + 3] ?? 0;
    if (alpha === 0 || alpha === 255) continue;
    for (let channel = at; channel < at + 3; channel += 1)
      rgba[channel] = Math.min(
        255,
        Math.round(((rgba[channel] ?? 0) * 255) / alpha)
      );
  }
}

/**
 * Decodes the first full-resolution page of a TIFF to RGBA. Only what this
 * module checked reaches the decoder: one page's color model, depth and
 * channels from the combinations it converts correctly, no compression, LZW,
 * Deflate, PackBits or JPEG, and strips or tiles whose geometry and data fit
 * the page. Everything else is refused before anything is allocated for it.
 * Rejects with a `TiffError`; a failure to fetch the decoder rejects as itself.
 *
 * Synchronous once the checks are done, and for a hostile LZW or JPEG stream
 * possibly long: the page runs it in a worker (`decodeTiff`).
 */
export async function readTiff(buffer: ArrayBuffer): Promise<DecodedTiff> {
  const utif = await loadUtif();
  try {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const little = bytes[0] === 0x49;
    if (view.byteLength < 8 || view.getUint16(2, little) !== 42)
      throw unreadable();

    const page = firstPage(view, little);
    const width = page.one(TAG.width);
    const height = page.one(TAG.height);
    if (!width || !height) throw unreadable();
    if (width * height > MAX_TIFF_PIXELS)
      throw new TiffError('too-many-pixels');
    const compression = page.one(TAG.compression) ?? COMPRESSION.none;
    const model = readModel(page, compression);
    const sampleBytes =
      Math.ceil((width * model.bits * model.samples) / 8) * height;

    const predictor = page.one(TAG.predictor) ?? 1;
    // Horizontal differencing, which the decoder undoes only on whole bytes.
    if (
      predictor !== 1 &&
      (predictor !== 2 ||
        compression === COMPRESSION.jpeg ||
        (model.bits !== 8 && model.bits !== 16))
    )
      throw unreadable();
    const chunks = readChunks(page, model, { width, height }, bytes.length);
    const colorMap = readColorMap(page, model);
    const jpegTables =
      compression === COMPRESSION.jpeg ? page.bytes(TAG.jpegTables) : undefined;
    await checkChunkData(
      bytes,
      chunks,
      compression,
      model.photometric,
      jpegTables
    );

    const ifd = {
      t256: [width],
      t257: [height],
      t258: Array.from({ length: model.samples }, () => model.bits),
      t259: [compression],
      t262: [model.photometric],
      t277: [model.samples],
      ...chunks.tags,
      ...(predictor === 2 && { t317: [predictor] }),
      ...(colorMap && { t320: colorMap }),
      ...(model.alpha !== undefined && { t338: [model.alpha] }),
      ...(jpegTables && { t347: jpegTables }),
    };
    // The decoder's types mark `data`, `width` and `height` required, which
    // `decodeImage` adds; given beforehand, it decodes nothing.
    const decoded = ifd as unknown as UtifModule.IFD;
    utif.decodeImage(buffer, decoded);
    if (
      !(decoded.data instanceof Uint8Array) ||
      decoded.data.length !== sampleBytes ||
      decoded.width !== width ||
      decoded.height !== height
    )
      throw unreadable();

    let rgba: Uint8Array;
    if (model.photometric === PHOTOMETRIC.cmyk)
      rgba = cmykToRgba(decoded.data, width * height, model.samples);
    else if (model.alpha === ASSOCIATED_ALPHA && model.bits === 16)
      rgba = straightFrom16(decoded.data, width * height);
    else {
      rgba = utif.toRGBA8(decoded);
      if (model.alpha === ASSOCIATED_ALPHA) unpremultiply(rgba);
    }
    const orientation = page.one(TAG.orientation) ?? 1;
    return {
      width,
      height,
      rgba:
        rgba.buffer instanceof ArrayBuffer
          ? new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length)
          : Uint8ClampedArray.from(rgba),
      orientation: orientation >= 1 && orientation <= 8 ? orientation : 1,
    };
  } catch (error) {
    // The decoder throws bare strings and numbers as well as errors.
    throw error instanceof TiffError
      ? error
      : new TiffError('unreadable', error);
  }
}
