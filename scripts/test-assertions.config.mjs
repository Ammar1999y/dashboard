// ESLint checks the workspace rules separately. This pass only checks the
// bun:test assertion contract across both apps, and in the back-end helpers,
// some of which define cases.
const config = [
  {
    files: ['**/*.test.{ts,tsx,mjs}', 'apps/back-end/tests/helpers/**/*.ts'],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: { 'bun:test/valid-expect': 'error' },
  },
];

export default config;
