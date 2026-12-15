/**
 * How much a row action matters. A `primary` one stays in the row while there
 * is room for it; a numbered one sits in the row only when every action fits,
 * and otherwise goes under «المزيد». Numbers order the actions, lowest first,
 * after the primary ones.
 */
export type RowActionPriority = 'primary' | number;

interface Prioritized {
  priority: RowActionPriority;
}

/** The most buttons a row shows, the «المزيد» trigger included. */
export const MAX_ROW_BUTTONS = 3;

const rank = ({ priority }: Prioritized) =>
  priority === 'primary' ? Number.MIN_SAFE_INTEGER : priority;

/**
 * Which of `actions` a row shows as buttons and which it puts under
 * «المزيد», in at most `slots` buttons. Everything fits: every action is a
 * button and there is no menu. Otherwise the primary ones are buttons, as many
 * as leave a slot for the menu's trigger, and the rest are in the menu.
 */
export function splitRowActions<T extends Prioritized>(
  actions: readonly T[],
  slots: number
): { inline: T[]; overflow: T[] } {
  // A stable sort: equal priorities keep the order they were declared in.
  const ordered = [...actions].sort((a, b) => rank(a) - rank(b));
  if (ordered.length <= slots) return { inline: ordered, overflow: [] };
  const primary = ordered.filter((action) => action.priority === 'primary');
  const shown = Math.min(primary.length, slots - 1);
  return { inline: ordered.slice(0, shown), overflow: ordered.slice(shown) };
}

/**
 * The buttons a row shows when it offers every one of `actions`: the slots
 * of an actions column that declares them. A row offering only some of them,
 * split with these slots, never needs more.
 */
export function rowActionSlots(actions: readonly Prioritized[]): number {
  const { inline, overflow } = splitRowActions(actions, MAX_ROW_BUTTONS);
  return inline.length + (overflow.length > 0 ? 1 : 0);
}
