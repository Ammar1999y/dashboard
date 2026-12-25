/**
 * `bun run preflight:storage`: writes, reads and deletes one small object under
 * `preflight/` in every configured bucket, with the client and variables the
 * server uses. The boot checks that the R2 variables are present and readiness
 * never calls R2, so a wrong key, token scope or bucket name otherwise shows on
 * the first upload.
 *
 * Prints one line a bucket and never a configuration value. Exit code 1 when a
 * bucket fails, or when an object could not be deleted.
 */
import { S3ServiceException } from '@aws-sdk/client-s3';

import {
  deleteFromR2,
  ENABLED_VISIBILITIES,
  getPresignedUrl,
  uploadToR2,
} from '@/lib/r2/client';

const PREFIX = 'preflight/';
const READ_TIMEOUT_MS = 15_000;

const CREDENTIALS = [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
] as const;

/** What to change, for the refusals a wrong variable or token causes. */
const REMEDIES: Readonly<Record<string, string>> = {
  SignatureDoesNotMatch:
    'R2_SECRET_ACCESS_KEY is not the secret of R2_ACCESS_KEY_ID. Before issuing a new token, compare the end of the stored value with the original: one extra character is enough.',
  InvalidAccessKeyId:
    'R2 does not know R2_ACCESS_KEY_ID: the token was deleted, or belongs to another account than R2_ACCOUNT_ID.',
  AccessDenied:
    'the token may not do this here. It needs Object Read & Write on this bucket.',
  NoSuchBucket:
    'no bucket of that name in this account. Compare the bucket variable and R2_ACCOUNT_ID.',
};

/** Error messages can quote the request, so only the class and status are printed. */
function explain(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const remedy = Object.hasOwn(REMEDIES, name) ? REMEDIES[name] : undefined;
  if (remedy) return `${name}: ${remedy}`;
  if (error instanceof S3ServiceException)
    return `${name} (HTTP ${error.$metadata.httpStatusCode ?? 'unknown'})`;
  return `${name}: no usable answer from the store. Check R2_ACCOUNT_ID and the server's outbound access.`;
}

/** Nothing was stored when R2 itself refused the write. */
function isRefusal(error: unknown): boolean {
  const status =
    error instanceof S3ServiceException
      ? error.$metadata.httpStatusCode
      : undefined;
  return status !== undefined && status >= 400 && status < 500;
}

type BucketType = Parameters<typeof uploadToR2>[0]['bucketType'];

/** What is wrong with the object as a signed URL serves it, or null. */
async function readProblem(
  key: string,
  bucketType: BucketType,
  content: string
): Promise<string | null> {
  const response = await fetch(
    await getPresignedUrl({ key, bucketType, expiresIn: 60 }),
    { signal: AbortSignal.timeout(READ_TIMEOUT_MS) }
  );
  if (!response.ok) return `HTTP ${response.status} on a signed URL`;
  return (await response.text()) === content
    ? null
    : 'the object came back different';
}

async function checkBucket(bucketType: BucketType): Promise<string[]> {
  const key = `${PREFIX}${crypto.randomUUID()}.txt`;
  const content = `storage preflight ${key}`;
  const problems: string[] = [];
  try {
    await uploadToR2({
      file: Buffer.from(content),
      key,
      bucketType,
      contentType: 'text/plain',
      cacheControl: 'no-store',
      sha256: new Bun.CryptoHasher('sha256').update(content).digest('hex'),
    });
  } catch (error) {
    problems.push(`write: ${explain(error)}`);
    if (isRefusal(error)) return problems;
  }

  if (problems.length === 0)
    try {
      const problem = await readProblem(key, bucketType, content);
      if (problem) problems.push(`read: ${problem}`);
    } catch (error) {
      problems.push(`read: ${explain(error)}`);
    }

  try {
    await deleteFromR2({ key, bucketType });
  } catch (error) {
    problems.push(
      `delete: ${explain(error)} Delete ${key} by hand if it is there.`
    );
  }
  return problems;
}

async function main(): Promise<boolean> {
  const missing = CREDENTIALS.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`not set: ${missing.join(', ')}`);
    return false;
  }
  if (ENABLED_VISIBILITIES.size === 0) {
    console.error('not set: R2_PUBLIC_BUCKET or R2_PRIVATE_BUCKET');
    return false;
  }

  let passed = true;
  for (const bucketType of ENABLED_VISIBILITIES) {
    const problems = await checkBucket(bucketType);
    if (problems.length === 0)
      console.log(`${bucketType} bucket: wrote, read and deleted an object`);
    else {
      passed = false;
      for (const problem of problems)
        console.error(`${bucketType} bucket: ${problem}`);
    }
  }
  return passed;
}

if (!(await main())) process.exitCode = 1;
