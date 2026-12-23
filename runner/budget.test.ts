import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { configFields, read, tables } from './ledger.ts';

const budget = JSON.parse(read('./budget.json')) as {
  counts: Record<string, number>;
  ceilings: Record<string, number>;
};
const wayOut =
  'get Alex to raise it in the decision log of ~/dev/agent-memory/orchestration/README.md, then raise it in runner/budget.json';

/** The first three count rows of the mechanism ledger in the README; the last counts the `Config` type. */
const counts: Record<string, { one: string; many: string; count: number }> = {
  writes: { one: 'write or process', many: 'writes and processes in the ledger', count: tables.writes.length },
  facts: { one: 'remembered fact', many: 'remembered facts in the ledger', count: tables.facts.length },
  timers: { one: 'timer or schedule', many: 'timers and schedules in the ledger', count: tables.timers.length },
  configFields: {
    one: 'config field',
    many: 'fields in the Config type of runner/runner.ts',
    count: configFields().length,
  },
};

const prompts = readdirSync(new URL('./prompts/', import.meta.url)).map((name) => read(`./prompts/${name}`));

const sizes: Record<string, { what: string; size: number }> = {
  promptWords: {
    what: 'words in all files of runner/prompts/',
    size: prompts.join('\n').split(/\s+/).filter(Boolean).length,
  },
};

test('budget.json names exactly the counts and sizes this test measures', () => {
  assert.deepEqual(Object.keys(budget.counts).sort(), Object.keys(counts).sort());
  assert.deepEqual(Object.keys(budget.ceilings).sort(), Object.keys(sizes).sort());
});

test('config.example.json shows every field of the Config type, so the field count is the real one', () => {
  assert.deepEqual(Object.keys(JSON.parse(read('./config.example.json')) as object), configFields());
});

for (const [key, { one, many, count }] of Object.entries(counts)) {
  test(`${many} stay within the ${key} budget`, () => {
    assert.ok(
      count > 0,
      `Found no ${many}, so this test no longer measures anything. Fix the count in runner/budget.test.ts.`,
    );
    const max = budget.counts[key]!;
    assert.ok(
      count <= max,
      `${count} ${many}, and the budget is ${max} (counts.${key} in runner/budget.json). This change adds a ${one}. Remove ${count - max} of the same kind, or ${wayOut}.`,
    );
  });
}

for (const [key, { what, size }] of Object.entries(sizes)) {
  test(`${what} stay under the ${key} ceiling`, () => {
    assert.ok(
      size > 0,
      `Found no ${what}, so this test no longer measures anything. Fix the size in runner/budget.test.ts.`,
    );
    const max = budget.ceilings[key]!;
    assert.ok(
      size <= max,
      `${size} ${what}, and the ceiling is ${max} (ceilings.${key} in runner/budget.json). Cut ${size - max}, or ${wayOut}.`,
    );
  });
}
