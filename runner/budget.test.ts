import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { entries, read } from './ledger.ts';

const budget = JSON.parse(read('./budget.json')) as {
  counts: Record<string, number>;
  ceilings: Record<string, number>;
};
const wayOut =
  'get Alex to raise it in the decision log of ~/dev/agent-memory/orchestration/README.md, then raise it in runner/budget.json';

const counts: Record<keyof typeof entries, { one: string; many: string }> = {
  writes: { one: 'write or process', many: 'writes and processes in runner/linear-writes.ts and runner/writes.ts' },
  facts: {
    one: 'remembered fact',
    many: 'remembered facts in runner/state-files.ts, runner/memory.ts and runner/marks.ts',
  },
  timers: { one: 'timer or schedule', many: 'timers and schedules in runner/timers.ts' },
  configFields: { one: 'config field', many: 'fields in the Config type of runner/config.ts' },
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
  assert.deepEqual(Object.keys(JSON.parse(read('./config.example.json')) as object), entries.configFields);
});

for (const [key, { one, many }] of Object.entries(counts) as [keyof typeof entries, { one: string; many: string }][]) {
  const count = entries[key].length;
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
