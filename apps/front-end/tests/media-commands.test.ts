import { describe, expect, test } from 'bun:test';
import type { Clip } from '@/components/dash/media/clip';
import type { CommandState } from '@/components/dash/media/commands';
import type { Item } from '@/components/dash/media/items';
import type { MenuEntries } from '@/components/dash/media/menu-entries';
import type { LibraryFile, LibraryFolder } from '@/lib/media/schemas';
import type { EntityID } from '@app/shared/types';

import { fileKey, folderKey } from '@/lib/media/keys';

import { COMMANDS } from '@/components/dash/media/commands';
import {
  folderEntries,
  moreEntries,
  selectionEntries,
} from '@/components/dash/media/menu-entries';
import { shortcutGroups } from '@/components/dash/media/shortcuts-dialog';

const ME = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const AT = '2026-01-01T00:00:00.000Z';

type Scope = 'all' | 'own' | null;

interface Role {
  create?: boolean;
  edit?: Scope;
  delete?: Scope;
}

/** What `useMediaAccess` derives from a role's grants. */
function accessOf(role: Role): CommandState['access'] {
  const holds = (scope: Scope | undefined) => (owner: EntityID | null) =>
    scope === 'all' || (scope === 'own' && owner === ME);
  return {
    userId: ME,
    displayName: 'me',
    canCreate: role.create === true,
    canEdit: !!role.edit,
    canDelete: !!role.delete,
    canEditFile: ({ uploadedBy }) => holds(role.edit)(uploadedBy),
    canDeleteFile: ({ uploadedBy }) => holds(role.delete)(uploadedBy),
    canEditFolder: ({ createdBy }) => holds(role.edit)(createdBy),
    canDeleteFolder: ({ createdBy }) => holds(role.delete)(createdBy),
  };
}

let next = 10;
const id = () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`;

function folder(owner: EntityID): Item {
  const value: LibraryFolder = {
    id: id(),
    name: 'مجلد',
    parentId: null,
    createdBy: owner,
    createdByName: null,
    subfolderCount: 0,
    fileCount: 0,
    createdAt: AT,
    updatedAt: AT,
  };
  return { key: folderKey(value.id), kind: 'folder', folder: value };
}

function file(owner: EntityID): Item {
  const value: LibraryFile = {
    id: id(),
    kind: 'image',
    displayName: 'صورة.webp',
    mimeType: 'image/webp',
    sizeBytes: 10,
    bucketType: 'private',
    transition: null,
    width: 1,
    height: 1,
    blurhash: null,
    folderId: null,
    uploadedBy: owner,
    uploadedByName: null,
    unfiledAt: null,
    inUse: false,
    url: 'https://example.com/a.webp',
    createdAt: AT,
    updatedAt: AT,
  };
  return { key: fileKey(value.id), kind: 'file', file: value };
}

function stateOf(
  role: Role,
  items: readonly Item[],
  clip: Clip | null = null
): CommandState {
  return {
    items,
    folders: items.filter((item) => item.kind === 'folder').length,
    files: items.filter((item) => item.kind === 'file').length,
    clip,
    view: 'grid',
    mode: 'folders',
    query: '',
    results: false,
    depth: 2,
    canGoBack: false,
    canGoForward: false,
    searchScope: 'all',
    inFolder: true,
    filtersActive: false,
    canPublish: false,
    visibilities: ['private'],
    access: accessOf(role),
  };
}

const clipOf = (item: Item): Clip => ({
  entries: [{ key: item.key, parent: null, name: 'x' }],
  keys: new Set([item.key]),
  source: null,
  sourceName: undefined,
  busy: false,
  step: null,
});

const ids = (entries: MenuEntries, state: CommandState) =>
  entries(state).map((group) => group.map((entry) => entry.id));

const VIEWER: Role = {};
const FULL: Role = { create: true, edit: 'all', delete: 'all' };
const ROLES: readonly Role[] = [
  VIEWER,
  { create: true },
  { delete: 'all' },
  { edit: 'own', delete: 'own' },
  FULL,
];

describe('media commands by grant', () => {
  test('no command a role lacks the grant for is ever enabled', () => {
    for (const role of ROLES) {
      const mine = [folder(ME), file(ME)];
      const theirs = [folder(OTHER), file(OTHER)];
      const selections: (readonly Item[])[] = [
        [],
        ...mine.map((item) => [item]),
        ...theirs.map((item) => [item]),
        mine,
        theirs,
      ];
      for (const items of selections)
        for (const clip of [null, clipOf(file(ME))]) {
          const state = stateOf(role, items, clip);
          for (const cmd of COMMANDS)
            if (cmd.grant && !state.access[cmd.grant])
              expect({ id: cmd.id, enabled: cmd.enabled(state) }).toEqual({
                id: cmd.id,
                enabled: false,
              });
        }
    }
  });

  test('a viewer sees only what reads', () => {
    expect(ids(selectionEntries, stateOf(VIEWER, [folder(OTHER)]))).toEqual([
      ['open'],
    ]);
    expect(ids(selectionEntries, stateOf(VIEWER, [file(OTHER)]))).toEqual([
      ['preview', 'download', 'copylink'],
    ]);
    expect(ids(folderEntries, stateOf(VIEWER, []))).toEqual([['selectall']]);
    expect(ids(moreEntries, stateOf(VIEWER, []))).toEqual([
      ['selectall', 'refresh'],
      ['shortcuts'],
    ]);
  });

  test('a selection with nothing that runs offers to clear it', () => {
    const folders = [folder(OTHER), folder(OTHER)];
    expect(ids(selectionEntries, stateOf(VIEWER, folders))).toEqual([
      ['clear'],
    ]);
    // Cut is the role's, but not on someone else's folders.
    expect(ids(selectionEntries, stateOf({ edit: 'own' }, folders))).toEqual([
      ['cut'],
      ['clear'],
    ]);
    expect(ids(selectionEntries, stateOf({ delete: 'all' }, folders))).toEqual([
      ['delete'],
    ]);
  });

  test('each grant brings back its own commands only', () => {
    expect(
      ids(selectionEntries, stateOf({ create: true }, [folder(OTHER)]))
    ).toEqual([['open', 'uploadhere']]);
    expect(ids(folderEntries, stateOf({ create: true }, []))).toEqual([
      ['newfolder', 'upload', 'uploadfolder'],
      ['selectall'],
    ]);
    expect(ids(selectionEntries, stateOf(FULL, [file(OTHER)]))).toEqual([
      ['preview', 'download', 'copylink'],
      ['rename', 'cut'],
      ['delete'],
    ]);
  });

  test('pasting needs the edit grant as well as something cut', () => {
    const clip = clipOf(file(ME));
    const target = folder(ME);
    expect(
      ids(selectionEntries, stateOf({ edit: 'all' }, [target], clip))
    ).toEqual([['open'], ['rename', 'cut', 'pasteinto']]);
    expect(ids(folderEntries, stateOf({ edit: 'all' }, [], clip))).toEqual([
      ['paste'],
      ['selectall'],
    ]);
    // A clip left from before the grant was withdrawn.
    expect(ids(folderEntries, stateOf(VIEWER, [], clip))).toEqual([
      ['selectall'],
    ]);
  });

  test('the shortcuts sheet lists what the role may do', () => {
    const rows = (role: Role) =>
      shortcutGroups(accessOf(role)).flatMap(([, list]) =>
        list.map(([description]) => description)
      );
    const viewer = rows(VIEWER);
    const full = rows(FULL);
    for (const action of ['إعادة تسمية', 'حذف نهائي (مع تأكيد)', 'مجلد جديد']) {
      expect(viewer).not.toContain(action);
      expect(full).toContain(action);
    }
    expect(viewer).toContain('إلغاء التحديد، ثم الخروج من النتائج');
    expect(full).toContain(
      'إلغاء التحديد، ثم النقل المعلّق، ثم الخروج من النتائج'
    );
    expect(full).not.toContain('إلغاء التحديد، ثم الخروج من النتائج');
  });
});
