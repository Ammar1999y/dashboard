import { beforeEach, describe, expect, test } from 'bun:test';
import type {
  LibraryFile,
  LibraryFolder,
  LibraryPage,
} from '@/lib/media/schemas';

import { QueryClient } from '@tanstack/react-query';
import { listingKey, mediaKeys } from '@/lib/media/api';
import {
  cacheFilePatched,
  cacheFilesMoved,
  cacheFilesRemoved,
  cacheFileUploaded,
  cacheFolderCreated,
  cacheFolderMoved,
  cacheFolderRemoved,
  cacheFolderRenamed,
  trailOf,
} from '@/lib/media/cache';

const stamp = '2026-01-01T00:00:00.000Z';

const file = (id: string, folderId: string | null): LibraryFile => ({
  id,
  kind: 'document',
  displayName: id,
  mimeType: 'application/pdf',
  sizeBytes: 1,
  bucketType: 'private',
  transition: null,
  width: null,
  height: null,
  blurhash: null,
  folderId,
  uploadedBy: null,
  uploadedByName: null,
  unfiledAt: folderId === null ? stamp : null,
  inUse: false,
  url: 'https://x.test/f',
  createdAt: stamp,
  updatedAt: stamp,
});

const folder = (
  id: string,
  name: string,
  parentId: string | null
): LibraryFolder => ({
  id,
  name,
  parentId,
  createdBy: null,
  createdByName: null,
  subfolderCount: 0,
  fileCount: 0,
  createdAt: stamp,
  updatedAt: stamp,
});

const meta = (total: number) => ({ page: 1, perPage: 10, total, pageCount: 1 });

const A = folder('a', 'A', null);
const B = folder('b', 'B', null);
const A1 = folder('a1', 'A1', 'a');

const pageKey = (scope: 'folder' | 'all' | 'unfiled', id: string | null) => [
  ...listingKey(scope, id),
  1,
  10,
  [],
  [],
  'and',
  '',
];

const folderPage = (
  breadcrumbs: { id: string; name: string }[],
  folders: LibraryFolder[],
  files: LibraryFile[]
): LibraryPage => ({
  data: files,
  meta: meta(files.length),
  visibilities: ['private'],
  canPublish: false,
  context: { scope: 'folder', breadcrumbs, folders },
});

let client: QueryClient;
const read = (key: unknown[]) => client.getQueryData<LibraryPage>(key);

beforeEach(() => {
  client = new QueryClient();
  client.setQueryData(pageKey('folder', null), folderPage([], [A, B], []));
  client.setQueryData(
    pageKey('folder', 'a'),
    folderPage(
      [{ id: 'a', name: 'A' }],
      [A1],
      [file('f1', 'a'), file('f2', 'a')]
    )
  );
  client.setQueryData(
    pageKey('folder', 'b'),
    folderPage([{ id: 'b', name: 'B' }], [], [])
  );
  client.setQueryData(pageKey('unfiled', null), {
    data: [file('u1', null)],
    meta: meta(1),
    visibilities: ['private'],
    canPublish: false,
    context: { scope: 'unfiled', retentionDays: 7 },
  } satisfies LibraryPage);
});

describe('files', () => {
  test('an upload heads its folder and keeps the page`s folders and path', () => {
    cacheFileUploaded(client, file('f3', 'a'));
    const page = read(pageKey('folder', 'a'));
    expect(page?.data.map((f) => f.id)).toEqual(['f3', 'f1', 'f2']);
    expect(page?.meta.total).toBe(3);
    expect(page?.context).toMatchObject({
      breadcrumbs: [{ id: 'a' }],
      folders: [{ id: 'a1' }],
    });
    expect(read(pageKey('folder', 'b'))?.data).toEqual([]);
  });

  test('a move leaves its folder and the unfiled page and heads the destination', () => {
    client.setQueryData(mediaKeys.detail('f1'), file('f1', 'a'));
    cacheFilesMoved(client, ['f1', 'u1'], 'b', '2026-02-02T00:00:00.000Z');

    expect(read(pageKey('folder', 'a'))?.data.map((f) => f.id)).toEqual(['f2']);
    expect(read(pageKey('unfiled', null))?.data).toEqual([]);
    const destination = read(pageKey('folder', 'b'));
    expect(destination?.data.map((f) => f.id).sort()).toEqual(['f1', 'u1']);
    expect(destination?.meta.total).toBe(2);
    expect(
      client.getQueryData<LibraryFile>(mediaKeys.detail('f1'))
    ).toMatchObject({
      folderId: 'b',
      updatedAt: '2026-02-02T00:00:00.000Z',
    });
  });

  test('a file the client does not hold marks the destination stale', () => {
    cacheFilesMoved(client, ['ghost'], 'b', stamp);
    expect(client.getQueryState(pageKey('folder', 'b'))?.isInvalidated).toBe(
      true
    );
    expect(client.getQueryState(pageKey('folder', 'a'))?.isInvalidated).toBe(
      false
    );
  });

  test('a delete drops the rows and counts them off, keeping the folders', () => {
    cacheFilesRemoved(client, ['f1']);
    const page = read(pageKey('folder', 'a'));
    expect(page?.data.map((f) => f.id)).toEqual(['f2']);
    expect(page?.meta.total).toBe(1);
    expect(page?.context).toMatchObject({ folders: [{ id: 'a1' }] });
  });
});

describe('folders', () => {
  test('a created folder joins its parent, in name order', () => {
    cacheFolderCreated(client, folder('c', 'C', null));
    const root = read(pageKey('folder', null));
    expect(
      root?.context.scope === 'folder' && root.context.folders.map((f) => f.id)
    ).toEqual(['a', 'b', 'c']);
  });

  test('a rename reaches the listing, the paths that name it and the search hits', () => {
    client.setQueryData(pageKey('all', null), {
      data: [],
      meta: meta(0),
      visibilities: ['private'],
      canPublish: false,
      context: {
        scope: 'all',
        foldersTruncated: false,
        folders: [
          {
            ...A1,
            breadcrumbs: [
              { id: 'a', name: 'A' },
              { id: 'a1', name: 'A1' },
            ],
          },
        ],
      },
    } satisfies LibraryPage);
    cacheFolderRenamed(client, 'a', 'Z', '2026-02-02T00:00:00.000Z');

    const root = read(pageKey('folder', null));
    expect(
      root?.context.scope === 'folder' &&
        root.context.folders.map((f) => f.name)
    ).toEqual(['B', 'Z']);
    expect(read(pageKey('folder', 'a'))?.context).toMatchObject({
      breadcrumbs: [{ id: 'a', name: 'Z' }],
    });
    expect(read(pageKey('all', null))?.context).toMatchObject({
      folders: [{ breadcrumbs: [{ name: 'Z' }, { name: 'A1' }] }],
    });
  });

  test('a move changes both listings and every path through the folder', () => {
    cacheFolderMoved(
      client,
      'a',
      [{ id: 'b', name: 'B' }],
      '2026-02-02T00:00:00.000Z'
    );

    const root = read(pageKey('folder', null));
    expect(
      root?.context.scope === 'folder' && root.context.folders.map((f) => f.id)
    ).toEqual(['b']);
    const destination = read(pageKey('folder', 'b'));
    expect(destination?.context).toMatchObject({
      folders: [{ id: 'a', parentId: 'b' }],
    });
    expect(read(pageKey('folder', 'a'))?.context).toMatchObject({
      breadcrumbs: [
        { id: 'b', name: 'B' },
        { id: 'a', name: 'A' },
      ],
    });
  });

  test('a delete drops the folder and every listing of or under it', () => {
    cacheFolderRemoved(client, 'a');
    const root = read(pageKey('folder', null));
    expect(
      root?.context.scope === 'folder' && root.context.folders.map((f) => f.id)
    ).toEqual(['b']);
    expect(read(pageKey('folder', 'a'))).toBeUndefined();
    expect(read(pageKey('folder', 'b'))).toBeDefined();
  });
});

describe('a write is not a fetch', () => {
  const OLD = 1_000;
  const state = (key: unknown[]) => client.getQueryState(key);

  beforeEach(() => {
    for (const key of [
      pageKey('folder', null),
      pageKey('folder', 'a'),
      pageKey('folder', 'b'),
      pageKey('unfiled', null),
    ])
      client.setQueryData(key, read(key), { updatedAt: OLD });
  });

  test('a write that changes nothing in a page leaves its stale mark and age', () => {
    cacheFilesMoved(client, ['ghost'], 'b', stamp);
    expect(state(pageKey('folder', 'b'))?.isInvalidated).toBe(true);

    cacheFolderRenamed(client, 'elsewhere', 'X', stamp);
    cacheFilesRemoved(client, ['elsewhere']);
    cacheFilePatched(client, 'elsewhere', { displayName: 'X' });

    expect(state(pageKey('folder', 'b'))?.isInvalidated).toBe(true);
    for (const key of [pageKey('folder', 'b'), pageKey('unfiled', null)])
      expect(state(key)?.dataUpdatedAt).toBe(OLD);
  });

  test('a patched page keeps its age, and its stale mark when it had one', () => {
    cacheFilesMoved(client, ['ghost'], 'a', stamp);
    expect(state(pageKey('folder', 'a'))?.isInvalidated).toBe(true);

    cacheFilePatched(client, 'f1', { displayName: 'renamed' });

    expect(read(pageKey('folder', 'a'))?.data[0]?.displayName).toBe('renamed');
    expect(state(pageKey('folder', 'a'))?.dataUpdatedAt).toBe(OLD);
    expect(state(pageKey('folder', 'a'))?.isInvalidated).toBe(true);
    expect(state(pageKey('folder', null))?.dataUpdatedAt).toBe(OLD);
  });

  test('a patched detail keeps its age and stale mark', () => {
    client.setQueryData(mediaKeys.detail('f1'), file('f1', 'a'), {
      updatedAt: OLD,
    });
    void client.invalidateQueries({
      queryKey: mediaKeys.detail('f1'),
      refetchType: 'none',
    });

    cacheFilePatched(client, 'f1', { displayName: 'renamed' });

    expect(
      client.getQueryData<LibraryFile>(mediaKeys.detail('f1'))
    ).toMatchObject({ displayName: 'renamed' });
    expect(client.getQueryState(mediaKeys.detail('f1'))).toMatchObject({
      dataUpdatedAt: OLD,
      isInvalidated: true,
    });
  });
});

describe('scrolled listings', () => {
  const scrolledKey = [
    ...listingKey('folder', 'a'),
    'pages',
    2,
    [],
    [],
    'and',
    '',
  ];
  const pageOf = (
    n: number,
    files: LibraryFile[],
    total: number
  ): LibraryPage => ({
    data: files,
    meta: { page: n, perPage: 2, total, pageCount: Math.ceil(total / 2) },
    visibilities: ['private'],
    canPublish: false,
    context: {
      scope: 'folder',
      breadcrumbs: [{ id: 'a', name: 'A' }],
      folders: [A1],
    },
  });
  const readPages = () =>
    client.getQueryData<{ pages: LibraryPage[] }>(scrolledKey)?.pages ?? [];

  beforeEach(() => {
    client.setQueryData(scrolledKey, {
      pages: [
        pageOf(1, [file('s1', 'a'), file('s2', 'a')], 3),
        pageOf(2, [file('s3', 'a')], 3),
      ],
      pageParams: [1, 2],
    });
  });

  test('an upload heads the first page and every page counts it', () => {
    cacheFileUploaded(client, file('s0', 'a'));
    const pages = readPages();
    expect(pages[0]?.data.map((f) => f.id)).toEqual(['s0', 's1', 's2']);
    expect(pages.map((p) => p.meta.total)).toEqual([4, 4]);
  });

  test('a delete on a later page lowers the total of every page', () => {
    cacheFilesRemoved(client, ['s3']);
    const pages = readPages();
    expect(pages[1]?.data).toEqual([]);
    expect(pages.map((p) => p.meta.total)).toEqual([2, 2]);
    expect(pages.map((p) => p.meta.pageCount)).toEqual([1, 1]);
  });

  test('a folder created inside is listed on each page', () => {
    cacheFolderCreated(client, folder('a2', 'A2', 'a'));
    for (const page of readPages())
      expect(
        page.context.scope === 'folder' && page.context.folders.map((f) => f.id)
      ).toEqual(['a1', 'a2']);
  });
});

describe('direct counts', () => {
  const counted = (
    id: string,
    name: string,
    parentId: string | null,
    files: number,
    folders: number
  ): LibraryFolder => ({
    ...folder(id, name, parentId),
    fileCount: files,
    subfolderCount: folders,
  });

  test('move with the writes when the server counts, and stay absent when it does not', () => {
    client.setQueryData(
      pageKey('folder', null),
      folderPage(
        [],
        [counted('a', 'A', null, 2, 1), counted('b', 'B', null, 0, 0)],
        []
      )
    );
    client.setQueryData(mediaKeys.detail('f1'), file('f1', 'a'));
    cacheFilesMoved(client, ['f1'], 'b', stamp);
    const root = read(pageKey('folder', null));
    expect(root?.context).toMatchObject({
      folders: [
        { id: 'a', fileCount: 1 },
        { id: 'b', fileCount: 1 },
      ],
    });
    cacheFolderCreated(client, counted('b1', 'B1', 'b', 0, 0));
    expect(read(pageKey('folder', null))?.context).toMatchObject({
      folders: [{ id: 'a' }, { id: 'b', subfolderCount: 1 }],
    });
  });
});

describe('reading the cache', () => {
  test('a folder path comes from its own listing or its parent`s', () => {
    expect(trailOf(client, 'a')).toEqual([{ id: 'a', name: 'A' }]);
    expect(trailOf(client, 'a1')).toEqual([
      { id: 'a', name: 'A' },
      { id: 'a1', name: 'A1' },
    ]);
    expect(trailOf(client, 'nowhere')).toBeUndefined();
  });
});

describe('what a write cannot place', () => {
  test('a searched or filtered listing is not given rows it may not match', () => {
    const key = [
      ...listingKey('folder', 'b'),
      'pages',
      2,
      [],
      [],
      'and',
      'cat',
    ];
    client.setQueryData(key, {
      pages: [
        { ...folderPage([{ id: 'b', name: 'B' }], [], []), narrowed: true },
      ],
      pageParams: [1],
    });
    cacheFileUploaded(client, file('dog', 'b'));
    const data = client.getQueryData<{ pages: LibraryPage[] }>(key);
    expect(data?.pages[0]?.data).toEqual([]);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  test('rows taken out of a scrolled list with more to fetch send it back to the server', () => {
    const key = [...listingKey('folder', 'a'), 'pages', 2, [], [], 'and', ''];
    client.setQueryData(key, {
      pages: [
        {
          ...folderPage(
            [{ id: 'a', name: 'A' }],
            [],
            [file('p1', 'a'), file('p2', 'a')]
          ),
          meta: { page: 1, perPage: 2, total: 5, pageCount: 3 },
        },
      ],
      pageParams: [1],
    });
    cacheFilesRemoved(client, ['p1']);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });
});
