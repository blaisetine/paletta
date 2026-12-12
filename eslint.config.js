import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'dist/', 'test-results/', 'playwright-report/', 'js/logger.js'] },
  js.configs.recommended,
  {
    files: ['js/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser, app: 'readonly' },
    },
    rules: {
      'no-unused-vars': ['warn', { args: 'none' }],
      // the legacy code re-declares `var`s in sibling branches on purpose
      'no-redeclare': 'off',
    },
  },
  {
    files: ['tests/**/*.js', 'e2e/**/*.js', 'bench/**/*.{js,mjs}', '*.config.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: { ...globals.node, ...globals.browser } },
  },
  {
    files: ['sw.js'],
    languageOptions: { globals: { ...globals.serviceworker } },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: { ...globals.node } },
  },
  {
    // page.evaluate() bodies run in the page, where the app and the input.spec helpers are globals
    files: ['e2e/**/*.js'],
    languageOptions: { globals: { app: 'readonly', __ptr: 'readonly', __sum: 'readonly' } },
  },
];
