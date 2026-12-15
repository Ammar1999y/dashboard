import { describe, expect, test } from 'bun:test';
import type { MediaContext } from '@/components/dash/media/context';
import type { LibraryFolderDetails, LibraryStats } from '@/lib/media/schemas';
import type { EntityID } from '@app/shared/types';

import { QueryClient } from '@tanstack/react-query';

// The harness first: it sets the flag `@/lib/env` reads when it loads.
import { signIn, store, useMockApi } from './mocks-harness';

const { endpointPageQuery } = await import('@/lib/api/query');
const { listMedia } = await import('@app/shared/api/media');
const { folderDetailsKeys, statsKey } = await import('@/lib/media/api');
const { cacheFileUploaded, cacheFolderCreated, cacheFolderRenamed, trailOf } =
  await import('@/lib/media/cache');
const { fileKey, folderKey } = await import('@/lib/media/keys');
const { DEFAULT_SORT, listingState, NO_FILTERS } =
  await import('@/lib/media/listing');
const { libraryPagesKey } = await import('@/lib/media/queries');
const { listingSchemas, toLibraryPage } = await import('@/lib/media/schemas');
const { dropMove } = await import('@/components/dash/media/operations');
const { deleteItems } = await import('@/components/dash/media/remove');
const { readListing, folderSource } =
  await import('@/components/dash/media/use-listing');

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

const allowAll = () => true;

function contextFor(queryClient: QueryClient): MediaContext {
  return {
    queryClient,
    access: {
      userId: store.users.all()[0]?.id ?? '',
      displayName: 'admin',
      canCreate: true,
      canEdit: true,
      canDelete: true,
      canEditFile: allowAll,
      canDeleteFile: allowAll,
      canEditFolder: allowAll,
      canDeleteFolder: allowAll,
    },
    signal: new AbortController().signal,
    focusBrowser: () => undefined,
    pickFiles: () => undefined,
  };
}

/**
 * A folder's first page, cached where the views' `useListing` reads it with
 * the browser's default sort and filters.
 */
async function listed(queryClient: QueryClient, folder: EntityID | null) {
  const state = listingState(DEFAULT_SORT, NO_FILTERS, '');
  const { queryFn } = endpointPageQuery(
    listMedia,
    { query: { scope: 'folder', ...(folder && { folder }) } },
    {
      queryKey: [],
      state: { ...state, page: 1 },
      narrow: listingSchemas.folder,
      toPage: toLibraryPage,
    }
  );
  const page = await queryFn({ signal: new AbortController().signal });
  queryClient.setQueryData(libraryPagesKey('folder', folder, state), {
    pages: [page],
    pageParams: [1],
  });
}

const filesListed = (queryClient: QueryClient, folder: EntityID) =>
  readListing(queryClient, folderSource(folder))?.files.map(({ id }) => id) ??
  [];

describe('a drop onto a folder', () => {
  test('a refusal naming one item fails only it; the rest is sent again and moves', async () => {
    await signIn('admin@gmail.com');
    const queryClient = new QueryClient();
    const contracts = folderNamed('العقود');
    const empty = folderNamed('مجلد فارغ');
    const logo = fileNamed('رمز الشعار.webp');
    // A folder at the destination named as the dragged one.
    const stamp = new Date().toISOString();
    store.folders.insert({
      id: '01900000-0000-7000-8000-0000000c1a5e',
      name: empty.name,
      parentId: contracts.id,
      createdBy: null,
      createdAt: stamp,
      updatedAt: stamp,
    });
    await listed(queryClient, null);
    await listed(queryClient, folderNamed('الشعارات').id);
    await listed(queryClient, contracts.id);

    await dropMove(
      contextFor(queryClient),
      [folderKey(empty.id), fileKey(logo.id)],
      contracts.id
    );

    expect(store.mediaFiles.find(logo.id)?.folderId).toBe(contracts.id);
    expect(store.folders.find(empty.id)?.parentId).toBeNull();
    // The answer's ids patched the listings: no refetch was needed.
    expect(filesListed(queryClient, contracts.id)).toContain(logo.id);
    expect(filesListed(queryClient, folderNamed('الشعارات').id)).not.toContain(
      logo.id
    );
  });
});

describe('a delete', () => {
  test('a run a used file refuses is reported with the file it named', async () => {
    await signIn('admin@gmail.com');
    const queryClient = new QueryClient();
    const logos = folderNamed('الشعارات');
    await listed(queryClient, logos.id);
    const held = fileNamed('صورة الملف الشخصي.webp');
    const free = fileNamed('رمز الشعار.webp');

    const outcome = await deleteItems(
      contextFor(queryClient),
      [fileKey(held.id), fileKey(free.id)],
      { recursive: false }
    );

    expect(outcome.deleted).toEqual([]);
    expect(outcome.refused).toEqual([fileKey(held.id), fileKey(free.id)]);
    expect(outcome.inUse).toEqual([held.id]);
    expect(store.mediaFiles.find(free.id)).toBeDefined();
  });

  test('a deleted tree leaves the cache without it or its files', async () => {
    await signIn('admin@gmail.com');
    const queryClient = new QueryClient();
    const invoices = folderNamed('الفواتير');
    const year = folderNamed('2025');
    await listed(queryClient, folderNamed('الأرشيف').id);
    await listed(queryClient, invoices.id);
    await listed(queryClient, year.id);

    const outcome = await deleteItems(
      contextFor(queryClient),
      [folderKey(invoices.id)],
      { recursive: true }
    );

    expect(outcome.deleted).toEqual([folderKey(invoices.id)]);
    expect(readListing(queryClient, folderSource(year.id))).toBeUndefined();
    const archive = readListing(
      queryClient,
      folderSource(folderNamed('الأرشيف').id)
    );
    expect(archive?.folders.map(({ id }) => id)).not.toContain(invoices.id);
  });
});

describe('totals in the cache', () => {
  const stamp = '2026-01-01T00:00:00.000Z';
  const details = (
    id: string,
    trail: { id: string; name: string }[],
    totals: LibraryStats
  ): LibraryFolderDetails => ({
    id,
    name: trail.at(-1)?.name ?? id,
    parentId: trail.at(-2)?.id ?? null,
    createdBy: null,
    createdByName: null,
    subfolderCount: 0,
    fileCount: 0,
    createdAt: stamp,
    updatedAt: stamp,
    breadcrumbs: trail,
    totals,
  });
  const A = { id: 'a', name: 'A' };
  const B = { id: 'b', name: 'B' };

  function seeded() {
    const queryClient = new QueryClient();
    queryClient.setQueryData(statsKey, { folders: 2, files: 1, bytes: 10 });
    queryClient.setQueryData(
      folderDetailsKeys.one('a'),
      details('a', [A], { folders: 1, files: 1, bytes: 10 })
    );
    queryClient.setQueryData(
      folderDetailsKeys.one('b'),
      details('b', [A, B], { folders: 0, files: 0, bytes: 0 })
    );
    return queryClient;
  }

  const totalsOf = (queryClient: QueryClient, id: string) =>
    queryClient.getQueryData<LibraryFolderDetails>(folderDetailsKeys.one(id));

  test('an upload adds itself to its folder, every folder above it and the library', () => {
    const queryClient = seeded();
    cacheFileUploaded(queryClient, {
      id: 'f',
      kind: 'document',
      displayName: 'f.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 5,
      bucketType: 'private',
      transition: null,
      width: null,
      height: null,
      blurhash: null,
      folderId: 'b',
      uploadedBy: null,
      uploadedByName: null,
      unfiledAt: null,
      inUse: false,
      url: '',
      createdAt: stamp,
      updatedAt: stamp,
    });
    expect(totalsOf(queryClient, 'b')).toMatchObject({
      fileCount: 1,
      totals: { folders: 0, files: 1, bytes: 5 },
    });
    expect(totalsOf(queryClient, 'a')).toMatchObject({
      fileCount: 0,
      totals: { folders: 1, files: 2, bytes: 15 },
    });
    expect(queryClient.getQueryData<LibraryStats>(statsKey)).toEqual({
      folders: 2,
      files: 2,
      bytes: 15,
    });
  });

  test('a created folder counts in its parent, those above it and the library', () => {
    const queryClient = seeded();
    cacheFolderCreated(queryClient, {
      ...details('c', [A, B, { id: 'c', name: 'C' }], {
        folders: 0,
        files: 0,
        bytes: 0,
      }),
    });
    expect(totalsOf(queryClient, 'b')).toMatchObject({
      subfolderCount: 1,
      totals: { folders: 1 },
    });
    expect(totalsOf(queryClient, 'a')?.totals.folders).toBe(2);
    expect(queryClient.getQueryData<LibraryStats>(statsKey)).toMatchObject({
      folders: 3,
    });
  });

  test('a rename reaches the details of the folder and of those under it', () => {
    const queryClient = seeded();
    cacheFolderRenamed(queryClient, 'a', 'A2', stamp);
    expect(totalsOf(queryClient, 'a')?.name).toBe('A2');
    expect(totalsOf(queryClient, 'b')?.breadcrumbs[0]?.name).toBe('A2');
    expect(trailOf(queryClient, 'b')?.map(({ name }) => name)).toEqual([
      'A2',
      'B',
    ]);
  });

  test('without the path above it, an upload sends the folders back to the server', () => {
    const queryClient = seeded();
    cacheFileUploaded(queryClient, {
      id: 'g',
      kind: 'document',
      displayName: 'g.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1,
      bucketType: 'private',
      transition: null,
      width: null,
      height: null,
      blurhash: null,
      folderId: 'unknown',
      uploadedBy: null,
      uploadedByName: null,
      unfiledAt: null,
      inUse: false,
      url: '',
      createdAt: stamp,
      updatedAt: stamp,
    });
    const state = queryClient
      .getQueryCache()
      .find({ queryKey: folderDetailsKeys.one('a') })?.state;
    expect(state?.isInvalidated).toBe(true);
    expect(queryClient.getQueryData<LibraryStats>(statsKey)).toMatchObject({
      files: 2,
    });
  });
});
