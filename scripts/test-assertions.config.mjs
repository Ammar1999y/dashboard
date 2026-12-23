// ESLint checks the workspace rules separately. This pass only checks the
// bun:test assertion contract across both apps.
const config = [
  {
    files: ['**/*.test.{ts,tsx,mjs}'],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: { 'bun:test/valid-expect': 'error' },
  },
];

export default config;
