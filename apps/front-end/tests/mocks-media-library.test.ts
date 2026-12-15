import { describe, expect, test } from 'bun:test';
import type { Answer } from './mocks-harness';

import * as z from 'zod';
import { HTTP_STATUS } from '@app/shared/http-status';
import { mediaMsg } from '@app/shared/messages/media';
import { MSG_INSUFFICIENT_PERMISSIONS } from '@app/shared/messages/permissions';
import { idRequired } from '@app/shared/messages/validation';
import { FOLDER_RECURSIVE_DELETE_MAX } from '@app/shared/validation/constants';
import { listingSchemas, toLibraryPage } from '@/lib/media/schemas';

import {
  api,
  call,
  createdId,
  messageOf,
  signIn,
  signInWithRole,
  store,
  useMockApi,
} from './mocks-harness';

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

const listingShape = z.object({
  data: z.object({ files: z.array(z.object({ id: z.string() })) }).loose(),
  meta: z.object({
    page: z.number(),
    perPage: z.number(),
    total: z.number(),
    pageCount: z.number(),
  }),
});

const data = ({ json }: Answer) =>
  z.looseObject({ data: z.unknown() }).parse(json).data;

const listing = (query: string) => call('GET', `/api/dash/media?${query}`);

/** The page the client builds from an answer, which also proves the answer reads. */
const pageOf = (scope: 'folder' | 'all' | 'unfiled', answer: Answer) => {
  const { meta } = listingShape.parse(answer.json);
  return toLibraryPage(listingSchemas[scope].parse(data(answer)), meta);
};

const upload = (folder: string, file: File, field = 'file') => {
  const body = new FormData();
  body.append(field, file);
  return fetch(api(`/api/dash/media/files?folder=${folder}`), {
    method: 'POST',
    body,
  }).then(async (response) => ({
    status: response.status,
    json: (await response.json()) as unknown,
  }));
};

describe('listing', () => {
  test('the root holds folders only', async () => {
    await signIn('admin@gmail.com');
    const answer = await listing('scope=folder');
    expect(answer.status).toBe(HTTP_STATUS.OK);
    const page = pageOf('folder', answer);
    expect(page.data).toEqual([]);
    expect(page.context).toMatchObject({ scope: 'folder', breadcrumbs: [] });
    if (page.context.scope !== 'folder') throw new Error('scope');
    const names = page.context.folders.map(({ name }) => name);
    expect(names).toContain('الشعارات');
    expect(names).not.toContain('نسخ داكنة');
    expect(page.canPublish).toBe(true);
  });

  test('a folder lists its path, subfolders and one page of files', async () => {
    await signIn('admin@gmail.com');
    const products = folderNamed('صور المنتجات');
    const answer = await listing(`folder=${products.id}`);
    const page = pageOf('folder', answer);
    expect(page.data).toHaveLength(10);
    expect(page.meta).toMatchObject({ total: 14, pageCount: 2 });
    expect(page.context).toMatchObject({
      breadcrumbs: [{ id: products.id, name: products.name }],
    });

    const second = pageOf(
      'folder',
      await listing(`folder=${products.id}&page=2`)
    );
    expect(second.data).toHaveLength(4);
  });

  test('a nested folder lists the path from the root', async () => {
    await signIn('admin@gmail.com');
    const year = folderNamed('2025');
    const page = pageOf('folder', await listing(`folder=${year.id}`));
    expect(
      page.context.scope === 'folder' &&
        page.context.breadcrumbs.map(({ name }) => name)
    ).toEqual(['الأرشيف', 'الفواتير', '2025']);
  });

  test('refuses an unknown scope, a malformed folder and a missing one', async () => {
    await signIn('admin@gmail.com');
    const scope = await listing('scope=trash');
    expect(scope.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(scope)).toBe(mediaMsg.invalidScope);

    const malformed = await listing('folder=nope');
    expect(malformed.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(malformed)).toBe(idRequired);

    const missing = await listing(
      `folder=${'01900000-0000-7000-8000-ffffffffffff'}`
    );
    expect(missing.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(messageOf(missing)).toBe(mediaMsg.folderNotFound);
  });

  test('rejects a filter on a column it does not offer, and filters by type', async () => {
    await signIn('admin@gmail.com');
    const products = folderNamed('صور المنتجات');
    const bad = await listing(
      `folder=${products.id}&filters=${encodeURIComponent(
        JSON.stringify([
          {
            id: 'r2Key',
            value: 'x',
            variant: 'text',
            operator: 'iLike',
            filterId: 'a',
          },
        ])
      )}`
    );
    expect(bad.status).toBeGreaterThanOrEqual(HTTP_STATUS.BAD_REQUEST);

    const sorted = await listing(
      `folder=${products.id}&sort=${encodeURIComponent(
        JSON.stringify([{ id: 'sizeBytes', desc: false }])
      )}`
    );
    const sizes = pageOf('folder', sorted).data.map((f) => f.sizeBytes);
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
  });

  test('the whole library searches files everywhere and names matching folders with their path', async () => {
    await signIn('admin@gmail.com');
    const answer = await listing(
      `scope=all&search=${encodeURIComponent('الفواتير')}`
    );
    const page = pageOf('all', answer);
    expect(page.context).toMatchObject({
      scope: 'all',
      foldersTruncated: false,
      folders: [
        {
          name: 'الفواتير',
          breadcrumbs: [{ name: 'الأرشيف' }, { name: 'الفواتير' }],
        },
      ],
    });

    const everything = pageOf('all', await listing('scope=all&perPage=100'));
    expect(everything.data.every((f) => f.folderId !== null)).toBe(true);
    expect(everything.context).toMatchObject({ folders: [] });
  });

  test('the folder search matches a name however its hamza was typed', async () => {
    await signIn('admin@gmail.com');
    const page = pageOf(
      'all',
      await listing(`scope=all&search=${encodeURIComponent('الارشيف')}`)
    );
    expect(page.context).toMatchObject({ folders: [{ name: 'الأرشيف' }] });
  });

  test('the unfiled scope lists the files in no folder, with the retention period', async () => {
    await signIn('admin@gmail.com');
    const page = pageOf('unfiled', await listing('scope=unfiled'));
    expect(page.data.length).toBeGreaterThan(0);
    expect(page.data.every((f) => f.folderId === null && f.unfiledAt)).toBe(
      true
    );
    expect(page.context).toEqual({ scope: 'unfiled', retentionDays: 7 });
  });

  test('is refused without the view grant, and offers publishing only to who holds it', async () => {
    await signInWithRole({ home: ['view'] });
    const refused = await listing('scope=folder');
    expect(refused.status).toBe(HTTP_STATUS.FORBIDDEN);
    expect(messageOf(refused)).toBe(MSG_INSUFFICIENT_PERMISSIONS);

    await signInWithRole({ media: ['view'] });
    expect(pageOf('folder', await listing('scope=folder')).canPublish).toBe(
      false
    );
  });
});

describe('session grants', () => {
  test('get-session carries the role matrix the dashboard reads', async () => {
    await signInWithRole({ media: ['view', 'create'] });
    const { json } = await call('GET', '/api/auth/get-session');
    const parsed = z
      .looseObject({
        session: z.looseObject({
          metadata: z.looseObject({
            permissions: z.record(
              z.string(),
              z.record(z.string(), z.boolean())
            ),
          }),
        }),
      })
      .parse(json);
    expect(parsed.session.metadata.permissions['media']).toMatchObject({
      view: true,
      create: true,
      edit: false,
      publish: false,
    });
  });
});

describe('files', () => {
  test('the detail names where a file is used, as far as the caller may see', async () => {
    const held = fileNamed('صورة الملف الشخصي.webp');
    await signIn('admin@gmail.com');
    const full = z
      .looseObject({
        data: z.looseObject({
          downloadUrl: z.string(),
          usedBy: z.array(z.object({ label: z.string() })),
          hiddenUsages: z.number(),
        }),
      })
      .parse((await call('GET', `/api/dash/media/files/${held.id}`)).json);
    expect(full.data.usedBy).toEqual([{ label: 'صورة مستخدم' }]);
    expect(full.data.hiddenUsages).toBe(0);

    await signInWithRole({ media: ['view'] });
    const hidden = z
      .looseObject({
        data: z.looseObject({
          usedBy: z.array(z.unknown()),
          hiddenUsages: z.number(),
        }),
      })
      .parse((await call('GET', `/api/dash/media/files/${held.id}`)).json);
    expect(hidden.data).toMatchObject({ usedBy: [], hiddenUsages: 1 });
  });

  test('a missing or malformed id is not found', async () => {
    await signIn('admin@gmail.com');
    for (const id of ['nope', '01900000-0000-7000-8000-ffffffffffff']) {
      const answer = await call('GET', `/api/dash/media/files/${id}`);
      expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
      expect(messageOf(answer)).toBe(mediaMsg.fileNotFound);
    }
  });

  test('a file nobody holds in no folder is the unfiled file, and moving it adopts it', async () => {
    await signIn('admin@gmail.com');
    const stray = fileNamed('مرفق قديم.pdf');
    const target = folderNamed('العقود');
    const answer = await call('PUT', '/api/dash/media/files', {
      ids: [stray.id],
      folderId: target.id,
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(store.mediaFiles.find(stray.id)).toMatchObject({
      folderId: target.id,
      unfiledAt: null,
    });
  });

  test('a rename answers the stored name and a move needs a folder that exists', async () => {
    await signIn('admin@gmail.com');
    const file = fileNamed('عقد الخدمات.pdf');
    const renamed = await call('PUT', `/api/dash/media/files/${file.id}`, {
      displayName: '  عقد   جديد.pdf ',
    });
    expect(renamed.status).toBe(HTTP_STATUS.OK);
    expect(data(renamed)).toMatchObject({ displayName: 'عقد جديد.pdf' });

    const moved = await call('PUT', `/api/dash/media/files/${file.id}`, {
      folderId: '01900000-0000-7000-8000-ffffffffffff',
    });
    expect(moved.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(messageOf(moved)).toBe(mediaMsg.folderNotFound);

    const empty = await call('PUT', `/api/dash/media/files/${file.id}`, {});
    expect(empty.status).toBe(HTTP_STATUS.UNPROCESSABLE);
  });

  test('a bulk move is all or nothing', async () => {
    await signIn('admin@gmail.com');
    const first = fileNamed('عقد الخدمات.pdf');
    const target = folderNamed('الشعارات');
    const answer = await call('PUT', '/api/dash/media/files', {
      ids: [first.id, '01900000-0000-7000-8000-ffffffffffff'],
      folderId: target.id,
    });
    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(messageOf(answer)).toBe(mediaMsg.fileNotFound);
    expect(store.mediaFiles.find(first.id)?.folderId).toBe(first.folderId);
  });

  test('an own-scope grant reaches only the files the caller uploaded', async () => {
    await signIn('user1@gmail.com');
    const mine = store.mediaFiles
      .all()
      .find(
        (f) =>
          f.uploadedBy ===
          store.users.all().find((u) => u.email === 'user1@gmail.com')?.id
      );
    const theirs = fileNamed('عقد الخدمات.pdf');
    if (!mine) throw new Error('no file of the editor');

    const foreign = await call('PUT', `/api/dash/media/files/${theirs.id}`, {
      displayName: 'x',
    });
    expect(foreign.status).toBe(HTTP_STATUS.NOT_FOUND);
    const own = await call('PUT', `/api/dash/media/files/${mine.id}`, {
      displayName: 'x',
    });
    expect(own.status).toBe(HTTP_STATUS.OK);

    const publish = await call(
      'POST',
      `/api/dash/media/files/${mine.id}/publish`
    );
    expect(publish.status).toBe(HTTP_STATUS.FORBIDDEN);
  });

  test('deleting a file a record holds is refused whole and names the record', async () => {
    await signIn('admin@gmail.com');
    const held = fileNamed('صورة الملف الشخصي.webp');
    const other = fileNamed('الشعار الرئيسي.svg');
    const answer = await call('DELETE', '/api/dash/media/files', {
      ids: [other.id, held.id],
    });
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(answer)).toBe(mediaMsg.fileInUseBy(['صورة مستخدم'], 0));
    expect(store.mediaFiles.find(other.id)).toBeDefined();
  });

  test('deleting removes the files from every listing', async () => {
    await signIn('admin@gmail.com');
    const file = fileNamed('عقد الصيانة.docx');
    const answer = await call('DELETE', '/api/dash/media/files', {
      ids: [file.id],
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
    expect(data(answer)).toEqual({ deleted: [file.id], pending: [] });
    expect(store.mediaFiles.find(file.id)).toBeUndefined();
  });

  test('a batch past the limit is a 422', async () => {
    await signIn('admin@gmail.com');
    const ids = Array.from(
      { length: 51 },
      (_, i) => `01900000-0000-7000-8000-${i.toString(16).padStart(12, '0')}`
    );
    const answer = await call('DELETE', '/api/dash/media/files', { ids });
    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
  });
});

describe('visibility', () => {
  test('publishing answers the settled file, as the server does when the stale copy goes', async () => {
    await signIn('admin@gmail.com');
    const file = fileNamed('رمز الشعار.webp');
    const published = await call(
      'POST',
      `/api/dash/media/files/${file.id}/publish`
    );
    expect(published.status).toBe(HTTP_STATUS.OK);
    expect(data(published)).toMatchObject({
      bucketType: 'public',
      transition: null,
    });

    const renamed = await call('PUT', `/api/dash/media/files/${file.id}`, {
      displayName: 'x.webp',
    });
    expect(renamed.status).toBe(HTTP_STATUS.OK);
  });

  test('a file mid-change answers 409 busy to every write', async () => {
    await signIn('admin@gmail.com');
    const file = fileNamed('تقرير سنوي.pdf');
    expect(file.transition).toBe('cleanup');
    const busy = await call('PUT', `/api/dash/media/files/${file.id}`, {
      displayName: 'x.pdf',
    });
    expect(busy.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(busy)).toBe(mediaMsg.fileBusy);
  });

  test('a settled change releases the file', async () => {
    await signIn('admin@gmail.com');
    const file = fileNamed('تقرير سنوي.pdf');
    store.mediaFiles.update(file.id, {
      settlesAt: new Date(Date.now() - 1000).toISOString(),
    });
    const answer = await call('PUT', `/api/dash/media/files/${file.id}`, {
      displayName: 'تقرير.pdf',
    });
    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('a file a public record uses cannot be unpublished', async () => {
    await signIn('admin@gmail.com');
    const held = fileNamed('صورة الملف الشخصي.webp');
    const answer = await call(
      'POST',
      `/api/dash/media/files/${held.id}/unpublish`
    );
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(answer)).toBe(mediaMsg.unpublishInUse);
  });

  test('is refused without the publish grant', async () => {
    await signInWithRole({ media: ['view', 'edit'] });
    const answer = await call(
      'POST',
      `/api/dash/media/files/${fileNamed('رمز الشعار.webp').id}/publish`
    );
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
  });
});

describe('folders', () => {
  test('creates a folder, refusing a name taken among siblings in any case', async () => {
    await signIn('admin@gmail.com');
    const created = await call('POST', '/api/dash/media/folders', {
      parentId: null,
      name: '  جديد   كثيراً ',
    });
    expect(created.status).toBe(HTTP_STATUS.CREATED);
    expect(data(created)).toMatchObject({ name: 'جديد كثيراً' });
    expect(createdId(created)).toBeTruthy();

    const twin = await call('POST', '/api/dash/media/folders', {
      name: 'جديد كثيراً',
    });
    expect(twin.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(twin)).toBe(mediaMsg.folderNameExists);

    const latin = await call('POST', '/api/dash/media/folders', {
      parentId: folderNamed('الشعارات').id,
      name: 'Logos',
    });
    expect(latin.status).toBe(HTTP_STATUS.CREATED);
    const upper = await call('POST', '/api/dash/media/folders', {
      parentId: folderNamed('الشعارات').id,
      name: 'LOGOS',
    });
    expect(upper.status).toBe(HTTP_STATUS.CONFLICT);
  });

  test('refuses a bad name, a missing parent and a tree that is too deep', async () => {
    await signIn('admin@gmail.com');
    const slash = await call('POST', '/api/dash/media/folders', {
      name: 'a/b',
    });
    expect(slash.status).toBe(HTTP_STATUS.UNPROCESSABLE);

    const orphan = await call('POST', '/api/dash/media/folders', {
      parentId: '01900000-0000-7000-8000-ffffffffffff',
      name: 'x',
    });
    expect(orphan.status).toBe(HTTP_STATUS.NOT_FOUND);

    let parentId: string | null = null;
    for (let depth = 1; depth <= 10; depth += 1) {
      const level = await call('POST', '/api/dash/media/folders', {
        parentId,
        name: `مستوى ${depth}`,
      });
      expect(level.status).toBe(HTTP_STATUS.CREATED);
      parentId = createdId(level);
    }
    const tooDeep = await call('POST', '/api/dash/media/folders', {
      parentId,
      name: 'أعمق',
    });
    expect(tooDeep.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(tooDeep)).toBe(mediaMsg.folderTooDeep);
  });

  test('renames and moves, refusing a move into itself or a collision', async () => {
    await signIn('admin@gmail.com');
    const archive = folderNamed('الأرشيف');
    const invoices = folderNamed('الفواتير');

    const renamed = await call(
      'PUT',
      `/api/dash/media/folders/${invoices.id}`,
      {
        name: 'فواتير',
      }
    );
    expect(data(renamed)).toMatchObject({ name: 'فواتير' });

    const cycle = await call('PUT', `/api/dash/media/folders/${archive.id}`, {
      parentId: invoices.id,
    });
    expect(cycle.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(cycle)).toBe(mediaMsg.folderCycle);

    const toRoot = await call('PUT', `/api/dash/media/folders/${invoices.id}`, {
      parentId: null,
    });
    expect(toRoot.status).toBe(HTTP_STATUS.OK);
    expect(store.folders.find(invoices.id)?.parentId).toBeNull();

    const clash = await call('PUT', `/api/dash/media/folders/${invoices.id}`, {
      name: 'الشعارات',
    });
    expect(clash.status).toBe(HTTP_STATUS.CONFLICT);

    const nothing = await call(
      'PUT',
      `/api/dash/media/folders/${invoices.id}`,
      {}
    );
    expect(nothing.status).toBe(HTTP_STATUS.UNPROCESSABLE);
  });

  test('deletes an empty folder only, unless asked for the whole tree', async () => {
    await signIn('admin@gmail.com');
    const empty = folderNamed('مجلد فارغ');
    const archive = folderNamed('الأرشيف');
    const invoice = fileNamed('فاتورة يناير.pdf');

    const full = await call('DELETE', `/api/dash/media/folders/${archive.id}`);
    expect(full.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(full)).toBe(mediaMsg.folderNotEmpty);

    const odd = await call(
      'DELETE',
      `/api/dash/media/folders/${archive.id}?recursive=yes`
    );
    expect(odd.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(odd)).toBe(mediaMsg.invalidRecursive);

    const gone = await call('DELETE', `/api/dash/media/folders/${empty.id}`);
    expect(data(gone)).toEqual({
      folders: 1,
      folderIds: [empty.id],
      deleted: [],
      pending: [],
    });

    // The annual report is still mid-change, which holds the whole tree.
    const held = await call(
      'DELETE',
      `/api/dash/media/folders/${archive.id}?recursive=true`
    );
    expect(held.status).toBe(HTTP_STATUS.CONFLICT);
    expect(messageOf(held)).toBe(mediaMsg.fileBusy);

    store.mediaFiles.update(fileNamed('تقرير سنوي.pdf').id, {
      settlesAt: new Date(Date.now() - 1000).toISOString(),
    });
    const whole = await call(
      'DELETE',
      `/api/dash/media/folders/${archive.id}?recursive=true`
    );
    expect(whole.status).toBe(HTTP_STATUS.OK);
    expect(data(whole)).toMatchObject({ folders: 3 });
    expect(store.folders.find(archive.id)).toBeUndefined();
    expect(store.mediaFiles.find(invoice.id)).toBeUndefined();
  });

  test('a tree with a held file is refused whole', async () => {
    await signIn('admin@gmail.com');
    const logos = folderNamed('الشعارات');
    const answer = await call(
      'DELETE',
      `/api/dash/media/folders/${logos.id}?recursive=true`
    );
    expect(answer.status).toBe(HTTP_STATUS.CONFLICT);
    expect(store.folders.find(logos.id)).toBeDefined();
    expect(
      store.mediaFiles.find(fileNamed('الشعار الداكن.svg').id)
    ).toBeDefined();
  });

  test('a tree past the limit is a 422', async () => {
    await signIn('admin@gmail.com');
    const target = folderNamed('العقود');
    const template = fileNamed('عقد الخدمات.pdf');
    for (let i = 0; i <= FOLDER_RECURSIVE_DELETE_MAX; i += 1)
      store.mediaFiles.insert({
        ...template,
        id: `01900000-0000-7000-8001-${i.toString(16).padStart(12, '0')}`,
      });
    const answer = await call(
      'DELETE',
      `/api/dash/media/folders/${target.id}?recursive=true`
    );
    expect(answer.status).toBe(HTTP_STATUS.UNPROCESSABLE);
    expect(messageOf(answer)).toBe(mediaMsg.folderTooLarge);
  });

  test('an own-scope grant does not reach a folder someone else created', async () => {
    await signIn('user1@gmail.com');
    const theirs = folderNamed('الشعارات');
    const answer = await call('DELETE', `/api/dash/media/folders/${theirs.id}`);
    expect(answer.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(messageOf(answer)).toBe(mediaMsg.folderNotFound);
    const mine = folderNamed('مجلد فارغ');
    const own = await call('DELETE', `/api/dash/media/folders/${mine.id}`);
    expect(own.status).toBe(HTTP_STATUS.OK);
  });
});

describe('upload', () => {
  const png = () =>
    new File([new Uint8Array(100)], 'شعار.png', { type: 'image/png' });

  test('stores one file in a folder, private, and lists it', async () => {
    await signIn('admin@gmail.com');
    const folder = folderNamed('العقود');
    const answer = await upload(folder.id, png());
    expect(answer.status).toBe(HTTP_STATUS.CREATED);
    const stored = z
      .looseObject({
        data: z.looseObject({
          id: z.string(),
          folderId: z.string(),
          bucketType: z.string(),
          mimeType: z.string(),
        }),
      })
      .parse(answer.json).data;
    expect(stored).toMatchObject({
      folderId: folder.id,
      bucketType: 'private',
      mimeType: 'image/webp',
    });
    const page = pageOf('folder', await listing(`folder=${folder.id}`));
    expect(page.data.map(({ id }) => id)).toContain(stored.id);
  });

  test('answers as the server does for a bad folder, a missing file and a type it refuses', async () => {
    await signIn('admin@gmail.com');
    const folder = folderNamed('العقود');

    const missing = await upload('01900000-0000-7000-8000-ffffffffffff', png());
    expect(missing.status).toBe(HTTP_STATUS.NOT_FOUND);
    expect(messageOf(missing)).toBe(mediaMsg.folderNotFound);

    const wrongField = await upload(folder.id, png(), 'files');
    expect(wrongField.status).toBe(HTTP_STATUS.BAD_REQUEST);

    const jpeg = await upload(
      folder.id,
      new File([new Uint8Array(10)], 'a.jpg', { type: 'image/jpeg' })
    );
    expect(jpeg.status).toBe(HTTP_STATUS.BAD_REQUEST);
  });

  test('is refused without the create grant', async () => {
    await signInWithRole({ media: ['view'] });
    const answer = await upload(folderNamed('العقود').id, png());
    expect(answer.status).toBe(HTTP_STATUS.FORBIDDEN);
  });
});
