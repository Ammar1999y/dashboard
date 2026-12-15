import type { CommandState } from './commands';
import type { MenuEntries } from './menu-entries';
import type { View } from './store';
import type { SortId } from '@/lib/media/listing';
import type { CSSProperties } from 'react';

import { Fragment, memo, useCallback, useMemo } from 'react';

import { MSG_ITEMS_SELECTED } from '@/constants/messages';

import { useHeldWhileClosed } from '@/hooks/use-held-while-closed';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { Kbd } from '@/components/ui/kbd';

import { command, SORT_LABELS, useCommandState } from './commands';
import { useMedia } from './context';
import { folderEntries, selectionEntries } from './menu-entries';
import { closeMenu, useItemMenu } from './menu-store';
import { setSort, setView } from './navigation';
import { useBrowser } from './store';

interface EntryProps {
  id: string;
  state: CommandState;
  label?: string;
}

const CommandItem = memo(({ id, state, label }: EntryProps) => {
  const ctx = useMedia();
  const cmd = command(id);
  const offered = cmd.enabled(state);
  const run = useCallback(() => cmd.run(ctx, state), [cmd, ctx, state]);
  return (
    <DropdownMenuItem
      disabled={!offered}
      onSelect={run}
      variant={cmd.danger ? 'destructive' : 'default'}
    >
      <Icon icon={cmd.icon} />
      <span className='min-w-0 flex-1 truncate'>{label ?? cmd.label}</span>
      {cmd.kbd && (
        <Kbd keys={cmd.kbd} className='border-0 bg-transparent px-0' />
      )}
    </DropdownMenuItem>
  );
});

CommandItem.displayName = 'CommandItem';

interface MenuGroupsProps {
  entries: MenuEntries;
  state: CommandState;
}

/** A menu's commands, with a separator between groups. */
export const MenuGroups = memo(({ entries, state }: MenuGroupsProps) =>
  entries(state).map((group, index) => (
    <Fragment key={group[0]?.id}>
      {index > 0 && <DropdownMenuSeparator />}
      {group.map((entry) => (
        <CommandItem
          key={entry.id}
          id={entry.id}
          state={state}
          label={entry.label}
        />
      ))}
    </Fragment>
  ))
);

MenuGroups.displayName = 'MenuGroups';

const ItemEntries = memo(({ state }: { state: CommandState }) => (
  <>
    {state.items.length > 1 && (
      <DropdownMenuLabel className='text-xs font-normal text-muted-foreground'>
        {MSG_ITEMS_SELECTED(state.items.length)}
      </DropdownMenuLabel>
    )}
    <MenuGroups entries={selectionEntries} state={state} />
  </>
));

ItemEntries.displayName = 'ItemEntries';

const VIEW_CHOICES: readonly { view: View; label: string }[] = [
  { view: 'columns', label: 'أعمدة' },
  { view: 'grid', label: 'شبكة' },
  { view: 'list', label: 'قائمة' },
];

const isSortId = (value: string): value is SortId => value in SORT_LABELS;

/** Sort by and ascending or descending, as both the menu and its button offer them. */
export const SortChoices = memo(() => {
  const sort = useBrowser((s) => s.sort);
  const choose = useCallback((value: string) => {
    if (isSortId(value)) setSort(value, useBrowser.getState().sort.desc);
  }, []);
  const direction = useCallback(
    (value: string) => setSort(useBrowser.getState().sort.id, value === 'desc'),
    []
  );
  return (
    <>
      <DropdownMenuRadioGroup value={sort.id} onValueChange={choose}>
        {(Object.keys(SORT_LABELS) as SortId[]).map((id) => (
          <DropdownMenuRadioItem key={id} value={id} indicator='check'>
            {SORT_LABELS[id]}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuRadioGroup
        value={sort.desc ? 'desc' : 'asc'}
        onValueChange={direction}
      >
        <DropdownMenuRadioItem value='asc' indicator='check'>
          <Icon icon='lucide:arrow-up' />
          تصاعدي
        </DropdownMenuRadioItem>
        <DropdownMenuRadioItem value='desc' indicator='check'>
          <Icon icon='lucide:arrow-down' />
          تنازلي
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
    </>
  );
});

SortChoices.displayName = 'SortChoices';

const ViewChoices = memo(() => {
  const view = useBrowser((s) => s.view);
  const choose = useCallback((value: string) => {
    const found = VIEW_CHOICES.find((choice) => choice.view === value);
    if (found) setView(found.view);
  }, []);
  return (
    <DropdownMenuRadioGroup value={view} onValueChange={choose}>
      {VIEW_CHOICES.map(({ view: value, label }) => (
        <DropdownMenuRadioItem key={value} value={value} indicator='check'>
          {label}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
});

ViewChoices.displayName = 'ViewChoices';

const FolderEntries = memo(({ state }: { state: CommandState }) => (
  <>
    <MenuGroups entries={folderEntries} state={state} />
    <DropdownMenuSeparator />
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <Icon icon='lucide:arrow-up-down' />
        ترتيب حسب
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <SortChoices />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <Icon icon='lucide:layout-grid' />
        عرض
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <ViewChoices />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
    <DropdownMenuSeparator />
    <CommandItem id='refresh' state={state} />
    <CommandItem id='inspector' state={state} />
    <CommandItem id='shortcuts' state={state} />
  </>
));

FolderEntries.displayName = 'FolderEntries';

const MenuContent = memo(
  ({ kind, open }: { kind: 'item' | 'empty'; open: boolean }) => {
    const ctx = useMedia();
    // The command just chosen may change the selection; the menu fades out
    // showing what was chosen from.
    const state = useHeldWhileClosed(useCommandState(ctx.access), open);
    return kind === 'item' && state.items.length > 0 ? (
      <ItemEntries state={state} />
    ) : (
      <FolderEntries state={state} />
    );
  }
);

MenuContent.displayName = 'MenuContent';

/**
 * The one menu of the library: on a right-click, a row's ⋮ button, or the
 * keyboard's menu key. It opens at a point or a box, so a hidden trigger is
 * placed there for the menu to align to.
 */
export const ItemMenu = memo(() => {
  const ctx = useMedia();
  const open = useItemMenu((s) => s.open);
  const kind = useItemMenu((s) => s.kind);
  const anchor = useItemMenu((s) => s.anchor);
  const style = useMemo<CSSProperties>(
    () => ({
      position: 'fixed',
      left: anchor.x,
      top: anchor.y,
      width: anchor.width,
      height: anchor.height,
      pointerEvents: 'none',
    }),
    [anchor]
  );
  const onOpenChange = useCallback((next: boolean) => {
    if (!next) closeMenu();
  }, []);
  const onCloseAutoFocus = useCallback(
    (event: Event) => {
      event.preventDefault();
      ctx.focusBrowser();
    },
    [ctx]
  );
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange} modal={false}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden style={style} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align='start'
        className='min-w-56 max-w-80'
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <MenuContent kind={kind} open={open} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

ItemMenu.displayName = 'ItemMenu';
