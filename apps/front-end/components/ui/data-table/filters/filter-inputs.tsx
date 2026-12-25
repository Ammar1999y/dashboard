import type { DataTableColumnMeta } from '../column-meta';
import type { DataTableFeatures } from '../features';
import type { FilterItemSchema } from '@app/shared/data-table/parsers';
import type { Column, RowData } from '@tanstack/react-table';
import type { ChangeEvent } from 'react';

import { useCallback } from 'react';

import { FILTER_OPERATOR_LABELS } from '@app/shared/messages/data-table';
import { calendarDayInZone, safeDate } from '@app/shared/time';
import { cn } from '@/lib/utils';

import { DateRangePicker } from '@/components/ui/date/range';
import { SingleDatePicker } from '@/components/ui/date/single';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

import { Button } from '../../button';
import { isValuelessOperator } from '../utils/data-table';
import { genericMemo } from '../utils/generic-memo';
import { DataTableRangeFilter } from './data-table-range-filter';
import {
  Faceted,
  FacetedBadgeList,
  FacetedContent,
  FacetedEmpty,
  FacetedGroup,
  FacetedInput,
  FacetedItem,
  FacetedList,
  FacetedTrigger,
} from './faceted';
import { filterField, filterTrigger } from './segments';

interface FilterInputProps<TData extends RowData> {
  filter: FilterItemSchema;
  inputId: string;
  column: Column<DataTableFeatures, TData>;
  columnMeta?: DataTableColumnMeta;
  onFilterUpdate: (
    filterId: string,
    updates: Partial<Omit<FilterItemSchema, 'filterId'>>
  ) => void;
  showValueSelector?: boolean;
  setShowValueSelector?: (value: boolean) => void;
}

const columnName = (
  columnMeta: DataTableColumnMeta | undefined,
  filter: FilterItemSchema
) => columnMeta?.label ?? filter.id;

function FilterEmptyStateInner<TData extends RowData>({
  inputId,
  columnMeta,
  filter,
}: Pick<FilterInputProps<TData>, 'inputId' | 'columnMeta' | 'filter'>) {
  return (
    <div
      id={inputId}
      role='status'
      aria-label={`${columnName(columnMeta, filter)}: ${FILTER_OPERATOR_LABELS[filter.operator]}`}
      aria-live='polite'
      className='h-8 w-full'
    />
  );
}
const FilterEmptyState = genericMemo(FilterEmptyStateInner, 'FilterEmptyState');

function FilterTextInputInner<TData extends RowData>({
  filter,
  inputId,
  columnMeta,
  onFilterUpdate,
}: FilterInputProps<TData>) {
  const isNumber = filter.variant === 'number' || filter.variant === 'range';

  const onChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) =>
      onFilterUpdate(filter.filterId, { value: event.target.value }),
    [filter.filterId, onFilterUpdate]
  );

  return (
    <Input
      id={inputId}
      type={isNumber ? 'number' : 'text'}
      aria-label={`قيمة تصفية ${columnName(columnMeta, filter)}`}
      aria-describedby={`${inputId}-description`}
      inputMode={isNumber ? 'numeric' : undefined}
      placeholder={columnMeta?.placeholder ?? 'أدخل قيمة...'}
      className={cn(filterField, 'text-sm')}
      // Controlled: switching the row to another column resets the value to
      // '', and an uncontrolled input kept showing — and re-applying — the old text.
      value={typeof filter.value === 'string' ? filter.value : ''}
      onChange={onChange}
    />
  );
}
const FilterTextInput = genericMemo(FilterTextInputInner, 'FilterTextInput');

function FilterBooleanSelectInner<TData extends RowData>({
  filter,
  inputId,
  columnMeta,
  onFilterUpdate,
  showValueSelector,
  setShowValueSelector,
}: FilterInputProps<TData>) {
  const onValueChange = useCallback(
    (value: string) => onFilterUpdate(filter.filterId, { value }),
    [filter.filterId, onFilterUpdate]
  );

  if (Array.isArray(filter.value)) return null;

  const inputListboxId = `${inputId}-listbox`;

  return (
    <Select
      open={showValueSelector}
      onOpenChange={setShowValueSelector}
      value={filter.value}
      onValueChange={onValueChange}
    >
      <SelectTrigger
        id={inputId}
        aria-controls={inputListboxId}
        aria-label={`قيمة تصفية ${columnName(columnMeta, filter)}`}
        size='sm'
        className={filterField}
      >
        <SelectValue placeholder={filter.value ? 'نعم' : 'لا'} />
      </SelectTrigger>
      <SelectContent id={inputListboxId}>
        <SelectItem value='true'>نعم</SelectItem>
        <SelectItem value='false'>لا</SelectItem>
      </SelectContent>
    </Select>
  );
}
const FilterBooleanSelect = genericMemo(
  FilterBooleanSelectInner,
  'FilterBooleanSelect'
);

function FilterFacetedSelectInner<TData extends RowData>({
  filter,
  inputId,
  columnMeta,
  onFilterUpdate,
  showValueSelector,
  setShowValueSelector,
}: FilterInputProps<TData>) {
  const inputListboxId = `${inputId}-listbox`;
  const multiple = filter.variant === 'multiSelect';

  const selectedValues = multiple
    ? Array.isArray(filter.value)
      ? filter.value
      : []
    : typeof filter.value === 'string'
      ? filter.value
      : undefined;

  const onValueChange = useCallback(
    (value: string | string[] | undefined) =>
      onFilterUpdate(filter.filterId, { value }),
    [filter.filterId, onFilterUpdate]
  );

  return (
    <Faceted
      open={showValueSelector}
      onOpenChange={setShowValueSelector}
      value={selectedValues}
      onValueChange={onValueChange}
      multiple={multiple}
    >
      <FacetedTrigger asChild>
        <Button
          id={inputId}
          aria-controls={inputListboxId}
          aria-label={`${multiple ? 'قيم' : 'قيمة'} تصفية ${columnName(columnMeta, filter)}`}
          variant='none'
          size='none'
          className={cn(filterTrigger, 'w-full justify-between')}
        >
          <FacetedBadgeList
            options={columnMeta?.options}
            placeholder={
              columnMeta?.placeholder ??
              `اختر ${multiple ? 'خيارات' : 'خياراً'}...`
            }
          />
        </Button>
      </FacetedTrigger>
      <FacetedContent id={inputListboxId} className='w-52'>
        <FacetedInput
          aria-label={`ابحث في خيارات ${columnName(columnMeta, filter)}`}
          placeholder={columnMeta?.placeholder ?? 'ابحث عن خيار...'}
        />
        <FacetedList>
          <FacetedEmpty>لا توجد خيارات.</FacetedEmpty>
          <FacetedGroup>
            {columnMeta?.options?.map((option) => (
              <FacetedItem key={option.value} value={option.value}>
                <span>{option.label}</span>
                {option.count && (
                  <span className='ms-auto font-mono text-xs'>
                    {option.count}
                  </span>
                )}
              </FacetedItem>
            ))}
          </FacetedGroup>
        </FacetedList>
      </FacetedContent>
    </Faceted>
  );
}
const FilterFacetedSelect = genericMemo(
  FilterFacetedSelectInner,
  'FilterFacetedSelect'
);

/**
 * Date filters travel as a plain `YYYY-MM-DD` calendar day, not as an instant.
 * Sending `getTime()` meant sending *local* midnight, which the server then
 * re-bounded in its own timezone — so a picked day could query the previous or
 * next one. The server resolves the calendar day in the configured business
 * timezone (see `BUSINESS_TIMEZONE`).
 */
function toCalendarDateValue(date: Date | undefined): string {
  if (!date) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function fromCalendarDateValue(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match) {
    const [year, month, day] = [match[1], match[2], match[3]].map(Number);
    const parsed = new Date(year, month - 1, day);
    // Round-trip check: `new Date(2026, 1, 30)` rolls over to Mar 2, so a
    // malformed bookmarked value rendered as a real (wrong) day while the
    // server correctly rejected it with 422. Show nothing rather than a date
    // the server will not accept.
    return parsed.getFullYear() === year &&
      parsed.getMonth() === month - 1 &&
      parsed.getDate() === day
      ? parsed
      : undefined;
  }

  // Legacy epoch-ms value from a bookmarked URL. Resolve it to a calendar day
  // the SAME way the server does — in the business timezone — so the picker
  // never shows a different day from the one being filtered on.
  //
  // `safeDate`, not `Number.isFinite`: a finite-but-out-of-range epoch (1e20)
  // yields an Invalid Date, and formatting one throws a RangeError that takes
  // the whole filter UI down during render.
  const parsed = safeDate(Number(value));
  if (!parsed) return undefined;
  const [year, month, day] = calendarDayInZone(parsed).split('-').map(Number);
  return new Date(year, month - 1, day);
}

function FilterDateInputInner<TData extends RowData>({
  filter,
  onFilterUpdate,
}: FilterInputProps<TData>) {
  // Positions are preserved here for the same reason the parser preserves
  // them: `isBetween` is a [lower, upper] tuple, so compacting turned
  // ["", "2026-08-05"] — "up to Aug 5" — into a lower bound of Aug 5.
  const dateValue = Array.isArray(filter.value)
    ? filter.value
    : [filter.value, filter.value];

  const onRangeChange = useCallback(
    (range: { from: Date | undefined; to: Date | undefined }) => {
      onFilterUpdate(filter.filterId, {
        // Gated on EITHER bound. Checking only `range.from` discarded an
        // upper-only range entirely on save, so reading the tuple
        // correctly wasn't enough — it was thrown away on the way out.
        value:
          range.from || range.to
            ? [toCalendarDateValue(range.from), toCalendarDateValue(range.to)]
            : [],
      });
    },
    [filter.filterId, onFilterUpdate]
  );

  const onDateChange = useCallback(
    (date: Date | undefined) => {
      onFilterUpdate(filter.filterId, { value: toCalendarDateValue(date) });
    },
    [filter.filterId, onFilterUpdate]
  );

  if (filter.operator === 'isBetween') {
    const startDate = fromCalendarDateValue(dateValue[0]);
    const endDate = fromCalendarDateValue(dateValue[1]);

    return (
      <DateRangePicker
        // Keyed on the column. Both date pickers read `initialDate*` only in
        // their `useState` initialiser and never resync, and switching a
        // filter's column keeps the same row (same `filterId`) while resetting
        // its value — so the previous column's date stayed visible in the
        // picker and could be re-applied to the new column. Remounting is the
        // safe fix here: syncing inside the hooks risks clobbering an edit
        // that is in progress while the popover is open.
        key={filter.id}
        initialDateFrom={startDate}
        initialDateTo={endDate}
        align='start'
        placeholder='اختر تاريخاً'
        triggerClassName={cn(
          filterTrigger,
          'w-full justify-start',
          !filter.value && 'text-muted-foreground'
        )}
        onChange={onRangeChange}
      />
    );
  }

  const startDate = fromCalendarDateValue(dateValue[0]);

  return (
    <SingleDatePicker
      // See the range picker above — same stale-initial-prop remount.
      key={filter.id}
      initialDate={startDate}
      align='start'
      placeholder='اختر تاريخاً'
      triggerClassName={cn(
        filterTrigger,
        'w-full justify-start',
        !filter.value && 'text-muted-foreground'
      )}
      onChange={onDateChange}
    />
  );
}
const FilterDateInput = genericMemo(FilterDateInputInner, 'FilterDateInput');

function FilterInputInner<TData extends RowData>(
  props: FilterInputProps<TData>
) {
  const { filter, inputId, column, onFilterUpdate } = props;

  if (isValuelessOperator(filter.operator)) {
    return <FilterEmptyState {...props} />;
  }

  switch (filter.variant) {
    case 'text':
    case 'number':
    case 'range': {
      if (
        (filter.variant === 'range' && filter.operator === 'isBetween') ||
        filter.operator === 'isBetween'
      ) {
        return (
          <DataTableRangeFilter
            // Its inputs stay uncontrolled (they reject out-of-range values
            // while typing), so a column switch remounts them, as the date
            // pickers below do.
            key={filter.id}
            filter={filter}
            column={column}
            inputId={inputId}
            onFilterUpdate={onFilterUpdate}
          />
        );
      }
      return <FilterTextInput {...props} />;
    }
    case 'boolean': {
      return <FilterBooleanSelect {...props} />;
    }
    case 'select':
    case 'multiSelect': {
      return <FilterFacetedSelect {...props} />;
    }
    case 'date': {
      return <FilterDateInput {...props} />;
    }
    default: {
      return null;
    }
  }
}
const FilterInput = genericMemo(FilterInputInner, 'FilterInput');

export { FilterInput };
