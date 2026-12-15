import type { BucketType } from '@app/shared/validation/enums';

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { logLine } from '@/utils/log';

import { R2_PRIVATE_BUCKET, R2_PUBLIC_BUCKET } from './buckets';
import { R2_ENDPOINT } from './endpoint';
import { R2_PUBLIC_URL } from './public-url';

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;

const MAX_PRESIGNED_URL_EXPIRY = 604_800;
const MIN_PRESIGNED_URL_EXPIRY = 1;
const DEFAULT_PRESIGNED_URL_EXPIRY = 3600;

/** `DeleteObjects` refuses a call with more keys (`MalformedXML`). */
const DELETE_OBJECTS_MAX_KEYS = 1000;

const R2_NOT_CONFIGURED =
  'R2 is not configured. Please check environment variables.';

const validateR2Config = !!(
  R2_ACCOUNT_ID &&
  R2_ACCESS_KEY_ID &&
  R2_SECRET_ACCESS_KEY
);

/**
 * The deadlines the SDK does not have: its HTTP handler sets neither by
 * default, and `requestTimeout` only warns unless `throwOnRequestTimeout` is
 * set.
 *
 * `requestTimeout` covers the body upload too, so it must fit the largest object
 * written (`MAX_DOCUMENT_SIZE_MB`), and `maxAttempts` times it must stay under
 * the destructive media routes' declared `timeoutSeconds`.
 *
 * ⚠️ Neither bounds a response BODY: the handler clears its request timer when
 * the headers arrive, so R2 stalling mid-body would hang the call forever. Every
 * call therefore runs under `R2_CALL_DEADLINE_MS` (`bounded`), which also
 * covers the retries.
 */
const R2_CONNECTION_TIMEOUT_MS = 3000;
const R2_REQUEST_TIMEOUT_MS = 15_000;
const R2_MAX_ATTEMPTS = 3;
const R2_CALL_DEADLINE_MS =
  R2_MAX_ATTEMPTS * (R2_CONNECTION_TIMEOUT_MS + R2_REQUEST_TIMEOUT_MS);

const r2Client = new S3Client({
  endpoint:
    R2_ENDPOINT.state === 'valid'
      ? R2_ENDPOINT.origin
      : `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID || '',
    secretAccessKey: R2_SECRET_ACCESS_KEY || '',
  },
  forcePathStyle: true,
  // The signing scope Cloudflare documents; a location hint is not a region.
  region: 'auto',
  requestHandler: {
    connectionTimeout: R2_CONNECTION_TIMEOUT_MS,
    requestTimeout: R2_REQUEST_TIMEOUT_MS,
    throwOnRequestTimeout: true,
  },
  // Stated although they are the SDK defaults: every route timeout that reaches
  // R2 is sized on `maxAttempts`, and `uploadToR2` relies on the checksums.
  maxAttempts: R2_MAX_ATTEMPTS,
  requestChecksumCalculation: 'WHEN_SUPPORTED',
  responseChecksumValidation: 'WHEN_SUPPORTED',
});

/**
 * The visibilities this deployment can store, decided once from which bucket
 * names are configured. `lib/env.server.ts` enforces the combinations that make
 * sense; this only reports which halves exist.
 */
export const ENABLED_VISIBILITIES: ReadonlySet<BucketType> =
  new Set<BucketType>([
    ...(R2_PUBLIC_BUCKET ? (['public'] as const) : []),
    ...(R2_PRIVATE_BUCKET ? (['private'] as const) : []),
  ]);

export function isVisibilityEnabled(bucketType: BucketType): boolean {
  return ENABLED_VISIBILITIES.has(bucketType);
}

/**
 * Resolves a bucket, or refuses. `validateR2Config` covers the credentials only,
 * so without this an unset bucket reaches the SDK as `Bucket: undefined`.
 */
const getBucketName = (bucketType: BucketType): string => {
  const bucket = bucketType === 'public' ? R2_PUBLIC_BUCKET : R2_PRIVATE_BUCKET;
  if (!bucket)
    throw new Error(
      `R2 is not configured: ${
        bucketType === 'public' ? 'R2_PUBLIC_BUCKET' : 'R2_PRIVATE_BUCKET'
      } is unset.`
    );
  return bucket;
};

function assertR2Configured(): void {
  if (!validateR2Config) throw new Error(R2_NOT_CONFIGURED);
}

function configuredBucket(bucketType: BucketType): string {
  assertR2Configured();
  return getBucketName(bucketType);
}

class R2DeadlineError extends Error {
  constructor(cause: unknown) {
    super(`R2 call exceeded ${R2_CALL_DEADLINE_MS} ms`, { cause });
    this.name = 'TimeoutError';
  }
}

class R2AbortError extends Error {
  constructor(cause: unknown) {
    super('R2 call aborted by its caller', { cause });
    this.name = 'AbortError';
  }
}

/**
 * Runs one SDK call under `R2_CALL_DEADLINE_MS` and the caller's `signal`.
 * The deadline surfaces as a `TimeoutError`, like the SDK's own timeouts, so a
 * pass counting timeouts sees a stalled store; the caller's abort is an
 * `AbortError`, which the schedule reads as a stop, not a failure. Set here:
 * the SDK rethrows the attempt's own error once the signal has fired, such as
 * the socket's `ECONNRESET` for a body cut mid-read.
 */
async function bounded<T>(
  call: (abortSignal: AbortSignal) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const deadline = AbortSignal.timeout(R2_CALL_DEADLINE_MS);
  try {
    return await call(signal ? AbortSignal.any([signal, deadline]) : deadline);
  } catch (error) {
    if (signal?.aborted)
      throw error instanceof Error && error.name === 'AbortError'
        ? error
        : new R2AbortError(error);
    if (!deadline.aborted) throw error;
    throw new R2DeadlineError(error);
  }
}

/** A hex SHA-256 in the base64 form R2 takes and returns as `ChecksumSHA256`. */
export function checksumSha256Of(sha256Hex: string): string {
  return Buffer.from(sha256Hex, 'hex').toString('base64');
}

/**
 * Per-segment percent-encoding, for the two places a key travels inside a URL
 * or a header rather than as a request parameter: `x-amz-copy-source`, which
 * refuses a raw non-ASCII key, and the public URL.
 */
function encodeObjectKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

function errorField(error: unknown, field: string): unknown {
  return error && typeof error === 'object' && field in error
    ? Reflect.get(error, field)
    : undefined;
}

function httpStatusOf(error: unknown): number | undefined {
  const metadata = errorField(error, '$metadata');
  const status = errorField(metadata, 'httpStatusCode');
  return typeof status === 'number' ? status : undefined;
}

/** `HeadObject` on a missing key (`NotFound`), or `GetObject`/`CopyObject` on one (`NoSuchKey`). */
function isNotFoundError(error: unknown): boolean {
  const name = errorField(error, 'name');
  return (
    name === 'NotFound' || name === 'NoSuchKey' || httpStatusOf(error) === 404
  );
}

/** `PutObject` with `If-None-Match: *` against a key that already exists. */
export function isPreconditionFailedError(error: unknown): boolean {
  return (
    errorField(error, 'name') === 'PreconditionFailed' ||
    httpStatusOf(error) === 412
  );
}

export async function uploadToR2(params: {
  file: Buffer;
  key: string;
  bucketType: BucketType;
  contentType: string;
  cacheControl?: string;
  contentDisposition?: string;
  metadata?: Record<string, string>;
  /**
   * Hex SHA-256 of `file`, sent as the object's checksum: R2 verifies it on the
   * write and returns it on a later `HeadObject` (a copy does not inherit it).
   * Required, because `settleKeyCollision` reads it back to tell this client's
   * own retry from a foreign object at the same key.
   */
  sha256: string;
  /**
   * `If-None-Match: *`. A 412 is then either a bug or this client's own retry of
   * a write that committed and lost its response; `lib/media/upload.ts` decides
   * which.
   */
  ifNoneMatch?: boolean;
}): Promise<void> {
  const {
    file,
    key,
    bucketType,
    contentType,
    cacheControl,
    contentDisposition,
    metadata,
    sha256,
    ifNoneMatch,
  } = params;

  const bucket = configuredBucket(bucketType);

  await bounded((abortSignal) =>
    r2Client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: file,
        ContentType: contentType,
        CacheControl: cacheControl,
        ContentDisposition: contentDisposition,
        Metadata: metadata,
        ChecksumSHA256: checksumSha256Of(sha256),
        ...(ifNoneMatch && { IfNoneMatch: '*' }),
      }),
      { abortSignal }
    )
  );
}

export async function deleteFromR2(params: {
  key: string;
  bucketType: BucketType;
  /** Ends the call, retries included, when it fires. */
  signal?: AbortSignal;
}): Promise<void> {
  const { key, bucketType, signal } = params;

  const bucket = configuredBucket(bucketType);

  await bounded(
    (abortSignal) =>
      r2Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal,
      }),
    signal
  );
}

/**
 * Batch delete, chunked to the per-call ceiling.
 *
 * R2 reports a missing key as deleted, so a retry of a half-finished batch is
 * clean. `failed` carries the keys R2 refused inside an otherwise successful
 * call; a call that throws as a whole propagates, because then nothing about
 * the chunk is known.
 */
export async function deleteObjectsFromR2(params: {
  keys: readonly string[];
  bucketType: BucketType;
  /** Ends the chunk in flight, retries included, when it fires. */
  signal?: AbortSignal;
}): Promise<{ deleted: string[]; failed: string[] }> {
  const { keys, bucketType, signal } = params;
  const bucket = configuredBucket(bucketType);

  const deleted: string[] = [];
  const failed: string[] = [];
  for (let start = 0; start < keys.length; start += DELETE_OBJECTS_MAX_KEYS) {
    const chunk = keys.slice(start, start + DELETE_OBJECTS_MAX_KEYS);
    const result = await bounded(
      (abortSignal) =>
        r2Client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
          }),
          { abortSignal }
        ),
      signal
    );
    const errors = result.Errors ?? [];
    // An error entry without a `Key`, which the SDK's type permits, names no
    // object, so nothing in the chunk is confirmed deleted.
    if (errors.some((entry) => typeof entry.Key !== 'string')) {
      failed.push(...chunk);
      continue;
    }
    const refused = new Set(errors.map((entry) => entry.Key));
    for (const key of chunk) (refused.has(key) ? failed : deleted).push(key);
  }
  return { deleted, failed };
}

/**
 * Server-side copy, within a bucket or across the two.
 *
 * `replace` restates the object's headers (`MetadataDirective: REPLACE`); without
 * it R2 copies them verbatim. A cross-bucket copy MUST replace: an object's
 * `Cache-Control` belongs to the bucket it is in. `etag` is the new object's,
 * quoted like `ObjectHead.etag`.
 */
export async function copyFileInR2(params: {
  sourceKey: string;
  destinationKey: string;
  bucketType: BucketType;
  /** Defaults to `bucketType`: a copy within one bucket. */
  sourceBucketType?: BucketType;
  replace?: {
    contentType: string;
    cacheControl: string;
    contentDisposition?: string;
    metadata?: Record<string, string>;
  };
}): Promise<{ etag: string | null }> {
  const { sourceKey, destinationKey, bucketType, replace } = params;

  const bucket = configuredBucket(bucketType);
  const sourceBucket = getBucketName(params.sourceBucketType ?? bucketType);

  const copied = await bounded((abortSignal) =>
    r2Client.send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${sourceBucket}/${encodeObjectKey(sourceKey)}`,
        Key: destinationKey,
        ...(replace && {
          MetadataDirective: 'REPLACE',
          ContentType: replace.contentType,
          CacheControl: replace.cacheControl,
          ContentDisposition: replace.contentDisposition,
          Metadata: replace.metadata,
        }),
      }),
      { abortSignal }
    )
  );

  return { etag: copied.CopyObjectResult?.ETag ?? null };
}

export interface ObjectHead {
  contentLength: number | null;
  contentType: string | null;
  /** Quoted, as R2 returns it. The content MD5 for a single-part object. */
  etag: string | null;
  /** Base64, present only for an object written with `sha256`; a copy does not carry it. */
  checksumSha256: string | null;
}

/** `null` when the key does not exist; every other failure propagates. */
export async function headObjectInR2(params: {
  key: string;
  bucketType: BucketType;
  signal?: AbortSignal;
}): Promise<ObjectHead | null> {
  const bucket = configuredBucket(params.bucketType);
  try {
    const head = await bounded(
      (abortSignal) =>
        r2Client.send(
          new HeadObjectCommand({
            Bucket: bucket,
            Key: params.key,
            ChecksumMode: 'ENABLED',
          }),
          { abortSignal }
        ),
      params.signal
    );
    return {
      contentLength:
        typeof head.ContentLength === 'number' ? head.ContentLength : null,
      contentType: head.ContentType ?? null,
      etag: head.ETag ?? null,
      checksumSha256: head.ChecksumSHA256 ?? null,
    };
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

/**
 * One page of keys under a prefix. R2 caps a page whatever `MaxKeys` asks for,
 * so callers loop on `nextContinuationToken`.
 */
export async function listObjectsInR2(params: {
  bucketType: BucketType;
  prefix: string;
  continuationToken?: string;
  signal?: AbortSignal;
}): Promise<{ keys: string[]; nextContinuationToken: string | null }> {
  const bucket = configuredBucket(params.bucketType);
  const page = await bounded(
    (abortSignal) =>
      r2Client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: params.prefix,
          MaxKeys: 1000,
          ContinuationToken: params.continuationToken,
        }),
        { abortSignal }
      ),
    params.signal
  );
  return {
    keys: (page.Contents ?? []).flatMap((entry) =>
      typeof entry.Key === 'string' ? entry.Key : []
    ),
    nextContinuationToken: page.IsTruncated
      ? (page.NextContinuationToken ?? null)
      : null,
  };
}

export async function getPresignedUrl(params: {
  key: string;
  bucketType: BucketType;
  expiresIn?: number;
  /** Signing at a fixed past instant makes the URL repeat until it changes. */
  signingDate?: Date;
  responseContentDisposition?: string;
  responseContentType?: string;
  responseCacheControl?: string;
}): Promise<string> {
  const {
    key,
    bucketType,
    expiresIn = DEFAULT_PRESIGNED_URL_EXPIRY,
    signingDate,
    responseContentDisposition,
    responseContentType,
    responseCacheControl,
  } = params;

  assertR2Configured();

  const validExpiry = Math.max(
    MIN_PRESIGNED_URL_EXPIRY,
    Math.min(expiresIn, MAX_PRESIGNED_URL_EXPIRY)
  );

  if (validExpiry !== expiresIn) {
    // `warn`: the value was clamped and the request proceeds.
    logLine('warn', {
      msg: 'r2.presign expiry clamped',
      requested: expiresIn,
      used: validExpiry,
      min: MIN_PRESIGNED_URL_EXPIRY,
      max: MAX_PRESIGNED_URL_EXPIRY,
    });
  }

  const bucket = getBucketName(bucketType);

  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ResponseContentDisposition: responseContentDisposition,
    ResponseContentType: responseContentType,
    ResponseCacheControl: responseCacheControl,
  });

  const url = await getSignedUrl(r2Client, command, {
    expiresIn: validExpiry,
    ...(signingDate && { signingDate }),
  });

  return url;
}

/**
 * Whether public objects can be addressed without signing. Absent in
 * development is supported (`lib/env.server.ts`); the URL builders then fall
 * back to a presigned GET on the public bucket, which works but expires.
 */
export function hasPublicUrl(): boolean {
  return R2_PUBLIC_URL.state === 'valid';
}

export function getPublicUrl(key: string): string {
  if (R2_PUBLIC_URL.state !== 'valid') {
    throw new Error(
      'R2_PUBLIC_URL not configured. ' +
        'Attach a custom domain to the public bucket and add R2_PUBLIC_URL to .env'
    );
  }

  return `${R2_PUBLIC_URL.origin}/${encodeObjectKey(key)}`;
}

/**
 * PRESENCE only, for every field: a status report must never carry a
 * configuration value, whoever ends up exposing it.
 *
 * @knipignore
 */
export function getR2ConfigStatus() {
  return {
    configured: validateR2Config,
    accountId: !!R2_ACCOUNT_ID,
    accessKeyId: !!R2_ACCESS_KEY_ID,
    secretAccessKey: !!R2_SECRET_ACCESS_KEY,
    publicBucket: !!R2_PUBLIC_BUCKET,
    privateBucket: !!R2_PRIVATE_BUCKET,
    publicUrl: R2_PUBLIC_URL.state !== 'unset',
  };
}
