import type { IconName } from '@/components/ui/icon';
import type {
  ChevronProps,
  DayButton,
  RootProps,
  WeekNumberProps,
} from '@daypicker/react';

import * as React from 'react';

import { DayPicker, getDefaultClassNames } from '@daypicker/react';
import { arSA as ar } from '@daypicker/react/locale';
import { useDirection } from '@radix-ui/react-direction';
import { cn } from '@/lib/utils';

import { formatMonth, formatMonthYear } from '@/utils/format';

import { Button, buttonVariants } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';

const defaultClassNames = getDefaultClassNames();

const WEEKDAY_ABBREVIATIONS = ['ح', 'ن', 'ث', 'ر', 'خ', 'ج', 'س'];

const DEFAULT_FORMATTERS: React.ComponentProps<typeof DayPicker>['formatters'] =
  {
    formatMonthDropdown: formatMonth,
    formatCaption: formatMonthYear,
    formatWeekdayName: (date) => WEEKDAY_ABBREVIATIONS[date.getDay()] ?? '',
  };

function CalendarRoot({ className, rootRef, ...props }: RootProps) {
  return (
    <div data-slot='calendar' ref={rootRef} className={className} {...props} />
  );
}

const CHEVRONS = {
  left: 'solar:alt-arrow-left-linear',
  right: 'solar:alt-arrow-right-linear',
  up: 'solar:alt-arrow-up-linear',
  down: 'solar:alt-arrow-down-linear',
} as const satisfies Record<NonNullable<ChevronProps['orientation']>, IconName>;

function CalendarChevron({
  className,
  orientation = 'down',
  ...props
}: ChevronProps) {
  const isHorizontal = orientation === 'left' || orientation === 'right';
  return (
    <Icon
      icon={CHEVRONS[orientation]}
      className={cn('size-4', isHorizontal && 'rtl:rotate-180', className)}
      {...props}
    />
  );
}

function CalendarWeekNumber({
  children,
  week: _week,
  ...props
}: WeekNumberProps) {
  return (
    <td {...props}>
      <div className='flex size-[--cell-size] items-center justify-center text-center'>
        {children}
      </div>
    </td>
  );
}

function Calendar({
  className,
  classNames,
  showOutsideDays = false,
  captionLayout = 'label',
  buttonVariant = 'ghost',
  formatters,
  components,
  ...props
}: React.ComponentProps<typeof DayPicker> & {
  buttonVariant?: React.ComponentProps<typeof Button>['variant'];
}) {
  const mergedFormatters = React.useMemo(
    () => ({ ...DEFAULT_FORMATTERS, ...formatters }),
    [formatters]
  );
  const direction = useDirection();
  const mergedComponents = React.useMemo(
    () => ({
      Root: CalendarRoot,
      Chevron: CalendarChevron,
      DayButton: CalendarDayButton,
      WeekNumber: CalendarWeekNumber,
      ...components,
    }),
    [components]
  );

  const mergedClassNames = React.useMemo(
    () => ({
      root: cn('w-fit', defaultClassNames.root),
      months: cn(
        'relative flex flex-col gap-4 md:flex-row',
        defaultClassNames.months
      ),
      month: cn('flex w-full flex-col gap-4', defaultClassNames.month),
      nav: cn(
        'absolute inset-x-0 top-0 flex w-full items-center justify-between gap-1',
        defaultClassNames.nav
      ),
      button_previous: cn(
        buttonVariants({ variant: buttonVariant }),
        'h-[--cell-size] w-[--cell-size] select-none p-0 aria-disabled:opacity-50',
        defaultClassNames.button_previous
      ),
      button_next: cn(
        buttonVariants({ variant: buttonVariant }),
        'h-[--cell-size] w-[--cell-size] select-none p-0 aria-disabled:opacity-50',
        defaultClassNames.button_next
      ),
      month_caption: cn(
        'flex h-[--cell-size] w-full items-center justify-center px-[--cell-size]',
        defaultClassNames.month_caption
      ),
      dropdowns: cn(
        'flex h-[--cell-size] w-full items-center justify-center gap-1.5 text-sm font-medium',
        defaultClassNames.dropdowns
      ),
      dropdown_root: cn(
        'relative rounded-md border border-input shadow-xs has-[:focus]:border-ring has-[:focus]:ring-[3px] has-[:focus]:ring-ring/50',
        defaultClassNames.dropdown_root
      ),
      dropdown: cn('absolute inset-0 opacity-0', defaultClassNames.dropdown),
      caption_label: cn(
        'select-none',
        captionLayout === 'label'
          ? 'text-sm'
          : '[&>svg]:text-muted-foreground flex h-8 items-center gap-1 rounded-md pe-2 ps-1 text-sm [&>svg]:size-3.5',
        defaultClassNames.caption_label
      ),
      month_grid: 'w-full border-collapse',
      weekdays: cn('flex', defaultClassNames.weekdays),
      weekday: cn(
        'text-muted-foreground flex-1 select-none rounded-md text-xs font-normal',
        defaultClassNames.weekday
      ),
      week: cn('mt-2 flex w-full num', defaultClassNames.week),
      week_number_header: cn(
        'w-[--cell-size] select-none',
        defaultClassNames.week_number_header
      ),
      week_number: cn(
        'text-muted-foreground select-none text-xs',
        defaultClassNames.week_number
      ),
      day: cn(
        'group/day relative aspect-square h-full w-full select-none p-0 text-center ltr:[&:first-child[data-selected=true]_button]:rounded-l-md rtl:[&:first-child[data-selected=true]_button]:rounded-r-md ltr:[&:last-child[data-selected=true]_button]:rounded-r-md rtl:[&:last-child[data-selected=true]_button]:rounded-l-md',
        defaultClassNames.day
      ),
      range_start: cn(
        'bg-accent text-accent-foreground ltr:rounded-l-md rtl:rounded-r-md',
        defaultClassNames.range_start
      ),
      range_middle: cn('rounded-none', defaultClassNames.range_middle),
      range_end: cn(
        'bg-accent text-accent-foreground ltr:rounded-r-md rtl:rounded-l-md',
        defaultClassNames.range_end
      ),
      today: cn(
        'bg-accent text-accent-foreground rounded-md data-[selected=true]:rounded-none',
        defaultClassNames.today
      ),
      outside: cn(
        'text-muted-foreground aria-selected:text-muted-foreground',
        defaultClassNames.outside
      ),
      disabled: cn(
        'text-muted-foreground opacity-50',
        defaultClassNames.disabled
      ),
      hidden: cn('invisible', defaultClassNames.hidden),
      ...classNames,
    }),
    [buttonVariant, captionLayout, classNames]
  );

  return (
    <DayPicker
      weekStartsOn={6}
      locale={ar}
      // DayPicker's arrow keys go left to right unless told.
      dir={direction}
      showOutsideDays={showOutsideDays}
      className={cn(
        'group/calendar bidi-isolate bg-background p-3 [--cell-size:2rem] [[data-slot=card-content]_&]:bg-transparent [[data-slot=popover-content]_&]:bg-transparent',
        className
      )}
      captionLayout={captionLayout}
      formatters={mergedFormatters}
      classNames={mergedClassNames}
      components={mergedComponents}
      {...props}
    />
  );
}

function CalendarDayButton({
  className,
  day,
  modifiers,
  ...props
}: React.ComponentProps<typeof DayButton>) {
  const ref = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (modifiers.focused) ref.current?.focus();
  }, [modifiers.focused]);

  return (
    <Button
      ref={ref}
      variant='ghost'
      size='icon'
      data-day={day.isoDate}
      data-selected-single={
        modifiers.selected &&
        !modifiers.range_start &&
        !modifiers.range_end &&
        !modifiers.range_middle
      }
      data-range-start={modifiers.range_start}
      data-range-end={modifiers.range_end}
      data-range-middle={modifiers.range_middle}
      className={cn(
        'flex aspect-square h-auto w-full min-w-[--cell-size] flex-col gap-1 font-normal leading-none data-[range-end=true]:rounded-md data-[range-middle=true]:rounded-none data-[range-start=true]:rounded-md data-[range-end=true]:bg-primary data-[range-middle=true]:bg-accent data-[range-start=true]:bg-primary data-[selected-single=true]:bg-primary data-[range-end=true]:text-primary-foreground data-[range-middle=true]:text-accent-foreground data-[range-start=true]:text-primary-foreground data-[selected-single=true]:text-primary-foreground group-data-[focused=true]/day:relative group-data-[focused=true]/day:z-10 group-data-[focused=true]/day:border-ring group-data-[focused=true]/day:ring-[3px] group-data-[focused=true]/day:ring-ring/50 [&>span]:text-xs [&>span]:opacity-70',
        defaultClassNames.day,
        className
      )}
      {...props}
    />
  );
}

export { Calendar };
