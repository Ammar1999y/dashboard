import { FlatCompat } from '@eslint/eslintrc';
import pluginQuery from '@tanstack/eslint-plugin-query';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import eslintPluginUnicorn from 'eslint-plugin-unicorn';

import tailwindConventions from './eslint-rules/tailwind-conventions.mjs';

const compat = new FlatCompat({
  baseDirectory: import.meta.dirname,
});

const FIELD_DOCS_IMPORTS = {
  group: ['**/*.docs', '**/*.docs.ts'],
  message:
    'Field docs are the OpenAPI prose the back end loads; they never reach the browser.',
};
const TESTS_IMPORTS = {
  group: ['@/tests', '@/tests/**', '**/tests/**'],
  message:
    'Test doubles and fixtures never ship: the production image is built without `tests/`.',
};

const eslintConfig = [
  {
    ignores: [
      '.next/**',
      'out/**',
      'build/**',
      'next-env.d.ts',
      'android/**',
      'tests/**',
      'scripts/**',
      'read.tsx',
      'public/mockServiceWorker.js',
      'public/js/browser-image-compression.js',
      // Session worktrees are full checkouts of this repository.
      '.claude/**',
    ],
  },
  ...nextVitals,
  ...nextTs,
  eslintPluginUnicorn.configs.recommended,
  ...compat.extends(
    'plugin:import/recommended',
    'plugin:import/typescript',
    'plugin:security/recommended-legacy',
    'plugin:no-unsanitized/recommended-legacy',
    'prettier'
  ),
  {
    settings: {
      react: { version: '19' },
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
          project: './tsconfig.json',
        },
        node: true,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      'unicorn/filename-case': [
        'warn',
        {
          case: 'kebabCase',
        },
      ],

      'security/detect-object-injection': 'off',

      'unicorn/max-nested-calls': 'off',

      '@typescript-eslint/no-require-imports': 'off',
      'unicorn/no-null': 'off',
      'unicorn/no-array-callback-reference': 'off',
      'unicorn/prefer-module': 'off',
      'unicorn/consistent-function-scoping': 'off',
      'unicorn/name-replacements': 'off',
      'unicorn/single-line-block-comment-style': 'off',
      // JSDoc keeps its `*` gutter, the form editors continue and TypeScript
      // strips for hovers; the rule would rewrite every doc comment here.
      'unicorn/no-asterisk-prefix-in-documentation-comments': 'off',
      'unicorn/catch-error-name': 'off',
      'unicorn/consistent-boolean-name': 'off',
      'unicorn/no-array-reduce': 'off',
      'unicorn/prefer-await': 'off',
      'unicorn/no-for-each': 'off',
      'unicorn/no-negated-array-predicate': 'off',
      'unicorn/no-computed-property-existence-check': 'off',
      'unicorn/prefer-ternary': 'off',
      'unicorn/prefer-early-return': 'off',
      // A parameter names what the call site supplies, even when every caller
      // supplies the same value today; the fix moves that value into the
      // helper and edits every call.
      'unicorn/no-unnecessary-parameters': 'off',

      // Schema and action values follow the same verb-based naming as handlers.
      'unicorn/no-non-function-verb-prefix': 'off',
      // Explicit comparisons preserve narrowing for optional permission flags.
      'unicorn/no-unnecessary-boolean-comparison': 'off',
      // Conditional accumulation — an empty literal plus guarded `push` — is how
      // a list gets built here, and the rule offers no fix for that shape. It
      // also reports only the mutation directly after the declaration, so the
      // same shape behind a loop or a callback goes unflagged either way.
      'unicorn/no-immediate-mutation': 'off',

      // for the front end
      'unicorn/prefer-string-replace-all': 'off',
      'unicorn/prefer-at': 'off',
      'unicorn/no-array-sort': 'off',
      'unicorn/prefer-array-last-methods': 'off',
      '@next/next/no-img-element': 'off',
      'unicorn/prefer-switch': 'off',
      'unicorn/no-top-level-assignment-in-function': 'off',
      'react-hooks/set-state-in-effect': 'off',
      // `Array#toReversed`, `Iterator#toArray`, `Response.json` and the `Set`
      // methods shipped in Chrome 105–122. The Chrome floor in `browserslist`
      // is 88, and SWC does not polyfill them, so each is a crash there.
      'unicorn/no-array-reverse': 'off',
      'unicorn/prefer-iterator-to-array': 'off',
      'unicorn/prefer-response-static-json': 'off',
      'unicorn/prefer-set-methods': 'off',

      // `ignoreExternal` skips cycles routed through node_modules, which this
      // repo cannot fix anyway, and keeps the traversal to app code.
      // TODO: fix it later and then uncomment it
      // 'import/no-cycle': [
      //   'error',
      //   {
      //     maxDepth: Infinity,
      //     ignoreExternal: true,
      //     allowUnsafeDynamicCyclicDependency: false,
      //   },
      // ],
      'import/no-self-import': 'error',

      // Silencing the type checker, in every form it takes. `!` asserts a
      // shape the compiler could not prove, which is the same bet as `any`
      // and fails silently when the source changes. `ban-ts-comment` (already
      // on via next/typescript) covers the `@ts-` directives.
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-extra-non-null-assertion': 'error',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'error',
      '@typescript-eslint/no-non-null-asserted-nullish-coalescing': 'error',
      '@typescript-eslint/no-confusing-non-null-assertion': 'error',
      // The definite-assignment form of the same assertion, which
      // `no-non-null-assertion` does not see: it is a flag on the declarator,
      // not a `TSNonNullExpression`.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'VariableDeclarator[definite=true]',
          message:
            'Definite assignment assertion (`let x!: T`) silences the checker. Initialize the variable, or type it as possibly undefined.',
        },
        {
          selector: 'PropertyDefinition[definite=true]',
          message:
            'Definite assignment assertion (`prop!: T`) silences the checker. Assign it in the constructor, or type it as possibly undefined.',
        },
        {
          // A form's `reset` drops its fields' refs, and the compiled inputs
          // never render again to give them back: they keep their old text, and
          // what is typed next is not submitted.
          selector:
            "Program:has(ImportSpecifier[imported.name=/^useForm(Context)?$/]) CallExpression:matches([callee.name='reset'], [callee.object.name='methods'][callee.property.name='reset'])[arguments.length<2]",
          message:
            'A form that stays mounted needs `reset(values, { keepFieldsRef: true })`.',
        },
      ],
    },
  },
  {
    // Dependency direction: infrastructure sits below the UI. A component that
    // needs `lib/` logic imports it, not the reverse.
    files: ['lib/**/*.{ts,tsx}', 'hooks/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/components', '@/components/**', '**/components/**'],
              message:
                'lib/ and hooks/ are below the UI and must not import components/. Move the component into components/ and let it import this module instead.',
            },
            {
              group: ['@/mocks', '@/mocks/**', '**/mocks/**'],
              message:
                'mocks/ is a dev-only stand-in for the API that only pages/_app.tsx loads. Import the contract it serves instead.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['types/**/*.{ts,tsx,js}', 'constants/**/*.{ts,tsx,js}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@/components',
                '@/components/**',
                '**/components/**',
                '@/lib',
                '@/lib/**',
                '**/lib/**',
                '@/mocks',
                '@/mocks/**',
                '**/mocks/**',
              ],
              message:
                'types/ and constants/ hold shapes and data: they may not import UI from components/, app services from lib/ or the dev mocks.',
            },
          ],
        },
      ],
    },
  },
  {
    // Stricter still: `utils/` is pure functions, so it may not reach app
    // services either. Anything that logs, caches module state or touches the
    // DOM belongs in `lib/`.
    files: ['utils/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@/components',
                '@/components/**',
                '**/components/**',
                '@/lib',
                '@/lib/**',
                '**/lib/**',
                '@/mocks',
                '@/mocks/**',
                '**/mocks/**',
              ],
              message:
                'utils/ holds pure functions: it may not import app services from lib/, UI from components/ or the dev mocks.',
            },
          ],
        },
      ],
    },
  },
  {
    // Its own rule name, so the per-folder `no-restricted-imports` above stay
    // in force. `tests/**` is ignored by this config already.
    files: ['**/*.{ts,tsx}'],
    ignores: ['mocks/**'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@app/shared/api/issues',
              allowTypeImports: true,
              message:
                'A contract check for the mocks and tests: it builds JSON Schema at runtime. `api()` parses answers with the entry itself.',
            },
            {
              name: '@app/shared/api/all',
              allowTypeImports: true,
              message:
                'It pulls every endpoint and schema into the bundle. Import the entry from `@app/shared/api/<domain>`.',
            },
          ],
          patterns: [FIELD_DOCS_IMPORTS, TESTS_IMPORTS],
        },
      ],
    },
  },
  {
    // The mocks may read the registries, but ship to the browser like the app.
    files: ['mocks/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        { patterns: [FIELD_DOCS_IMPORTS, TESTS_IMPORTS] },
      ],
    },
  },
  {
    // Display formatting has one owner, which pins the locale, the calendar
    // and Latin digits; and no method newer than the supported browsers
    // (browserslist: Chrome 88, Safari 15) that Next does not polyfill.
    // `no-restricted-properties`, not `no-restricted-syntax`: a second block
    // setting that rule would replace the selectors above.
    files: ['**/*.{ts,tsx}'],
    ignores: ['utils/format.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        ...[
          { property: 'toLocaleString' },
          { property: 'toLocaleDateString' },
          { property: 'toLocaleTimeString' },
          { object: 'Intl' },
        ].map((restriction) => ({
          ...restriction,
          message:
            'Format through `@/utils/format` (formatInteger, formatDate, formatDateTime, formatLongDate, formatMonthYear, formatRelativeTime): it pins Arabic, the Gregorian calendar and Latin digits. Add a helper there when none fits.',
        })),
        ...[
          { property: 'toSorted', instead: '`[...items].sort(…)`' },
          { property: 'toReversed', instead: '`[...items].reverse()`' },
          { property: 'toSpliced', instead: 'a copy and `splice`' },
          {
            object: 'Map',
            property: 'groupBy',
            instead: 'a loop that fills a `Map`',
          },
          {
            object: 'Object',
            property: 'groupBy',
            instead: 'a loop that fills a `Map`',
          },
        ].map(({ instead, ...restriction }) => ({
          ...restriction,
          message: `Chrome 88 and Safari 15, which the app supports, lack it and Next does not polyfill it: use ${instead}.`,
        })),
      ],
    },
  },
  {
    files: ['components/**/*.{ts,tsx}', 'pages/**/*.{ts,tsx}'],
    plugins: { tailwind: tailwindConventions },
    rules: {
      'tailwind/class-conventions': 'error',
      'tailwind/fixed-colors': 'warn',
    },
  },
  ...pluginQuery.configs['flat/recommended'],
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
];

export default eslintConfig;
