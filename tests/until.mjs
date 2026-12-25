import { setTimeout as delay } from 'node:timers/promises';

/** @param {() => boolean | Promise<boolean>} check @param {number} [ms] */
export async function until(check, ms = 60_000) {
  const lateEvenWhenTheTestSetsTheDate = AbortSignal.timeout(ms);
  while (!(await check())) {
    if (lateEvenWhenTheTestSetsTheDate.aborted) throw new Error(`waited ${ms} ms for ${String(check)}`);
    await delay(20);
  }
}
