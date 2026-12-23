import assert from 'node:assert/strict';

/**
 * @template T
 * @param {Map<string, T>} entries
 * @param {string} name
 * @returns {T}
 */
export function registered(entries, name) {
  const entry = entries.get(name);
  assert.ok(entry, `${name} is registered`);
  return entry;
}
