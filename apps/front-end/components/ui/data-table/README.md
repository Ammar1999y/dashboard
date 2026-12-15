# Data table

The list table behind every dashboard list page: server-paged (`users`, `permissions`), or loaded whole and paged in the browser.

Read this before changing anything here, or anything it depends on outside this folder: the column files of each feature, `store/url-store.ts`, `lib/api/query.ts`, `lib/data-table/query.ts`, `lib/data-table/url.ts`, `lib/history.ts`, `mocks/lib/data-table.ts`, `styles/table.css` and `@app/shared/data-table/*`. Most rules below exist because breaking them once made the header or rows stop updating, or made the table slow at 100 rows.

## Using it

```tsx
<DataTable
  title='المستخدمين'
  cta={{ href: '/dash/users/new', label: 'إضافة مستخدم جديد' }}
  columns={columns}
  queryKey={userEntity.keys.list}
  endpoint={listUsers} // a paged entry; one answering the whole list is paged here
  storageKey='users-table'
/>
```

Build columns from the presets in `index.ts` (`textColumn`, `statusColumn`, `dateColumn`, `actionsColumn`) and the actions column from `rowActionsColumn` in `components/dash/shared/row-actions.tsx`. A table with other row actions builds its column with `rowActionBarColumn` (`row-action-bar.tsx`): each action declares a priority, the primary ones stay in the row up to `MAX_ROW_BUTTONS`, the rest go under «المزيد», and the column is as wide as the buttons a row can show (`actionsColumnWidth`). A hand-written column is a TanStack `ColumnDef<DataTableFeatures, TData>`; its table options live on `meta` (`column-meta.ts`). The header defaults to `meta.label`.

`defaultSort` falls back to `createdAt` descending when that column exists, and `defaultPinning` falls back to the `actions` column pinned to the end.

## How state flows

There are two stores, and they own different things:

| State                                    | Owner                                                                                  | Lifetime                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| page, page size, sort, filters, search   | `useDataTableStore` (`store/url-store.ts`), mirrored to the URL by `mirrorTableToUrl`  | one module singleton, bound to the route and navigation by `initTable` |
| column order, visibility, pinning, sizes | the column store (`store/column-store.ts`), saved to `localStorage` under `storageKey` | one per mounted `DataTableView`                                        |

- `DataTable` picks the data source by its entry: the server one for a paged entry, or `queryRows` over the whole list (`lib/data-table/query.ts`, which the mocks use too). It then renders `DataTableView`.
- `DataTableView` creates the column store and renders the frame.
- `hooks/use-table-instance.ts` is the only place `useTable` is called, with the features in `features.ts`. TanStack does no paging, sorting or filtering here (`manual*`, and no row-model slots): rows arrive ready, and TanStack only lays out columns.
- Column changes go through the store actions (`useColumnActions()`): `setVisible`, `pin`, `move`, `drop`, `resetSize`, `reset`. A resize drag (`hooks/use-column-resize.ts`) writes through `setColumnSizing`, as does TanStack's `table.setColumnSizing` through `onColumnSizingChange`.

The URL store is bound to one visit (the route, the history entry the table mounted on, and Next's `asPath`), so a route holds **one** `DataTable`, and every visit, Back to an earlier one included, starts from its own URL.

The URL holds the query in the keys `@app/shared` names (`DATA_TABLE_PARAMS`); `lib/data-table/url.ts` reads it with the server's parser (`parseTableParams`) and writes it, for the address and for the request alike. The address is written through `lib/history.ts` (see `components/dialogs/README.md`, rules 13 to 15), which also keeps it on the entry for Back. The search box applies its term through `filters/search-draft.ts`.

## Layout

| Path                                                        | What it holds                                                                |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `data-table.tsx`                                            | public `DataTable`: data source, default sort, remount per `storageKey`      |
| `data-table-view.tsx`                                       | column store, DnD context, toolbar, table frame, pagination                  |
| `hooks/use-table-instance.ts`                               | TanStack instance; derives `layout`, `bodyRows`, `columnRules`, `tableWidth` |
| `hooks/use-column-dnd.ts`                                   | header drag-and-drop sensors and handlers                                    |
| `components/header*.tsx`                                    | header row, header cell (sort, filter, resize, drag), column menu            |
| `components/body.tsx`                                       | rows and cells with their memo comparators; skeleton, error and empty states |
| `components/column-rules.tsx`                               | one `<style>` per column: width, growth, visibility, pin offset              |
| `hooks/use-column-resize.ts`, `utils/fill.ts`               | the resize drag; which columns grow, and the drag's width                    |
| `components/table-elements.tsx`                             | `TableRow`, `TableCell`, `cellAttributes`                                    |
| `store/`                                                    | column store, its React context, `localStorage` load and save                |
| `view-options.tsx`                                          | the "العرض" popover: show/hide, reorder, reset                               |
| `filters/`                                                  | search box and its draft, filter and sort lists, column filter popover       |
| `column-presets.tsx`, `column-header.tsx`, `column-meta.ts` | column helpers, default header, the `meta` type                              |
| `features.ts`                                               | the TanStack features every table registers                                  |

## Filling the width

The table is at least as wide as its container. When its columns need less, the room left over is split equally among the **growing** columns and added on top of their widths; when they need more, every column keeps its width and the container scrolls.

- **A column grows unless the user chose its width** (it has an entry in `columnSizing`) or its `meta.grow` is `false` (the actions column). No other state says so: a reset size (double-click on the handle, «إعادة الحجم التلقائي», «إعادة ضبط الاعمدة») makes the column grow again.
- **The split is CSS, not state.** Each column's rule is `width:Npx;flex:1 0 auto` (or `0 0 auto`), and the table has `min-width` = the sum of the widths. A window or sidebar change is pure layout: no store write and no render, and the extra is never saved, so a layout made on a wide screen does not carry its extra to a narrow one.
- **Nothing grows:** the room left over opens before the first end-pinned column (its rule has `margin-inline-start:auto`), so the actions column stays at the table's end. Growing a width the user chose would tie it to the screen again.
- **A drag starts from the rendered width,** not the column's own, so a growing column does not jump on the first move, and only a move gives the column a width of its own: a click changes nothing. The width is chosen so the handle stays under the pointer (`resizedWidth`): growing columns on both sides give up or take the difference, so the column can change by more than the pointer moved. The width follows the pointer instead where the edge's place on screen is not its place in the row: with no growing column after it (its end is anchored to the table's end until the table overflows), in a scrolled container (the browser clamps the scroll as the table narrows), and for an end-pinned column (held by `sticky`). TanStack's own handler can't do this: it starts from the stored width. A reset, hide, move or another width written mid-drag ends the drag rather than being overwritten by it.
- **Saved widths carry a `version`.** A layout saved without one comes from TanStack's handler, which could store more than the 800px a column then showed; it loads clamped to 800. Nothing caps a width now, since a growing column can render wider than any cap and would snap to it on the first move.
- **Pin offsets are computed from the columns' own widths** and stay right: a column grows only while the table fits its container, and sticky positions take effect only when it scrolls. The table clips its horizontal overflow so that content spilling out of a cell cannot make it scroll while columns grow.

## Rules that keep the UI in sync

1. **Render from what `useTableInstance` returns, never from `table`.** Rows, columns and headers keep their identity while what their getters return changes, and React Compiler caches a component by its props. A component that renders from them (`row.getVisibleCells()`, `column.getIsPinned()` in JSX) renders once and then freezes. That is how the header and rows used to stop updating. Use `table` only inside event handlers.
2. **Only `use-table-instance.ts` calls TanStack getters for rendering.** Each derived value has a memo whose dependencies are TanStack's own memoized values (`headerGroups`, the three leaf-column zones). Add a new derived value the same way. Don't pull it through `table` and hide the dependency behind an `eslint-disable`.
3. **The column store lives in a `useState` initializer.** Don't make it a module singleton: one table's unmount used to wipe the next table's layout. Don't use `useMemo` either: React may drop a memo. To load another layout, remount the view (`key`).
4. **Cell renderers read only from their row.** A row whose record is unchanged skips rendering and keeps its old cells (`sameRow` in `body.tsx`). A cell that shows outside state (a store, a context) must subscribe to it inside its own component.
5. **Keep the keys:** rows by record id (`getRowId`), cells and headers by column id. Index keys make a sort rewrite other records' DOM, and make the memo comparators compare the wrong records.
6. **Keep stable references stable:** `NO_ROWS`, `DATA_TABLE_FEATURES`, `DEFAULT_COLUMN`. A new array, object or function each render is new input to TanStack, which rebuilds every row.

## Rules that keep it fast

Measured in a production build at 100 rows, the most a page can show.

1. **Widths, visibility and pin offsets are CSS, in `ColumnRules`.** Each column has its own `<style>`, so only the column that changed is rewritten. Never put widths inline on cells, never as CSS variables on the table, and never in one shared sheet. A changed custom property restyles every element in the table, and a rewritten shared sheet restyles every cell. Both were measured at about 25 ms of style work per resize step, against about 5 ms now.
2. **The rules stay in column definition order.** Reordering `<style>` elements makes the browser restyle everything.
3. **Hidden columns keep their body cells, with `display:none`.** Removing a DOM node restyles the rest of its row: the app's global Tailwind `space-*` utilities are sibling selectors (`… > :not([hidden]) ~ …`). Keeping the cells makes hide and show a single rule change, with no row re-rendered. The header does drop the hidden column's cell, because TanStack builds headers only for visible columns.
4. **Moving a column reorders the DOM, on purpose.** CSS `order` would avoid re-rendering rows, but Tab order and screen readers would then follow the original column order instead of what's on screen. A move re-renders each row (a map over memoized cells), about 3–5 ms at 100 rows.
5. **A resize re-renders only the frame and that column's rule,** plus the offset rule of each pinned column after it on the same side. Nothing that depends on sizes may reach a header or body cell as a prop. The browser still lays out the other growing columns, which is layout work, not a React render: measure it separately in the 100-row profile.

Expected renders per action; the lab's report shows them per event:

| Action                         | Renders                                      |
| ------------------------------ | -------------------------------------------- |
| resize                         | the frame, one `DataTableColumnRule`         |
| container width changes        | nothing                                      |
| hide / show an unpinned column | the frame, the header, one rule; **no rows** |
| move                           | the header, every row; no cells              |
| pin / unpin                    | the header, every row, that column's cells   |
| refetch, one record changed    | that row and its cells                       |

## Accessibility

The table is `div`s carrying ARIA table roles (`table`, `rowgroup`, `row`, `columnheader`, `cell`). It is not a `grid`: it has no grid keyboard navigation.

- Positions span every page: `DataTable` passes `rowCount` and `rowOffset` from the page's `meta`, and each body row carries `aria-rowindex`. A row whose position changes re-renders (its cells do not), so a record removed from the page re-renders the rows after it. Without `rowOffset` the rows carry no position at all rather than a wrong one.
- Columns carry no `aria-colindex`: every visible column is in the DOM and a hidden one is `display:none`, so assistive technology counts them right already, and numbering them would re-render every row on a hide.
- `aria-sort` goes on the first sort's header only; a later sort shows on its button.
- A header is also the drag source. dnd-kit's `aria-roledescription` and `aria-pressed` are dropped and `role` is set after its spread; its instructions and announcements (`hooks/use-column-dnd.ts`) are Arabic and name columns by label.
- The frame is `inert` while loading, which hides it from assistive technology. Loading, a failure and an empty result are announced by the `role='status'` line after the frame.
- The table is `aria-busy` while loading and while it still shows the previous page, sort or filter's rows for the one loading (`isPlaceholderData`, from `keepPreviousData`); those rows stay readable. Not during a background refetch: `isFetching` flips on each one, which would re-render the frame for rows that mostly do not change.

## Verifying a change

Type-checking proves only that shapes line up. Use the lab at `/dev/data-table-lab` (`components/dev/data-table-lab/`):

- **What it runs:** it mounts `DataTableView` over a fake server, then drives it like a user: header menus, the view-options popover, real pointer drags, resize handles, filters, pagination, remounts.
- **What it checks:** after every step it compares the DOM with the table's state: header order, cell order and values, widths, pin offsets and edges, the column rules, pagination and saved layout. It also counts which components rendered.
- **What it sets up:** the "Fill" group sets the lab's width itself (1400px with columns hidden to fill, 700px to overflow), since whether the default columns fill depends on the screen.
- **How to run it:** press **Run all scenarios**; every event must report `ok`. For performance work, compare the "Scale — 100 rows" group before and after the change.

Measure performance on a profiling production build, not in `next dev`:

```sh
NEXT_PUBLIC_API_MOCKING=enabled bun --bun next build --profile --webpack
bun run start:mock   # http://localhost:3123/dev/data-table-lab
```

`--profile` keeps React's Profiler working in production, which the lab's render timings need. After the lab, open the list pages in mock mode and check that they render without console errors.
