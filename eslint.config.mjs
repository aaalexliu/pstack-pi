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

const waitsOnNoEntry = (/** @type {string} */ callee, /** @type {number} */ ms) =>
  `CallExpression${callee}:not([arguments.${ms}.object.name='timers'], [arguments.${ms}.callee.object.name='timers'])`;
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
  {
    home: 'state-files',
    message: 'Open a file only to read it here; write it through runner/state-files.ts, so the facts budget counts it.',
    selectors: ["CallExpression[callee.name='openSync'][arguments.1.value!='r']"],
  },
  {
    home: 'timers',
    message: 'Wait on an entry of timers in runner/timers.ts, so the timers budget counts it.',
    selectors: [
      waitsOnNoEntry("[callee.name='sleep']", 0),
      waitsOnNoEntry("[callee.object.name='AbortSignal'][callee.property.name='timeout']", 0),
      waitsOnNoEntry('[callee.name=/^set(Timeout|Interval)$/]', 1),
      waitsOnNoEntry('[callee.property.name=/^set(Timeout|Interval)$/]', 1),
    ],
  },
  {
    home: 'memory',
    message: 'Keep state in the object that newMemory in runner/memory.ts returns, so the facts budget counts it.',
    selectors: ['Program', 'Program > ExportNamedDeclaration'].flatMap((top) => [
      `${top} > VariableDeclaration[kind!='const']`,
      `${top} > VariableDeclaration > VariableDeclarator > NewExpression[callee.name=/^(Weak)?(Map|Set)$/]`,
    ]),
  },
];

const readsOfFs = [
  ...['closeSync', 'existsSync', 'fstatSync', 'lstatSync', 'openSync', 'readdirSync', 'readFileSync'],
  ...['readSync', 'realpathSync', 'statSync'],
];
const countProcess = 'Start a process from an exported function of runner/writes.ts, so the writes budget counts it.';
const countServer = 'Start a server from an exported function of runner/writes.ts, so the writes budget counts it.';
const countFile =
  'Write a state file through runner/state-files.ts, and any other file through runner/writes.ts, so a budget counts it.';
const countTimer = 'Wait with sleep or a global timer, on an entry of timers, so the timers budget counts it.';
const bannedImports = [
  { homes: ['writes'], module: 'child_process', ban: { message: countProcess } },
  { homes: ['writes'], module: 'http', ban: { importNames: ['createServer', 'default'], message: countServer } },
  { homes: ['state-files', 'writes'], module: 'fs', ban: { allowImportNames: readsOfFs, message: countFile } },
  { homes: ['timers'], module: 'timers', ban: { message: countTimer } },
  { homes: ['timers'], module: 'timers/promises', ban: { message: countTimer } },
  { homes: ['state-files', 'writes'], module: 'fs/promises', ban: { message: countFile } },
];

/** @returns {import('eslint').Linter.RulesRecord} */
const banImportsOutside = (/** @type {string | undefined} */ home) => {
  const paths = bannedImports
    .filter(({ homes }) => !home || !homes.includes(home))
    .flatMap(({ module, ban }) => [module, `node:${module}`].map((name) => ({ name, ...ban })));
  return { 'no-restricted-imports': paths.length ? ['error', { paths }] : 'off' };
};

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
      ...banImportsOutside(undefined),
      'no-restricted-globals': [
        'error',
        {
          checkGlobalObject: true,
          globals: [{ name: 'fetch', message: 'Use the fetchFn that main passes in.' }],
        },
      ],
    },
  },
  ...['state-files', 'writes'].map((home) => ({ files: inRunner(home), rules: banImportsOutside(home) })),
  { files: inRunner('linear'), rules: { 'no-restricted-globals': 'off' } },
  ...bannedSyntax.map(({ home }) => ({ files: inRunner(home), rules: banSyntaxOutside(home) })),
]);
