import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { GitHub } from './fake-gh.ts';

export const SEEDED_COMMIT = 'a'.repeat(40);

export function fakeGitHub(
  t: TestContext,
  o: {
    isPrivate?: boolean;
    pictures?: Record<string, string>;
    rival?: Record<string, string>;
    prs?: GitHub['prs'];
  } = {},
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fake-github-'));
  const [stateFile, bin, checkout] = [path.join(dir, 'state.json'), path.join(dir, 'bin'), path.join(dir, 'checkout')];
  mkdirSync(bin);
  execFileSync('git', ['init', '-q', '-b', 'job/ale-1-fix', checkout]);
  const seeded = Object.entries(o.pictures ?? {});
  const start: GitHub = {
    isPrivate: o.isPrivate ?? true,
    rival: o.rival ?? null,
    prs: o.prs ?? {},
    pictures: seeded.length ? SEEDED_COMMIT : null,
    blobs: Object.fromEntries(seeded.map(([, text]) => [`blob of ${text}`, Buffer.from(text).toString('base64')])),
    trees: {},
    commits: {
      [SEEDED_COMMIT]: {
        files: Object.fromEntries(seeded.map(([name, text]) => [name, `blob of ${text}`])),
        parents: [],
      },
    },
  };
  writeFileSync(stateFile, JSON.stringify(start));
  const fake = path.join(import.meta.dirname, 'fake-gh.ts');
  writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${stateFile}' "$@"\n`, {
    mode: 0o755,
  });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
  });
  const state = () => JSON.parse(readFileSync(stateFile, 'utf8')) as GitHub;
  const filesAt = (commit: string): Record<string, string> => {
    const { blobs, commits } = state();
    return Object.fromEntries(Object.entries(commits[commit]?.files ?? {}).map(([name, sha]) => [name, blobs[sha]!]));
  };
  return {
    checkout,
    breakDown: () => writeFileSync(stateFile, ''),
    filesAt,
    pictures: () => filesAt(state().pictures ?? ''),
    untouched: () => state().pictures === null && !Object.keys(state().blobs).length,
  };
}
