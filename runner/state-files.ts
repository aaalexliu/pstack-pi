import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

type Lead = { dir: string };
type Root = { worktreeRoot: string };

export const openToRead = (file: string) => openSync(file, 'r');

function writeWhole(file: string, content: string) {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w');
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}

export type Fires = Record<string, Record<string, number>>;

function fired(entry: string) {
  const today = dayOf(new Date());
  const day = (stateFiles['fires.json'].unsaved[today] ??= {});
  day[entry] = (day[entry] ?? 0) + 1;
}

export const dayOf = (at: Date) =>
  [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

export const counted = <Call extends (...args: never[]) => unknown>(entry: string, call: Call) =>
  Object.assign(
    ((...args) => {
      fired(entry);
      return call(...args);
    }) as Call,
    { entry },
  );

const stateFile = <At extends unknown[]>(name: string, locate: (...at: At) => string) => ({
  path: locate,
  exists: counted(name, (...at: At) => existsSync(locate(...at))),
  read: counted(name, (...at: At) => (existsSync(locate(...at)) ? readFileSync(locate(...at), 'utf8') : null)),
  write: counted(name, (content: string, ...at: At) => writeWhole(locate(...at), content)),
  remove: counted(name, (...at: At) => rmSync(locate(...at), { force: true })),
});

export const runnerFolder = (w: Lead) => path.join(w.dir, '.runner');
export const makeRunnerFolder = (w: Lead) => mkdirSync(runnerFolder(w), { recursive: true });

const ofLead = (name: string) => stateFile(name, (w: Lead) => path.join(runnerFolder(w), name));

const inRoot = <At extends [Root, ...string[]]>(name: string, locate: (...at: At) => string) => ({
  ...stateFile(name, locate),
  write: counted(name, (content: string, ...at: At) => {
    mkdirSync(path.dirname(locate(...at)), { recursive: true });
    writeWhole(locate(...at), content);
  }),
});

const fireLog = inRoot('fires.json', (c: Root) => path.join(c.worktreeRoot, 'fires.json'));

export const stateFiles = {
  'session-id': ofLead('session-id'),
  'input.md': ofLead('input.md'),
  'work.json': ofLead('work.json'),
  'lead.sh': ofLead('lead.sh'),
  'start-failed': ofLead('start-failed'),
  pane: ofLead('pane'),
  'stall-input.md': ofLead('stall-input.md'),
  'stall.sh': ofLead('stall.sh'),
  'stall-start-failed': ofLead('stall-start-failed'),
  takeover: ofLead('takeover'),
  held: ofLead('held'),
  passed: ofLead('passed'),
  'stall.json': ofLead('stall.json'),
  '.state/KEY.json': inRoot('.state/KEY.json', (c: Root, key: string) =>
    path.join(c.worktreeRoot, '.state', `${key}.json`),
  ),
  'copy-on-write-off': inRoot('copy-on-write-off', (c: Root) => path.join(c.worktreeRoot, 'copy-on-write-off')),
  'running.json': inRoot('running.json', (c: Root) => path.join(c.worktreeRoot, 'running.json')),
  'fires.json': { path: fireLog.path, read: fireLog.read, unsaved: {} as Fires },
};

export const heldByPerson = (w: Lead) => stateFiles.takeover.exists(w) || stateFiles.held.exists(w);
