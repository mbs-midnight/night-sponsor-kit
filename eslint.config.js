import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // The Preview end-to-end scripts are plain Node ESM (no TypeScript, so no lib types): give them Node's globals.
    files: ['e2e/**/*.mjs', 'demo/*.mjs'],
    languageOptions: {
      sourceType: 'module',
      globals: Object.fromEntries(
        ['console', 'process', 'Buffer', 'URL', 'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'queueMicrotask', 'TextEncoder', 'TextDecoder'].map((g) => [g, 'readonly']),
      ),
    },
  },
  {
    // The demo site runs in the browser as plain ES modules, with no build step.
    files: ['demo/site/**/*.js'],
    languageOptions: {
      sourceType: 'module',
      globals: Object.fromEntries(
        ['window', 'document', 'location', 'fetch', 'matchMedia', 'addEventListener', 'requestAnimationFrame', 'setTimeout', 'clearTimeout', 'URLSearchParams', 'Node', 'console'].map((g) => [g, 'readonly']),
      ),
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
