import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import { notOurs } from './eslint.config.mjs';
import { noComments } from './scripts/no-comments.mjs';

export default defineConfig([
  notOurs,
  { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser } },
  {
    files: ['*.mjs', 'scripts/{check-suppressions,json,no-comments}.mjs', 'tests/scripts/**'],
    plugins: { local: { rules: { 'no-comments': noComments } } },
    rules: { 'local/no-comments': 'error' },
  },
]);
