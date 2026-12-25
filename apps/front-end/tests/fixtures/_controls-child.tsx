import { describe, expect, test } from 'bun:test';
import type { DataTableFeatures } from '@/components/ui/data-table';
import type { ColumnDef } from '@tanstack/react-table';

import { act, useState } from 'react';

import tailwindConfig from '@/tailwind.config';
import postcss from 'postcss';
import tailwind from 'tailwindcss';

import { click, find, focus, hover, mount, press, settle, type } from './_page';

const { DirectionProvider } = await import('@radix-ui/react-direction');
const { ThemeProvider } = await import('next-themes');
const { toast } = await import('sonner');
const { default: Toaster } = await import('@/components/app/toaster');
const { SettingsButton } =
  await import('@/components/dash/layout/header/settings-button');
const { ConfirmPopover } =
  await import('@/components/dash/shared/confirm-popover');
const { ThemeCustomizer } = await import('@/components/theme-customizer');
const { Button } = await import('@/components/ui/button');
const { Calendar } = await import('@/components/ui/calendar');
const { DataTableView, textColumn } =
  await import('@/components/ui/data-table');
const { useDataTableStore } =
  await import('@/components/ui/data-table/store/url-store');
const { Dialog, DialogContent, DialogTitle } =
  await import('@/components/ui/dialog');

const dialog = () => document.querySelector('[role=dialog]');
const focused = () => {
  const { activeElement } = document;
  if (!activeElement) throw new Error('Nothing has the focus');
  return activeElement;
};
const button = (text: string) => {
  const found = [...document.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes(text)
  );
  if (!found) throw new Error(`No button ${text}`);
  return found;
};

test.each(['dark', 'light'] as const)(
  'a toast is %s on that theme',
  async (theme) => {
    await mount(
      <ThemeProvider attribute='class' defaultTheme={theme} storageKey={theme}>
        <Toaster />
      </ThemeProvider>
    );
    await act(async () => {
      toast('تم الحفظ');
    });
    await settle(50);
    expect(find('[data-sonner-toaster]').dataset.sonnerTheme).toBe(theme);
  }
);

test('a dialog that takes the focus itself stays above its overlay', async () => {
  await mount(
    <Dialog open>
      <DialogContent>
        <DialogTitle>جاري التحميل</DialogTitle>
      </DialogContent>
    </Dialog>
  );
  const panel = find('[role=dialog]');
  expect(focused()).toBe(panel);
  const base = new URL('../../styles/base.css', import.meta.url);
  const { css } = await postcss([
    tailwind({ ...tailwindConfig, content: [{ raw: panel.className }] }),
  ]).process(`${await Bun.file(base).text()}\n@tailwind utilities;`, {
    from: undefined,
  });
  const style = document.createElement('style');
  // jsdom never matches `:focus-visible`; the weight is the same.
  style.textContent = css.replaceAll(':focus-visible', ':focus');
  document.body.append(style);
  expect(getComputedStyle(panel).zIndex).toBe('50');
});

/** The pointer comes back to a button whose tooltip has closed since. */
async function returnTo(opener: Element) {
  await settle(400);
  await hover(opener);
  await settle(50);
}

describe('one Escape closes a panel whose button has a tooltip', () => {
  test('the settings panel', async () => {
    await mount(
      <>
        <SettingsButton />
        <ThemeCustomizer />
      </>
    );
    const opener = find('button');
    await focus(opener);
    await click(opener);
    await settle(50);
    expect(focused()).toBe(find('[role=dialog]'));
    await returnTo(opener);
    await press(focused(), 'Escape');
    await settle(50);
    expect(find('button[aria-haspopup=dialog]').ariaExpanded).toBe('false');
  });

  test('a confirmation', async () => {
    function Row() {
      const [open, setOpen] = useState(false);
      return (
        <ConfirmPopover
          open={open}
          onOpenChange={setOpen}
          trigger={<Button>×</Button>}
          triggerLabel='حذف'
          confirmLabel='حذف'
          pendingLabel='...'
          loading={false}
          onConfirm={() => {}}
        >
          سيُحذف نهائياً.
        </ConfirmPopover>
      );
    }
    await mount(<Row />);
    const opener = find('button');
    await focus(opener);
    await click(opener);
    await settle(50);
    expect(dialog()).not.toBeNull();
    await returnTo(opener);
    await press(focused(), 'Escape');
    await settle(50);
    expect(dialog()).toBeNull();
  });
});

test('the calendar’s arrow keys follow the page’s direction', async () => {
  await mount(
    <DirectionProvider dir='rtl'>
      <Calendar mode='single' defaultMonth={new Date(2026, 0, 1)} />
    </DirectionProvider>
  );
  const day = (date: string) => find(`[data-day="${date}"] button`);
  await focus(day('2026-01-14'));
  await press(day('2026-01-14'), 'ArrowLeft');
  expect(focused()).toBe(day('2026-01-15'));
  await press(day('2026-01-15'), 'ArrowRight');
  expect(focused()).toBe(day('2026-01-14'));
});

interface Person {
  id: string;
  fullName: string;
  email: string;
}
const COLUMNS: ColumnDef<DataTableFeatures, Person>[] = [
  textColumn<Person>('fullName', 'الاسم'),
  textColumn<Person>('email', 'البريد'),
];
const table = (
  <DataTableView<Person>
    columns={COLUMNS}
    data={[{ id: 'a', fullName: 'سارة', email: 'sara@example.com' }]}
    pageCount={3}
    isLoading={false}
    error={null}
    refetch={() => {}}
    storageKey='controls-test-table'
    defaultSort={[]}
  />
);

describe('the table’s toolbar and pager', () => {
  test.each([
    ['ترتيب', 'إضافة ترتيب'],
    ['تصفية', 'إضافة تصفية'],
  ])('«%s» finds a field by the name it shows', async (panel, add) => {
    await mount(table);
    await click(button(panel));
    await settle(50);
    await click(button(add));
    await settle(50);
    await click(button('الاسم'));
    await settle(50);
    await type('[cmdk-input]', 'البريد');
    expect(
      [...document.querySelectorAll('[cmdk-item]')].map((i) => i.textContent)
    ).toEqual(['البريد']);
  });

  test('a page size of the URL that is not offered is still shown', async () => {
    const { perPage } = useDataTableStore.getState();
    useDataTableStore.setState({ perPage: 15 });
    try {
      await mount(table);
      expect(find('[data-slot=select-trigger]').textContent).toBe('15 / صفحة');
    } finally {
      await act(async () => useDataTableStore.setState({ perPage }));
    }
  });
});
