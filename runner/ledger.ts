import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as linearWrites from './linear-writes.ts';
import { marks } from './marks.ts';
import { newMemory } from './memory.ts';
import { stateFiles } from './state-files.ts';
import { timers } from './timers.ts';
import * as otherWrites from './writes.ts';

export const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');

function configFields(): string[] {
  const type = /^export type Config = \{\n(.*?)^\};$/ms.exec(read('./runner.ts'))?.[1] ?? '';
  return [...type.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]!);
}

const changesNothing = 'tmuxRead' satisfies keyof typeof otherWrites;

export const entries = {
  writes: [...Object.keys(linearWrites), ...Object.keys(otherWrites).filter((name) => name !== changesNothing)],
  facts: [stateFiles, newMemory(), marks].flatMap((table) => Object.keys(table)),
  timers: Object.keys(timers),
  configFields: configFields(),
};

export function ledgerRows(heading: string): string[][] {
  const readme = read('./README.md');
  const start = readme.indexOf(`\n### ${heading}\n`, readme.indexOf('\n## Mechanism ledger\n'));
  assert.notEqual(start, -1, `the ledger has no "${heading}" table`);
  return readme
    .slice(start, readme.indexOf('\n#', start + 1))
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| Mechanism') && !line.startsWith('| ---'))
    .map((line) => line.slice(2, -2).split(' | '));
}
