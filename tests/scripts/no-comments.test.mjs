import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { noComments } from '../../scripts/no-comments.mjs';

RuleTester.describe = /** @type {typeof describe} */ (describe);
RuleTester.it = /** @type {typeof it} */ (it);

const kept = [
  { name: 'a first line that names the interpreter', filename: 'a.mjs', code: '#!/usr/bin/env node\nrun();' },
  { name: 'a bare @ts-expect-error', filename: 'a.ts', code: '// @ts-expect-error\nrun();' },
  {
    name: 'a bare eslint-disable-next-line',
    filename: 'a.ts',
    code: '// eslint-disable-next-line no-debugger, no-empty\ndebugger;',
  },
  {
    name: 'type tags on one line',
    filename: 'a.mjs',
    code: '/** @param {{a: {b: string}}} x @returns {string} */\nrun();',
  },
  {
    name: 'a type tag on each line',
    filename: 'a.mjs',
    code: '/**\n * @template T, U\n * @typedef {object} Row\n * @property {string} [key]\n */\nrun();',
  },
  { name: 'a type cast', filename: 'a.mjs', code: 'run(/** @type {string} */ (x));' },
];
const refused = [
  { name: 'a note', filename: 'a.ts', code: '// note\nrun();' },
  { name: 'a block note', filename: 'a.mjs', code: '/* note */\nrun();' },
  { name: 'a reason after @ts-expect-error', filename: 'a.ts', code: '// @ts-expect-error it is a fake\nrun();' },
  {
    name: 'a reason after eslint-disable-next-line',
    filename: 'a.ts',
    code: '// eslint-disable-next-line no-empty -- it is a fake\nrun();',
  },
  { name: 'a doc block in a .ts file', filename: 'a.ts', code: '/** @type {string} */\nrun();' },
  { name: 'prose before a tag', filename: 'a.mjs', code: '/** Runs it. @param {string} x */\nrun();' },
  { name: 'prose after a name', filename: 'a.mjs', code: '/** @param {string} x the text to run */\nrun();' },
  { name: 'prose after a type', filename: 'a.mjs', code: '/** @returns {string} the text */\nrun();' },
  {
    name: 'a line of prose among tags',
    filename: 'a.mjs',
    code: '/**\n * Runs it.\n * @param {string} x\n */\nrun();',
  },
  { name: 'a tag that is not type syntax', filename: 'a.mjs', code: '/** @deprecated */\nrun();' },
];

new RuleTester({
  languageOptions: { parser: /** @type {import('eslint').Linter.Parser} */ (tseslint.parser) },
  linterOptions: { reportUnusedDisableDirectives: 'off' },
}).run('no-comments', noComments, { valid: kept, invalid: refused.map((plant) => ({ ...plant, errors: 1 })) });

describe('npm run lint:comments', () => {
  for (const directive of [
    '/* eslint-disable */',
    '/* eslint-disable local/no-comments */',
    '/* eslint local/no-comments: off */',
    '// eslint-disable-next-line local/no-comments',
  ])
    it(`refuses a note that ${directive} would hide`, () => {
      const lint = spawnSync(
        'npm',
        ['run', '-s', 'lint:comments', '--', '--stdin', '--stdin-filename', 'scripts/json.mjs'],
        {
          encoding: 'utf8',
          input: `${directive}\n// note\n`,
        },
      );
      assert.equal(lint.status, 1, lint.stderr);
      assert.match(lint.stdout, /^ +2:1 +error +Say this in a name/m);
    });
});
