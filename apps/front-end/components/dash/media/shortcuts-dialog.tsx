import type { CommandState } from './commands';

import { memo, useMemo } from 'react';

import { MSG_RTL_ARROWS } from '@/constants/messages';

import { Button } from '@/components/ui/button';
import {
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Kbd } from '@/components/ui/kbd';
import { StoreDialog } from '@/components/dialogs/store-dialog';

import { command, isGranted } from './commands';
import { useMedia } from './context';
import { shortcutsDialog } from './dialogs';

type Access = CommandState['access'];

/**
 * Each row: what it does, its keys (several chords are alternatives), and
 * whom it is listed for when not everyone.
 */
type Row = readonly [string, readonly string[], ((access: Access) => boolean)?];

const granted = (id: string) => (access: Access) =>
  isGranted(command(id), access);

const GROUPS: readonly (readonly [string, readonly Row[]])[] = [
  [
    'التنقل',
    [
      ['التنقّل بين عناصر العمود', ['↑ ↓']],
      ['دخول المجلد أو الانتقال للعمود التالي', ['←']],
      ['الرجوع إلى العمود السابق', ['→']],
      ['فتح المجلد أو معاينة الملف', ['Enter']],
      ['معاينة سريعة', ['Space']],
      ['المجلد الأب', ['Mod+↑', 'Backspace']],
      ['السابق والتالي في السجل', ['Mod+[', 'Mod+]']],
      ['القفز إلى أول عنصر يبدأ بالحرف', ['حرف']],
    ],
  ],
  [
    'التحديد',
    [
      ['تحديد عنصر', ['نقر']],
      ['إضافة عنصر إلى التحديد أو إزالته', ['Mod+نقر']],
      ['تحديد نطاق', ['Shift+نقر', 'Shift+↑↓']],
      ['تحديد بالمربع', ['سحب على فراغ']],
      ['تحديد الكل', ['Mod+A']],
      [
        'إلغاء التحديد، ثم النقل المعلّق، ثم الخروج من النتائج',
        ['Esc'],
        granted('cut'),
      ],
      [
        'إلغاء التحديد، ثم الخروج من النتائج',
        ['Esc'],
        (access) => !granted('cut')(access),
      ],
    ],
  ],
  [
    'الإجراءات',
    [
      ['إعادة تسمية', ['F2'], granted('rename')],
      ['حذف نهائي (مع تأكيد)', ['Delete'], granted('delete')],
      ['مجلد جديد', ['Alt+N'], granted('newfolder')],
      ['رفع ملفات', ['Alt+U'], granted('upload')],
      ['قص للنقل، ويبقى معلّقاً أثناء التنقل', ['Mod+X'], granted('cut')],
      ['لصق في المجلد الحالي', ['Mod+V'], granted('paste')],
      ['نقل إلى مجلد، والإبقاء فوقه يفتحه', ['سحب وإفلات'], granted('cut')],
      ['قائمة السياق', ['نقر يمين']],
    ],
  ],
  [
    'العرض والبحث',
    [
      ['التركيز على البحث بالاسم', ['/']],
      ['أعمدة، شبكة، قائمة', ['Alt+1', 'Alt+2', 'Alt+3']],
      ['لوحة التفاصيل', ['Alt+I']],
      ['هذه القائمة', ['?']],
    ],
  ],
];

/** The rows `access` may use, and the groups that keep any. */
export const shortcutGroups = (access: Access) =>
  GROUPS.map(
    ([title, rows]) =>
      [title, rows.filter((row) => row[2]?.(access) ?? true)] as const
  ).filter(([, rows]) => rows.length > 0);

const Sheet = memo(() => {
  const { access } = useMedia();
  const groups = useMemo(() => shortcutGroups(access), [access]);
  return (
    <>
      <DialogHeader>
        <DialogTitle className='flex items-center gap-2'>
          <Icon icon='lucide:keyboard' className='size-4' />
          اختصارات لوحة المفاتيح
        </DialogTitle>
      </DialogHeader>
      <div className='min-h-0 overflow-y-auto px-4 space-y-4'>
        <div className='grid grid-cols-2 gap-x-5 gap-y-4 max-md2:grid-cols-1'>
          {groups.map(([title, rows]) => (
            <section key={title}>
              <h5 className='mb-1.5 text-xs font-medium text-primary'>
                {title}
              </h5>
              {rows.map(([description, chords]) => (
                <div
                  key={description}
                  className='flex items-center justify-between gap-2.5 border-b py-1 text-xs'
                >
                  <span>{description}</span>
                  <span className='inline-flex shrink-0 gap-1'>
                    {chords.map((chord) => (
                      <Kbd key={chord} keys={chord} />
                    ))}
                  </span>
                </div>
              ))}
            </section>
          ))}
        </div>
        <p className='flex items-start gap-2 rounded-md border bg-muted px-2.5 py-2 text-xs text-muted-foreground'>
          <Icon icon='lucide:info' className='mt-0.5 size-4 shrink-0' />
          {MSG_RTL_ARROWS}
        </p>
      </div>
      <DialogFooter className='flex-row justify-end'>
        <Button onClick={shortcutsDialog.close}>تم</Button>
      </DialogFooter>
    </>
  );
});

Sheet.displayName = 'Sheet';

export const ShortcutsDialog = memo(() => (
  <StoreDialog dialog={shortcutsDialog} className='sm:max-w-[580px]'>
    <Sheet />
  </StoreDialog>
));

ShortcutsDialog.displayName = 'ShortcutsDialog';
