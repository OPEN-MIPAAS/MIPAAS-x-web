/**
 * Lint standard for the Node.js services (apps/server, apps/mcp) and repository tooling.
 *
 * Formatting is Prettier's job (eslint-config-prettier switches off conflicting rules); this file
 * keeps correctness and consistency rules, plus one house rule Prettier cannot express: at least
 * two blank lines after every function (tools/eslint/blank-lines-after-functions.js).
 */
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import prettier from 'eslint-config-prettier';
import n from 'eslint-plugin-n';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import blankLinesAfterFunctions from './tools/eslint/blank-lines-after-functions.js';

const houseRules = {
  plugins: { mipaas: { rules: { 'blank-lines-after-functions': blankLinesAfterFunctions } } },
  rules: {
    'mipaas/blank-lines-after-functions': ['error', { count: 2 }],
    curly: ['error', 'all'],
    eqeqeq: ['error', 'always'],
    'no-var': 'error',
    'prefer-const': 'error',
    'object-shorthand': 'error',
    'prefer-template': 'error',
    'no-param-reassign': ['error', { props: false }],
    'no-console': 'error',
  },
};

const nodeRules = {
  plugins: { n },
  rules: {
    'n/prefer-node-protocol': 'error',
    'n/no-deprecated-api': 'error',
    'n/prefer-promises/fs': 'error',
    'n/prefer-promises/dns': 'error',
    'n/no-path-concat': 'error',
    'n/prefer-global/buffer': ['error', 'always'],
    'n/prefer-global/process': ['error', 'always'],
  },
};


export default defineConfig(
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    '**/coverage/',
    'apps/frontend/',
    'apps/desktop/',
    'apps/agents/',
    'apps/inference/',
    'data/',
    'ml/',
  ]),
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { globals: globals.node, sourceType: 'module' },
  },
  {
    files: ['apps/server/**/*.ts', 'apps/mcp/**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'separate-type-imports' }],
      '@typescript-eslint/consistent-type-definitions': ['error', 'interface'],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/prefer-readonly': 'error',
      // `value || null` deliberately turns an empty string into "absent".
      '@typescript-eslint/prefer-nullish-coalescing': ['error', { ignorePrimitives: { string: true } }],
    },
  },
  {
    files: ['apps/*/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-floating-promises': ['error', { allowForKnownSafeCalls: [{ from: 'package', name: ['describe', 'it', 'test'], package: 'node:test' }] }],
    },
  },
  prettier,
  nodeRules,
  houseRules,
  {
    files: ['tools/**/*.js', 'apps/*/src/cli/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
);
