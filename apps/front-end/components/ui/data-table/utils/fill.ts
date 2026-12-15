import type { DataTableFeatures } from '../features';
import type { Column, ColumnSizingState, RowData } from '@tanstack/react-table';

/**
 * Whether a visible column takes a share of the room the table has to spare.
 * A width the user chose stays as chosen; `meta.grow: false` opts a column out.
 */
export function columnGrows<TData extends RowData>(
  column: Column<DataTableFeatures, TData>,
  sizing: ColumnSizingState
): boolean {
  return (
    column.columnDef.meta?.grow !== false && !Object.hasOwn(sizing, column.id)
  );
}

/** The width each growing column adds on top of its own: flexbox's equal split. */
export const growShare = (room: number, growers: number) =>
  growers > 0 && room > 0 ? room / growers : 0;

export interface ResizeStart {
  /** The column's rendered width when the drag started. */
  width: number;
  /** Growing columns before and after it in display order, itself excluded. */
  before: number;
  after: number;
  /**
   * The container's width less every visible column's own width, the dragged
   * one counted at `width`: what the growing columns share, or, below zero,
   * how far the table overflows.
   */
  slack: number;
}

/**
 * The width that puts the dragged column's end edge, where its handle is,
 * `delta` px further than at the start. Growing columns on both sides give up
 * or take the difference in equal parts, so the column itself changes by more
 * than `delta` while columns before it move its start edge. With none after
 * it the end edge is anchored to the table's end until the table overflows,
 * and the width follows the pointer instead.
 */
export function resizedWidth(
  { width, before, after, slack }: ResizeStart,
  delta: number
): number {
  if (after === 0) return width + delta;
  const growers = before + after;
  // Where the edge has moved by the time the growing columns are at their own
  // widths: past it the table overflows and the edge follows one to one.
  const edgeAtOverflow = slack > 0 ? (slack * after) / growers : slack;
  const beyond = delta - edgeAtOverflow;
  return width + slack + (beyond >= 0 ? beyond : (beyond * growers) / after);
}
