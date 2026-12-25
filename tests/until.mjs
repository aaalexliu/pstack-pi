import { setTimeout as delay } from 'node:timers/promises';

/** @param {() => boolean | Promise<boolean>} check @param {number} [ms] */
export async function until(check, ms = 60_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${String(check)}`);
    await delay(20);
  }
}
