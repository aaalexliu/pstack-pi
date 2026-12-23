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

const stateFile = <At extends unknown[]>(locate: (...at: At) => string) => ({
  path: locate,
  exists: (...at: At) => existsSync(locate(...at)),
  read: (...at: At) => (existsSync(locate(...at)) ? readFileSync(locate(...at), 'utf8') : null),
  write: (content: string, ...at: At) => writeWhole(locate(...at), content),
  remove: (...at: At) => rmSync(locate(...at), { force: true }),
});

export const runnerFolder = (w: Lead) => path.join(w.dir, '.runner');
export const makeRunnerFolder = (w: Lead) => mkdirSync(runnerFolder(w), { recursive: true });

const ofLead = (name: string) => stateFile((w: Lead) => path.join(runnerFolder(w), name));

const inRoot = <At extends [Root, ...string[]]>(locate: (...at: At) => string) => {
  const file = stateFile(locate);
  return {
    ...file,
    write(content: string, ...at: At) {
      mkdirSync(path.dirname(locate(...at)), { recursive: true });
      file.write(content, ...at);
    },
  };
};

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
  '.state/KEY.json': inRoot((c: Root, key: string) => path.join(c.worktreeRoot, '.state', `${key}.json`)),
  'copy-on-write-off': inRoot((c: Root) => path.join(c.worktreeRoot, 'copy-on-write-off')),
  'running.json': inRoot((c: Root) => path.join(c.worktreeRoot, 'running.json')),
};

export const heldByPerson = (w: Lead) => stateFiles.takeover.exists(w) || stateFiles.held.exists(w);
