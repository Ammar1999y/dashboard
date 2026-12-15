import { afterEach, describe, expect, test } from 'bun:test';
import type { MediaContext } from '@/components/dash/media/context';

import { QueryClient } from '@tanstack/react-query';
import { http } from 'msw';
import { IDS_ARRAY_MAX } from '@app/shared/validation/constants';

// The harness first: it sets the flag `@/lib/env` reads when it loads.
import { server, signIn, store, useMockApi } from './mocks-harness';

const { uploadDropped, uploadItems } =
  await import('@/components/dash/media/upload-ops');
const { useBrowser } = await import('@/components/dash/media/store');
const { folderPickerDialog } = await import('@/components/dash/media/dialogs');
const { deleteItems } = await import('@/components/dash/media/remove');
const { enterSession, SessionChangedError } =
  await import('@/lib/auth/session-scope');
const { fileKey } = await import('@/lib/media/keys');
const { disposeUploads, useUploads } = await import('@/lib/media/upload-queue');

useMockApi();
afterEach(() => disposeUploads());

const allowAll = () => true;

function contextFor(signal: AbortSignal): MediaContext {
  return {
    queryClient: new QueryClient(),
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
    signal,
    focusBrowser: () => undefined,
    pickFiles: () => undefined,
  };
}

const target = () => {
  const folder = store.folders.all()[0];
  if (!folder) throw new Error('no seeded folder');
  return folder.id;
};

const folderNamed = (name: string) =>
  store.folders.all().some((folder) => folder.name === name);

const idle = async () => {
  await Bun.sleep(1);
  while (useBrowser.getState().busy > 0) await Bun.sleep(1);
};

const file = (name: string) => new File(['x'], name, { type: 'text/plain' });

/** A dropped folder holding `name`, read once `gate` resolves. */
function droppedFolder(folder: string, name: string, gate: Promise<void>) {
  const child = {
    isFile: true,
    isDirectory: false,
    name,
    file: (resolve: (value: File) => void) => resolve(file(name)),
  };
  let read = false;
  const directory = {
    isFile: false,
    isDirectory: true,
    name: folder,
    createReader: () => ({
      readEntries: (resolve: (batch: unknown[]) => void) =>
        void gate.then(() => {
          resolve(read ? [] : [child]);
          read = true;
        }),
    }),
  };
  return {
    items: [{ kind: 'file', webkitGetAsEntry: () => directory }],
    files: [],
  } as unknown as DataTransfer;
}

describe('a folder upload the library outlived', () => {
  test('a drop still being read when the library unmounts uploads nothing', async () => {
    await signIn('admin@gmail.com');
    const lifetime = new AbortController();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));

    const dropped = uploadDropped(
      contextFor(lifetime.signal),
      droppedFolder('dropped-late', 'a.txt', gate),
      target()
    );
    lifetime.abort();
    release();
    await dropped;
    await idle();

    expect(folderNamed('dropped-late')).toBe(false);
    expect(useUploads.getState().items).toEqual([]);
  });

  test('folders still being created stop, and nothing is queued', async () => {
    await signIn('admin@gmail.com');
    const lifetime = new AbortController();

    uploadItems(
      contextFor(lifetime.signal),
      [{ file: file('deep.txt'), dirs: ['tree-a', 'tree-b', 'tree-c'] }],
      target()
    );
    lifetime.abort();
    await idle();

    expect(folderNamed('tree-b')).toBe(false);
    expect(folderNamed('tree-c')).toBe(false);
    expect(useUploads.getState().items).toEqual([]);
  });

  test('while it stays mounted, the folders are made and the file queued', async () => {
    await signIn('admin@gmail.com');
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));

    const dropped = uploadDropped(
      contextFor(new AbortController().signal),
      droppedFolder('dropped-kept', 'b.txt', gate),
      target()
    );
    release();
    await dropped;
    await idle();

    expect(folderNamed('dropped-kept')).toBe(true);
    expect(useUploads.getState().items.map(({ file: f }) => f.name)).toEqual([
      'b.txt',
    ]);
  });
});

describe('an upload aimed at the root', () => {
  const realDocument = Reflect.get(globalThis, 'document');
  const realElement = Reflect.get(globalThis, 'HTMLElement');
  afterEach(() => {
    folderPickerDialog.reset();
    Reflect.set(globalThis, 'document', realDocument);
    Reflect.set(globalThis, 'HTMLElement', realElement);
  });

  /** Uploads plain files at the root, which asks for a folder first. */
  const askForFolder = (signal: AbortSignal) => {
    Reflect.set(globalThis, 'document', { activeElement: null, body: null });
    Reflect.set(globalThis, 'HTMLElement', class {});
    uploadItems(
      contextFor(signal),
      [{ file: file('late.txt'), dirs: [] }],
      null
    );
    const request = folderPickerDialog.getPayload();
    if (!request) throw new Error('the folder picker did not open');
    return request.onPick;
  };

  test('a folder picked after the library unmounted queues nothing', async () => {
    await signIn('admin@gmail.com');
    const lifetime = new AbortController();
    const pick = askForFolder(lifetime.signal);

    lifetime.abort();
    pick(target(), 'folder');
    await idle();

    expect(useUploads.getState().items).toEqual([]);
  });

  test('a folder picked while it is mounted queues the file there', async () => {
    await signIn('admin@gmail.com');
    const pick = askForFolder(new AbortController().signal);

    pick(target(), 'folder');
    await idle();

    expect(useUploads.getState().items.map(({ file: f }) => f.name)).toEqual([
      'late.txt',
    ]);
  });
});

describe('a delete of several runs', () => {
  test('a switch of account stops the runs not yet sent', async () => {
    await signIn('admin@gmail.com');
    enterSession('media-account-a');
    let sent = 0;
    server.use(
      // Answers nothing, so the library's own handler still does.
      http.delete('*/api/dash/media', () => {
        sent += 1;
        if (sent === 1) enterSession('media-account-b');
      })
    );
    const keys = Array.from({ length: IDS_ARRAY_MAX + 1 }, (_, n) =>
      fileKey(`01910000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`)
    );

    const error = await deleteItems(
      contextFor(new AbortController().signal),
      keys,
      {
        recursive: false,
      }
    ).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(SessionChangedError);
    expect(sent).toBe(1);
  });
});
