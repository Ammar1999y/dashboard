import type { DataTableFeatures } from './features';
import type { ColumnStore } from './store/column-store';
import type { DropAnimation, MeasuringConfiguration } from '@dnd-kit/core';
import type {
  ColumnDef,
  ColumnPinningState,
  ColumnSort,
  RowData,
  Table,
} from '@tanstack/react-table';
import type { Ref } from 'react';

import {
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useState,
} from 'react';

import {
  closestCenter,
  defaultDropAnimationSideEffects,
  DndContext,
  DragOverlay,
  MeasuringStrategy,
} from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import { MSG_FETCH_ERROR } from '@app/shared/messages/common';
import { MSG_LOADING, MSG_NO_RESULTS } from '@/constants/messages';
import { errorMessage } from '@/lib/toast-error';
import { cn } from '@/lib/utils';

import {
  mirrorTableToUrl,
  useDataTableStore,
} from '@/components/ui/data-table/store/url-store';

import { ACTIONS_COLUMN } from './column-presets';
import { DataTableBody } from './components/body';
import { ColumnRules } from './components/column-rules';
import { DataTableHeader } from './components/header';
import { useColumnDnd } from './hooks/use-column-dnd';
import { useTableInstance } from './hooks/use-table-instance';
import { DataTablePagination } from './pagination';
import { PaginationSkeleton } from './pagination-skeleton';
import { createColumnStore, persistColumnStore } from './store/column-store';
import { ColumnStoreContext, useColumnStoreApi } from './store/context';
import { DataTableToolbar } from './toolbar';
import { ToolbarSkeleton } from './toolbar-skeleton';
import { columnIdsOf } from './utils/columns';
import { genericMemo } from './utils/generic-memo';

const MEASURING: MeasuringConfiguration = {
  droppable: { strategy: MeasuringStrategy.Always },
};

const DROP_ANIMATION: DropAnimation = {
  keyframes({ transform }) {
    return [
      { transform: CSS.Transform.toString(transform.initial) },
      {
        transform: CSS.Transform.toString({
          scaleX: 0.98,
          scaleY: 0.98,
          x: transform.final.x - 10,
          y: transform.final.y + 10,
        }),
        opacity: 0,
      },
    ];
  },
  sideEffects: defaultDropAnimationSideEffects({
    className: { active: 'opacity-100' },
  }),
};

// Not `data ?? []`: a new array each render is new data to TanStack, which
// rebuilds every row and defeats the row memo while the first page loads.
const NO_ROWS: never[] = [];

/** Exposes the instance and its column store, for diagnostics. */
export interface DataTableHandle<TData extends RowData> {
  table: Table<DataTableFeatures, TData>;
  store: ColumnStore;
}

interface DataTableViewProps<TData extends RowData> {
  columns: ColumnDef<DataTableFeatures, TData>[];
  /** The current page of rows; `undefined` until the first response. */
  data: TData[] | undefined;
  pageCount: number;
  isLoading: boolean;
  /** `data` is the previous query's, kept on screen while this one loads. */
  isPlaceholderData?: boolean;
  error: Error | null;
  refetch: () => void;
  /** Saves the column layout; a table remounted under another key starts over. */
  storageKey: string;
  defaultSort: ColumnSort[];
  /** Defaults to the `actions` column pinned to the end, when there is one. */
  defaultPinning?: ColumnPinningState;
  /** The table's accessible name. */
  label?: string;
  /** Every row the query matched, across all pages. */
  rowCount?: number;
  /** Rows on the pages before this one; unset, the rows carry no position. */
  rowOffset?: number;
  ref?: Ref<DataTableHandle<TData>>;
}

// A page past the last one (a stale URL, or rows deleted from the last page)
// is moved back once the page count is known; pagination itself is hidden
// then, so nothing else would.
function useClampedPage(pageCount: number, isLoading: boolean) {
  const page = useDataTableStore((s) => s.page);
  useEffect(() => {
    if (!isLoading && page > pageCount)
      useDataTableStore.getState().actions.setPage(Math.max(1, pageCount));
  }, [isLoading, page, pageCount]);
}

const DragLabel = ({ label }: { label: string }) => (
  <div className='flex min-h-10 max-w-32 translate-x-2.5 translate-y-2.5 animate-dnd-pop cursor-grabbing items-center rounded bg-card p-2 text-foreground shadow-lg'>
    {label}
  </div>
);

const TableFrameInner = <TData extends RowData>({
  columns,
  data = NO_ROWS,
  pageCount,
  isLoading,
  isPlaceholderData = false,
  error,
  refetch,
  defaultSort,
  label,
  rowCount,
  rowOffset,
  ref,
}: DataTableViewProps<TData>) => {
  const store = useColumnStoreApi();
  const {
    table,
    headerGroups,
    layout,
    bodyRows,
    columnRules,
    tableWidth,
    allColumns,
  } = useTableInstance(columns, data);
  const columnLabels = useMemo(
    () =>
      new Map(
        allColumns.map((c) => [c.id, c.columnDef.meta?.label ?? c.id] as const)
      ),
    [allColumns]
  );
  const {
    activeId,
    sensors,
    accessibility,
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
  } = useColumnDnd(columnLabels);
  const tableId = useId();
  const tableStyle = useMemo(() => ({ minWidth: tableWidth }), [tableWidth]);

  useImperativeHandle(ref, () => ({ table, store }), [table, store]);
  // Restarted for each table the store binds: a navigation within the route
  // binds a new one, on a new history entry. Before the clamp below, whose
  // correction has to reach the address.
  const tableKey = useDataTableStore((s) => s.tableKey);
  useEffect(() => mirrorTableToUrl(defaultSort), [defaultSort, tableKey]);
  useClampedPage(pageCount, isLoading);

  const activeLabel =
    activeId === null ? null : (columnLabels.get(activeId) ?? null);

  // Header rows come first in the count, and the count covers every page.
  const headerRowCount = headerGroups.length;
  const firstRowIndex =
    rowOffset === undefined ? undefined : headerRowCount + rowOffset + 1;
  const ariaRowCount =
    rowCount === undefined || bodyRows.length === 0
      ? undefined
      : headerRowCount + rowCount;
  // In the order the body picks what to show.
  const status =
    bodyRows.length > 0
      ? ''
      : isLoading
        ? MSG_LOADING
        : error
          ? errorMessage(error, MSG_FETCH_ERROR)
          : MSG_NO_RESULTS;

  return (
    <DndContext
      id={tableId}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
      sensors={sensors}
      collisionDetection={closestCenter}
      measuring={MEASURING}
      accessibility={accessibility}
    >
      <div
        className={cn(
          'relative transition-opacity duration-300 space-y-4',
          isLoading && 'pointer-events-none select-none opacity-50'
        )}
        inert={isLoading}
      >
        {isLoading ? (
          <ToolbarSkeleton />
        ) : (
          <DataTableToolbar columns={allColumns} defaultSort={defaultSort} />
        )}
        <div
          data-slot='table-container'
          data-lenis-prevent
          className='relative max-h-[70vh] w-full overflow-x-auto rounded-md text-sm'
        >
          <ColumnRules tableId={tableId} rules={columnRules} />
          {/* At least the container's width, so growing columns fill it.
              Clipped: content spilling past it would let the container
              scroll while columns grow, and pin offsets assume they don't. */}
          <div
            role='table'
            aria-label={label}
            aria-rowcount={ariaRowCount}
            aria-busy={isLoading || isPlaceholderData}
            data-slot='table'
            data-table-id={tableId}
            className='w-full overflow-x-clip'
            style={tableStyle}
          >
            {/* z-20: above pinned body cells, which `styles/table.css` gives
                z-index 10 so they cover the columns scrolling under them. */}
            <div
              role='rowgroup'
              data-slot='table-header'
              className='sticky top-0 z-20 rounded-t-lg bg-background'
            >
              <div className='rounded-t-lg bg-muted/70'>
                <DataTableHeader headerGroups={headerGroups} layout={layout} />
              </div>
            </div>
            <div role='rowgroup' data-slot='table-body'>
              <DataTableBody
                bodyRows={bodyRows}
                layout={layout}
                firstRowIndex={firstRowIndex}
                isLoading={isLoading}
                error={error}
                refetch={refetch}
              />
            </div>
          </div>
        </div>
        {isLoading ? (
          <PaginationSkeleton />
        ) : bodyRows.length > 0 ? (
          <DataTablePagination pageCount={pageCount} />
        ) : null}
      </div>
      {/* After the frame: inside, `inert` would hide it while loading, and
          before, it would shift the frame's `space-*` sibling margin. */}
      <p role='status' className='sr-only'>
        {status}
      </p>
      <DragOverlay dropAnimation={DROP_ANIMATION}>
        {activeLabel === null ? null : <DragLabel label={activeLabel} />}
      </DragOverlay>
    </DndContext>
  );
};

const TableFrame = genericMemo(TableFrameInner, 'DataTableFrame');

/**
 * The table for rows the caller already has. Owns one column store for its
 * lifetime: remount it (a `key`) to switch to another table's layout.
 */
function DataTableView<TData extends RowData>(
  props: DataTableViewProps<TData>
) {
  const { columns, storageKey, defaultPinning } = props;
  // A store per mounted table, created in a `useState` initializer: not a
  // module singleton (one table's unmount used to wipe the next table's
  // layout), and not `useMemo` (React may drop a memo; this must live exactly
  // as long as the table). Later prop changes are ignored — remount instead.
  const [{ store, defaults }] = useState(() => {
    const columnIds = columnIdsOf(columns);
    const initialLayout = {
      columnOrder: columnIds,
      columnVisibility: {},
      columnPinning: defaultPinning ?? {
        start: [],
        end: columnIds.includes(ACTIONS_COLUMN) ? [ACTIONS_COLUMN] : [],
      },
      columnSizing: {},
    };
    return {
      store: createColumnStore(storageKey, columnIds, initialLayout),
      defaults: initialLayout,
    };
  });

  useEffect(
    () => persistColumnStore(store, storageKey, defaults),
    [store, storageKey, defaults]
  );

  return (
    <ColumnStoreContext.Provider value={store}>
      <TableFrame {...props} />
    </ColumnStoreContext.Provider>
  );
}

export { DataTableView };
