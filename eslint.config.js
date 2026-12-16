import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // examples/: Cognigy project files (Code nodes, transformers) run by the platform, not by Node.js.
  { ignores: ['dist/', 'dist-test/', 'node_modules/', 'examples/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // Library code must not exit the process or print directly (SPEC.md §10).
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'exit', message: 'Throw a CgyError instead; only src/cli.ts sets the exit code.' },
      ],
      'no-console': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['test/**/*.ts', 'test/**/*.mjs'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly', URL: 'readonly', fetch: 'readonly' } },
    rules: { 'no-console': 'off', 'no-restricted-properties': 'off' },
  },
);
