import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RowAction } from '@/components/dash/shared/row-action-bar';
import type { RowActionPriority } from '@/components/dash/shared/row-action-split';

import { createElement } from 'react';

import { renderToStaticMarkup } from 'react-dom/server';
import { MSG_ROW_MORE } from '@/constants/messages';

import { buttonVariants } from '@/components/ui/button';
import { ACTIONS_GROUP_CLASS, actionsColumn } from '@/components/ui/data-table';
import { ACTIONS_COLUMN } from '@/components/ui/data-table/column-presets';
import { TableCell } from '@/components/ui/data-table/components/table-elements';
import { actionsColumnWidth } from '@/components/ui/data-table/utils/actions-width';
import { columns as permissionColumns } from '@/components/dash/permissions/columns';
import {
  RowActionBar,
  rowActionBarColumn,
} from '@/components/dash/shared/row-action-bar';
import {
  MAX_ROW_BUTTONS,
  rowActionSlots,
  splitRowActions,
} from '@/components/dash/shared/row-action-split';
import { entityRowActions } from '@/components/dash/shared/row-actions';
import { columns as userColumns } from '@/components/dash/users/columns';

interface Spec {
  id: string;
  priority: RowActionPriority;
}

const spec = (id: string, priority: RowActionPriority): Spec => ({
  id,
  priority,
});
const ids = (actions: readonly Spec[]) => actions.map((action) => action.id);
const split = (actions: readonly Spec[], slots = MAX_ROW_BUTTONS) => {
  const { inline, overflow } = splitRowActions(actions, slots);
  return { inline: ids(inline), overflow: ids(overflow) };
};
/** The buttons a row shows: its inline actions and, with a menu, the trigger. */
const buttons = (actions: readonly Spec[], slots: number) => {
  const { inline, overflow } = splitRowActions(actions, slots);
  return inline.length + (overflow.length > 0 ? 1 : 0);
};

describe('splitRowActions', () => {
  test('everything that fits is a button, and there is no menu', () => {
    expect(split([spec('edit', 'primary'), spec('delete', 'primary')])).toEqual(
      { inline: ['edit', 'delete'], overflow: [] }
    );
    expect(split([spec('edit', 'primary'), spec('copy', 2)])).toEqual({
      inline: ['edit', 'copy'],
      overflow: [],
    });
  });

  test('past the limit, the primary actions stay and the rest go to the menu', () => {
    expect(
      split([
        spec('archive', 2),
        spec('edit', 'primary'),
        spec('export', 1),
        spec('delete', 'primary'),
      ])
    ).toEqual({ inline: ['edit', 'delete'], overflow: ['export', 'archive'] });
  });

  test('primary actions past the room left for the trigger go to the menu first', () => {
    expect(
      split([
        spec('a', 'primary'),
        spec('b', 'primary'),
        spec('c', 'primary'),
        spec('d', 1),
      ])
    ).toEqual({ inline: ['a', 'b'], overflow: ['c', 'd'] });
  });

  test('with no primary action past the limit, every action is in the menu', () => {
    expect(
      split([spec('a', 1), spec('b', 2), spec('c', 3), spec('d', 4)])
    ).toEqual({ inline: [], overflow: ['a', 'b', 'c', 'd'] });
  });

  test('equal priorities keep the order they were declared in', () => {
    expect(
      split([spec('x', 1), spec('y', 1), spec('z', 1), spec('w', 1)], 2)
        .overflow
    ).toEqual(['x', 'y', 'z', 'w']);
  });

  test('nothing offered is nothing shown', () => {
    expect(split([])).toEqual({ inline: [], overflow: [] });
  });
});

describe('rowActionSlots', () => {
  test('is the declared actions when they fit, and never more than the limit', () => {
    expect(rowActionSlots([spec('edit', 'primary')])).toBe(1);
    expect(
      rowActionSlots([spec('edit', 'primary'), spec('delete', 'primary')])
    ).toBe(2);
    expect(rowActionSlots([spec('a', 1), spec('b', 2), spec('c', 3)])).toBe(3);
    expect(
      rowActionSlots([
        spec('a', 'primary'),
        spec('b', 'primary'),
        spec('c', 'primary'),
        spec('d', 'primary'),
        spec('e', 1),
      ])
    ).toBe(MAX_ROW_BUTTONS);
  });

  test('counts the trigger beside the primary actions that stay', () => {
    expect(
      rowActionSlots([
        spec('edit', 'primary'),
        spec('a', 1),
        spec('b', 2),
        spec('c', 3),
      ])
    ).toBe(2);
    expect(
      rowActionSlots([spec('a', 1), spec('b', 2), spec('c', 3), spec('d', 4)])
    ).toBe(1);
  });

  // Every subset of every mix of up to five actions: a row offering only some
  // of the declared actions never needs a button the column has no room for,
  // and a row offering all of them splits as it would at the full limit.
  test('a row offering any part of the declared actions fits its column', () => {
    const priorities: RowActionPriority[] = ['primary', 1, 2];
    for (let size = 1; size <= 5; size++) {
      for (let mix = 0; mix < priorities.length ** size; mix++) {
        const declared = Array.from({ length: size }, (_, i) =>
          spec(
            `a${i}`,
            priorities[Math.floor(mix / priorities.length ** i) % 3] ?? 1
          )
        );
        const slots = rowActionSlots(declared);
        expect(split(declared, slots)).toEqual(split(declared));
        for (let subset = 0; subset < 2 ** size; subset++) {
          const offered = declared.filter((_, i) => subset & (1 << i));
          expect(buttons(offered, slots)).toBeLessThanOrEqual(slots);
        }
      }
    }
  });
});

/** The `N` of the first `<prefix>-N` utility in `classes`. */
const stepOf = (classes: string, prefix: string) => {
  const match = new RegExp(`(?:^|\\s)${prefix}-(\\d+)(?:\\s|$)`).exec(classes);
  if (!match?.[1]) throw new Error(`no ${prefix}-N in "${classes}"`);
  return Number(match[1]);
};

describe('actionsColumnWidth', () => {
  test('is the buttons, the gaps between them and the cell padding', () => {
    expect(actionsColumnWidth(1)).toBe(36 + 16);
    expect(actionsColumnWidth(2)).toBe(2 * 36 + 4 + 16);
    expect(actionsColumnWidth(3)).toBe(3 * 36 + 2 * 4 + 16);
  });

  test('refuses a count that is not a whole number of at least one', () => {
    for (const count of [0, -1, 1.5, Number.NaN])
      expect(() => actionsColumnWidth(count)).toThrow(RangeError);
  });

  test('is read from the classes of the button, the group and the cell', () => {
    const icon = stepOf(buttonVariants({ size: 'icon' }), 'size');
    const gap = stepOf(ACTIONS_GROUP_CLASS, 'gap');
    const cell = renderToStaticMarkup(createElement(TableCell));
    const padding = stepOf(cell.match(/class="([^"]*)"/)?.[1] ?? '', 'px');
    expect(actionsColumnWidth(3)).toBe((3 * icon + 2 * gap + 2 * padding) * 4);
  });

  test('counts in the theme spacing step', () => {
    const tokens = readFileSync(
      join(import.meta.dir, '..', 'styles', 'theme-tokens.css'),
      'utf8'
    );
    expect(tokens).toMatch(/--spacing:\s*0\.25rem;/);
  });
});

describe('the actions column', () => {
  test('is exactly as wide as its buttons, and no narrower', () => {
    for (const count of [1, 2, 3]) {
      const column = actionsColumn(() => null, count);
      expect(column.size).toBe(actionsColumnWidth(count));
      expect(column.minSize).toBe(actionsColumnWidth(count));
    }
  });

  test('is sized from the buttons its declared actions need', () => {
    const column = rowActionBarColumn(
      [spec('edit', 'primary'), spec('a', 1), spec('b', 2), spec('c', 3)],
      () => null
    );
    expect(column.size).toBe(actionsColumnWidth(2));
  });

  test("an entity table's edit and delete fit side by side", () => {
    for (const table of [userColumns, permissionColumns]) {
      const column = table.find((entry) => entry.id === ACTIONS_COLUMN);
      expect(column?.size).toBe(actionsColumnWidth(2));
    }
  });
});

const noWrite = () => Promise.resolve();
const entityActions = (
  grants: { canEdit: boolean; canDelete: boolean },
  readOnly = false
) =>
  entityRowActions({
    noun: 'المستخدم',
    name: 'سارة',
    ...grants,
    readOnly,
    editHref: '/dash/users/1/edit',
    remove: noWrite,
  });

describe('entityRowActions', () => {
  test('edit and delete are both primary, edit first', () => {
    const actions = entityActions({ canEdit: true, canDelete: true });
    expect(ids(actions)).toEqual(['edit', 'delete']);
    expect(actions.every((action) => action.priority === 'primary')).toBe(true);
    expect(actions[0]?.label).toBe('تعديل المستخدم');
  });

  test('a read only record opens as a view', () => {
    const [view] = entityActions({ canEdit: true, canDelete: false }, true);
    expect(view?.label).toBe('عرض المستخدم');
    expect(view?.icon).toBe('solar:eye-linear');
  });

  test('each action needs its grant', () => {
    expect(ids(entityActions({ canEdit: false, canDelete: true }))).toEqual([
      'delete',
    ]);
    expect(entityActions({ canEdit: false, canDelete: false })).toEqual([]);
  });

  test('delete asks in a destructive confirmation, then runs the write', async () => {
    let ran = 0;
    const [remove] = entityRowActions({
      noun: 'المستخدم',
      name: 'سارة',
      canEdit: false,
      canDelete: true,
      readOnly: false,
      editHref: '',
      remove: () => {
        ran += 1;
        return Promise.resolve();
      },
    });
    if (remove?.kind !== 'confirm') throw new Error('delete is confirmed');
    expect(remove.destructive).toBe(true);
    expect(remove.confirm.destructive).toBe(true);
    expect(remove.confirm.description).toContain('سارة');
    expect(ran).toBe(0);
    await remove.confirm.run();
    expect(ran).toBe(1);
  });
});

describe('RowActionBar', () => {
  const render = (actions: readonly RowAction[], slots: number) =>
    renderToStaticMarkup(createElement(RowActionBar, { actions, slots }));
  const buttonCount = (html: string) =>
    (html.match(/<(?:a|button)[\s>]/g) ?? []).length;
  const link = (id: string, priority: RowActionPriority): RowAction => ({
    id,
    priority,
    kind: 'link',
    label: id,
    icon: 'solar:eye-linear',
    href: `/${id}`,
  });

  test('renders nothing when the row offers nothing', () => {
    expect(render([], 2)).toBe('');
  });

  test('an entity row shows edit and delete as buttons, with no menu', () => {
    const html = render(entityActions({ canEdit: true, canDelete: true }), 2);
    expect(buttonCount(html)).toBe(2);
    expect(html).not.toContain(MSG_ROW_MORE);
    expect(html).toContain('aria-label="تعديل المستخدم"');
    expect(html).toContain('aria-label="حذف المستخدم"');
  });

  test('what does not fit goes under a labelled «المزيد» trigger', () => {
    const actions = [
      link('edit', 'primary'),
      link('a', 1),
      link('b', 2),
      link('c', 3),
    ];
    const html = render(actions, rowActionSlots(actions));
    expect(buttonCount(html)).toBe(2);
    expect(html).toContain(`aria-label="${MSG_ROW_MORE}"`);
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('href="/edit"');
    expect(html).not.toContain('href="/a"');
  });
});
