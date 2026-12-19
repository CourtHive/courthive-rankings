import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';

export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'build/**', 'coverage/**', 'migrations/**', 'scripts/husky/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        project: 'tsconfig.json',
      },
      globals: {
        ...globals.node,
        ...globals.vitest,
        ...globals.es2021,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
      sonarjs: sonarjs,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      'sonarjs/cognitive-complexity': ['warn', 30],

      // `x.toISOString().slice(0, 10)` means FOUR different things and the code
      // cannot say which: a `date` column's calendar day, an instant's day in a
      // named zone, "today", or a genuine UTC day. Reading UTC components off a
      // `date` column moves the day for any process EAST of UTC — measured, and
      // the reason courthive-ams shipped a date of birth a day early (#153).
      //
      // Correct forms, in order of how often they are what you meant:
      //   * a `date` column          — nothing. The type parser in
      //                                config/postgres-pool.ts already hands
      //                                back 'YYYY-MM-DD'.
      //   * an instant, in a zone    — Intl.DateTimeFormat('en-CA', { timeZone })
      //   * "today"                  — say whose today; name a zone.
      //   * a genuine UTC day        — keep it, and say so at the call site.
      //
      // See the project tracker § "One expression serves four calendar-day intents".
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.property.name='slice'][callee.object.callee.property.name='toISOString']",
          message:
            'Ambiguous calendar-day expression. A `date` column already arrives as YYYY-MM-DD (see config/postgres-pool.ts); for an instant in a zone use Intl.DateTimeFormat("en-CA", { timeZone }); for a genuine UTC day, say so explicitly.',
        },
      ],
      '@typescript-eslint/interface-name-prefix': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { ignoreRestSiblings: true, argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      'no-console': 'off',
      'no-empty': 'warn',
      'no-prototype-builtins': 'off',
    },
  },
  {
    files: ['**/*.cjs', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'no-console': 'off',
    },
  },
  {
    // The ONE sanctioned implementation of the banned expression. The rule
    // exists to funnel every call site into `utcDay`, so `utcDay` itself must
    // contain it. Exempted here rather than with an inline disable so the
    // exemption is one visible line in the config, and so a second file cannot
    // quietly acquire one.
    files: ['src/common/calendarDate.ts'],
    rules: { 'no-restricted-syntax': 'off' },
  },
];
