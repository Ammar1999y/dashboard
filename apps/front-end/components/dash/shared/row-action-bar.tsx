import type { RowActionPriority } from './row-action-split';
import type { RowConfirmRequest } from './row-confirm';
import type { DataTableFeatures } from '@/components/ui/data-table';
import type { IconName } from '@/components/ui/icon';
import type { ColumnDef, RowData } from '@tanstack/react-table';
import type { ReactNode } from 'react';

import NextLink from 'next/link';
import { Fragment, memo, useCallback, useMemo, useRef } from 'react';

import { MSG_ROW_MORE } from '@/constants/messages';

import { Button } from '@/components/ui/button';
import { ACTIONS_GROUP_CLASS, actionsColumn } from '@/components/ui/data-table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { Link } from '@/components/ui/link';
import { LabelTooltip } from '@/components/ui/tooltip';

import { rowActionSlots, splitRowActions } from './row-action-split';
import { rowConfirmDialog } from './row-confirm';

interface RowActionBase {
  /** Unique within the row. */
  id: string;
  label: string;
  icon: IconName;
  priority: RowActionPriority;
  /** Drawn as destructive; in the menu, set apart after the others. */
  destructive?: boolean;
}

/** One thing a row offers, shown as a button or under «المزيد» (`splitRowActions`). */
export type RowAction =
  | (RowActionBase & { kind: 'link'; href: string })
  | (RowActionBase & {
      kind: 'confirm';
      /** Asked in `rowConfirmDialog`, wherever the action sits. */
      confirm: RowConfirmRequest;
    });

/** What a declared action is ranked by, to size its column. */
export type RowActionSpec = Pick<RowActionBase, 'id' | 'priority'>;

/**
 * The actions column of a table whose rows render a `RowActionBar`, as wide
 * as the buttons a row offering every `declared` action shows. `render` gets
 * those slots, to pass to the bar.
 */
export function rowActionBarColumn<TRow extends RowData>(
  declared: readonly RowActionSpec[],
  render: (row: TRow, slots: number) => ReactNode
): ColumnDef<DataTableFeatures, TRow> {
  const slots = rowActionSlots(declared);
  return actionsColumn<TRow>((row) => render(row, slots), slots);
}

const ghostVariant = (action: RowAction) =>
  action.destructive ? 'destructiveGhost' : 'defaultGhost';

const InlineAction = memo(({ action }: { action: RowAction }) => {
  const confirm = useCallback(() => {
    if (action.kind === 'confirm') rowConfirmDialog.open(action.confirm);
  }, [action]);
  const icon = <Icon icon={action.icon} className='size-4' />;
  return (
    <LabelTooltip label={action.label}>
      {action.kind === 'link' ? (
        <Link href={action.href} variant={ghostVariant(action)} size='icon'>
          {icon}
        </Link>
      ) : (
        <Button variant={ghostVariant(action)} size='icon' onClick={confirm}>
          {icon}
        </Button>
      )}
    </LabelTooltip>
  );
});

InlineAction.displayName = 'InlineAction';

interface MenuActionProps {
  action: RowAction;
  /** What to do once the menu has closed. */
  onChoose: (next: () => void) => void;
}

const MenuAction = memo(({ action, onChoose }: MenuActionProps) => {
  const choose = useCallback(() => {
    if (action.kind === 'confirm')
      onChoose(() => rowConfirmDialog.open(action.confirm));
  }, [action, onChoose]);
  const variant = action.destructive ? 'destructive' : 'default';
  const content = (
    <>
      <Icon icon={action.icon} className='size-4' />
      <span className='min-w-0 flex-1 truncate'>{action.label}</span>
    </>
  );
  return action.kind === 'link' ? (
    <DropdownMenuItem asChild variant={variant}>
      <NextLink href={action.href}>{content}</NextLink>
    </DropdownMenuItem>
  ) : (
    <DropdownMenuItem onSelect={choose} variant={variant}>
      {content}
    </DropdownMenuItem>
  );
});

MenuAction.displayName = 'MenuAction';

/**
 * The «المزيد» menu. A confirm action opens its dialog once the menu has
 * closed, with focus put back on the trigger first: the dialog returns focus
 * to what held it when it opened, and the menu's own return would otherwise
 * race the dialog's focus trap.
 */
const MoreMenu = memo(({ actions }: { actions: readonly RowAction[] }) => {
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef<(() => void) | null>(null);

  const onChoose = useCallback((next: () => void) => {
    chosen.current = next;
  }, []);
  const onCloseAutoFocus = useCallback((event: Event) => {
    const next = chosen.current;
    chosen.current = null;
    if (!next) return;
    event.preventDefault();
    trigger.current?.focus();
    next();
  }, []);

  const ordered = useMemo(
    () => [
      ...actions.filter((action) => !action.destructive),
      ...actions.filter((action) => action.destructive),
    ],
    [actions]
  );
  const firstDestructive = ordered.findIndex((action) => action.destructive);

  return (
    <DropdownMenu>
      <LabelTooltip label={MSG_ROW_MORE}>
        <DropdownMenuTrigger asChild>
          <Button ref={trigger} variant='defaultGhost' size='icon'>
            <Icon icon='lucide:ellipsis' className='size-4' />
          </Button>
        </DropdownMenuTrigger>
      </LabelTooltip>
      <DropdownMenuContent
        align='end'
        className='min-w-48'
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {ordered.map((action, index) => (
          <Fragment key={action.id}>
            {index > 0 && index === firstDestructive && (
              <DropdownMenuSeparator />
            )}
            <MenuAction action={action} onChoose={onChoose} />
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

MoreMenu.displayName = 'MoreMenu';

interface RowActionBarProps {
  /** What the row offers the signed-in user, memoized. */
  actions: readonly RowAction[];
  /** From `rowActionBarColumn`: the buttons the column has room for. */
  slots: number;
}

/**
 * One row's actions: the important ones as icon buttons and, when they do not
 * all fit, the rest under «المزيد». Nothing when the row offers nothing.
 */
export const RowActionBar = memo(({ actions, slots }: RowActionBarProps) => {
  const { inline, overflow } = useMemo(
    () => splitRowActions(actions, slots),
    [actions, slots]
  );
  if (actions.length === 0) return null;
  return (
    <div className={ACTIONS_GROUP_CLASS}>
      {inline.map((action) => (
        <InlineAction key={action.id} action={action} />
      ))}
      {overflow.length > 0 && <MoreMenu actions={overflow} />}
    </div>
  );
});

RowActionBar.displayName = 'RowActionBar';
