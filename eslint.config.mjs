import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const code = ['{scripts,tests,runner,extensions}/**/*.{ts,mjs}', '*.mjs'];
const tests = ['tests/**', '**/*.test.ts'];

export const notOurs = globalIgnores([
  '.runner/',
  'vendor/',
  'skills/',
  'agents/',
  'additions/',
  'extensions/interactive-subagents/',
]);

const inRunner = (/** @type {string[]} */ ...names) => names.map((name) => `runner/${name}.ts`);
const notCounted = inRunner('*.test', 'ledger', 'proof-media', 'review', 'slowdown', 'ticket');

const bannedSyntax = [
  {
    home: '',
    message: 'Import at the top of the file, where the rules on imports see it.',
    selectors: ['ImportExpression'],
  },
  {
    home: 'linear-writes',
    message: 'Make a Linear mutation an exported function of runner/linear-writes.ts, so the writes budget counts it.',
    selectors: ['Literal', 'TemplateElement'].map(
      (node) => `${node}[${node === 'Literal' ? 'value' : 'value.raw'}=/(^|\\n)\\s*mutation(\\s+\\w+)?\\s*[({]/]`,
    ),
  },
];

const bannedImports = [
  ...['node:child_process', 'child_process'].map((name) => ({
    name,
    message: 'Start a process from an exported function of runner/writes.ts, so the writes budget counts it.',
  })),
  ...['node:http', 'http'].map((name) => ({
    name,
    importNames: ['createServer', 'default'],
    message: 'Start a server from an exported function of runner/writes.ts, so the writes budget counts it.',
  })),
];

/** @returns {import('eslint').Linter.RulesRecord} */
const banSyntaxOutside = (/** @type {string | undefined} */ home) => {
  const bans = bannedSyntax
    .filter((ban) => ban.home !== home)
    .flatMap(({ message, selectors }) => selectors.map((selector) => ({ selector, message })));
  return { 'no-restricted-syntax': bans.length ? ['error', ...bans] : 'off' };
};

export default defineConfig([
  notOurs,
  {
    files: code,
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'it', 'describe', 'suite'] },
          ],
        },
      ],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      'no-undef': 'off',
    },
  },
  {
    files: code,
    ignores: tests,
    rules: {
      complexity: ['error', 10],
      'max-lines-per-function': ['error', { max: 50, skipBlankLines: true, skipComments: true }],
      'max-depth': ['error', 3],
    },
  },
  {
    files: inRunner('*'),
    ignores: notCounted,
    rules: {
      ...banSyntaxOutside(undefined),
      'no-restricted-imports': ['error', { paths: bannedImports }],
      'no-restricted-globals': [
        'error',
        {
          checkGlobalObject: true,
          globals: [{ name: 'fetch', message: 'Use the fetchFn that main passes in.' }],
        },
      ],
    },
  },
  { files: inRunner('writes'), rules: { 'no-restricted-imports': 'off' } },
  { files: inRunner('linear'), rules: { 'no-restricted-globals': 'off' } },
  ...bannedSyntax.map(({ home }) => ({ files: inRunner(home), rules: banSyntaxOutside(home) })),
]);
