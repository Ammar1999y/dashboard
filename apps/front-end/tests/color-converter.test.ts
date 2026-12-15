import { describe, expect, test } from 'bun:test';

import { colorFormatter, hexToRgb } from '@/utils/color-converter';

import {
  COMMON_STYLES,
  DEFAULT_THEME_STYLES,
} from '@/components/theme-customizer/config';
import { themePresets } from '@/components/theme-customizer/presets';
import { computeThemeVars } from '@/components/theme-customizer/theme-vars';

describe('colorFormatter', () => {
  test('a CSS color name is parsed, not wrapped in hsl()', () => {
    expect(colorFormatter('red', 'hsl', '4')).toBe('hsl(0 100% 50%)');
  });

  test('bare theme channels are read as hsl', () => {
    expect(colorFormatter('172 98% 40%', 'hex')).toBe('#02CAAF');
  });

  test('hex keeps the alpha channel', () => {
    expect(colorFormatter('hsl(172 98% 40% / 0.5)', 'hex')).toBe('#02CAAF80');
    expect(colorFormatter('#ff000080', 'hex')).toBe('#FF000080');
  });

  test('a value that is not a color is null, not echoed back', () => {
    for (const value of ['', 'currentcolor', 'nope', 'hsl(red)']) {
      expect(colorFormatter(value)).toBeNull();
    }
  });
});

test('hexToRgb fails on a value that is not a color', () => {
  expect(() => hexToRgb('#zzz')).toThrow();
});

describe('theme colors', () => {
  test('every default and preset color parses', () => {
    const common: ReadonlySet<string> = new Set(COMMON_STYLES);
    const unreadable = [
      DEFAULT_THEME_STYLES,
      ...Object.values(themePresets).map((preset) => preset.styles),
    ].flatMap((styles) =>
      (['light', 'dark'] as const).flatMap((mode) =>
        Object.entries(styles[mode]).filter(
          ([key, value]) => !common.has(key) && colorFormatter(value) === null
        )
      )
    );
    expect(unreadable).toEqual([]);
  });

  test('a stored value that is not a color leaves the stylesheet value in place', () => {
    const styles = {
      light: { ...DEFAULT_THEME_STYLES.light, primary: 'nope' },
      dark: DEFAULT_THEME_STYLES.dark,
    };
    const vars = computeThemeVars(styles, 'light');
    expect(vars).not.toHaveProperty('--primary');
    expect(vars['--background']).toBe('0 0% 100%');
  });
});
