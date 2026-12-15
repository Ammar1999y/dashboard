import type { CommandState } from './commands';

import { MSG_PASTE_INTO } from '@/constants/messages';

import { command, isGranted } from './commands';

/** One command of a menu. */
interface MenuEntry {
  id: string;
  /** Left out, rather than shown disabled, when it does not apply. */
  onlyIfOffered?: boolean;
  label?: string;
}

type Group = readonly MenuEntry[];

/** A menu's entries, in groups a separator goes between. */
export type MenuEntries = (state: CommandState) => readonly Group[];

const isShown = (entry: MenuEntry, state: CommandState) => {
  const cmd = command(entry.id);
  return (
    isGranted(cmd, state.access) && (!entry.onlyIfOffered || cmd.enabled(state))
  );
};

/** Leaves out what the role may not use and what is offered only when it applies, then the groups left empty. */
function visible(groups: readonly Group[], state: CommandState): Group[] {
  return groups
    .map((group) => group.filter((entry) => isShown(entry, state)))
    .filter((group) => group.length > 0);
}

const SINGLE_FILE: readonly Group[] = [
  [
    { id: 'preview' },
    { id: 'pdfpreview', onlyIfOffered: true },
    { id: 'download' },
    { id: 'copylink' },
    { id: 'publish', onlyIfOffered: true },
    { id: 'unpublish', onlyIfOffered: true },
  ],
  [{ id: 'rename' }, { id: 'cut' }, { id: 'showin', onlyIfOffered: true }],
  [{ id: 'delete' }],
];

const SEVERAL: readonly Group[] = [
  [
    { id: 'preview', onlyIfOffered: true },
    { id: 'download', onlyIfOffered: true },
    { id: 'cut' },
  ],
  [{ id: 'delete' }],
];

const CLEAR: Group = [{ id: 'clear' }];

/** The menu of a selection. */
export const selectionEntries: MenuEntries = (state) => {
  const [only] = state.items;
  if (state.items.length === 1 && only?.kind === 'folder')
    return visible(
      [
        [{ id: 'open' }, { id: 'uploadhere' }],
        [
          { id: 'rename' },
          { id: 'cut' },
          {
            id: 'pasteinto',
            onlyIfOffered: true,
            label: MSG_PASTE_INTO(only.folder.name),
          },
        ],
        [{ id: 'delete' }],
      ],
      state
    );
  if (state.items.length === 1) return visible(SINGLE_FILE, state);
  const groups = visible(SEVERAL, state);
  // A menu of nothing that runs would only be shut again.
  const runs = groups.some((group) =>
    group.some((entry) => command(entry.id).enabled(state))
  );
  return runs ? groups : [...groups, CLEAR];
};

const FOLDER_HEAD: readonly Group[] = [
  [
    { id: 'paste', onlyIfOffered: true },
    { id: 'newfolder' },
    { id: 'upload' },
    { id: 'uploadfolder' },
  ],
  [{ id: 'selectall' }],
];

/** The head of the menu on the folder's own space; the sort and view choices follow it. */
export const folderEntries: MenuEntries = (state) =>
  visible(FOLDER_HEAD, state);

const MORE: readonly Group[] = [
  [{ id: 'uploadfolder' }, { id: 'selectall' }, { id: 'refresh' }],
  [{ id: 'shortcuts' }],
];

/** The bar's "more" menu. */
export const moreEntries: MenuEntries = (state) => visible(MORE, state);
