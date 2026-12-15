import { expect, test } from 'bun:test';

import {
  getPresetThemeStyles,
  refreshPresetStyles,
} from '@/components/theme-customizer/apply-preset';
import { themePresets } from '@/components/theme-customizer/presets';
import { useEditorStore } from '@/components/theme-customizer/store';

test('a stored theme takes the registry fixes and keeps its own common styles', () => {
  const [preset = ''] = Object.keys(themePresets);
  const registry = getPresetThemeStyles(preset);
  const stale = {
    light: { ...registry.light, primary: '#ffcc00', radius: '1.5rem' },
    dark: { ...registry.dark, primary: '#ffcc00', radius: '1.5rem' },
  };
  useEditorStore.getState().setThemeState({ preset, styles: stale });
  refreshPresetStyles();
  const { styles } = useEditorStore.getState().themeState;
  expect(styles.light).toEqual({ ...registry.light, radius: '1.5rem' });
  expect(styles.dark).toEqual({ ...registry.dark, radius: '1.5rem' });

  const unchanged = useEditorStore.getState().themeState;
  refreshPresetStyles();
  expect(useEditorStore.getState().themeState).toBe(unchanged);
  useEditorStore.getState().reset();
});
