import type { DataTableFeatures } from '../features';
import type { ColumnStore } from '../store/column-store';
import type { ResizeStart } from '../utils/fill';
import type { Column, RowData } from '@tanstack/react-table';
import type { PointerEvent } from 'react';

import { useCallback, useEffect, useRef } from 'react';

import { useColumnStoreApi } from '../store/context';
import { stopDragStart } from '../utils/events';
import { columnGrows, growShare, resizedWidth } from '../utils/fill';

// The table is right to left and the handle is on a column's left edge.
const WIDEN_DIRECTION = -1;

interface Gesture {
  start: ResizeStart;
  /** Viewport px per CSS px: the app zooms `body` on narrow screens. */
  scale: number;
}

function measure<TData extends RowData>(
  column: Column<DataTableFeatures, TData>,
  head: HTMLElement
): Gesture | null {
  const container = head.closest('[data-slot="table-container"]');
  const row = head.parentElement;
  if (!container || !row) return null;

  const { table } = column;
  const sizing = table.store.state.columnSizing;
  let before = 0;
  let after = 0;
  let passed = false;
  // The header row holds the visible columns in display order.
  for (const cell of row.querySelectorAll<HTMLElement>(
    ':scope > [data-column]'
  )) {
    const id = cell.dataset.column;
    if (id === column.id) {
      passed = true;
      continue;
    }
    const other = id === undefined ? undefined : table.getColumn(id);
    if (!other || !columnGrows(other, sizing)) continue;
    if (passed) after++;
    else before++;
  }

  // The widths the column rules give, in CSS px; the DOM gives them only in
  // viewport px, or as a string.
  const grows = columnGrows(column, sizing);
  const room = container.clientWidth - table.getTotalSize();
  const share = growShare(room, before + after + (grows ? 1 : 0));
  const width = column.getSize() + (grows ? share : 0);
  const rendered = head.getBoundingClientRect().width;
  if (!(rendered > 0)) return null;
  // `resizedWidth` places the edge within the row. A scrolled container (its
  // scroll position is clamped as the table narrows) or an end-pinned column
  // (held by `sticky`) moves it on screen too: there the width follows the
  // pointer instead.
  const anchored = container.scrollLeft !== 0 || column.getIsPinned() === 'end';
  return {
    start: {
      width,
      before,
      after: anchored ? 0 : after,
      slack: room + column.getSize() - width,
    },
    scale: rendered / width,
  };
}

/**
 * Whether the layout a gesture measured still holds: after a reset, a hide, a
 * move or another width written mid-drag, its next write would undo that. A
 * container resize is not checked: the drag itself can bring in a scrollbar,
 * and stale room only makes the handle drift.
 */
function layoutGuard(store: ColumnStore, head: HTMLElement) {
  const start = store.getState();
  let sizing = start.columnSizing;
  return {
    holds: () => {
      const now = store.getState();
      return (
        head.isConnected &&
        now.columnSizing === sizing &&
        now.columnOrder === start.columnOrder &&
        now.columnVisibility === start.columnVisibility &&
        now.columnPinning === start.columnPinning
      );
    },
    /** Records the gesture's own write, so it is not taken for another. */
    wrote: () => {
      sizing = store.getState().columnSizing;
    },
  };
}

/**
 * The resize handle's `onPointerDown`. The drag starts from the column's
 * rendered width, which for a growing column is more than its own, and gives
 * the column a width of its own only once the pointer moves: a click or a
 * double-click changes nothing.
 */
export function useColumnResize<TData extends RowData>(
  column: Column<DataTableFeatures, TData>
) {
  const store = useColumnStoreApi();
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  return useCallback(
    (event: PointerEvent<HTMLElement>) => {
      stopDragStart(event);
      if (!event.isPrimary || event.button !== 0) return;
      const head = event.currentTarget.closest<HTMLElement>(
        '[data-slot="table-head"]'
      );
      const gesture = head && measure(column, head);
      if (!head || !gesture) return;
      // Keeps the drag from selecting text across the page.
      event.preventDefault();

      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      const guard = layoutGuard(store, head);
      const { pointerId, clientX: originX } = event;
      const minSize = column.columnDef.minSize ?? 0;
      const maxSize = column.columnDef.maxSize ?? Infinity;
      let pointerX = originX;
      let moved = false;
      let frame = 0;

      const apply = () => {
        frame = 0;
        if (!guard.holds()) {
          controller.abort();
          return;
        }
        const delta = ((pointerX - originX) * WIDEN_DIRECTION) / gesture.scale;
        const width = resizedWidth(gesture.start, delta);
        const size =
          Math.round(Math.min(Math.max(width, minSize), maxSize) * 100) / 100;
        store
          .getState()
          .actions.setColumnSizing((old) =>
            old[column.id] === size ? old : { ...old, [column.id]: size }
          );
        guard.wrote();
      };

      const finish = (e: globalThis.PointerEvent) => {
        pointerX = e.clientX;
        cancelAnimationFrame(frame);
        if (moved || pointerX !== originX) apply();
        controller.abort();
      };
      const onMove = (e: globalThis.PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        // The release happened where the document did not see it.
        if ((e.buttons & 1) === 0) {
          finish(e);
          return;
        }
        pointerX = e.clientX;
        moved ||= pointerX !== originX;
        if (moved && frame === 0) frame = requestAnimationFrame(apply);
      };
      const onUp = (e: globalThis.PointerEvent) => {
        if (e.pointerId === pointerId) finish(e);
      };
      const onCancel = (e: globalThis.PointerEvent) => {
        if (e.pointerId === pointerId) controller.abort();
      };
      const onBlur = () => controller.abort();

      // Removed by hand rather than through a `signal` option, which
      // Chrome 88–89 (in the support range) ignore.
      controller.signal.addEventListener('abort', () => {
        cancelAnimationFrame(frame);
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onCancel);
        removeEventListener('blur', onBlur);
      });
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onCancel);
      addEventListener('blur', onBlur);
    },
    [column, store]
  );
}
