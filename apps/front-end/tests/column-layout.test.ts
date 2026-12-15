import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { createColumnStore } from '@/components/ui/data-table/store/column-store';
import {
  loadLayout,
  saveLayout,
} from '@/components/ui/data-table/store/layout-storage';
import { growShare, resizedWidth } from '@/components/ui/data-table/utils/fill';

const KEY = 'test-table';
const IDS = ['name', 'email', 'role', 'actions'];
const DEFAULTS = {
  columnOrder: IDS,
  columnVisibility: {},
  columnPinning: { start: [], end: ['actions'] },
  columnSizing: {},
};

let stored: Record<string, string> = {};

beforeEach(() => {
  stored = {};
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => stored[key] ?? null,
      setItem: (key: string, value: string) => {
        stored[key] = value;
      },
      removeItem: (key: string) => {
        delete stored[key];
      },
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('a saved layout', () => {
  test('saved before TanStack Table 9 keeps its pins: left is start, right is end', () => {
    stored[KEY] = JSON.stringify({
      columnOrder: ['email', 'name', 'role', 'actions'],
      columnPinning: { left: ['email'], right: ['actions'] },
    });
    expect(loadLayout(KEY, IDS)?.columnPinning).toEqual({
      start: ['email'],
      end: ['actions'],
    });
  });

  test('saved with start and end loads as saved', () => {
    stored[KEY] = JSON.stringify({
      columnPinning: { start: ['name'], end: ['role', 'actions'] },
    });
    expect(loadLayout(KEY, IDS)?.columnPinning).toEqual({
      start: ['name'],
      end: ['role', 'actions'],
    });
  });

  test('drops columns the table no longer has', () => {
    stored[KEY] = JSON.stringify({
      columnPinning: { start: ['gone', 'name'], end: ['actions'] },
    });
    expect(loadLayout(KEY, IDS)?.columnPinning.start).toEqual(['name']);
  });
});

describe('the column store', () => {
  const store = () => createColumnStore(KEY, IDS, DEFAULTS);

  test('pinning to the start moves the column ahead of the unpinned ones', () => {
    const s = store();
    s.getState().actions.pin('role', 'start');
    expect(s.getState().columnPinning).toEqual({
      start: ['role'],
      end: ['actions'],
    });
    expect(s.getState().columnOrder).toEqual([
      'role',
      'name',
      'email',
      'actions',
    ]);
  });

  test('pinning to the end places the column before the existing end pins', () => {
    const s = store();
    s.getState().actions.pin('name', 'end');
    expect(s.getState().columnPinning.end).toEqual(['actions', 'name']);
    expect(s.getState().columnOrder.at(-1)).toBe('name');
  });

  test('unpinning returns the column to the centre', () => {
    const s = store();
    s.getState().actions.pin('actions', false);
    expect(s.getState().columnPinning).toEqual({ start: [], end: [] });
  });

  test('a move stays inside its pin zone', () => {
    const s = store();
    s.getState().actions.pin('name', 'end');
    s.getState().actions.move('name', 'first');
    expect(s.getState().columnPinning.end).toEqual(['name', 'actions']);
  });

  test('dropping on a pinned column joins its zone', () => {
    const s = store();
    s.getState().actions.drop('email', 'actions');
    expect(s.getState().columnPinning.end).toContain('email');
  });
});

describe('saved widths', () => {
  test('a layout saved without a version loads clamped to the 800px it showed', () => {
    stored[KEY] = JSON.stringify({ columnSizing: { name: 1200, email: 300 } });
    expect(loadLayout(KEY, IDS)?.columnSizing).toEqual({
      name: 800,
      email: 300,
    });
  });

  test('a versioned layout loads as saved, and every save is versioned', () => {
    saveLayout(KEY, { ...DEFAULTS, columnSizing: { name: 1200 } });
    expect(JSON.parse(stored[KEY] ?? '{}')).toHaveProperty('version');
    expect(loadLayout(KEY, IDS)?.columnSizing).toEqual({ name: 1200 });
  });
});

describe('filling the container', () => {
  test('the spare room is split equally, and nothing below zero', () => {
    expect(growShare(300, 3)).toBe(100);
    expect(growShare(300, 0)).toBe(0);
    expect(growShare(-50, 2)).toBe(0);
  });

  test('with no growing column after it, the width follows the pointer', () => {
    const start = { width: 200, before: 2, after: 0, slack: 100 };
    expect(resizedWidth(start, 40)).toBe(240);
    expect(resizedWidth(start, -40)).toBe(160);
  });

  test('growing columns on both sides keep the handle under the pointer', () => {
    // One grower each side, 200px to spare: the edge reaches the table's
    // overflow after 100px, and moves one to one past it.
    const start = { width: 200, before: 1, after: 1, slack: 200 };
    expect(resizedWidth(start, 0)).toBe(200);
    expect(resizedWidth(start, 50)).toBe(300);
    expect(resizedWidth(start, 100)).toBe(400);
    expect(resizedWidth(start, 150)).toBe(450);
  });
});
