import { describe, expect, test } from 'bun:test';

import {
  NEXT_THEME_STORAGE_KEY,
  SNAPSHOT_STORAGE_KEY,
  THEME_SCRIPT,
} from '@/components/theme-customizer/theme-script';

function run(stored: Record<string, string>, prefersDark = false) {
  const classes: string[] = [];
  const attributes: Record<string, string> = {};
  const vars: Record<string, string> = {};
  const style = {
    colorScheme: '',
    setProperty: (key: string, value: string) => (vars[key] = value),
  };
  const document = {
    documentElement: {
      classList: { add: (name: string) => classes.push(name) },
      setAttribute: (name: string, value: string) => (attributes[name] = value),
      style,
    },
  };
  const localStorage = { getItem: (key: string) => stored[key] ?? null };
  const matchMedia = () => ({ matches: prefersDark });

  new Function('document', 'localStorage', 'matchMedia', THEME_SCRIPT)(
    document,
    localStorage,
    matchMedia
  );
  return { classes, attributes, vars, colorScheme: style.colorScheme };
}

const SNAPSHOT = JSON.stringify({
  root: { '--radius': '8px' },
  light: { '--background': 'white' },
  dark: { '--background': 'black' },
});

describe('THEME_SCRIPT', () => {
  test('applies a stored mode and its saved variables', () => {
    expect(
      run({
        [NEXT_THEME_STORAGE_KEY]: 'dark',
        [SNAPSHOT_STORAGE_KEY]: SNAPSHOT,
      })
    ).toEqual({
      classes: ['dark'],
      attributes: { 'data-theme': 'dark' },
      vars: { '--radius': '8px', '--background': 'black' },
      colorScheme: 'dark',
    });
  });

  test('resolves `system` and an absent mode from the media query', () => {
    expect(run({ [NEXT_THEME_STORAGE_KEY]: 'system' }, true).classes).toEqual([
      'dark',
    ]);
    expect(run({}, false)).toEqual({
      classes: ['light'],
      attributes: { 'data-theme': 'light' },
      vars: {},
      colorScheme: 'light',
    });
  });

  test('keeps the mode when the saved variables are corrupt', () => {
    const result = run({
      [NEXT_THEME_STORAGE_KEY]: 'light',
      [SNAPSHOT_STORAGE_KEY]: '{',
    });
    expect(result.classes).toEqual(['light']);
    expect(result.vars).toEqual({});
  });
});
