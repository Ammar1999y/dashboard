/**
 * The file half of the media library: upload, list, rename, move, publish,
 * unpublish, delete, claim and link — and the properties the design rests on,
 * asserted against the real database and the stateful object-store stub.
 *
 * - **No transaction across the object store.** Every saga leaves a marker; the
 *   tests drive each one through success, through an injected failure, and
 *   through the sweep that finishes or reverts what the failure left.
 * - **The composite FK is the deletion guard.** A referrer table with the
 *   `(file_id, file_status)` shape is created here (the starter kit ships no
 *   owner tables), and a referenced file's delete is refused by the DATABASE, not
 *   by a check the handler could forget.
 * - **The media API governs what no record holds.** A claimed entity upload
 *   still referenced by its record is that record's; the same file with its
 *   referrer gone is unfiled, listed, adoptable, and reaped after the window.
 * - **Linking is one boundary.** `linkFiles` promotes outside a transaction and
 *   re-checks under the row lock, so an unpublish that slips in between is
 *   refused instead of leaving a public record pointing at a private file.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import type { SignedInSession } from '../helpers/session';
import type { FileTypeSpec } from '@/lib/media/allowlist';
import type { UploadPurpose } from '@/lib/media/policy';
import type { BucketType } from '@app/shared/validation/enums';

import { and, eq, inArray, sql } from 'drizzle-orm';

import { app } from '@/app';
import { db, withTransaction } from '@/db';
import {
  auditLogs,
  files,
  orphanedObjects,
  rolePermissions,
} from '@/db/schema';

import {
  FILE_BUSY_CODE,
  FILE_CONTENT_REFUSED_CODE,
  FILE_IN_USE_CODE,
  FILE_KIND_NOT_ALLOWED_CODE,
  FILE_NOT_FOUND_CODE,
  FOLDER_BUSY_CODE,
  FOLDER_NOT_EMPTY_CODE,
  FOLDER_NOT_FOUND_CODE,
  INVALID_RESPONSE_CODE,
  LINK_NOT_ALLOWED_CODE,
  LINK_VISIBILITY_MISMATCH_CODE,
  SELECTION_TOO_LARGE_CODE,
  UNPUBLISH_IN_USE_CODE,
  VISIBILITY_DISABLED_CODE,
} from '@app/shared/error-codes';
import { sanitizeFilename } from '@app/shared/filename';
import { HTTP_STATUS } from '@app/shared/http-status';
import { mediaMsg } from '@app/shared/messages/media';
import { FOLDER_RECURSIVE_DELETE_MAX } from '@app/shared/validation/constants';
import {
  DOC_MIME_TYPE,
  DOCX_MIME_TYPE,
} from '@app/shared/validation/media-types';

import * as purge from '@/lib/cloudflare/purge';
import { generateUuidV7 } from '@/lib/id';
import { runElected } from '@/lib/maintenance/election';
import { FILE_TYPES } from '@/lib/media/allowlist';
import * as mediaFilesModule from '@/lib/media/files';
import { downloadFilename, downloadUrl } from '@/lib/media/files';
import * as foldersModule from '@/lib/media/folders';
import { claimFiles, sweepFiles } from '@/lib/media/lifecycle';
import { attachFiles, linkFiles, promoteForLink } from '@/lib/media/link';
import { WORD_MAIN_CONTENT_TYPE } from '@/lib/media/office/ooxml';
import {
  ORPHAN_DRAIN_BATCH,
  sweepOrphanedObjects,
} from '@/lib/media/orphaned-objects';
import {
  UPLOAD_QUEUE,
  UPLOAD_SLOTS,
  UPLOADS_PER_ACCOUNT,
} from '@/lib/media/upload';
import { retryTransitions, transitionFile } from '@/lib/media/visibility';
import * as r2 from '@/lib/r2/client';

import { compareCodeUnits } from '@/utils/text';

import { resetTables } from '../helpers/database';
import { driverError, failTableWrites } from '../helpers/faults';
import {
  clearObjectStoreFailures,
  corruptNextCopy,
  failObjectStore,
  failObjectStoreKey,
  holdPuts,
  preconditionFailNextPut,
  storedObject,
  storeHas,
  storeOps,
  storeOpsOf,
} from '../helpers/object-store';
import { resetRateLimits } from '../helpers/rate-limit';
import { authedRequest, signedInUser } from '../helpers/session';
import { recordStatements } from '../helpers/statements';
import {
  createReferrerTable,
  dropReferrerTable,
  PRIVATE_SOURCE,
  PUBLIC_SOURCE,
  refer,
  referrerCount,
  unrefer,
  withoutSources,
  withSource,
  withUploadPurpose,
} from '../helpers/usage-registry';
import { buildZip } from '../helpers/zip';

const PUBLIC_BUCKET = process.env.R2_PUBLIC_BUCKET ?? '';
const PRIVATE_BUCKET = process.env.R2_PRIVATE_BUCKET ?? '';
const PUBLIC_URL = process.env.R2_PUBLIC_URL ?? '';

interface Answer {
  status: number;
  body: {
    message?: string;
    detail?: string;
    code?: string;
    data?: unknown;
    meta?: unknown;
  };
}

interface MediaFile {
  id: string;
  kind: 'image' | 'document';
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  bucketType: 'public' | 'private';
  transition: string | null;
  folderId: string | null;
  uploadedBy: string | null;
  unfiledAt: string | null;
  url: string;
}

async function call(
  session: SignedInSession,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown | FormData
): Promise<Answer> {
  const init: RequestInit = { method };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await app.handle(authedRequest(session, path, init));
  return { status: response.status, body: await response.json() };
}

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 8 8">' +
  '<rect width="8" height="8" fill="#0000ff"/></svg>';

function svgForm(name = 'logo.svg', field = 'file'): FormData {
  const form = new FormData();
  form.append(field, new File([SVG], name, { type: 'image/svg+xml' }));
  return form;
}

function pdfForm(name = 'brochure.pdf'): FormData {
  const form = new FormData();
  form.append(
    'file',
    new File(['%PDF-1.4\n%harness brochure\n'], name, {
      type: 'application/pdf',
    })
  );
  return form;
}

async function upload(
  session: SignedInSession,
  folderId: string,
  form: FormData
) {
  const answer = await call(
    session,
    'POST',
    `/api/dash/media/files?folder=${folderId}`,
    form
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(HTTP_STATUS.CREATED);
  return answer.body.data as MediaFile;
}

/** A pending entity upload for the `users` resource, as a form would make it. */
async function uploadForRecord(
  session: SignedInSession,
  name = 'avatar.svg'
): Promise<MediaFile> {
  const answer = await call(
    session,
    'POST',
    '/api/upload/file?resource=users',
    svgForm(name, 'files')
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(HTTP_STATUS.CREATED);
  const [file] = answer.body.data as MediaFile[];
  if (!file) throw new Error('upload returned no file');
  return file;
}

async function createFolder(
  session: SignedInSession,
  name: string
): Promise<string> {
  const answer = await call(session, 'POST', '/api/dash/media/folders', {
    name,
  });
  expect(answer.status).toBe(HTTP_STATUS.CREATED);
  return (answer.body.data as { id: string }).id;
}

async function keyOf(id: string): Promise<string> {
  const row = await rowOf(id);
  return row?.r2Key ?? '';
}

async function rowOf(id: string) {
  const [row] = await db
    .select({
      r2Key: files.r2Key,
      status: files.status,
      bucketType: files.bucketType,
      transition: files.transition,
      folderId: files.folderId,
      displayName: files.displayName,
      sha256: files.sha256,
      unfiledAt: files.unfiledAt,
    })
    .from(files)
    .where(eq(files.id, id));
  return row ?? null;
}

/**
 * In the order they were written. Rows of one transaction share a timestamp, so
 * this is only a sequence where the events are separate transactions — which is
 * what every assertion on it means.
 */
async function auditActions(id: string): Promise<string[]> {
  const rows = await db
    .select({ action: auditLogs.action })
    .from(auditLogs)
    .where(and(eq(auditLogs.tableName, 'files'), eq(auditLogs.recordId, id)))
    // `created_at` keeps hundredths, so two writes can tie; the UUIDv7 id is
    // generated in order.
    .orderBy(auditLogs.createdAt, auditLogs.id);
  return rows.map((row) => row.action);
}

/**
 * Which buckets a delete swept for `key`, sorted.
 *
 * Deleting a file removes the key from EVERY enabled bucket, not the one the row
 * names — an abandoned publish can have left a copy in the other one, and the row
 * is the last thing that records the key. So the buckets are the assertion.
 */
function deletedBucketsFor(key: string): string[] {
  return storeOpsOf('DeleteObjects')
    .filter((op) => (op.keys ?? []).includes(key))
    .flatMap((op) => (op.bucket === undefined ? [] : op.bucket))
    .toSorted(compareCodeUnits);
}

const sessions: { admin?: SignedInSession; viewer?: SignedInSession } = {};
function admin() {
  if (!sessions.admin) throw new Error('admin not seeded');
  return sessions.admin;
}
function viewer() {
  if (!sessions.viewer) throw new Error('viewer not seeded');
  return sessions.viewer;
}

function actorOf(session: SignedInSession) {
  return {
    userId: session.user.userId,
    email: session.user.email,
    scope: 'all' as const,
    meta: { ip: null, userAgent: null, apiPath: '/test' },
  };
}

/** What owner code hands `linkFiles`: its caller, and the request carrying the session. */
function linkerOf(session: SignedInSession) {
  return {
    actor: actorOf(session),
    headers: authedRequest(session, '/test').headers,
  };
}

beforeAll(async () => {
  await resetTables();
  await createReferrerTable();
  sessions.admin = await signedInUser();
  sessions.viewer = await signedInUser({
    permissions: { media: { view: true } },
  });
});

// Both upload routes share ONE per-user admission budget, and this suite posts
// more than a window's worth of them through one account: without this it reads
// its own 429s as failures of the thing under test. No test here asserts a limit.
beforeEach(() => {
  resetRateLimits();
});

afterAll(async () => {
  await dropReferrerTable();
});

describe('upload into a folder', () => {
  test('an image lands PRIVATE and ACTIVE, with the object written under If-None-Match and an audit row', async () => {
    const folderId = await createFolder(admin(), 'Uploads');
    const file = await upload(admin(), folderId, svgForm('Brand Logo.svg'));

    expect(file).toMatchObject({
      kind: 'image',
      mimeType: 'image/svg+xml',
      bucketType: 'private',
      transition: null,
      folderId,
      uploadedBy: admin().user.userId,
      displayName: 'Brand Logo.svg',
      unfiledAt: null,
    });
    // Private objects are reached through a signed URL, never a bare key.
    expect(file.url).toContain('signed.example.invalid');
    expect(file.url).not.toContain(PUBLIC_URL);

    const row = await rowOf(file.id);
    expect(row).toMatchObject({
      status: 'active',
      bucketType: 'private',
      folderId,
    });
    expect(row?.r2Key).toMatch(/^m\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.svg$/);
    expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(storeHas(PRIVATE_BUCKET, row?.r2Key ?? '')).toBe(true);
    expect(storeHas(PUBLIC_BUCKET, row?.r2Key ?? '')).toBe(false);

    const [put] = storeOpsOf('PutObject');
    expect(put).toMatchObject({ bucket: PRIVATE_BUCKET, ifNoneMatch: '*' });
    const stored = storedObject(PRIVATE_BUCKET, row?.r2Key ?? '');
    expect(stored?.contentDisposition).toContain('inline');
    // The checksum travels with the write, so the object can later vouch for
    // itself before a copy.
    expect(stored?.checksumSha256).toBe(
      Buffer.from(row?.sha256 ?? '', 'hex').toString('base64')
    );

    expect(await auditActions(file.id)).toEqual(['INSERT']);
  });

  test('a document is stored as an attachment with the canonical type', async () => {
    const folderId = await createFolder(admin(), 'Documents');
    const file = await upload(admin(), folderId, pdfForm('Q3 report.pdf'));
    expect(file).toMatchObject({
      kind: 'document',
      mimeType: 'application/pdf',
    });
    const row = await rowOf(file.id);
    expect(storedObject(PRIVATE_BUCKET, row?.r2Key ?? '')).toMatchObject({
      contentType: 'application/pdf',
    });
    expect(
      storedObject(PRIVATE_BUCKET, row?.r2Key ?? '')?.contentDisposition
    ).toContain('attachment');
  });

  // The front end sends a 503 again on its own; this one would store it twice.
  test('a database fault building the answer of a live file is `invalid_response`, not the retryable 503', async () => {
    const folderId = await createFolder(admin(), 'Answer fault');
    const answerRead = spyOn(
      mediaFilesModule,
      'toMediaFile'
    ).mockRejectedValueOnce(await driverError('57014'));
    try {
      const answer = await call(
        admin(),
        'POST',
        `/api/dash/media/files?folder=${folderId}`,
        svgForm('Late answer.svg')
      );
      expect(answerRead).toHaveBeenCalledTimes(1);
      expect(answer).toMatchObject({
        status: HTTP_STATUS.INTERNAL_ERROR,
        body: { code: INVALID_RESPONSE_CODE },
      });
    } finally {
      answerRead.mockRestore();
    }
    const stored = await db
      .select({ status: files.status })
      .from(files)
      .where(eq(files.folderId, folderId));
    expect(stored).toEqual([{ status: 'active' }]);
  });

  test('a document whose relationships pass the scan budget is refused as too complex, and nothing is written', async () => {
    const folderId = await createFolder(admin(), 'Link-heavy');
    const docxForm = (links: number) => {
      const relationships = Array.from(
        { length: links },
        (_, index) =>
          // eslint-disable-next-line unicorn/prefer-https -- a relationship type is an identifier, not a fetched URL
          `<Relationship Id="rId${index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/item/${index}" TargetMode="External"/>`
      ).join('');
      const zip = buildZip([
        {
          name: '[Content_Types].xml',
          data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="${WORD_MAIN_CONTENT_TYPE}"/></Types>`,
        },
        { name: 'word/document.xml', data: '<w:document/>' },
        {
          name: 'word/_rels/document.xml.rels',
          data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>`,
        },
      ]);
      const form = new FormData();
      form.append(
        'file',
        new File([new Uint8Array(zip)], 'links.docx', {
          type: DOCX_MIME_TYPE,
        })
      );
      return form;
    };
    const rowCount = async () => {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(files);
      return row?.count;
    };
    const before = await rowCount();
    resetObjectStoreOps();

    const answer = await call(
      admin(),
      'POST',
      `/api/dash/media/files?folder=${folderId}`,
      docxForm(40_000)
    );

    expect([answer.status, answer.body.code, answer.body.detail]).toEqual([
      HTTP_STATUS.BAD_REQUEST,
      FILE_CONTENT_REFUSED_CODE,
      mediaMsg.refused(sanitizeFilename('links.docx'), 'complex'),
    ]);
    expect(await rowCount()).toBe(before);
    expect(storeOps()).toEqual([]);

    const file = await upload(admin(), folderId, docxForm(20));
    expect(file).toMatchObject({ kind: 'document', mimeType: DOCX_MIME_TYPE });
  });

  test('a failed object write keeps the pending row, and the sweep later removes the row with whatever the store holds', async () => {
    const folderId = await createFolder(admin(), 'Failing');
    failObjectStore('PutObject');
    const answer = await call(
      admin(),
      'POST',
      `/api/dash/media/files?folder=${folderId}`,
      svgForm()
    );
    expect(answer.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
    expect(answer.body.detail).toBe(mediaMsg.storeFailed);

    // A lost response does not prove the object was not written, so the row
    // — the only record of the key — survives as `pending` for the sweep.
    const [row] = await db
      .select({ id: files.id, status: files.status, r2Key: files.r2Key })
      .from(files)
      .where(eq(files.folderId, folderId));
    expect(row).toMatchObject({ status: 'pending' });
    const listed = await call(
      admin(),
      'GET',
      `/api/dash/media?folder=${folderId}`
    );
    expect((listed.body.data as { files: MediaFile[] }).files).toEqual([]);

    clearObjectStoreFailures();
    await db
      .update(files)
      .set({ createdAt: sql`now() - interval '2 days'` })
      .where(eq(files.id, row?.id ?? ''));
    const swept = await sweepFiles();
    expect(swept.removed).toBe(1);
    expect(await rowOf(row?.id ?? '')).toBeNull();
    expect(deletedBucketsFor(row?.r2Key ?? '')).toEqual(
      [PRIVATE_BUCKET, PUBLIC_BUCKET].toSorted(compareCodeUnits)
    );
  });

  test('a 412 is resolved by looking: our own retried write succeeds, a foreign object removes the row, an empty key keeps it', async () => {
    // The SDK retries (`maxAttempts: 3`), so a first attempt that committed and
    // lost its response comes back as a 412 against our OWN object. Reported as
    // a 500 with the row deleted, that turned a successful upload into an
    // unreachable, unsweepable object nobody pays attention to but the bill.
    const own = await createFolder(admin(), 'Retried');
    preconditionFailNextPut('own');
    const retried = await call(
      admin(),
      'POST',
      `/api/dash/media/files?folder=${own}`,
      svgForm('retried.svg')
    );
    expect(retried.status, JSON.stringify(retried.body)).toBe(
      HTTP_STATUS.CREATED
    );
    const stored = retried.body.data as MediaFile;
    expect(await rowOf(stored.id)).toMatchObject({ status: 'active' });
    expect(storeHas(PRIVATE_BUCKET, await keyOf(stored.id))).toBe(true);
    expect(storeOps().map((op) => op.kind)).toEqual([
      'PutObject',
      'HeadObject',
    ]);

    // A foreign object at the key: the row goes, and NOTHING at the key is
    // touched, because whatever is there is someone else's.
    resetObjectStoreOps();
    const foreign = await createFolder(admin(), 'Collision');
    preconditionFailNextPut('foreign');
    const collided = await call(
      admin(),
      'POST',
      `/api/dash/media/files?folder=${foreign}`,
      svgForm()
    );
    expect(collided.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
    expect(storeOps().map((op) => op.kind)).toEqual([
      'PutObject',
      'HeadObject',
    ]);
    expect(
      await db
        .select({ id: files.id })
        .from(files)
        .where(eq(files.folderId, foreign))
    ).toEqual([]);

    // A 412 with nothing at the key proves neither, so the row is kept for the
    // sweep — the rule every other ambiguous write here follows.
    resetObjectStoreOps();
    const empty = await createFolder(admin(), 'Contradiction');
    preconditionFailNextPut('empty');
    const nothing = await call(
      admin(),
      'POST',
      `/api/dash/media/files?folder=${empty}`,
      svgForm()
    );
    expect(nothing.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
    expect(
      await db
        .select({ status: files.status })
        .from(files)
        .where(eq(files.folderId, empty))
    ).toEqual([{ status: 'pending' }]);
  });

  test('a foreign object whose pending row cannot be removed still answers 500, and the failed removal is logged', async () => {
    const folder = await createFolder(admin(), 'Collision kept');
    preconditionFailNextPut('foreign');
    const disarm = await failTableWrites('files', 'delete', 'XX000');
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const collided = await call(
        admin(),
        'POST',
        `/api/dash/media/files?folder=${folder}`,
        svgForm()
      );
      expect(collided.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
      const lines = logged.mock.calls.map((args) => Bun.inspect(args));
      const removal = lines.filter((line) =>
        line.includes('media.upload pending row delete failed')
      );
      expect(removal).toHaveLength(1);
      expect(removal[0]).toContain('XX000');
    } finally {
      await disarm();
      logged.mockRestore();
    }
    // Kept for the sweep, as an ambiguous write's row is.
    expect(
      await db
        .select({ status: files.status })
        .from(files)
        .where(eq(files.folderId, folder))
    ).toEqual([{ status: 'pending' }]);
  });

  test('a detector that throws is a refusal, not a 500', async () => {
    // The allowlist's contract is that a `detect` ANSWERS. One entry's bug
    // reaching `handleApiError` as an unknown error made hostile bytes a 500 on
    // both upload routes, and a cheap way to fill the error log.
    const folderId = await createFolder(admin(), 'Throwing detector');
    const table = FILE_TYPES as Map<string, FileTypeSpec>;
    const pdf = table.get('application/pdf');
    if (!pdf) throw new Error('the allowlist has no PDF entry');
    table.set('application/pdf', {
      ...pdf,
      detect: () => {
        throw new Error('detector bug');
      },
    });
    try {
      const answer = await call(
        admin(),
        'POST',
        `/api/dash/media/files?folder=${folderId}`,
        pdfForm()
      );
      expect(answer.status).toBe(HTTP_STATUS.BAD_REQUEST);
    } finally {
      table.set('application/pdf', pdf);
    }
    expect(
      await db
        .select({ id: files.id })
        .from(files)
        .where(eq(files.folderId, folderId))
    ).toEqual([]);
  });

  test('the folder must exist and the caller must hold create', async () => {
    const missing = await call(
      admin(),
      'POST',
      '/api/dash/media/files?folder=0192b4b6-6f1a-7c3e-9a1f-2b3c4d5e6f70',
      svgForm()
    );
    expect(missing.status).toBe(HTTP_STATUS.NOT_FOUND);
    const malformed = await call(
      admin(),
      'POST',
      '/api/dash/media/files?folder=x',
      svgForm()
    );
    expect(malformed.status).toBe(HTTP_STATUS.UNPROCESSABLE);

    const folderId = await createFolder(admin(), 'Viewer target');
    const forbidden = await call(
      viewer(),
      'POST',
      `/api/dash/media/files?folder=${folderId}`,
      svgForm()
    );
    expect(forbidden.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(storeOps()).toEqual([]);
  });

  test('a deployment without the private bucket refuses library uploads rather than publishing them', async () => {
    const creator = await signedInUser({
      permissions: { media: { view: true, create: true } },
    });
    const folderId = await createFolder(admin(), 'Public only');
    const enabled = spyOn(r2, 'isVisibilityEnabled').mockImplementation(
      (bucket) => bucket === 'public'
    );
    try {
      const answer = await call(
        creator,
        'POST',
        `/api/dash/media/files?folder=${folderId}`,
        pdfForm('private-intent.pdf')
      );
      expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
      expect(answer.body.detail).toBe(mediaMsg.visibilityDisabled);
      expect(answer.body.code).toBe(VISIBILITY_DISABLED_CODE);
      expect(storeOps()).toEqual([]);
    } finally {
      enabled.mockRestore();
    }
  });
});

describe('listing, renaming, moving', () => {
  /**
   * The folder check and the folder search are held on a gate; the page, which
   * used to wait for one and come before the other, is answered meanwhile.
   */
  async function pagedWhileHeld(
    held: 'requireFolder' | 'searchFolders',
    path: string
  ): Promise<number> {
    const gate = Promise.withResolvers<void>();
    const paged = { done: false };
    const { requireFolder, searchFolders } = foldersModule;
    const heldSpy =
      held === 'requireFolder'
        ? spyOn(foldersModule, 'requireFolder').mockImplementation(
            async (...args) => {
              await gate.promise;
              return requireFolder(...args);
            }
          )
        : spyOn(foldersModule, 'searchFolders').mockImplementation(
            async (...args) => {
              await gate.promise;
              return searchFolders(...args);
            }
          );
    const realPage = mediaFilesModule.toMediaFiles;
    const pageSpy = spyOn(mediaFilesModule, 'toMediaFiles').mockImplementation(
      async (...args) => {
        paged.done = true;
        return realPage(...args);
      }
    );
    try {
      const answer = call(admin(), 'GET', path);
      await until(() => paged.done, `the page while ${held} is held`);
      gate.resolve();
      const answered = await answer;
      return answered.status;
    } finally {
      gate.resolve();
      heldSpy.mockRestore();
      pageSpy.mockRestore();
    }
  }

  test('a folder view and a search build their page beside the folder check and the folder search', async () => {
    const folderId = await createFolder(admin(), 'Parallel listing');
    await upload(admin(), folderId, svgForm('parallel.svg'));

    expect(
      await pagedWhileHeld(
        'requireFolder',
        `/api/dash/media?folder=${folderId}`
      )
    ).toBe(HTTP_STATUS.OK);
    expect(
      await pagedWhileHeld(
        'searchFolders',
        '/api/dash/media?scope=all&search=parallel'
      )
    ).toBe(HTTP_STATUS.OK);

    const missing = await call(
      admin(),
      'GET',
      `/api/dash/media?folder=${generateUuidV7()}`
    );
    expect([missing.status, missing.body.code]).toEqual([
      HTTP_STATUS.NOT_FOUND,
      FOLDER_NOT_FOUND_CODE,
    ]);
  });

  test('a folder view pages its files; the library search crosses folders and names folders too', async () => {
    const a = await createFolder(admin(), 'List A');
    const b = await createFolder(admin(), 'List B');
    const gamma = await createFolder(admin(), 'Gamma Assets');
    const one = await upload(admin(), a, svgForm('alpha.svg'));
    await upload(admin(), a, svgForm('beta.svg'));
    await upload(admin(), b, svgForm('gamma.svg'));

    const inA = await call(admin(), 'GET', `/api/dash/media?folder=${a}`);
    expect(inA.status).toBe(HTTP_STATUS.OK);
    const dataA = inA.body.data as {
      files: MediaFile[];
      breadcrumbs: unknown[];
    };
    expect(
      dataA.files.map((file) => file.displayName).toSorted(compareCodeUnits)
    ).toEqual(['alpha.svg', 'beta.svg']);
    expect(inA.body.meta).toMatchObject({ total: 2 });

    const search = await call(
      admin(),
      'GET',
      '/api/dash/media?scope=all&search=gam'
    );
    expect(search.status).toBe(HTTP_STATUS.OK);
    const found = search.body.data as {
      files: MediaFile[];
      folders: Array<{ id: string; name: string; breadcrumbs: unknown[] }>;
      foldersTruncated: boolean;
    };
    expect(found.files.map((file) => file.displayName)).toEqual(['gamma.svg']);
    expect(found.folders).toEqual([
      expect.objectContaining({
        id: gamma,
        name: 'Gamma Assets',
        breadcrumbs: [{ id: gamma, name: 'Gamma Assets' }],
      }),
    ]);
    // The hits are capped at twenty and say so, rather than dropping the
    // twenty-first silently beside a file list that IS fully paginated.
    expect(found.foldersTruncated).toBe(false);

    // Without a term the search names no folders: the list is files.
    const plain = await call(admin(), 'GET', '/api/dash/media?scope=all');
    expect((plain.body.data as { folders: unknown[] }).folders).toEqual([]);

    const details = await call(
      admin(),
      'GET',
      `/api/dash/media/files/${one.id}`
    );
    expect(details.status).toBe(HTTP_STATUS.OK);
    expect(details.body.data).toMatchObject({
      id: one.id,
      usedBy: [],
      hiddenUsages: 0,
      unfiledAt: null,
    });
    const download = (details.body.data as { downloadUrl: string }).downloadUrl;
    expect(download).toContain('attachment');
    expect(download).toContain('alpha.svg');
  });

  test('rename and move are database-only, and a rename follows into the download name', async () => {
    const from = await createFolder(admin(), 'Move from');
    const to = await createFolder(admin(), 'Move to');
    const file = await upload(admin(), from, svgForm('old-name.svg'));
    const before = storeOps().length;

    const renamed = await call(
      admin(),
      'PUT',
      `/api/dash/media/files/${file.id}`,
      {
        displayName: 'New name',
      }
    );
    expect(renamed.status).toBe(HTTP_STATUS.OK);
    // A rename answers the stored name and the new timestamp, nothing else.
    expect(renamed.body.data).toEqual({
      displayName: 'New name',
      updatedAt: expect.any(String),
    });
    const renamedRow = await rowOf(file.id);
    expect(renamedRow?.displayName).toBe('New name');

    const moved = await call(
      admin(),
      'PUT',
      `/api/dash/media/files/${file.id}`,
      {
        folderId: to,
      }
    );
    expect(moved.status).toBe(HTTP_STATUS.OK);
    expect(moved.body.data).toEqual({
      unfiledAt: null,
      updatedAt: expect.any(String),
    });
    const movedRow = await rowOf(file.id);
    expect(movedRow?.folderId).toBe(to);

    // Neither touched the object store: the key is immutable.
    expect(storeOps().length).toBe(before);
    expect(await keyOf(file.id)).toMatch(/\.svg$/);

    const details = await call(
      admin(),
      'GET',
      `/api/dash/media/files/${file.id}`
    );
    const disposition = new URL(
      (details.body.data as { downloadUrl: string }).downloadUrl
    ).searchParams.get('response-content-disposition');
    expect(disposition).toContain('attachment');
    expect(disposition).toContain('filename="New name.svg"');

    const badFolder = await call(
      admin(),
      'PUT',
      `/api/dash/media/files/${file.id}`,
      {
        folderId: '0192b4b6-6f1a-7c3e-9a1f-2b3c4d5e6f70',
      }
    );
    expect(badFolder.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(badFolder.body.detail).toBe(mediaMsg.folderNotFound);
    expect(badFolder.body.code).toBe(FOLDER_NOT_FOUND_CODE);
  });

  test('a type disabled after files of it were stored keeps its download extension', async () => {
    // The extension came from the upload allowlist, so a stored `.doc` renamed
    // `report` downloaded, and was published, as a bare `report`.
    expect(FILE_TYPES.has(DOC_MIME_TYPE)).toBe(false);
    const row = { displayName: 'report', mimeType: DOC_MIME_TYPE };

    expect(downloadFilename(row)).toBe('report.doc');
    expect(downloadFilename({ ...row, displayName: 'report.DOC' })).toBe(
      'report.DOC'
    );
    const disposition = new URL(
      await downloadUrl({
        ...row,
        r2Key: 'm/2026/01/0192b4b6-6f1a-7c3e-9a1f-2b3c4d5e6f70.doc',
        bucketType: 'private',
      })
    ).searchParams.get('response-content-disposition');
    expect(disposition).toContain('filename="report.doc"');
  });

  test('filters over the enum columns are checked before SQL: an unknown member is 422, emptiness is NULL', async () => {
    const filtered = (
      id: string,
      operator: string,
      value: string | string[],
      variant: 'select' | 'multiSelect' = 'select'
    ) =>
      call(
        admin(),
        'GET',
        `/api/dash/media?${new URLSearchParams({
          scope: 'all',
          filters: JSON.stringify([
            { id, operator, value, variant, filterId: 'f1' },
          ]),
        }).toString()}`
      );

    const audio = await filtered('kind', 'eq', 'audio');
    expect(audio.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    const internal = await filtered('bucketType', 'eq', 'internal');
    expect(internal.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    const mixed = await filtered(
      'kind',
      'inArray',
      ['image', 'audio'],
      'multiSelect'
    );
    expect(mixed.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    const executable = await filtered(
      'mimeType',
      'eq',
      'application/x-msdownload'
    );
    expect(executable.status).toBe(HTTP_STATUS.UNPROCESSABLE);

    const images = await filtered('kind', 'eq', 'image');
    expect(images.status).toBe(HTTP_STATUS.OK);
    expect(
      (images.body.data as { files: MediaFile[] }).files.length
    ).toBeGreaterThan(0);
    const empty = await filtered('kind', 'isEmpty', '');
    expect(empty.status).toBe(HTTP_STATUS.OK);
    expect((empty.body.data as { files: MediaFile[] }).files).toEqual([]);
    const present = await filtered('bucketType', 'isNotEmpty', '');
    expect(present.status).toBe(HTTP_STATUS.OK);
  });
});

describe('publish and unpublish', () => {
  test('publish verifies the source, copies to the public bucket under the same key, verifies the copy, flips the row, cleans the private copy, and audits', async () => {
    const folderId = await createFolder(admin(), 'Publish');
    const file = await upload(admin(), folderId, svgForm('hero.svg'));
    const key = await keyOf(file.id);
    resetObjectStoreOps();

    const published = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(published.status, JSON.stringify(published.body)).toBe(
      HTTP_STATUS.OK
    );
    expect(published.body.message).toBe(mediaMsg.published);
    expect(published.body.data).toMatchObject({
      id: file.id,
      bucketType: 'public',
      transition: null,
      url: `${PUBLIC_URL}/${key}`,
    });

    expect(await rowOf(file.id)).toMatchObject({
      r2Key: key,
      bucketType: 'public',
      transition: null,
    });
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(true);
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(false);
    // Head the source, copy with the TARGET's headers, then remove the stale
    // source. The copy's own ETag verifies it, so the target is never headed.
    expect(storeOps().map((op) => op.kind)).toEqual([
      'HeadObject',
      'CopyObject',
      'DeleteObject',
    ]);
    const [copy] = storeOpsOf('CopyObject');
    expect(copy).toMatchObject({
      bucket: PUBLIC_BUCKET,
      copySource: `${PRIVATE_BUCKET}/${key}`,
      metadataDirective: 'REPLACE',
    });
    expect(storedObject(PUBLIC_BUCKET, key)?.cacheControl).toContain('public');
    expect(storeOpsOf('DeleteObject')[0]?.bucket).toBe(PRIVATE_BUCKET);

    const audits = await db
      .select({ action: auditLogs.action, newData: auditLogs.newData })
      .from(auditLogs)
      .where(
        and(eq(auditLogs.tableName, 'files'), eq(auditLogs.recordId, file.id))
      );
    expect(audits).toEqual(
      expect.arrayContaining([
        { action: 'UPDATE', newData: { bucketType: 'public' } },
      ])
    );

    // Idempotent: publishing a public file is a 200 with no store traffic.
    resetObjectStoreOps();
    const again = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(again.status).toBe(HTTP_STATUS.OK);
    expect(storeOps()).toEqual([]);

    // And back.
    const unpublished = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/unpublish`
    );
    expect(unpublished.status).toBe(HTTP_STATUS.OK);
    expect(unpublished.body.message).toBe(mediaMsg.unpublished);
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: null,
    });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
  });

  test('a failed copy reverts: the row stays private and settled, the target copy is removed', async () => {
    const folderId = await createFolder(admin(), 'Publish fails');
    const file = await upload(admin(), folderId, svgForm('stuck.svg'));
    const key = await keyOf(file.id);
    resetObjectStoreOps();
    failObjectStore('CopyObject');

    const answer = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(answer.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
    expect(answer.body.detail).toBe(mediaMsg.storeFailed);

    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: null,
    });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
    // The revert removes whatever may sit at the target — a delete of a missing
    // key is a 204, so the revert is unconditional.
    expect(storeOps().map((op) => op.kind)).toEqual([
      'HeadObject',
      'CopyObject',
      'DeleteObject',
    ]);
    expect(storeOpsOf('DeleteObject')[0]?.bucket).toBe(PUBLIC_BUCKET);
  });

  test('a copy of the right length with the wrong bytes is refused: the ETag is the content MD5, not the size', async () => {
    const folderId = await createFolder(admin(), 'Publish corrupts');
    const file = await upload(admin(), folderId, svgForm('corrupt.svg'));
    const key = await keyOf(file.id);
    resetObjectStoreOps();
    corruptNextCopy();

    const answer = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(answer.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
    expect(answer.body.detail).toBe(mediaMsg.storeFailed);
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: null,
    });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
  });

  test('a publish that lost its marker to a second publish never deletes the live object', async () => {
    // A marker is a VALUE, not an identity: the sweep can clear one and a second
    // publish can set the same value again. The loser's flip then matches no
    // row, and cleaning up "its" copy would delete the winner's object — which
    // by then is the only one, the private source having been removed.
    const folderId = await createFolder(admin(), 'Marker takeover');
    const file = await upload(admin(), folderId, svgForm('takeover.svg'));
    const key = await keyOf(file.id);

    const gate = Promise.withResolvers<void>();
    const real = r2.copyFileInR2;
    const copies = { count: 0 };
    const spy = spyOn(r2, 'copyFileInR2').mockImplementation(async (params) => {
      const copied = await real(params);
      copies.count += 1;
      // Before the copy is verified: it has landed and the row still says
      // `to_public`.
      if (copies.count === 1) await gate.promise;
      return copied;
    });

    try {
      const stalled = transitionFile({
        id: file.id,
        to: 'public',
        actor: actorOf(admin()),
      });
      await until(
        () => copies.count >= 1 && storeHas(PUBLIC_BUCKET, key),
        'the first publish to block before verifying its copy'
      );

      // The sweep gives up on it and takes the copy back.
      await db
        .update(files)
        .set({ updatedAt: sql`now() - interval '11 minutes'` })
        .where(eq(files.id, file.id));
      await retryTransitions();
      expect(await rowOf(file.id)).toMatchObject({
        bucketType: 'private',
        transition: null,
      });
      expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);

      // The user retries, and this one completes.
      const second = await call(
        admin(),
        'POST',
        `/api/dash/media/files/${file.id}/publish`
      );
      expect(second.status, JSON.stringify(second.body)).toBe(HTTP_STATUS.OK);
      expect(storeHas(PUBLIC_BUCKET, key)).toBe(true);
      expect(storeHas(PRIVATE_BUCKET, key)).toBe(false);

      gate.resolve();
      await expect(stalled).rejects.toMatchObject({
        message: mediaMsg.fileBusy,
        code: FILE_BUSY_CODE,
      });
    } finally {
      gate.resolve();
      spy.mockRestore();
    }

    // The whole point: the file still exists.
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'public',
      transition: null,
    });
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(true);
  });

  test('a sweep already deleting the target cannot be overtaken by the flip it gave up on', async () => {
    // The interleaving a marker re-read cannot catch, because the re-read
    // happens BEFORE the external delete and the flip lands during it:
    //
    //   sweep   : reads a stalled `to_public`, starts deleting the PUBLIC copy
    //   publish : flips the row to public, then deletes the PRIVATE source
    //   sweep   : its delete of the public copy completes
    //
    // Measured before the fix: an `active` row naming `public` with no object
    // in either bucket. The transition token is what makes the two exclusive —
    // the sweep claims it, so the flip fails its own guard.
    const folderId = await createFolder(admin(), 'Sweep overtake');
    const file = await upload(admin(), folderId, svgForm('overtake.svg'));
    const key = await keyOf(file.id);

    const copied = Promise.withResolvers<void>();
    const flipAttempted = Promise.withResolvers<void>();
    const realCopy = r2.copyFileInR2;
    const realDelete = r2.deleteFromR2;
    const copySpy = spyOn(r2, 'copyFileInR2').mockImplementation(
      async (params) => {
        // Before the copy is verified: it has landed and the row still says
        // `to_public`.
        const result = await realCopy(params);
        copied.resolve();
        await flipAttempted.promise;
        return result;
      }
    );
    const deleteSpy = spyOn(r2, 'deleteFromR2').mockImplementation(
      async (params) => {
        // The sweep's delete of the public copy: hold it open, let the publish
        // run to completion, and only then finish.
        if (params.bucketType === 'public') {
          flipAttempted.resolve();
          await Bun.sleep(150);
        }
        return realDelete(params);
      }
    );

    try {
      const stalled = transitionFile({
        id: file.id,
        to: 'public',
        actor: actorOf(admin()),
      });
      await copied.promise;
      await until(
        () => storeHas(PUBLIC_BUCKET, key),
        'the publish to have copied into the public bucket'
      );

      await db
        .update(files)
        .set({ updatedAt: sql`now() - interval '11 minutes'` })
        .where(eq(files.id, file.id));

      const swept = retryTransitions();
      await expect(stalled).rejects.toMatchObject({
        message: mediaMsg.fileBusy,
        code: FILE_BUSY_CODE,
      });
      expect(await swept).toMatchObject({ reverted: 1, finished: 0 });
    } finally {
      copied.resolve();
      flipAttempted.resolve();
      copySpy.mockRestore();
      deleteSpy.mockRestore();
    }

    // The whole point: the row is back where it started and the bytes are
    // still there.
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: null,
    });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
  });

  test('a copy that lands after the sweep gave up is removed even when its verification fails', async () => {
    // The sibling error path of the case below, and the one a token-only guard
    // silently drops: the copy is verified there and FAILS here, so the saga
    // reaches its catch block instead of its flip. Both have lost the row to
    // the sweep by then, and the copy in the target bucket is the same public
    // object either way — readable at the file's own URL, and invisible to a
    // sweep that cleared the marker on its way out.
    const folderId = await createFolder(admin(), 'Verification failed');
    const file = await upload(admin(), folderId, svgForm('unverified.svg'));
    const key = await keyOf(file.id);

    const copying = Promise.withResolvers<void>();
    const swept = Promise.withResolvers<void>();
    const realCopy = r2.copyFileInR2;

    const copySpy = spyOn(r2, 'copyFileInR2').mockImplementation(
      async (params) => {
        // Paused BEFORE the bytes land, so the sweep finds nothing to remove
        // and the copy arrives after it has cleared the marker.
        copying.resolve();
        await swept.promise;
        await realCopy(params);
        // Landed, and its answer lost: the verification has nothing to check.
        throw new Error('copy response timed out');
      }
    );

    try {
      const stalled = transitionFile({
        id: file.id,
        to: 'public',
        actor: actorOf(admin()),
      });
      await copying.promise;

      await db
        .update(files)
        .set({ updatedAt: sql`now() - interval '11 minutes'` })
        .where(eq(files.id, file.id));
      expect(await retryTransitions()).toMatchObject({ reverted: 1 });
      expect(await rowOf(file.id)).toMatchObject({ transition: null });

      swept.resolve();
      await expect(stalled).rejects.toThrow(mediaMsg.storeFailed);
    } finally {
      copying.resolve();
      swept.resolve();
      copySpy.mockRestore();
    }

    // The request failed, and the bucket the row does not name is empty anyway.
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: null,
    });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
  });

  test('the copy a sweep abandoned is removed under a fresh claim, not beside a live publish', async () => {
    // The other half of the token's job, and the one a pre-delete row read
    // cannot do. A publish that loses its saga to the sweep still holds a copy
    // in the target bucket — readable at the file's own public URL, and invisible
    // to the sweep, which cleared the marker on its way out. Removing it is
    // right; removing it UNFENCED is the loss:
    //
    //   publish A : copy lands, saga taken over by the sweep, flip refused
    //   publish B : starts, copies into public, commits the public bucket
    //   publish A : its delete of "its own" copy completes — on B's object
    //
    // So the cleanup claims the row first, and B is refused while it runs.
    const folderId = await createFolder(admin(), 'Abandoned copy');
    const file = await upload(admin(), folderId, svgForm('abandoned.svg'));
    const key = await keyOf(file.id);

    const copied = Promise.withResolvers<void>();
    const swept = Promise.withResolvers<void>();
    const cleaning = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const realCopy = r2.copyFileInR2;
    const realDelete = r2.deleteFromR2;
    const publicDeletes = { count: 0 };

    const copySpy = spyOn(r2, 'copyFileInR2').mockImplementation(
      async (params) => {
        // The copy answers, and with it the ETag that verifies it, BEFORE the
        // pause, so the publish carries a verification the sweep has not
        // invalidated and reaches its flip — which is the step that has to fail.
        const result = await realCopy(params);
        copied.resolve();
        await swept.promise;
        return result;
      }
    );
    const deleteSpy = spyOn(r2, 'deleteFromR2').mockImplementation(
      async (params) => {
        if (params.bucketType === 'public') {
          publicDeletes.count += 1;
          // 1 is the sweep's. 2 is the abandoned publish removing what it left.
          if (publicDeletes.count === 2) {
            cleaning.resolve();
            await release.promise;
          }
        }
        return realDelete(params);
      }
    );

    try {
      const stalled = transitionFile({
        id: file.id,
        to: 'public',
        actor: actorOf(admin()),
      });
      await copied.promise;
      await until(
        () => storeHas(PUBLIC_BUCKET, key),
        'the publish to have copied into the public bucket'
      );

      await db
        .update(files)
        .set({ updatedAt: sql`now() - interval '11 minutes'` })
        .where(eq(files.id, file.id));
      expect(await retryTransitions()).toMatchObject({ reverted: 1 });
      // The marker is gone, so nothing links the row to the publish that is
      // still running.
      expect(await rowOf(file.id)).toMatchObject({ transition: null });
      swept.resolve();

      await cleaning.promise;
      // The claim the cleanup took is what refuses this. Without it the publish
      // below commits the public bucket and the delete above removes its object.
      await expect(
        transitionFile({ id: file.id, to: 'public', actor: actorOf(admin()) })
      ).rejects.toMatchObject({
        message: mediaMsg.fileBusy,
        code: FILE_BUSY_CODE,
      });

      release.resolve();
      await expect(stalled).rejects.toMatchObject({
        message: mediaMsg.fileBusy,
        code: FILE_BUSY_CODE,
      });
    } finally {
      copied.resolve();
      swept.resolve();
      cleaning.resolve();
      release.resolve();
      copySpy.mockRestore();
      deleteSpy.mockRestore();
    }

    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: null,
    });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
  });

  /**
   * The overlap the token alone cannot close: the losing attempt's copy lands
   * WHILE the owner's delete of that same bucket is in flight, so the delete
   * misses it and the clear that follows would erase the only record that work
   * is outstanding. Both branches that abandon a copy are driven through it —
   * the refused flip and the failed target verification — because they differ
   * only in which step noticed.
   *
   * Measured before `files.cleanup_requests`: a private row, no marker, no
   * pending sweep work, and the object readable at the file's public URL.
   */
  for (const failure of ['flip', 'verification'] as const)
    test(`a copy landing during the owner's delete is removed, ${failure} branch`, async () => {
      const folderId = await createFolder(admin(), `Overlap ${failure}`);
      const file = await upload(admin(), folderId, svgForm(`${failure}.svg`));
      const key = await keyOf(file.id);

      const copying = Promise.withResolvers<void>();
      const deleting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const realCopy = r2.copyFileInR2;
      const realDelete = r2.deleteFromR2;
      const publicDeletes = { count: 0 };

      const copySpy = spyOn(r2, 'copyFileInR2').mockImplementation(
        async (params) => {
          // Held until the sweep's delete has already run, so the bytes land in
          // a bucket that has just been emptied.
          copying.resolve();
          await deleting.promise;
          const result = await realCopy(params);
          if (failure === 'verification')
            throw new Error('copy response timed out');
          return result;
        }
      );
      const deleteSpy = spyOn(r2, 'deleteFromR2').mockImplementation(
        async (params) => {
          if (params.bucketType !== 'public') return realDelete(params);
          publicDeletes.count += 1;
          const removed = await realDelete(params);
          // The sweep's own delete: the object store has answered, the caller
          // has not heard yet. That gap is the whole scenario.
          if (publicDeletes.count === 1) {
            deleting.resolve();
            await release.promise;
          }
          return removed;
        }
      );

      try {
        const stalled = transitionFile({
          id: file.id,
          to: 'public',
          actor: actorOf(admin()),
        });
        await copying.promise;

        await db
          .update(files)
          .set({ updatedAt: sql`now() - interval '11 minutes'` })
          .where(eq(files.id, file.id));
        const swept = retryTransitions();

        await expect(stalled).rejects.toThrow(
          failure === 'flip' ? mediaMsg.fileBusy : mediaMsg.storeFailed
        );
        await until(
          () => storeHas(PUBLIC_BUCKET, key),
          'the abandoned copy to have landed in the public bucket'
        );

        release.resolve();
        expect(await swept).toMatchObject({ reverted: 1, failed: 0 });
      } finally {
        copying.resolve();
        deleting.resolve();
        release.resolve();
        copySpy.mockRestore();
        deleteSpy.mockRestore();
      }

      // The second delete is the demand the losing attempt recorded.
      expect(publicDeletes.count).toBe(2);
      expect(await rowOf(file.id)).toMatchObject({
        bucketType: 'private',
        transition: null,
      });
      expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
      expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
      // Nothing left for a later pass to find, which is what made the leftover
      // permanent.
      expect(await retryTransitions()).toEqual({
        reverted: 0,
        finished: 0,
        failed: 0,
        hasMore: false,
      });
    });

  /**
   * The lifecycle the transition token and its cleanup counter cannot reach: the
   * row they both live on is gone. A publish that lost its saga still holds a
   * copy in the other bucket, and a delete that judges by `bucket_type` alone
   * removes the row while that copy stays readable at the file's own public URL.
   *
   * Measured before the fix: `deleted: 1`, no row, no private object, and the
   * public object still there with nothing left that could name it.
   */
  test('deleting a file removes the copy an abandoned publish left in the other bucket', async () => {
    const folderId = await createFolder(admin(), 'Deleted mid-publish');
    const file = await upload(admin(), folderId, svgForm('mid-publish.svg'));
    const key = await keyOf(file.id);

    const copying = Promise.withResolvers<void>();
    const swept = Promise.withResolvers<void>();
    const landed = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    const realCopy = r2.copyFileInR2;

    const copySpy = spyOn(r2, 'copyFileInR2').mockImplementation(
      async (params) => {
        // Held until the sweep has been and gone, so it finds nothing to remove
        // and clears the marker on its way out.
        copying.resolve();
        await swept.promise;
        const result = await realCopy(params);
        // The copy has landed and the private source is still there, which is
        // the moment the delete arrives.
        landed.resolve();
        await removed.promise;
        return result;
      }
    );

    try {
      const stalled = transitionFile({
        id: file.id,
        to: 'public',
        actor: actorOf(admin()),
      });
      await copying.promise;

      await db
        .update(files)
        .set({ updatedAt: sql`now() - interval '11 minutes'` })
        .where(eq(files.id, file.id));
      expect(await retryTransitions()).toMatchObject({ reverted: 1 });
      swept.resolve();
      await landed.promise;

      // Private, active and unmarked, so this is an ordinary delete — nothing
      // about the request knows a publish is still running.
      const answer = await call(admin(), 'DELETE', '/api/dash/media/files', {
        ids: [file.id],
      });
      expect(answer.status).toBe(HTTP_STATUS.OK);

      removed.resolve();
      await expect(stalled).rejects.toThrow();
    } finally {
      copying.resolve();
      swept.resolve();
      landed.resolve();
      removed.resolve();
      copySpy.mockRestore();
    }

    expect(await rowOf(file.id)).toBeNull();
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(false);
    // The whole point: a file the API reported deleted is not still readable.
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
  });

  /**
   * The same abandonment one step later in the delete: the copy lands BETWEEN
   * the two bucket passes. Public has already been swept and answered, private
   * has not, so the row is still there to be removed - and the publisher that
   * follows finds no row, no marker and no counter, because all three lived on
   * it. Only the writer itself still knows the key it wrote.
   *
   * Driven three ways, because the writer noticing is only half of it: what it
   * does when its own delete or purge is REFUSED has nowhere to go once the row
   * is gone, and an unrecorded best-effort call there is indistinguishable from
   * a leftover nothing will ever remove.
   *
   * `beforeCleanup` runs after the row is gone and before the writer resumes,
   * which is the only window in which a failure hits the missing-row branch and
   * nothing else.
   */
  async function deleteWhileACopyLands(
    label: string,
    beforeCleanup: () => void = () => {}
  ): Promise<{ id: string; key: string }> {
    const folderId = await createFolder(admin(), label);
    const file = await upload(admin(), folderId, svgForm(`${label}.svg`));
    const key = await keyOf(file.id);

    const copying = Promise.withResolvers<void>();
    const publicSwept = Promise.withResolvers<void>();
    const copyLanded = Promise.withResolvers<void>();
    const rowRemoved = Promise.withResolvers<void>();
    const realCopy = r2.copyFileInR2;
    const realDeleteObjects = r2.deleteObjectsFromR2;

    const copySpy = spyOn(r2, 'copyFileInR2').mockImplementation(
      async (params) => {
        // Held past the sweep that reverts this saga AND past the delete's
        // public pass, so the bytes land in a bucket the delete has finished
        // with while its private source is still there to copy from.
        copying.resolve();
        await publicSwept.promise;
        const copied = await realCopy(params);
        copyLanded.resolve();
        // Answered only once the row itself is gone: the state neither the
        // transition token nor `cleanup_requests` can survive.
        await rowRemoved.promise;
        return copied;
      }
    );
    const deleteSpy = spyOn(r2, 'deleteObjectsFromR2').mockImplementation(
      async (params) => {
        const outcome = await realDeleteObjects(params);
        if (params.bucketType === 'public') {
          publicSwept.resolve();
          await copyLanded.promise;
        }
        return outcome;
      }
    );

    try {
      const stalled = transitionFile({
        id: file.id,
        to: 'public',
        actor: actorOf(admin()),
      });
      await copying.promise;

      await db
        .update(files)
        .set({ updatedAt: sql`now() - interval '11 minutes'` })
        .where(eq(files.id, file.id));
      expect(await retryTransitions()).toMatchObject({ reverted: 1 });

      const answer = await call(admin(), 'DELETE', '/api/dash/media/files', {
        ids: [file.id],
      });
      expect([answer.status, answer.body.data]).toEqual([
        HTTP_STATUS.OK,
        { deleted: [file.id], pending: [] },
      ]);
      expect(await rowOf(file.id)).toBeNull();

      beforeCleanup();
      rowRemoved.resolve();
      await expect(stalled).rejects.toMatchObject({
        message: mediaMsg.fileBusy,
        code: FILE_BUSY_CODE,
      });
    } finally {
      copying.resolve();
      publicSwept.resolve();
      copyLanded.resolve();
      rowRemoved.resolve();
      copySpy.mockRestore();
      deleteSpy.mockRestore();
    }

    expect(storeHas(PRIVATE_BUCKET, key)).toBe(false);
    return { id: file.id, key };
  }

  /** The demands `removeOrphanedObject` has recorded, as `(key, bucket)` pairs. */
  async function orphanDemands(): Promise<string[]> {
    const rows = await db
      .select({
        r2Key: orphanedObjects.r2Key,
        bucketType: orphanedObjects.bucketType,
      })
      .from(orphanedObjects);
    return rows
      .map((row) => `${row.bucketType}/${row.r2Key}`)
      .toSorted(compareCodeUnits);
  }

  test('a copy landing between the two bucket deletes is removed by the writer whose row is gone', async () => {
    const { key } = await deleteWhileACopyLands('between');

    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
    // Recorded before the delete and cleared after it, so a clean run leaves
    // nothing owed.
    expect(await orphanDemands()).toEqual([]);
    // Nothing is left that could have found it, which is what made the leftover
    // permanent: the transition sweep reads rows, and reconciliation only
    // reports.
    expect(await retryTransitions()).toEqual({
      reverted: 0,
      finished: 0,
      failed: 0,
      hasMore: false,
    });
  });

  test('a refused delete in that cleanup is owed, not forgotten, and the drain finishes it', async () => {
    const { key } = await deleteWhileACopyLands('between-delete-fails', () => {
      failObjectStore('DeleteObject');
    });

    // The object is still there and its row is gone, which before the durable
    // record meant nothing in the process would ever look at it again.
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(true);
    expect(await orphanDemands()).toEqual([`public/${key}`]);
    // And no sweep that reads `files` can see it, which is why the demand has to
    // exist at all.
    expect(await retryTransitions()).toMatchObject({ failed: 0 });
    const swept = await sweepFiles();
    expect(swept.removed).toBe(0);

    clearObjectStoreFailures();
    expect(await sweepOrphanedObjects()).toEqual({
      removed: 1,
      failed: 0,
      hasMore: false,
    });
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
    expect(await orphanDemands()).toEqual([]);
  });

  test('a refused purge in that cleanup is owed too, and the drain purges once the service is back', async () => {
    const purgeState = { failing: false };
    const purgeSpy = spyOn(purge, 'purgeUrls').mockImplementation(
      async (urls) =>
        purgeState.failing
          ? { attempted: urls.length, purged: 0, failed: [...urls] }
          : { attempted: urls.length, purged: urls.length, failed: [] }
    );

    try {
      const { key } = await deleteWhileACopyLands('between-purge-fails', () => {
        purgeState.failing = true;
      });

      // The origin object IS gone, so reconciliation has nothing to report; the
      // edge copy is the only thing left and only this record remembers it.
      expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
      expect(await orphanDemands()).toEqual([`public/${key}`]);

      purgeState.failing = false;
      expect(await sweepOrphanedObjects()).toEqual({
        removed: 1,
        failed: 0,
        hasMore: false,
      });
      expect(await orphanDemands()).toEqual([]);
    } finally {
      purgeSpy.mockRestore();
    }
  });

  /**
   * The demand a cleanup is answerable for is the one IT recorded, and the
   * unique index cannot express that: two abandoned writers holding a copy of
   * the same key in the same bucket share one row, and the second one's demand
   * lands while the first one's delete is already in flight. Clearing by
   * `(r2_key, bucket_type)` — or by the row id alone — then deleted the retry
   * the second writer was relying on, and no later pass found any work.
   *
   * Driven against both clears, because they are the same mistake in two
   * callers: the writer's own, and the drain's.
   */
  function bumpDemandDuringDelete() {
    const realDelete = r2.deleteFromR2;
    return spyOn(r2, 'deleteFromR2').mockImplementation(async (params) => {
      await db
        .update(orphanedObjects)
        .set({ cleanupRequests: sql`${orphanedObjects.cleanupRequests} + 1` })
        .where(eq(orphanedObjects.r2Key, params.key));
      return realDelete(params);
    });
  }

  test("a demand recorded while the writer is deleting outlives that writer's clear", async () => {
    const deleteSpy = bumpDemandDuringDelete();
    let key: string;
    try {
      ({ key } = await deleteWhileACopyLands('between-overlap'));
    } finally {
      deleteSpy.mockRestore();
    }

    // This writer's own delete SUCCEEDED, which is exactly the case that used
    // to drop the row: the object is gone and the newer demand is still owed.
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
    expect(await orphanDemands()).toEqual([`public/${key}`]);

    expect(await sweepOrphanedObjects()).toEqual({
      removed: 1,
      failed: 0,
      hasMore: false,
    });
    expect(await orphanDemands()).toEqual([]);
  });

  test("a demand recorded while the drain is deleting outlives the drain's clear", async () => {
    const key = `orphan/${generateUuidV7()}.bin`;
    await db
      .insert(orphanedObjects)
      .values({ r2Key: key, bucketType: 'private' });

    const deleteSpy = bumpDemandDuringDelete();
    try {
      // Removed from the store, but not settled: the row belongs to whoever
      // bumped it, so the pass still has work to report.
      expect(await sweepOrphanedObjects()).toEqual({
        removed: 1,
        failed: 0,
        hasMore: true,
      });
    } finally {
      deleteSpy.mockRestore();
    }
    expect(await orphanDemands()).toEqual([`private/${key}`]);

    expect(await sweepOrphanedObjects()).toEqual({
      removed: 1,
      failed: 0,
      hasMore: false,
    });
    expect(await orphanDemands()).toEqual([]);
  });

  test('a full batch of failing demands yields its place to the healthy work behind it', async () => {
    const stuck = Array.from(
      { length: ORPHAN_DRAIN_BATCH },
      () => `stuck/${generateUuidV7()}.bin`
    );
    await db
      .insert(orphanedObjects)
      .values(
        stuck.map((r2Key) => ({ r2Key, bucketType: 'private' as const }))
      );
    for (const r2Key of stuck) failObjectStoreKey('DeleteObject', r2Key);
    const healthy = `healthy/${generateUuidV7()}.bin`;
    await db
      .insert(orphanedObjects)
      .values({ r2Key: healthy, bucketType: 'private' });

    try {
      // Oldest-first, every pass selected this same prefix and the removable
      // row behind it was never attempted.
      expect(await sweepOrphanedObjects()).toEqual({
        removed: 0,
        failed: ORPHAN_DRAIN_BATCH,
        hasMore: true,
      });
      expect(await sweepOrphanedObjects()).toEqual({
        removed: 1,
        failed: ORPHAN_DRAIN_BATCH - 1,
        hasMore: true,
      });
      expect(await orphanDemands()).toEqual(
        stuck.map((key) => `private/${key}`).toSorted(compareCodeUnits)
      );
    } finally {
      clearObjectStoreFailures();
      await db
        .delete(orphanedObjects)
        .where(inArray(orphanedObjects.r2Key, stuck));
    }
  });

  /**
   * One purge call per orphan cost a pass of `ORPHAN_DRAIN_BATCH` that many
   * calls of the deployment-wide budget in `lib/cloudflare/purge.ts`, against
   * one per `PURGE_BATCH_SIZE`.
   */
  test('the orphan drain purges its public objects together; a refused URL keeps only its own demand', async () => {
    const keys = Array.from(
      { length: 40 },
      () => `orphan/${generateUuidV7()}.bin`
    );
    await db
      .insert(orphanedObjects)
      .values(keys.map((r2Key) => ({ r2Key, bucketType: 'public' as const })));
    const [refused] = keys;
    const calls: string[][] = [];
    const purgeSpy = spyOn(purge, 'purgeUrls').mockImplementation(
      async (urls) => {
        calls.push([...urls]);
        const failed = urls.filter((url) => url === `${PUBLIC_URL}/${refused}`);
        return {
          attempted: urls.length,
          purged: urls.length - failed.length,
          failed,
        };
      }
    );

    try {
      expect(await sweepOrphanedObjects()).toEqual({
        removed: keys.length - 1,
        failed: 1,
        hasMore: false,
      });
    } finally {
      purgeSpy.mockRestore();
    }
    expect(calls.map((urls) => urls.toSorted(compareCodeUnits))).toEqual([
      keys.map((key) => `${PUBLIC_URL}/${key}`).toSorted(compareCodeUnits),
    ]);
    expect(await orphanDemands()).toEqual([`public/${refused}`]);
    await db
      .delete(orphanedObjects)
      .where(inArray(orphanedObjects.r2Key, keys));
  });

  test('the transition sweep purges its stale copies together; a refused URL keeps only its own marker', async () => {
    const folderId = await createFolder(admin(), 'Unpublish sweep purge');
    const ids: string[] = [];
    for (const name of ['a.svg', 'b.svg', 'c.svg']) {
      const file = await upload(admin(), folderId, svgForm(name));
      await transitionFile({
        id: file.id,
        to: 'public',
        actor: actorOf(admin()),
      });
      ids.push(file.id);
    }
    // Flipped private with the public copy left behind: `cleanup` markers.
    failObjectStore('DeleteObject');
    try {
      for (const id of ids)
        await transitionFile({ id, to: 'private', actor: actorOf(admin()) });
    } finally {
      clearObjectStoreFailures();
    }
    await db
      .update(files)
      .set({ updatedAt: sql`now() - interval '11 minutes'` })
      .where(inArray(files.id, ids));
    const keys = await Promise.all(ids.map((id) => keyOf(id)));
    const [refused] = keys;
    const calls: string[][] = [];
    const purgeSpy = spyOn(purge, 'purgeUrls').mockImplementation(
      async (urls) => {
        calls.push([...urls]);
        const failed = urls.filter((url) => url === `${PUBLIC_URL}/${refused}`);
        return {
          attempted: urls.length,
          purged: urls.length - failed.length,
          failed,
        };
      }
    );

    try {
      expect(await retryTransitions()).toEqual({
        reverted: 0,
        finished: 2,
        failed: 1,
        hasMore: false,
      });
    } finally {
      purgeSpy.mockRestore();
    }
    expect(calls.map((urls) => urls.toSorted(compareCodeUnits))).toEqual([
      keys.map((key) => `${PUBLIC_URL}/${key}`).toSorted(compareCodeUnits),
    ]);
    const markers = await db
      .select({ id: files.id, transition: files.transition })
      .from(files)
      .where(inArray(files.id, ids));
    expect(
      Object.fromEntries(markers.map((row) => [row.id, row.transition]))
    ).toEqual({
      [ids[0] ?? '']: 'cleanup',
      [ids[1] ?? '']: null,
      [ids[2] ?? '']: null,
    });
  });

  /**
   * Each pass runs inside `runElected`, which holds a reserved pool connection
   * for as long as the pass runs. Before the budget, a hung R2 cost every row a
   * full SDK retry ladder (about 46 s measured): an orphan pass about 76 min,
   * a transition pass up to 12.7 h. Both are driven on a fake clock, each R2
   * call advancing it by the time it would have taken.
   */
  async function onFakeClock<T>(
    perCallMs: number,
    outcome: 'times out' | 'succeeds',
    run: (calls: { atMs: number; signal: unknown }[]) => Promise<T>
  ): Promise<T> {
    const start = Date.now();
    setSystemTime(start);
    const calls: { atMs: number; signal: unknown }[] = [];
    const realDelete = r2.deleteFromR2;
    const deleteSpy = spyOn(r2, 'deleteFromR2').mockImplementation(
      async (params) => {
        calls.push({ atMs: Date.now() - start, signal: params.signal });
        setSystemTime(Date.now() + perCallMs);
        if (outcome === 'times out')
          throw new DOMException('request timed out', 'TimeoutError');
        return realDelete(params);
      }
    );
    try {
      return await run(calls);
    } finally {
      deleteSpy.mockRestore();
      setSystemTime();
    }
  }

  test('an orphan pass against a hung R2 stops after a few timeouts, keeps every demand and frees its connection', async () => {
    const keys = Array.from(
      { length: 10 },
      () => `orphan/${generateUuidV7()}.bin`
    );
    await db
      .insert(orphanedObjects)
      .values(keys.map((r2Key) => ({ r2Key, bucketType: 'private' as const })));

    const { election, calls, spareConnection } = await onFakeClock(
      46_000,
      'times out',
      async (calls) => {
        const spare = { reserved: false };
        const election = await runElected('retention-parked-r2', async () => {
          // The election's own connection is held; ordinary work still gets one.
          const connection = await db.$client.reserve({
            signal: AbortSignal.timeout(1000),
          });
          spare.reserved = true;
          await connection.release();
          return sweepOrphanedObjects();
        });
        return { election, calls, spareConnection: spare.reserved };
      }
    );

    expect(spareConnection).toBe(true);
    expect(election).toEqual({
      elected: true,
      result: { removed: 0, failed: 3, hasMore: true },
    });
    expect(calls.map((call) => call.atMs)).toEqual([0, 46_000, 92_000]);
    expect(calls.every((call) => call.signal instanceof AbortSignal)).toBe(
      true
    );
    expect(await orphanDemands()).toEqual(
      keys.map((key) => `private/${key}`).toSorted(compareCodeUnits)
    );
    // Released: the next firing is elected rather than locked out.
    expect(await runElected('retention-parked-r2', async () => 'next')).toEqual(
      { elected: true, result: 'next' }
    );
    await db
      .delete(orphanedObjects)
      .where(inArray(orphanedObjects.r2Key, keys));
  });

  test('a transition pass against a slow R2 starts no delete after its budget and keeps the markers it did not reach', async () => {
    const folderId = await createFolder(admin(), 'Slow store sweep');
    const ids: string[] = [];
    for (const name of ['a.svg', 'b.svg', 'c.svg', 'd.svg']) {
      const file = await upload(admin(), folderId, svgForm(name));
      await transitionFile({
        id: file.id,
        to: 'public',
        actor: actorOf(admin()),
      });
      ids.push(file.id);
    }
    failObjectStore('DeleteObject');
    try {
      for (const id of ids)
        await transitionFile({ id, to: 'private', actor: actorOf(admin()) });
    } finally {
      clearObjectStoreFailures();
    }
    await db
      .update(files)
      .set({ updatedAt: sql`now() - interval '11 minutes'` })
      .where(inArray(files.id, ids));

    // Four minutes a delete, against a ten-minute budget.
    const { swept, calls } = await onFakeClock(
      4 * 60_000,
      'succeeds',
      async (calls) => ({ swept: await retryTransitions(), calls })
    );

    expect(swept).toEqual({
      reverted: 0,
      finished: 3,
      failed: 0,
      hasMore: true,
    });
    expect(calls.map((call) => call.atMs)).toEqual([0, 240_000, 480_000]);
    const markers = await db
      .select({ transition: files.transition })
      .from(files)
      .where(inArray(files.id, ids));
    expect(markers.filter((row) => row.transition === null)).toHaveLength(3);
    expect(markers.filter((row) => row.transition === 'cleanup')).toHaveLength(
      1
    );
  });

  test('a revert that cannot remove the target keeps its marker, and the sweep reverts it later', async () => {
    const folderId = await createFolder(admin(), 'Revert deferred');
    const file = await upload(admin(), folderId, svgForm('deferred.svg'));
    failObjectStore('CopyObject');
    failObjectStore('DeleteObject');

    const answer = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(answer.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
    // The marker is the sweep's instruction; clearing it here would have left
    // whatever the copy wrote with nothing pointing at it.
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: 'to_public',
    });
    // Busy until then, rather than a second attempt on top of the first.
    const again = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(again.status).toBe(HTTP_STATUS.CONFLICT);
    expect(again.body.detail).toBe(mediaMsg.fileBusy);
    expect(again.body.code).toBe(FILE_BUSY_CODE);

    clearObjectStoreFailures();
    await db
      .update(files)
      .set({ updatedAt: sql`now() - interval '11 minutes'` })
      .where(eq(files.id, file.id));
    expect(await retryTransitions()).toEqual({
      reverted: 1,
      finished: 0,
      failed: 0,
      hasMore: false,
    });
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: null,
    });
  });

  test('an unpublish whose source delete fails answers with the persisted state, and the sweep finishes it', async () => {
    const folderId = await createFolder(admin(), 'Unpublish pending');
    const file = await upload(admin(), folderId, svgForm('linger.svg'));
    const key = await keyOf(file.id);
    const published = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(published.status).toBe(HTTP_STATUS.OK);

    failObjectStore('DeleteObject');
    const unpublished = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/unpublish`
    );
    expect(unpublished.status).toBe(HTTP_STATUS.OK);
    // The row HAS flipped — the URL is private from here — but the public
    // object is still there, and the response says so.
    expect(unpublished.body.data).toMatchObject({
      bucketType: 'private',
      transition: 'cleanup',
    });
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'private',
      transition: 'cleanup',
    });
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(true);

    clearObjectStoreFailures();
    await db
      .update(files)
      .set({ updatedAt: sql`now() - interval '11 minutes'` })
      .where(eq(files.id, file.id));
    expect(await retryTransitions()).toEqual({
      reverted: 0,
      finished: 1,
      failed: 0,
      hasMore: false,
    });
    expect(await rowOf(file.id)).toMatchObject({ transition: null });
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
  });

  test('repeating a change whose cleanup failed answers done until the sweep; the opposite change stays busy', async () => {
    const folderId = await createFolder(admin(), 'Cleanup pending');
    const file = await upload(admin(), folderId, svgForm('pending.svg'));
    failObjectStore('DeleteObject');
    const published = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(published.body.data).toMatchObject({
      bucketType: 'public',
      transition: 'cleanup',
    });
    clearObjectStoreFailures();
    const [before] = await db
      .select({ updatedAt: files.updatedAt })
      .from(files)
      .where(eq(files.id, file.id));
    const audited = await auditActions(file.id);
    resetObjectStoreOps();

    const again = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(again.status, JSON.stringify(again.body)).toBe(HTTP_STATUS.OK);
    expect(again.body.data).toMatchObject({
      bucketType: 'public',
      transition: 'cleanup',
    });
    expect(storeOps()).toEqual([]);
    expect(await auditActions(file.id)).toEqual(audited);
    const [after] = await db
      .select({ updatedAt: files.updatedAt })
      .from(files)
      .where(eq(files.id, file.id));
    expect(after?.updatedAt).toEqual(before?.updatedAt);

    // Copying back while the private copy is being deleted would race it.
    const reversed = await call(
      admin(),
      'POST',
      `/api/dash/media/files/${file.id}/unpublish`
    );
    expect([reversed.status, reversed.body.code]).toEqual([
      HTTP_STATUS.CONFLICT,
      FILE_BUSY_CODE,
    ]);
    expect(await rowOf(file.id)).toMatchObject({
      bucketType: 'public',
      transition: 'cleanup',
    });
    expect(storeOps()).toEqual([]);
  });

  test('publish needs the publish grant; a view-only session is refused', async () => {
    const folderId = await createFolder(admin(), 'Publish grant');
    const file = await upload(admin(), folderId, svgForm());
    const answer = await call(
      viewer(),
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(await rowOf(file.id)).toMatchObject({ bucketType: 'private' });
  });
});

describe('deletion and the composite foreign key', () => {
  test('a referenced file cannot be deleted — the database refuses before any object is touched', async () => {
    const folderId = await createFolder(admin(), 'Referenced');
    const file = await upload(admin(), folderId, svgForm('cover.svg'));
    const key = await keyOf(file.id);
    await refer(file.id);
    resetObjectStoreOps();

    const refused = await call(admin(), 'DELETE', '/api/dash/media/files', {
      ids: [file.id],
    });
    expect(refused.status).toBe(HTTP_STATUS.CONFLICT);
    expect(refused.body.detail).toBe(mediaMsg.fileInUse);
    expect(refused.body.code).toBe(FILE_IN_USE_CODE);
    expect(await rowOf(file.id)).toMatchObject({ status: 'active' });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);
    expect(storeOps()).toEqual([]);

    // A referrer cannot be created on a pending file either.
    const pending = await withTransaction(async (tx) => {
      const [row] = await tx
        .insert(files)
        .values({
          r2Key: 'm/2026/09/pending-fixture.svg',
          bucketType: 'private',
          status: 'pending',
          kind: 'image',
          displayName: 'pending.svg',
          mimeType: 'image/svg+xml',
          uploadedBy: admin().user.userId,
        })
        .returning({ id: files.id });
      return row?.id ?? '';
    });
    // `db.execute` returns a lazy query, so it is awaited inside a real promise.
    await expect(
      (async () => {
        await refer(pending);
      })()
    ).rejects.toThrow();

    // Released, the delete goes through: row marked, object removed, row gone.
    await unrefer(file.id);
    const deleted = await call(admin(), 'DELETE', '/api/dash/media/files', {
      ids: [file.id],
    });
    expect(deleted.status).toBe(HTTP_STATUS.OK);
    expect(deleted.body.data).toEqual({ deleted: [file.id], pending: [] });
    expect(await rowOf(file.id)).toBeNull();
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(false);
    expect(storeOps().map((op) => op.kind)).toEqual([
      'DeleteObjects',
      'DeleteObjects',
    ]);
    expect(deletedBucketsFor(key)).toEqual(
      [PRIVATE_BUCKET, PUBLIC_BUCKET].toSorted(compareCodeUnits)
    );
    expect(await auditActions(file.id)).toContain('DELETE');
  });

  test('a delete whose object store fails reports the file as pending, invisible already; the sweep finishes it', async () => {
    const folderId = await createFolder(admin(), 'Deleting');
    const file = await upload(admin(), folderId, svgForm('half.svg'));
    const key = await keyOf(file.id);
    failObjectStore('DeleteObjects');

    const answer = await call(admin(), 'DELETE', '/api/dash/media/files', {
      ids: [file.id],
    });
    // Phase A committed: the row is gone from every listing and will never come
    // back, but the object is still there — and the answer says which is which.
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(answer.body.data).toEqual({ deleted: [], pending: [file.id] });
    expect(await rowOf(file.id)).toMatchObject({ status: 'deleting' });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);

    const listed = await call(
      admin(),
      'GET',
      `/api/dash/media?folder=${folderId}`
    );
    expect((listed.body.data as { files: MediaFile[] }).files).toEqual([]);
    const details = await call(
      admin(),
      'GET',
      `/api/dash/media/files/${file.id}`
    );
    expect(details.status).toBe(HTTP_STATUS.NOT_FOUND);

    // A second request for the same file is a 409, not a second phase A.
    const again = await call(admin(), 'DELETE', '/api/dash/media/files', {
      ids: [file.id],
    });
    expect(again.status).toBe(HTTP_STATUS.CONFLICT);
    expect(again.body.detail).toBe(mediaMsg.fileBusy);
    expect(again.body.code).toBe(FILE_BUSY_CODE);

    clearObjectStoreFailures();
    const swept = await sweepFiles();
    expect(swept.removed).toBe(1);
    expect(await rowOf(file.id)).toBeNull();
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(false);
  });

  /**
   * Dropping a bucket from the environment drops neither the objects in it nor
   * the rows that name it. `ENABLED_VISIBILITIES` is the set `finishDeleting`
   * sweeps, so an unaddressed bucket would otherwise read as clean and the row -
   * the last record of the key - would go while the object stayed stored, and in
   * the public bucket, readable at its own URL.
   */
  test('a row naming a bucket this deployment cannot address is retained; its sibling still goes', async () => {
    const folderId = await createFolder(admin(), 'Dropped public bucket');
    const published = await upload(admin(), folderId, svgForm('published.svg'));
    const kept = await upload(admin(), folderId, svgForm('kept.svg'));
    const publicKey = await keyOf(published.id);
    const privateKey = await keyOf(kept.id);
    await transitionFile({
      id: published.id,
      to: 'public',
      actor: actorOf(admin()),
    });

    let answer: Answer;
    const restore = withoutBucket('public');
    try {
      answer = await call(admin(), 'DELETE', '/api/dash/media/files', {
        ids: [published.id, kept.id],
      });
    } finally {
      restore();
    }

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(answer.body.data).toEqual({
      deleted: [kept.id],
      pending: [published.id],
    });
    expect(await rowOf(published.id)).toMatchObject({ status: 'deleting' });
    expect(storeHas(PUBLIC_BUCKET, publicKey)).toBe(true);
    // The bucket that IS configured is still swept, so nothing waits on the one
    // that is not.
    expect(await rowOf(kept.id)).toBeNull();
    expect(storeHas(PRIVATE_BUCKET, privateKey)).toBe(false);

    // Configured again, the retention pass finishes what it refused to guess at.
    const finished = await sweepFiles();
    expect(finished.removed).toBeGreaterThanOrEqual(1);
    expect(await rowOf(published.id)).toBeNull();
    expect(storeHas(PUBLIC_BUCKET, publicKey)).toBe(false);
  });

  test('the retention pass makes the same judgement for a dropped private bucket', async () => {
    const folderId = await createFolder(admin(), 'Dropped private bucket');
    const file = await upload(admin(), folderId, svgForm('private-only.svg'));
    const key = await keyOf(file.id);
    // Phase A only. The route would finish the delete here, and the retention
    // path is what this case is about.
    await db
      .update(files)
      .set({ status: 'deleting' })
      .where(eq(files.id, file.id));

    let swept: Awaited<ReturnType<typeof sweepFiles>>;
    const restore = withoutBucket('private');
    try {
      swept = await sweepFiles();
    } finally {
      restore();
    }

    expect(swept).toMatchObject({ degraded: true, hasMore: true });
    expect(await rowOf(file.id)).toMatchObject({ status: 'deleting' });
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(true);

    const finished = await sweepFiles();
    expect(finished.removed).toBeGreaterThanOrEqual(1);
    expect(await rowOf(file.id)).toBeNull();
    expect(storeHas(PRIVATE_BUCKET, key)).toBe(false);
  });

  /**
   * The purge is decided on the PUBLIC delete alone. Once the origin object is
   * gone the edge copy is what stays readable, for the full
   * `max-age=31536000`, and an unrelated private-bucket outage must not be what
   * keeps it there - the row is retained for that outage either way.
   */
  test('a private-bucket failure retains the row and still purges the public origin it removed', async () => {
    const folderId = await createFolder(admin(), 'Purge despite private');
    const file = await upload(admin(), folderId, svgForm('cached.svg'));
    const key = await keyOf(file.id);
    await transitionFile({
      id: file.id,
      to: 'public',
      actor: actorOf(admin()),
    });

    const realDeleteObjects = r2.deleteObjectsFromR2;
    const purged: string[][] = [];
    const deleteSpy = spyOn(r2, 'deleteObjectsFromR2').mockImplementation(
      async (params) => {
        if (params.bucketType === 'private')
          throw new Error('private bucket unreachable');
        return realDeleteObjects(params);
      }
    );
    // Spied rather than configured: the tier leaves the Cloudflare pair unset,
    // so the real `purgeUrls` is a no-op and could not tell the two outcomes
    // apart.
    const purgeSpy = spyOn(purge, 'purgeUrls').mockImplementation(
      async (urls) => {
        purged.push([...urls]);
        return { attempted: urls.length, purged: urls.length, failed: [] };
      }
    );

    let answer: Answer;
    try {
      answer = await call(admin(), 'DELETE', '/api/dash/media/files', {
        ids: [file.id],
      });
    } finally {
      deleteSpy.mockRestore();
      purgeSpy.mockRestore();
    }

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(answer.body.data).toEqual({ deleted: [], pending: [file.id] });
    expect(await rowOf(file.id)).toMatchObject({ status: 'deleting' });
    expect(storeHas(PUBLIC_BUCKET, key)).toBe(false);
    expect(purged).toEqual([[`${PUBLIC_URL}/${key}`]]);

    const finished = await sweepFiles();
    expect(finished.removed).toBeGreaterThanOrEqual(1);
    expect(await rowOf(file.id)).toBeNull();
  });

  /**
   * A private row's public URL was never served: a delete refuses a file
   * mid-transition, and a transition clears its marker only once the opposite
   * copy is deleted and purged. So the purge, and an outage of it, is no
   * business of a private delete.
   */
  test('a private file is deleted without a purge, and a failing purge holds back only the public one', async () => {
    const folderId = await createFolder(admin(), 'Purge public only');
    const published = await upload(admin(), folderId, svgForm('public.svg'));
    const kept = await upload(admin(), folderId, svgForm('private.svg'));
    const publicKey = await keyOf(published.id);
    await transitionFile({
      id: published.id,
      to: 'public',
      actor: actorOf(admin()),
    });

    const purged: string[][] = [];
    const purgeSpy = spyOn(purge, 'purgeUrls').mockImplementation(
      async (urls) => {
        purged.push([...urls]);
        return { attempted: urls.length, purged: 0, failed: [...urls] };
      }
    );

    let answer: Answer;
    try {
      answer = await call(admin(), 'DELETE', '/api/dash/media/files', {
        ids: [published.id, kept.id],
      });
    } finally {
      purgeSpy.mockRestore();
    }

    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(answer.body.data).toEqual({
      deleted: [kept.id],
      pending: [published.id],
    });
    expect(purged).toEqual([[`${PUBLIC_URL}/${publicKey}`]]);
    expect(await rowOf(kept.id)).toBeNull();
    expect(await rowOf(published.id)).toMatchObject({ status: 'deleting' });
  });

  test('a missing id is 404 and nothing in the batch is touched', async () => {
    const folderId = await createFolder(admin(), 'Batch');
    const file = await upload(admin(), folderId, svgForm());
    const answer = await call(admin(), 'DELETE', '/api/dash/media/files', {
      ids: [file.id, '0192b4b6-6f1a-7c3e-9a1f-2b3c4d5e6f70'],
    });
    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(await rowOf(file.id)).toMatchObject({ status: 'active' });
  });
});

describe('entity uploads: claiming, governance, unfiled', () => {
  test('an entity upload answers the row it inserted without reading it back, and a claim audits its files in one statement', async () => {
    const uploads = recordStatements();
    let first: MediaFile;
    try {
      // Without a source, so the only read of `files` left would be the row's.
      first = await withoutSources(() => uploadForRecord(admin(), 'first.svg'));
    } finally {
      uploads.stop();
    }
    expect(uploads.matching(/^select .* from "files"/i)).toEqual([]);
    const [stored] = await db
      .select({ createdAt: files.createdAt, updatedAt: files.updatedAt })
      .from(files)
      .where(eq(files.id, first.id));
    expect(first).toMatchObject({
      createdAt: stored?.createdAt.toISOString(),
      updatedAt: stored?.updatedAt.toISOString(),
    });

    const second = await uploadForRecord(admin(), 'second.svg');
    const claims = recordStatements();
    try {
      await withTransaction((tx) =>
        claimFiles(tx, { ids: [first.id, second.id], actor: actorOf(admin()) })
      );
    } finally {
      claims.stop();
    }
    expect(claims.matching(/^insert into "audit_logs"/i)).toHaveLength(1);
    expect(await auditActions(first.id)).toEqual(['INSERT', 'UPDATE']);
    expect(await auditActions(second.id)).toEqual(['INSERT', 'UPDATE']);
  });

  test('claim flips pending to active for the uploader only, with an audit event for the upload and for the claim', async () => {
    const file = await uploadForRecord(admin());
    expect(file.folderId).toBeNull();
    expect(await rowOf(file.id)).toMatchObject({ status: 'pending' });
    expect(await auditActions(file.id)).toEqual(['INSERT']);

    // Someone else cannot claim it.
    await expect(
      withTransaction((tx) =>
        claimFiles(tx, { ids: [file.id], actor: actorOf(viewer()) })
      )
    ).rejects.toMatchObject({
      message: mediaMsg.fileNotFound,
      code: FILE_NOT_FOUND_CODE,
    });
    expect(await rowOf(file.id)).toMatchObject({ status: 'pending' });

    const claimed = await withTransaction((tx) =>
      claimFiles(tx, { ids: [file.id], actor: actorOf(admin()) })
    );
    expect(claimed).toEqual([file.id]);
    expect(await rowOf(file.id)).toMatchObject({
      status: 'active',
      folderId: null,
    });
    expect(await auditActions(file.id)).toEqual(['INSERT', 'UPDATE']);

    // Claimed, but not in the library: no folder means not in the search.
    const search = await call(
      admin(),
      'GET',
      '/api/dash/media?scope=all&search=avatar'
    );
    expect((search.body.data as { files: MediaFile[] }).files).toEqual([]);

    // A second claim finds nothing pending.
    await expect(
      withTransaction((tx) =>
        claimFiles(tx, { ids: [file.id], actor: actorOf(admin()) })
      )
    ).rejects.toMatchObject({
      message: mediaMsg.fileNotFound,
      code: FILE_NOT_FOUND_CODE,
    });
  });

  test('a file a record holds is not the library’s; once the record lets go it is unfiled, listed, and adoptable', async () => {
    await withSource(PUBLIC_SOURCE, async () => {
      const file = await uploadForRecord(admin(), 'held.svg');
      await withTransaction(async (tx) => {
        await claimFiles(tx, { ids: [file.id], actor: actorOf(admin()) });
        await refer(file.id, tx);
      });

      // Every media route answers as if the file did not exist: the record's
      // routes are the way to it, whatever media grant the caller holds.
      const details = await call(
        viewer(),
        'GET',
        `/api/dash/media/files/${file.id}`
      );
      expect(details.status).toBe(HTTP_STATUS.NOT_FOUND);
      const renamed = await call(
        admin(),
        'PUT',
        `/api/dash/media/files/${file.id}`,
        { displayName: 'Hijacked' }
      );
      expect(renamed.status).toBe(HTTP_STATUS.NOT_FOUND);
      const published = await call(
        admin(),
        'POST',
        `/api/dash/media/files/${file.id}/publish`
      );
      expect(published.status).toBe(HTTP_STATUS.NOT_FOUND);
      const deleted = await call(admin(), 'DELETE', '/api/dash/media/files', {
        ids: [file.id],
      });
      expect(deleted.status).toBe(HTTP_STATUS.NOT_FOUND);
      expect(await rowOf(file.id)).toMatchObject({
        status: 'active',
        displayName: 'held.svg',
        bucketType: 'private',
      });
      const unfiledBefore = await call(
        admin(),
        'GET',
        '/api/dash/media?scope=unfiled'
      );
      expect(
        (unfiledBefore.body.data as { files: MediaFile[] }).files.map(
          (row) => row.id
        )
      ).not.toContain(file.id);

      // The record lets go: the file is nobody's, so it is the library's.
      await unrefer(file.id);
      const visible = await call(
        viewer(),
        'GET',
        `/api/dash/media/files/${file.id}`
      );
      expect(visible.status).toBe(HTTP_STATUS.OK);
      const unfiled = await call(
        admin(),
        'GET',
        '/api/dash/media?scope=unfiled'
      );
      expect(unfiled.status).toBe(HTTP_STATUS.OK);
      const listing = unfiled.body.data as {
        files: MediaFile[];
        retentionDays: number;
      };
      expect(listing.retentionDays).toBe(7);
      expect(listing.files.map((row) => row.id)).toContain(file.id);
      // The stamp comes from the nightly pass, and the sweep would reap it a week
      // after that; filing it takes it off that clock.
      const folderId = await createFolder(admin(), 'Adopted');
      const adopted = await call(
        admin(),
        'PUT',
        `/api/dash/media/files/${file.id}`,
        { folderId }
      );
      expect(adopted.status).toBe(HTTP_STATUS.OK);
      expect(adopted.body.data).toMatchObject({ unfiledAt: null });
      expect(await rowOf(file.id)).toMatchObject({ folderId, unfiledAt: null });
      const inFolder = await call(
        admin(),
        'GET',
        `/api/dash/media?folder=${folderId}`
      );
      expect(
        (inFolder.body.data as { files: MediaFile[] }).files.map(
          (row) => row.id
        )
      ).toEqual([file.id]);
      const unfiledAfter = await call(
        admin(),
        'GET',
        '/api/dash/media?scope=unfiled'
      );
      expect(
        (unfiledAfter.body.data as { files: MediaFile[] }).files.map(
          (row) => row.id
        )
      ).not.toContain(file.id);
    });
  });

  test('with no owner table registered the guards fail closed: nothing is unfiled, nothing is reaped, and the media API keeps to the library', async () => {
    await withoutSources(async () => {
      // The state before a feature owns files. `unreferenced()` answering "true" here made
      // `mediaGoverned` always true — the entity boundary inert — and put every
      // claimed entity upload on the reaper's clock.
      const file = await uploadForRecord(admin(), 'ungoverned.svg');
      await withTransaction((tx) =>
        claimFiles(tx, { ids: [file.id], actor: actorOf(admin()) })
      );
      expect(await rowOf(file.id)).toMatchObject({
        status: 'active',
        folderId: null,
      });

      const details = await call(
        admin(),
        'GET',
        `/api/dash/media/files/${file.id}`
      );
      expect(details.status).toBe(HTTP_STATUS.NOT_FOUND);
      const unfiled = await call(
        admin(),
        'GET',
        '/api/dash/media?scope=unfiled'
      );
      expect(
        (unfiled.body.data as { files: MediaFile[] }).files.map((row) => row.id)
      ).not.toContain(file.id);

      const swept = await sweepFiles();
      expect(swept.unfiled).toEqual({ stamped: 0, reaped: 0 });
      expect(await rowOf(file.id)).toMatchObject({ unfiledAt: null });
    });
  });

  test('linkFiles authorises the SOURCE files, and validates the whole batch before anything is published', async () => {
    const publicPurpose = {
      visibility: 'public' as const,
      kinds: ['image' as const],
    };

    // A file a PRIVATE record holds is that record's. A grant to write some
    // other record is not authorisation to reach it, and `linkFiles` used to
    // accept every active id and publish it.
    await withSource(PRIVATE_SOURCE, async () => {
      const held = await uploadForRecord(admin(), 'held-private.svg');
      await withTransaction(async (tx) => {
        await claimFiles(tx, { ids: [held.id], actor: actorOf(admin()) });
        await refer(held.id, tx);
      });

      await expect(
        linkFiles({
          ids: [held.id],
          purpose: publicPurpose,
          ...linkerOf(admin()),
          write: async () => {},
        })
      ).rejects.toMatchObject({
        message: mediaMsg.linkNotAllowed,
        code: LINK_NOT_ALLOWED_CODE,
      });
      expect(await rowOf(held.id)).toMatchObject({
        bucketType: 'private',
        transition: null,
      });
      expect(storeHas(PUBLIC_BUCKET, await keyOf(held.id))).toBe(false);
    });

    await withSource(PUBLIC_SOURCE, async () => {
      // An unfiled orphan is adopted through the media routes, which need a
      // media grant; a link is not a second way in.
      const orphan = await uploadForRecord(admin(), 'orphan.svg');
      await withTransaction((tx) =>
        claimFiles(tx, { ids: [orphan.id], actor: actorOf(admin()) })
      );
      await expect(
        linkFiles({
          ids: [orphan.id],
          purpose: publicPurpose,
          ...linkerOf(admin()),
          write: async () => {},
        })
      ).rejects.toMatchObject({
        message: mediaMsg.linkNotAllowed,
        code: LINK_NOT_ALLOWED_CODE,
      });
      expect(await rowOf(orphan.id)).toMatchObject({ bucketType: 'private' });
      expect(storeHas(PUBLIC_BUCKET, await keyOf(orphan.id))).toBe(false);

      // A rejected link must not leave a published document behind: the batch
      // is read once before the first external call, so the kind refusal lands
      // before the promotion rather than after it.
      const folderId = await createFolder(admin(), 'Rejected link');
      const document = await upload(admin(), folderId, pdfForm('rejected.pdf'));
      await expect(
        linkFiles({
          ids: [document.id],
          purpose: publicPurpose,
          ...linkerOf(admin()),
          write: async () => {},
        })
      ).rejects.toMatchObject({
        message: mediaMsg.kindNotAllowedHere,
        code: FILE_KIND_NOT_ALLOWED_CODE,
      });
      expect(await rowOf(document.id)).toMatchObject({
        bucketType: 'private',
        transition: null,
      });
      expect(storeHas(PUBLIC_BUCKET, await keyOf(document.id))).toBe(false);
    });
  });

  test('linkFiles promotes, attaches under the lock, and refuses a file an unpublish took back in between', async () => {
    await withSource(PUBLIC_SOURCE, async () => {
      const purpose = {
        visibility: 'public' as const,
        kinds: ['image' as const],
      };
      const folderId = await createFolder(admin(), 'Linked');

      // The picker's case: a private library file linked to a public record.
      const picked = await upload(admin(), folderId, svgForm('picked.svg'));
      await linkFiles({
        ids: [picked.id],
        purpose,
        ...linkerOf(admin()),
        write: async (tx) => {
          await refer(picked.id, tx);
        },
      });
      expect(await rowOf(picked.id)).toMatchObject({
        bucketType: 'public',
        transition: null,
      });
      expect(storeHas(PUBLIC_BUCKET, await keyOf(picked.id))).toBe(true);
      expect(await referrerCount(picked.id)).toBe(1);
      const unpublish = await call(
        admin(),
        'POST',
        `/api/dash/media/files/${picked.id}/unpublish`
      );
      expect(unpublish.status).toBe(HTTP_STATUS.CONFLICT);
      expect(unpublish.body.detail).toBe(mediaMsg.unpublishInUse);
      expect(unpublish.body.code).toBe(UNPUBLISH_IN_USE_CODE);

      // The race: promoted, then unpublished by someone else before the owner's
      // transaction — the attach sees a private file and refuses, so no public
      // record ever points at a private object.
      const raced = await upload(admin(), folderId, svgForm('raced.svg'));
      await promoteForLink({
        ids: [raced.id],
        purpose,
        ...linkerOf(admin()),
      });
      expect(await rowOf(raced.id)).toMatchObject({ bucketType: 'public' });
      await transitionFile({
        id: raced.id,
        to: 'private',
        actor: actorOf(admin()),
      });
      await expect(
        withTransaction(async (tx) => {
          await attachFiles(tx, {
            ids: [raced.id],
            purpose,
            actor: actorOf(admin()),
          });
          await refer(raced.id, tx);
        })
      ).rejects.toMatchObject({
        message: mediaMsg.linkVisibilityMismatch,
        code: LINK_VISIBILITY_MISMATCH_CODE,
      });
      expect(await referrerCount(raced.id)).toBe(0);

      // A pending upload made for a private purpose cannot be attached to a
      // public one: the upload route decided its bucket, and a link is not the
      // place to change it.
      const pendingPrivate = await uploadForRecord(admin(), 'pending.svg');
      await expect(
        withTransaction((tx) =>
          attachFiles(tx, {
            ids: [pendingPrivate.id],
            purpose,
            actor: actorOf(admin()),
          })
        )
      ).rejects.toMatchObject({
        message: mediaMsg.linkVisibilityMismatch,
        code: LINK_VISIBILITY_MISMATCH_CODE,
      });
      expect(await rowOf(pendingPrivate.id)).toMatchObject({
        status: 'pending',
      });

      // The form's case with a matching purpose: claimed and attached in one
      // transaction with the owner's own row.
      const privatePurpose = {
        visibility: 'private' as const,
        kinds: ['image' as const],
      };
      await linkFiles({
        ids: [pendingPrivate.id],
        purpose: privatePurpose,
        ...linkerOf(admin()),
        write: async (tx) => {
          await refer(pendingPrivate.id, tx);
        },
      });
      expect(await rowOf(pendingPrivate.id)).toMatchObject({
        status: 'active',
        bucketType: 'private',
      });
      expect(await referrerCount(pendingPrivate.id)).toBe(1);
    });
  });

  test('a link that would publish takes media.publish, read from the database', async () => {
    // Linking used to publish on the owner's write grant alone, so any
    // create/edit holder could make a private library file world-readable
    // through the first public purpose a project declares.
    await withSource(PUBLIC_SOURCE, async () => {
      const purpose = {
        visibility: 'public' as const,
        kinds: ['image' as const],
      };
      const folderId = await createFolder(admin(), 'Linked without publish');
      const refusedWith = async (
        linker: ReturnType<typeof linkerOf>,
        fileId: string
      ) => {
        await expect(
          linkFiles({
            ids: [fileId],
            purpose,
            ...linker,
            write: async (tx) => {
              await refer(fileId, tx);
            },
          })
        ).rejects.toMatchObject({ status: HTTP_STATUS.FORBIDDEN });
        expect(await rowOf(fileId)).toMatchObject({
          bucketType: 'private',
          transition: null,
        });
        expect(storeHas(PUBLIC_BUCKET, await keyOf(fileId))).toBe(false);
        expect(await referrerCount(fileId)).toBe(0);
      };

      const editor = await signedInUser({
        permissions: { media: { view: true, create: true, edit: true } },
      });
      const unpublished = await upload(admin(), folderId, svgForm('no.svg'));
      await refusedWith(linkerOf(editor), unpublished.id);

      // Revoked after sign-in: the session's cached matrix still says yes.
      const publisher = await signedInUser({
        permissions: {
          media: { view: true, create: true, edit: true, publish: true },
        },
      });
      await db
        .update(rolePermissions)
        .set({ permissions: { view: true, create: true, edit: true } })
        .where(
          and(
            eq(rolePermissions.roleId, publisher.user.roleId),
            eq(rolePermissions.pageName, 'media')
          )
        );
      const revoked = await upload(admin(), folderId, svgForm('revoked.svg'));
      await refusedWith(linkerOf(publisher), revoked.id);
    });
  });

  test('an upload to a public purpose takes media.publish', async () => {
    const cover: UploadPurpose = { visibility: 'public', kinds: ['image'] };
    const path = '/api/upload/file?resource=users&purpose=cover';
    const publicPuts = () =>
      storeOpsOf('PutObject').filter((op) => op.bucket === PUBLIC_BUCKET)
        .length;

    await withSource(PUBLIC_SOURCE, () =>
      withUploadPurpose('users', 'cover', cover, async () => {
        const writer = await signedInUser({
          permissions: { users: { view: true, create: true, edit: true } },
        });
        const putsBefore = publicPuts();
        const refused = await call(
          writer,
          'POST',
          path,
          svgForm('cover.svg', 'files')
        );
        expect(refused.status, JSON.stringify(refused.body)).toBe(
          HTTP_STATUS.FORBIDDEN
        );
        expect(publicPuts()).toBe(putsBefore);

        const publisher = await signedInUser({
          permissions: {
            users: { view: true, create: true, edit: true },
            media: { view: true, publish: true },
          },
        });
        const accepted = await call(
          publisher,
          'POST',
          path,
          svgForm('cover.svg', 'files')
        );
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(
          HTTP_STATUS.CREATED
        );
        const [file] = accepted.body.data as MediaFile[];
        expect(file?.bucketType).toBe('public');
        expect(storeHas(PUBLIC_BUCKET, await keyOf(file?.id ?? ''))).toBe(true);
      })
    );
  });
});

/**
 * The lock-wait protocol, which is the whole of the entity boundary's safety.
 *
 * Every media mutation takes a plain `SELECT … FOR UPDATE` and evaluates
 * `mediaGoverned` in a SECOND statement of the same transaction. Selecting it
 * inside the locking statement reads a pre-lock snapshot — the correlated
 * subquery runs under the statement's original snapshot even though the row
 * itself is re-read — so a claim that commits during the wait is invisible, and
 * a media grant renames, publishes or moves a file an owner record now holds
 * (reproduced against the pre-fix tree). Nothing else in the suite would notice
 * an edit that folded the check back into the locking statement.
 */
describe('a media mutation that waited for an owner transaction', () => {
  /**
   * Claims `fileId` and inserts its referrer, then HOLDS the row lock until the
   * returned `release` is called. Resolves once the claim has actually run, so
   * a caller that fires a request afterwards is guaranteed to queue behind it.
   */
  async function claimHeldOpen(
    fileId: string
  ): Promise<{ release: () => Promise<void> }> {
    const claimed = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const held = withTransaction(async (tx) => {
      await claimFiles(tx, { ids: [fileId], actor: actorOf(admin()) });
      await refer(fileId, tx);
      claimed.resolve();
      await gate.promise;
    });
    await claimed.promise;
    return {
      release: async () => {
        gate.resolve();
        await held;
      },
    };
  }

  /** Is some backend blocked on a row lock taken by `SELECT … FOR UPDATE`? */
  async function blockedOnRowLock(): Promise<boolean> {
    const rows = await db.execute(sql`
      select 1 from pg_stat_activity
      where datname = current_database()
        and wait_event_type = 'Lock'
        and query ilike '%for update%'
      limit 1
    `);
    return rows.length > 0;
  }

  /**
   * Fires `request`, waits until it is blocked on the owner's row lock, lets the
   * owner commit, and answers with the response.
   */
  async function afterTheLockWait(
    fileId: string,
    request: () => Promise<Answer>
  ): Promise<Answer> {
    const holder = await claimHeldOpen(fileId);
    const pending = request();
    try {
      await until(
        blockedOnRowLock,
        'the media request to block on the row lock'
      );
    } finally {
      await holder.release();
    }
    return pending;
  }

  test('a rename waits, then answers 404 for the file the owner claimed', async () => {
    await withSource(PRIVATE_SOURCE, async () => {
      const file = await uploadForRecord(admin(), 'raced-rename.svg');
      const answer = await afterTheLockWait(file.id, () =>
        call(admin(), 'PUT', `/api/dash/media/files/${file.id}`, {
          displayName: 'Hijacked',
        })
      );
      expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
      expect(await rowOf(file.id)).toMatchObject({
        displayName: 'raced-rename.svg',
        folderId: null,
      });
      await unrefer(file.id);
    });
  });

  test('a publish waits, then answers 404 and puts nothing in the public bucket', async () => {
    await withSource(PRIVATE_SOURCE, async () => {
      const file = await uploadForRecord(admin(), 'raced-publish.svg');
      const answer = await afterTheLockWait(file.id, () =>
        call(admin(), 'POST', `/api/dash/media/files/${file.id}/publish`)
      );
      expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
      expect(await rowOf(file.id)).toMatchObject({
        bucketType: 'private',
        transition: null,
      });
      expect(storeHas(PUBLIC_BUCKET, await keyOf(file.id))).toBe(false);
      await unrefer(file.id);
    });
  });

  test('a batch move waits, then answers 404 and moves nothing', async () => {
    await withSource(PRIVATE_SOURCE, async () => {
      const folderId = await createFolder(admin(), 'Raced move');
      const file = await uploadForRecord(admin(), 'raced-move.svg');
      const answer = await afterTheLockWait(file.id, () =>
        call(admin(), 'PUT', '/api/dash/media/files', {
          ids: [file.id],
          folderId,
        })
      );
      expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
      expect(await rowOf(file.id)).toMatchObject({ folderId: null });
      await unrefer(file.id);
    });
  });
});

describe('moving a batch of files', () => {
  test('one transaction for the whole selection: every file lands in the folder, an unfiled one is adopted, and each move is audited', async () => {
    await withSource(PUBLIC_SOURCE, async () => {
      const from = await createFolder(admin(), 'Batch source');
      const to = await createFolder(admin(), 'Batch destination');
      const one = await upload(admin(), from, svgForm('batch-one.svg'));
      const two = await upload(admin(), from, svgForm('batch-two.svg'));

      // A former entity upload nobody holds: the sweep has stamped it, and
      // filing it here is the adoption the unfiled listing offers.
      const orphan = await uploadForRecord(admin(), 'batch-orphan.svg');
      await withTransaction((tx) =>
        claimFiles(tx, { ids: [orphan.id], actor: actorOf(admin()) })
      );
      await sweepFiles();
      const stamped = await rowOf(orphan.id);
      expect(stamped?.unfiledAt).toBeInstanceOf(Date);

      const answer = await call(admin(), 'PUT', '/api/dash/media/files', {
        ids: [one.id, two.id, orphan.id],
        folderId: to,
      });
      expect(answer.status, JSON.stringify(answer.body)).toBe(HTTP_STATUS.OK);
      expect(answer.body.data).toEqual({
        unfiledAt: null,
        updatedAt: expect.any(String),
      });

      for (const id of [one.id, two.id, orphan.id])
        expect(await rowOf(id)).toMatchObject({
          folderId: to,
          unfiledAt: null,
        });
      const inFolder = await call(
        admin(),
        'GET',
        `/api/dash/media?folder=${to}`
      );
      expect((inFolder.body.data as { files: MediaFile[] }).files.length).toBe(
        3
      );
      // Database only: moving a file never touches its object.
      expect(storeOpsOf('CopyObject')).toEqual([]);
      expect(await auditActions(one.id)).toEqual(['INSERT', 'UPDATE']);
    });
  });

  test('an id the caller may not move moves nothing, and the destination has to exist', async () => {
    const from = await createFolder(admin(), 'Batch refusals');
    const to = await createFolder(admin(), 'Batch refusals target');
    const mine = await upload(admin(), from, svgForm('kept.svg'));

    const missing = await call(admin(), 'PUT', '/api/dash/media/files', {
      ids: [mine.id, generateUuidV7()],
      folderId: to,
    });
    expect(missing.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(await rowOf(mine.id)).toMatchObject({ folderId: from });

    const gone = await call(admin(), 'PUT', '/api/dash/media/files', {
      ids: [mine.id],
      folderId: generateUuidV7(),
    });
    expect(gone.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(gone.body.detail).toBe(mediaMsg.folderNotFound);
    expect(gone.body.code).toBe(FOLDER_NOT_FOUND_CODE);
    expect(await rowOf(mine.id)).toMatchObject({ folderId: from });

    // `editOwn` narrows the batch the same way it narrows one file: someone
    // else's upload is not there to be moved.
    const owner = await signedInUser({
      permissions: { media: { view: true, editOwn: true } },
    });
    const refused = await call(owner, 'PUT', '/api/dash/media/files', {
      ids: [mine.id],
      folderId: to,
    });
    expect(refused.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(await rowOf(mine.id)).toMatchObject({ folderId: from });
  });
});

describe('recursive folder delete', () => {
  test('the subtree goes in one request: files first through the three-phase delete, then the folders, deepest first', async () => {
    const parent = await createFolder(admin(), 'Tree parent');
    const child = await createFolderUnder(admin(), 'Tree child', parent);
    const top = await upload(admin(), parent, svgForm('top.svg'));
    const deep = await upload(admin(), child, svgForm('deep.svg'));
    const keys = [await keyOf(top.id), await keyOf(deep.id)];

    const answer = await call(
      admin(),
      'DELETE',
      `/api/dash/media/folders/${parent}?recursive=true`
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(HTTP_STATUS.OK);
    const outcome = answer.body.data as {
      folders: number;
      deleted: string[];
      pending: string[];
    };
    expect(outcome.folders).toBe(2);
    expect(outcome.deleted.toSorted(compareCodeUnits)).toEqual(
      [top.id, deep.id].toSorted(compareCodeUnits)
    );
    expect(outcome.pending).toEqual([]);

    expect(await rowOf(top.id)).toBeNull();
    expect(await rowOf(deep.id)).toBeNull();
    for (const key of keys) expect(storeHas(PRIVATE_BUCKET, key)).toBe(false);
    for (const id of [parent, child]) {
      const listed = await call(admin(), 'GET', `/api/dash/media?folder=${id}`);
      expect(listed.status).toBe(HTTP_STATUS.NOT_FOUND);
    }
    // Both halves are audited: the files by the deletion, the folders here.
    expect(await auditActions(top.id)).toContain('DELETE');
    expect(await folderAuditActions(child)).toEqual(['INSERT', 'DELETE']);
  });

  test('a file a record holds refuses the whole tree, and nothing is deleted', async () => {
    await withSource(PUBLIC_SOURCE, async () => {
      const parent = await createFolder(admin(), 'Tree held');
      const held = await upload(admin(), parent, svgForm('held-in-tree.svg'));
      await refer(held.id);

      const answer = await call(
        admin(),
        'DELETE',
        `/api/dash/media/folders/${parent}?recursive=true`
      );
      expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
      expect(await rowOf(held.id)).toMatchObject({ status: 'active' });
      expect(storeHas(PRIVATE_BUCKET, await keyOf(held.id))).toBe(true);
      const listed = await call(
        admin(),
        'GET',
        `/api/dash/media?folder=${parent}`
      );
      expect(listed.status).toBe(HTTP_STATUS.OK);
      await unrefer(held.id);
    });
  });

  test('an upload still in flight refuses before anything is deleted', async () => {
    const parent = await createFolder(admin(), 'Tree busy');
    const settled = await upload(admin(), parent, svgForm('settled.svg'));
    // A row the upload route has written but not activated: its object may not
    // even exist yet, and it is not this request's to remove.
    await db.insert(files).values({
      r2Key: 'm/2026/09/in-flight.webp',
      bucketType: 'private',
      status: 'pending',
      kind: 'image',
      folderId: parent,
      displayName: 'in-flight.webp',
      mimeType: 'image/webp',
      sizeBytes: 10,
      uploadedBy: admin().user.userId,
    });

    const answer = await call(
      admin(),
      'DELETE',
      `/api/dash/media/folders/${parent}?recursive=true`
    );
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(answer.body.detail).toBe(mediaMsg.folderBusy);
    expect(answer.body.code).toBe(FOLDER_BUSY_CODE);
    expect(await rowOf(settled.id)).toMatchObject({ status: 'active' });
  });

  test('one descendant over the cap is refused whole; exactly the cap goes, and an unknown recursive value is a 422', async () => {
    const parent = await createFolder(admin(), 'Tree oversized');
    const seed = (folderId: string, count: number, tag: string) =>
      db.insert(files).values(
        Array.from({ length: count }, (_, index) => ({
          r2Key: `m/2026/09/${tag}-${index}.webp`,
          bucketType: 'private' as const,
          status: 'active' as const,
          kind: 'image' as const,
          folderId,
          displayName: `${tag}-${index}.webp`,
          mimeType: 'image/webp',
          sizeBytes: 10,
          uploadedBy: admin().user.userId,
        }))
      );
    // One MORE than the cap allows: the folder itself is what is being deleted,
    // so it is not one of the descendants the bound counts.
    await seed(parent, FOLDER_RECURSIVE_DELETE_MAX + 1, 'cap');

    const tooBig = await call(
      admin(),
      'DELETE',
      `/api/dash/media/folders/${parent}?recursive=true`
    );
    expect(tooBig.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(tooBig.body.detail).toBe(mediaMsg.folderTooLarge);
    expect(tooBig.body.code).toBe(SELECTION_TOO_LARGE_CODE);
    expect(await filesInFolder(parent)).toBe(FOLDER_RECURSIVE_DELETE_MAX + 1);

    // Anything but `true` is a refusal rather than a quieter delete.
    const unknown = await call(
      admin(),
      'DELETE',
      `/api/dash/media/folders/${parent}?recursive=please`
    );
    expect(unknown.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(unknown.body.detail).toBe(mediaMsg.invalidRecursive);

    // And without the flag a folder with anything in it is still a 409.
    const notEmpty = await call(
      admin(),
      'DELETE',
      `/api/dash/media/folders/${parent}`
    );
    expect(notEmpty.status).toBe(HTTP_STATUS.CONFLICT);
    expect(notEmpty.body.detail).toBe(mediaMsg.folderNotEmpty);
    expect(notEmpty.body.code).toBe(FOLDER_NOT_EMPTY_CODE);

    // The partner assertion: a tree of exactly the cap is inside it and goes.
    const atCap = await createFolder(admin(), 'Tree at the cap');
    await seed(atCap, FOLDER_RECURSIVE_DELETE_MAX, 'at-cap');
    const allowed = await call(
      admin(),
      'DELETE',
      `/api/dash/media/folders/${atCap}?recursive=true`
    );
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(HTTP_STATUS.OK);
    expect((allowed.body.data as { folders: number }).folders).toBe(1);
    expect(await filesInFolder(atCap)).toBe(0);
  });

  test('an `own` scope reaches the files too: a tree holding someone else’s upload is refused before anything is deleted', async () => {
    const parent = await createFolder(admin(), 'Tree shared');
    const mine = await upload(admin(), parent, svgForm('mine-in-tree.svg'));
    const owner = await signedInUser({
      permissions: { media: { view: true, deleteOwn: true } },
    });

    const refused = await call(
      owner,
      'DELETE',
      `/api/dash/media/folders/${parent}?recursive=true`
    );
    expect(refused.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(await rowOf(mine.id)).toMatchObject({ status: 'active' });
    expect(storeHas(PRIVATE_BUCKET, await keyOf(mine.id))).toBe(true);
    const listed = await call(
      admin(),
      'GET',
      `/api/dash/media?folder=${parent}`
    );
    expect(listed.status).toBe(HTTP_STATUS.OK);
  });
});

/** A subfolder, which the folder route takes as `parentId`. */
async function createFolderUnder(
  session: SignedInSession,
  name: string,
  parentId: string
): Promise<string> {
  const answer = await call(session, 'POST', '/api/dash/media/folders', {
    name,
    parentId,
  });
  expect(answer.status, JSON.stringify(answer.body)).toBe(HTTP_STATUS.CREATED);
  return (answer.body.data as { id: string }).id;
}

async function folderAuditActions(id: string): Promise<string[]> {
  const rows = await db
    .select({ action: auditLogs.action })
    .from(auditLogs)
    .where(and(eq(auditLogs.tableName, 'folders'), eq(auditLogs.recordId, id)))
    .orderBy(auditLogs.createdAt, auditLogs.id);
  return rows.map((row) => row.action);
}

async function filesInFolder(folderId: string): Promise<number> {
  const rows = await db
    .select({ id: files.id })
    .from(files)
    .where(eq(files.folderId, folderId));
  return rows.length;
}

/** Polls `condition` rather than sleeping a fixed time, and fails loudly instead of hanging the tier. */
async function until(
  condition: () => boolean | Promise<boolean>,
  label: string
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await condition()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * Runs the rest of the case as a deployment that no longer configures `bucket`,
 * and hands back the restore. The membership of this set is what every consumer
 * reads; the environment variable behind it is read once at module load.
 */
function withoutBucket(bucket: BucketType): () => void {
  const enabled = r2.ENABLED_VISIBILITIES as Set<BucketType>;
  const configured = [...enabled];
  enabled.delete(bucket);
  return () => {
    // Rebuilt rather than re-added: the iteration order is the order
    // `finishDeleting` sweeps the buckets in.
    enabled.clear();
    for (const entry of configured) enabled.add(entry);
  };
}

/** Drops the recorded operations but keeps the objects — the objects ARE the fixture. */
function resetObjectStoreOps(): void {
  const kept = storeOps().length;
  // `storeOps()` is the live array; splicing it clears the recording without
  // touching the object map, which `resetObjectStore()` would also empty.
  (storeOps() as unknown as unknown[]).splice(0, kept);
}

/**
 * Uploads in flight across the process (`acquireUploadSlot`,
 * `lib/media/upload.ts`): each body is buffered whole and held through the R2
 * write, so the per-account budgets alone let many accounts add up.
 */
describe('the process-wide upload slot', () => {
  async function waitFor(condition: () => boolean): Promise<void> {
    const giveUpAt = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > giveUpAt) throw new Error('condition not reached');
      await Bun.sleep(5);
    }
  }

  test('past its slots and queue, an upload is refused before its body is read and writes nothing', async () => {
    const folderId = await createFolder(admin(), 'Upload slots');
    // One account per share: an account holds at most `UPLOADS_PER_ACCOUNT`,
    // and a body with no Content-Length is charged the whole ceiling.
    const accounts = (UPLOAD_SLOTS + UPLOAD_QUEUE) / UPLOADS_PER_ACCOUNT;
    const uploaders = await Promise.all(
      Array.from({ length: accounts + 1 }, () =>
        signedInUser({ permissions: { media: { view: true, create: true } } })
      )
    );
    const uploader = (n: number): SignedInSession => {
      const session = uploaders[n];
      if (!session) throw new Error(`no uploader ${n}`);
      return session;
    };
    const rowsBefore = await db.select({ id: files.id }).from(files);
    const putsBefore = storeOpsOf('PutObject').length;
    const release = holdPuts();
    const admitted = Array.from(
      { length: UPLOAD_SLOTS + UPLOAD_QUEUE },
      (_, n) =>
        call(
          uploader(n % accounts),
          'POST',
          `/api/dash/media/files?folder=${folderId}`,
          pdfForm(`held-${n}.pdf`)
        )
    );
    try {
      // The slots' uploads are parked in their R2 writes, the rest queued.
      await waitFor(
        () => storeOpsOf('PutObject').length - putsBefore === UPLOAD_SLOTS
      );

      const response = await app.handle(
        authedRequest(
          uploader(accounts),
          `/api/dash/media/files?folder=${folderId}`,
          {
            method: 'POST',
            body: pdfForm('refused.pdf'),
          }
        )
      );
      expect(response.status).toBe(HTTP_STATUS.SERVICE_UNAVAILABLE);
      expect(response.headers.get('retry-after')).toBe('5');
      expect(storeOpsOf('PutObject').length - putsBefore).toBe(UPLOAD_SLOTS);
    } finally {
      release();
    }

    const answers = await Promise.all(admitted);
    expect(answers.map((answer) => answer.status)).toEqual(
      answers.map(() => HTTP_STATUS.CREATED)
    );
    const rowsAfter = await db.select({ id: files.id }).from(files);
    expect(rowsAfter.length - rowsBefore.length).toBe(
      UPLOAD_SLOTS + UPLOAD_QUEUE
    );
  });

  test('one account past its share is refused 429 and writes nothing, while others upload', async () => {
    const folderId = await createFolder(admin(), 'Upload share');
    const owner = await signedInUser({
      permissions: { media: { view: true, create: true } },
    });
    const putsBefore = storeOpsOf('PutObject').length;
    const release = holdPuts();
    const held = Array.from({ length: UPLOADS_PER_ACCOUNT }, (_, n) =>
      call(
        owner,
        'POST',
        `/api/dash/media/files?folder=${folderId}`,
        pdfForm(`own-${n}.pdf`)
      )
    );
    try {
      await waitFor(
        () =>
          storeOpsOf('PutObject').length - putsBefore === UPLOADS_PER_ACCOUNT
      );
      const refused = await app.handle(
        authedRequest(owner, `/api/dash/media/files?folder=${folderId}`, {
          method: 'POST',
          body: pdfForm('third.pdf'),
        })
      );
      expect(refused.status).toBe(HTTP_STATUS.TOO_MANY_REQUESTS);
      expect(refused.headers.get('retry-after')).toBe('5');
      expect(storeOpsOf('PutObject').length - putsBefore).toBe(
        UPLOADS_PER_ACCOUNT
      );
    } finally {
      release();
    }
    const answers = await Promise.all(held);
    expect(answers.map((answer) => answer.status)).toEqual(
      answers.map(() => HTTP_STATUS.CREATED)
    );
    // The refused upload left no row of its own, pending or active.
    const owned = await db
      .select({ id: files.id })
      .from(files)
      .where(eq(files.uploadedBy, owner.user.userId));
    expect(owned).toHaveLength(UPLOADS_PER_ACCOUNT);
    // The share came back once they finished.
    await upload(owner, folderId, pdfForm('after.pdf'));
  });
});
