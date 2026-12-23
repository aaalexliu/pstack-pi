import * as linearWrites from './linear-writes.ts';
import * as otherWrites from './writes.ts';

const changesNothing = 'tmuxRead' satisfies keyof typeof otherWrites;

export const writeEntries = [...Object.keys(linearWrites), ...Object.keys(otherWrites)].filter(
  (name) => name !== changesNothing,
);
