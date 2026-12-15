/** The buttons of one row's actions, in a line at the column's end. */
export const ACTIONS_GROUP_CLASS =
  'flex items-center justify-end gap-1 text-muted-foreground';

// Each step is one unit of the theme's spacing scale, counted from the class
// that sets it. `tests/row-actions.test.ts` reads those classes and fails when
// one drifts from the count here.
const ICON_BUTTON_STEPS = 9; // `Button size='icon'`: `size-9`
const GAP_STEPS = 1; // `ACTIONS_GROUP_CLASS`: `gap-1`
const CELL_PADDING_STEPS = 2; // `TableCell`: `px-2`, on each side
// `--spacing` in `styles/theme-tokens.css` at the default root size.
const STEP_PX = 4;

/**
 * The width, in px, of an actions column whose rows show up to `count` icon
 * buttons: the buttons, the gaps between them and the cell's padding.
 */
export function actionsColumnWidth(count: number): number {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new RangeError(`An actions column needs 1 or more buttons: ${count}`);
  const steps =
    count * ICON_BUTTON_STEPS +
    (count - 1) * GAP_STEPS +
    2 * CELL_PADDING_STEPS;
  return steps * STEP_PX;
}
