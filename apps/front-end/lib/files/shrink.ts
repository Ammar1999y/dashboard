import type { DecodedTiff } from './tiff';

import { canvasToPng, scaledSize } from './render-svg';

/**
 * Decoded pixels of a JPEG, PNG, WebP or HEIC the tab takes. Above the
 * server's limit the image is drawn down in the browser first; this bounds
 * what the browser may be asked to decode.
 */
export const MAX_RASTER_PIXELS = 100_000_000;

interface Size {
  width: number;
  height: number;
}

/**
 * One large decode at a time: a few of them side by side (pickers and the
 * editor prepare their files independently) are what exhausts a tab's
 * memory, not any one.
 */
let queue: Promise<unknown> = Promise.resolve();

/** Runs `task` once every earlier one has settled, whatever became of them. */
export function exclusively<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => null);
  return run;
}

type Matrix = readonly [number, number, number, number, number, number];

/**
 * The canvas transform that draws a `width` × `height` image stored under
 * TIFF/EXIF `orientation` upright, and the canvas it needs.
 */
export function orientationTransform(
  orientation: number,
  { width, height }: Size
): { canvas: Size; matrix: Matrix } {
  const turned = orientation >= 5 && orientation <= 8;
  const canvas = turned ? { width: height, height: width } : { width, height };
  const matrices: Readonly<Record<number, Matrix>> = {
    2: [-1, 0, 0, 1, width, 0],
    3: [-1, 0, 0, -1, width, height],
    4: [1, 0, 0, -1, 0, height],
    5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, height, 0],
    7: [0, -1, -1, 0, height, width],
    8: [0, -1, 1, 0, 0, width],
  };
  return { canvas, matrix: matrices[orientation] ?? [1, 0, 0, 1, 0, 0] };
}

/** `source` drawn at `size`, turned upright, and encoded; the bitmap is released either way. */
async function bitmapToPng(
  source: ImageBitmap,
  size: Size,
  orientation = 1
): Promise<Blob> {
  try {
    const { canvas: canvasSize, matrix } = orientationTransform(
      orientation,
      size
    );
    const canvas = document.createElement('canvas');
    canvas.width = canvasSize.width;
    canvas.height = canvasSize.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no 2D canvas context');
    context.imageSmoothingQuality = 'high';
    context.setTransform(...matrix);
    // Scaled here as well: a browser that ignores the resize options hands
    // back the bitmap at full size.
    context.drawImage(source, 0, 0, size.width, size.height);
    return await canvasToPng(canvas);
  } finally {
    source.close();
  }
}

function loadImage(image: HTMLImageElement, url: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    image.addEventListener('load', () => resolve(), { once: true });
    image.addEventListener(
      'error',
      () => reject(new Error('the browser cannot read the image')),
      { once: true }
    );
    image.src = url;
  });
}

/**
 * `file` as a PNG at most `maxEdge` long, upright. The bitmap comes from an
 * `<img>`, never the Blob: Safari's `createImageBitmap` drops a Blob's EXIF
 * orientation (WebKit bug 237895). Only the width is asked for, so a bitmap
 * turned differently from the element shows in its shape and is refused
 * rather than stored sideways.
 *
 * Rejects with a plain `Error` on anything the browser cannot do.
 */
export async function shrinkRaster(file: Blob, maxEdge: number): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await loadImage(image, url);
    const drawn = { width: image.naturalWidth, height: image.naturalHeight };
    if (!(drawn.width > 0 && drawn.height > 0))
      throw new Error('the image has no size');
    const target = scaledSize(drawn.width, drawn.height, maxEdge);
    const bitmap = await createImageBitmap(image, {
      resizeWidth: target.width,
      resizeQuality: 'high',
    });
    const expectedHeight = (bitmap.width * drawn.height) / drawn.width;
    if (Math.abs(bitmap.height - expectedHeight) > 1) {
      bitmap.close();
      throw new Error('the bitmap is turned differently from the image');
    }
    return await bitmapToPng(bitmap, target);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Decoded TIFF pixels as an upright PNG at most `maxEdge` long, resized on the way into a bitmap. */
export async function pixelsToPng(
  { width, height, rgba, orientation }: DecodedTiff,
  maxEdge: number
): Promise<Blob> {
  const target = scaledSize(width, height, maxEdge);
  const bitmap = await createImageBitmap(
    new ImageData(rgba, width, height),
    target.width < width
      ? {
          resizeWidth: target.width,
          resizeHeight: target.height,
          resizeQuality: 'high',
        }
      : undefined
  );
  return bitmapToPng(bitmap, target, orientation);
}
