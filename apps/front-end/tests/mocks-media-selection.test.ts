import { describe, expect, test } from 'bun:test';
import type { Answer } from './mocks-harness';

import * as z from 'zod';
import {
  FILE_BUSY_CODE,
  FILE_IN_USE_CODE,
  FOLDER_CYCLE_CODE,
  FOLDER_NAME_EXISTS_CODE,
  FOLDER_NOT_EMPTY_CODE,
  FOLDER_NOT_FOUND_CODE,
  SELECTION_TOO_LARGE_CODE,
} from '@app/shared/error-codes';
import { HTTP_STATUS } from '@app/shared/http-status';
import { mediaMsg } from '@app/shared/messages/media';
import { mediaValidationMsg } from '@app/shared/messages/validation';
import {
  deletedFolderSchema,
  deletePreviewSchema,
  mediaFolderDetailsSchema,
  mediaStatsSchema,
  movedSelectionSchema,
} from '@app/shared/responses/media';
import { FOLDER_RECURSIVE_DELETE_MAX } from '@app/shared/validation/constants';

import { call, messageOf, signIn, store, useMockApi } from './mocks-harness';

useMockApi();

const folderNamed = (name: string) => {
  const folder = store.folders.all().find((f) => f.name === name);
  if (!folder) throw new Error(`no seeded folder ${name}`);
  return folder;
};

const fileNamed = (name: string) => {
  const file = store.mediaFiles.all().find((f) => f.displayName === name);
  if (!file) throw new Error(`no seeded file ${name}`);
  return file;
};

// A refusal names no ids by leaving `data` out.
const envelope = z.looseObject({
  data: z.unknown().optional(),
  code: z.string().optional(),
});
const dataOf = (answer: Answer) => envelope.parse(answer.json).data;
const codeOf = (answer: Answer) => envelope.parse(answer.json).code;

const refusalShape = z.object({
  fileIds: z.array(z.string()).optional(),
  folderIds: z.array(z.string()).optional(),
});
const blockersOf = (answer: Answer) => refusalShape.parse(dataOf(answer));

const move = (body: unknown) => call('PUT', '/api/dash/media', body);
const remove = (body: unknown) => call('DELETE', '/api/dash/media', body);
const preview = (body: unknown) =>
  call('POST', '/api/dash/media/delete-preview', body);

const sortedIds = (ids: string[]) => [...ids].sort();

describe('the mixed move', () => {
  test('moves files and folders together and names what was re-parented', async () => {
    await signIn('admin@gmail.com');
    const target = folderNamed('العقود');
    const dark = folderNamed('نسخ داكنة');
    const logo = fileNamed('رمز الشعار.webp');
    const already = fileNamed('عقد الخدمات.pdf');
    const answer = await move({
      fileIds: [logo.id, already.id],
      folderIds: [dark.id],
      to: target.id,
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    const moved = movedSelectionSchema.parse(dataOf(answer));
    // Already there: written, not re-parented.
    expect(moved.fileIds).toEqual([logo.id]);
    expect(moved.folderIds).toEqual([dark.id]);
    expect(store.folders.find(dark.id)?.parentId).toBe(target.id);
    expect(store.mediaFiles.find(logo.id)?.folderId).toBe(target.id);
  });

  test('an item inside a selected folder goes with it, not on its own', async () => {
    await signIn('admin@gmail.com');
    const logos = folderNamed('الشعارات');
    const inside = fileNamed('الشعار الداكن.svg');
    const target = folderNamed('العقود');
    const answer = await move({
      fileIds: [inside.id],
      folderIds: [logos.id],
      to: target.id,
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    const moved = movedSelectionSchema.parse(dataOf(answer));
    expect(moved).toMatchObject({ fileIds: [], folderIds: [logos.id] });
    expect(store.mediaFiles.find(inside.id)?.folderId).toBe(
      folderNamed('نسخ داكنة').id
    );
  });

  test('a folder into its own subtree is a cycle naming the folder', async () => {
    await signIn('admin@gmail.com');
    const archive = folderNamed('الأرشيف');
    const below = folderNamed('2025');
    const answer = await move({ folderIds: [archive.id], to: below.id });
    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(codeOf(answer)).toBe(FOLDER_CYCLE_CODE);
    expect(blockersOf(answer).folderIds).toEqual([archive.id]);
  });

  test('a name taken at the destination names the folders that clash', async () => {
    await signIn('admin@gmail.com');
    // A subfolder named like a root folder, in another case.
    const dark = folderNamed('نسخ داكنة');
    store.folders.update(dark.id, { name: 'العقود'.toUpperCase() });
    const answer = await move({ folderIds: [dark.id], to: null });
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(codeOf(answer)).toBe(FOLDER_NAME_EXISTS_CODE);
    expect(blockersOf(answer).folderIds).toEqual([dark.id]);
    expect(store.folders.find(dark.id)?.parentId).toBe(
      folderNamed('الشعارات').id
    );
  });

  test('files cannot go to the root, which holds folders only', async () => {
    await signIn('admin@gmail.com');
    const file = fileNamed('رمز الشعار.webp');
    const answer = await move({ fileIds: [file.id], to: null });
    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(answer)).toBe(mediaValidationMsg.filesToRoot);
  });

  test('a file mid-change refuses the whole move, naming it', async () => {
    await signIn('admin@gmail.com');
    const busy = fileNamed('تقرير سنوي.pdf');
    const other = fileNamed('رمز الشعار.webp');
    const answer = await move({
      fileIds: [busy.id, other.id],
      to: folderNamed('العقود').id,
    });
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(codeOf(answer)).toBe(FILE_BUSY_CODE);
    expect(blockersOf(answer).fileIds).toEqual([busy.id]);
    expect(store.mediaFiles.find(other.id)?.folderId).toBe(
      folderNamed('الشعارات').id
    );
  });

  test('a destination that is gone is the folder 404', async () => {
    await signIn('admin@gmail.com');
    const answer = await move({
      folderIds: [folderNamed('مجلد فارغ').id],
      to: '01900000-0000-7000-8000-00000000dead',
    });
    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(codeOf(answer)).toBe(FOLDER_NOT_FOUND_CODE);
  });
});

describe('the mixed delete', () => {
  test('deletes a tree with files beside it, naming every folder deleted', async () => {
    await signIn('admin@gmail.com');
    const invoices = folderNamed('الفواتير');
    const year = folderNamed('2025');
    const loose = fileNamed('عقد الصيانة.docx');
    const inside = fileNamed('فاتورة يناير.pdf');
    const answer = await remove({
      fileIds: [loose.id],
      folderIds: [invoices.id],
      recursive: true,
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    const outcome = deletedFolderSchema.parse(dataOf(answer));
    expect(outcome.folders).toBe(2);
    expect(outcome.folderIds).toEqual(sortedIds([invoices.id, year.id]));
    expect(outcome.deleted).toContain(loose.id);
    expect(outcome.deleted).toContain(inside.id);
    expect(store.folders.find(year.id)).toBeUndefined();
    expect(store.mediaFiles.find(inside.id)).toBeUndefined();
  });

  test('a file mid-change inside the tree refuses it all, naming the file', async () => {
    await signIn('admin@gmail.com');
    const archive = folderNamed('الأرشيف');
    const busy = fileNamed('تقرير سنوي.pdf');
    const answer = await remove({ folderIds: [archive.id], recursive: true });
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(codeOf(answer)).toBe(FILE_BUSY_CODE);
    expect(blockersOf(answer).fileIds).toEqual([busy.id]);
    expect(store.folders.find(archive.id)).toBeDefined();
  });

  test('a folder with contents, without recursive, is refused naming it', async () => {
    await signIn('admin@gmail.com');
    const contracts = folderNamed('العقود');
    const empty = folderNamed('مجلد فارغ');
    const answer = await remove({ folderIds: [contracts.id, empty.id] });
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(codeOf(answer)).toBe(FOLDER_NOT_EMPTY_CODE);
    expect(blockersOf(answer).folderIds).toEqual([contracts.id]);
    expect(store.folders.find(empty.id)).toBeDefined();
  });

  test('a used file inside the tree refuses it all, naming the file and its record', async () => {
    await signIn('admin@gmail.com');
    const logos = folderNamed('الشعارات');
    const held = fileNamed('صورة الملف الشخصي.webp');
    const answer = await remove({ folderIds: [logos.id], recursive: true });
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(codeOf(answer)).toBe(FILE_IN_USE_CODE);
    expect(blockersOf(answer).fileIds).toEqual([held.id]);
    expect(messageOf(answer)).toBe(mediaMsg.fileInUseBy(['صورة مستخدم'], 0));
    expect(store.folders.find(logos.id)).toBeDefined();
  });

  test('past the cap the selection is refused as too large', async () => {
    await signIn('admin@gmail.com');
    const empty = folderNamed('مجلد فارغ');
    const stamp = new Date().toISOString();
    const template = fileNamed('مرفق قديم.pdf');
    for (let i = 0; i <= FOLDER_RECURSIVE_DELETE_MAX; i += 1)
      store.mediaFiles.insert({
        ...template,
        id: `01900000-0000-7000-8000-${(i + 1).toString(16).padStart(12, '0')}`,
        folderId: empty.id,
        unfiledAt: null,
        createdAt: stamp,
        updatedAt: stamp,
      });
    const answer = await remove({ folderIds: [empty.id], recursive: true });
    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(codeOf(answer)).toBe(SELECTION_TOO_LARGE_CODE);
    expect(messageOf(answer)).toBe(mediaMsg.folderTooLarge);
  });
});

describe('the delete preview', () => {
  test('reads what the delete would meet, without deleting', async () => {
    await signIn('admin@gmail.com');
    const logos = folderNamed('الشعارات');
    const held = fileNamed('صورة الملف الشخصي.webp');

    const flat = deletePreviewSchema.parse(
      dataOf(await preview({ folderIds: [logos.id] }))
    );
    expect(flat.nonEmptyFolderIds).toEqual([logos.id]);

    const deep = deletePreviewSchema.parse(
      dataOf(await preview({ folderIds: [logos.id], recursive: true }))
    );
    expect(deep).toMatchObject({
      folders: 2,
      files: 4,
      exceedsLimit: false,
      nonEmptyFolderIds: [],
      inUseFileIds: [held.id],
      unfinishedFolderIds: [],
    });
    expect(store.folders.find(logos.id)).toBeDefined();
  });

  test('a missing folder is the delete`s own 404', async () => {
    await signIn('admin@gmail.com');
    const answer = await preview({
      folderIds: ['01900000-0000-7000-8000-00000000dead'],
    });
    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(codeOf(answer)).toBe(FOLDER_NOT_FOUND_CODE);
  });
});

describe('figures', () => {
  test('folder details total the whole subtree; the root holds the library`s', async () => {
    await signIn('admin@gmail.com');
    const archive = folderNamed('الأرشيف');
    const details = mediaFolderDetailsSchema.parse(
      dataOf(await call('GET', `/api/dash/media/folders/${archive.id}`))
    );
    expect(details.breadcrumbs).toEqual([{ id: archive.id, name: 'الأرشيف' }]);
    expect(details.totals).toEqual({
      folders: 2,
      files: 3,
      bytes: 3_100_000 + 220_000 + 140_000,
    });
    expect(details).toMatchObject({ subfolderCount: 1, fileCount: 1 });

    const stats = mediaStatsSchema.parse(
      dataOf(await call('GET', '/api/dash/media/stats'))
    );
    expect(stats.folders).toBe(store.folders.all().length);
    expect(stats.files).toBe(store.mediaFiles.all().length);
  });

  test('a folder that is gone is not found', async () => {
    await signIn('admin@gmail.com');
    const answer = await call(
      'GET',
      '/api/dash/media/folders/01900000-0000-7000-8000-00000000dead'
    );
    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(codeOf(answer)).toBe(FOLDER_NOT_FOUND_CODE);
  });
});
