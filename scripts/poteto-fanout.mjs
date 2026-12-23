#!/usr/bin/env node
// Prints, for each Pi session that ran /skill:poteto-mode, the subagents it
// started (by agent and role), the most children running at once, and whether
// any child tried to start a subagent of its own.
//
// Times come from what the subagent extension records in the parent session:
// a background child runs from its launch tool result to the subagent_result or
// subagent_ping message that names its session file; a `wait: true` child runs
// for the `elapsed` seconds its tool result reports, ending at that result;
// subagent_resume starts another run of the same child. A run with no recorded
// end counts until the parent's last entry. All entries count in file order,
// across branches.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from './json.mjs';

const usage = `Usage: node scripts/poteto-fanout.mjs [--since YYYY-MM-DD] [path ...]

Each path is a session .jsonl file, reported whatever it holds, or a folder
searched for poteto-mode sessions. The default is ~/.pi/agent/sessions.
--since skips session files last written before that date.`;

const potetoEntryType = 'pstack-poteto-mode';
const markers = [`"customType":"${potetoEntryType}"`, '"text":"<skill name=\\"poteto-mode\\"'];
const piPrint = /(?:^|[\s;&|(`$])pi\s(?:[^\n;&|]*\s)?(?:-p|--print)(?:\s|$)/u;

/** @typedef {{ agent?: string, role?: string }} Task */
/** @typedef {Task & { name?: string, command?: string, tasks?: Task[], chain?: Task[] }} Arguments */
/** @typedef {{ type?: string, id: string, name?: string, text?: string, arguments?: Arguments }} Part */
/** @typedef {{ name?: string, sessionFile?: string, sessionPath?: string, elapsed?: number, results?: unknown }} Details */
/** @typedef {{ role?: string, toolCallId: string, content?: string | Part[], details?: Details }} Message */
/** @typedef {{ type?: string, timestamp?: string, customType?: string, data?: { enabled?: boolean }, details?: Details, message?: Message }} Entry */
/** @typedef {{ start: number, end: number, open: boolean }} Run */

/** @param {string} file @returns {Entry[]} */
function readEntries(file) {
  /** @type {Entry[]} */
  const entries = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(parseJson(line));
    } catch {
      /* a torn last line */
    }
  }
  return entries;
}

/** @param {Entry} entry */
const time = (entry) => Date.parse(entry.timestamp ?? '');

// The pstack extension appends the custom entry when the user sends
// /skill:poteto-mode; Pi then records the expanded skill as the user message.
/** @param {Entry} entry */
function startsPoteto(entry) {
  if (entry.type === 'custom') return entry.customType === potetoEntryType && entry.data?.enabled === true;
  if (entry.type !== 'message' || entry.message?.role !== 'user') return false;
  const content = entry.message.content;
  const text = typeof content === 'string' ? content : (content?.find?.((part) => part.type === 'text')?.text ?? '');
  return text.startsWith('<skill name="poteto-mode"');
}

/** @param {Entry[]} entries @param {string} name @returns {Generator<Part>} */
function* toolCalls(entries, name) {
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message?.role !== 'assistant' || !Array.isArray(entry.message.content))
      continue;
    for (const part of entry.message.content) {
      if (part.type === 'toolCall' && part.name === name) yield part;
    }
  }
}

/** @param {string} file */
function readChild(file) {
  let entries;
  try {
    entries = readEntries(file);
  } catch {
    return null;
  }
  return {
    subagent: [...toolCalls(entries, 'subagent')].length,
    print: [...toolCalls(entries, 'bash')].filter((call) => piPrint.test(String(call.arguments?.command ?? ''))).length,
  };
}

/** @param {string} file @param {Entry[]} entries */
function analyze(file, entries) {
  const potetoAt = entries.find(startsPoteto);
  const from = potetoAt ? time(potetoAt) : time(entries[0] ?? {});
  const counted = entries.filter((entry) => !(time(entry) < from));

  /** @type {Map<string, { kind: 'subagent' | 'resume', args: Arguments }>} */
  const calls = new Map();
  for (const call of toolCalls(counted, 'subagent'))
    calls.set(call.id, { kind: 'subagent', args: call.arguments ?? {} });
  for (const call of toolCalls(counted, 'subagent_resume'))
    calls.set(call.id, { kind: 'resume', args: call.arguments ?? {} });

  /** @type {Map<string, number>} */
  const byKind = new Map();
  /** @type {Map<string, string>} */
  const children = new Map();
  /** @type {Run[]} */
  const runs = [];
  /** @type {Map<string | undefined, Run[]>} */
  const open = new Map();
  let started = 0;
  let refused = 0;
  let inProcess = 0;
  const last = entries.reduce((latest, entry) => Math.max(latest, time(entry) || 0), 0);

  for (const entry of counted) {
    const at = time(entry);
    if (entry.type === 'message' && entry.message?.role === 'toolResult') {
      const call = calls.get(entry.message.toolCallId);
      if (!call) continue;
      const details = entry.message.details ?? {};
      const session = call.kind === 'resume' ? details.sessionPath : details.sessionFile;
      if (call.kind === 'subagent') {
        // The in-process subagent tool that interactive-subagents replaced took
        // `tasks` or `chain` lists and kept each child's messages inline.
        const legacy = Array.isArray(details.results);
        const tasks = legacy ? (call.args.tasks ?? call.args.chain ?? [call.args]) : [call.args];
        for (const task of tasks) {
          const key = `${task.agent ?? '-'}\t${task.role ?? '-'}`;
          byKind.set(key, (byKind.get(key) ?? 0) + 1);
        }
        if (legacy) {
          inProcess += tasks.length;
          continue;
        }
        // A child that ran and failed still names its session file.
        if (typeof session !== 'string') {
          refused += 1;
          continue;
        }
        started += 1;
        children.set(session, String(call.args.name ?? details.name ?? ''));
      } else if (typeof session !== 'string') continue;
      if (typeof details.elapsed === 'number') {
        runs.push({ start: at - details.elapsed * 1000, end: at, open: false });
      } else {
        const run = { start: at, end: last, open: true };
        runs.push(run);
        open.set(session, [...(open.get(session) ?? []), run]);
      }
    } else if (
      entry.type === 'custom_message' &&
      (entry.customType === 'subagent_result' || entry.customType === 'subagent_ping')
    ) {
      const run = open.get(entry.details?.sessionFile)?.shift();
      if (run) Object.assign(run, { end: at, open: false });
    }
  }

  const childFacts = new Map([...children].map(([path, name]) => [path, { name, read: readChild(path) }]));

  return {
    file,
    potetoAt: potetoAt && time(potetoAt),
    byKind,
    started,
    refused,
    inProcess,
    childFacts,
    runs,
    peak: peak(runs),
  };
}

/** @param {Run[]} runs */
function peak(runs) {
  // At one instant, ends of runs that began earlier come before starts, so
  // back-to-back runs do not overlap. A run that starts and ends at that
  // instant, or has no recorded end, ends after the starts, so it still counts.
  const events = runs
    .flatMap((run) => [
      { at: run.start, step: 1, turn: 1 },
      { at: run.end, step: -1, turn: run.open || run.end === run.start ? 2 : 0 },
    ])
    .sort((a, b) => a.at - b.at || a.turn - b.turn);
  let running = 0;
  let most = 0;
  let at = NaN;
  for (const event of events) {
    running += event.step;
    if (running > most) {
      most = running;
      at = event.at;
    }
  }
  return { most, at };
}

/** @param {number} ms */
const clock = (ms) =>
  new Date(ms).toLocaleString('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

/** @param {string} path */
const tilde = (path) => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);

/** @param {ReturnType<typeof analyze>} report */
function print(report) {
  const out = [tilde(report.file)];
  out.push(
    report.potetoAt === undefined
      ? '  poteto-mode: not seen; counting the whole session'
      : `  poteto-mode: on at ${clock(report.potetoAt)}; counting from then`,
  );
  const total = report.started + report.refused + report.inProcess;
  const parts = [`${report.started} started`, `${report.refused} refused or aborted with no child session`];
  if (report.inProcess)
    parts.push(`${report.inProcess} ran in the old in-process subagent tool, which kept no times or child sessions`);
  out.push(`  subagents: ${total} (${parts.join(', ')})`);
  if (total) {
    const rows = [...report.byKind].map(([key, count]) => {
      const [agent, role] = /** @type {[string, string]} */ (key.split('\t'));
      return { count, agent, role };
    });
    const width = Math.max(5, ...rows.map((row) => row.agent.length));
    out.push(`    count  ${'agent'.padEnd(width)}  role`);
    for (const { count, agent, role } of rows.sort((a, b) => b.count - a.count))
      out.push(`    ${String(count).padStart(5)}  ${agent.padEnd(width)}  ${role}`);
  }
  const openRuns = report.runs.filter((run) => run.open).length;
  out.push(
    report.peak.most
      ? `  most running at once: ${report.peak.most}, first at ${clock(report.peak.at)}${openRuns ? ` (${openRuns} run(s) had no recorded end)` : ''}`
      : `  most running at once: ${report.inProcess ? 'not timed' : '0'}`,
  );
  const tried = [];
  let missing = 0;
  for (const [child, { name, read }] of report.childFacts) {
    if (!read) {
      missing += 1;
      continue;
    }
    if (read.subagent || read.print)
      tried.push(
        `    ${name || '(unnamed)'}: ${read.subagent} subagent call(s), ${read.print} bash pi -p\n      ${tilde(child)}`,
      );
  }
  const checked = report.childFacts.size - missing;
  out.push(
    `  children that tried a subagent or bash pi -p: ${tried.length ? `${tried.length} of ${checked} child sessions` : `none of ${checked} child sessions`}${missing ? ` (${missing} child session file(s) missing)` : ''}`,
  );
  out.push(...tried);
  console.log(out.join('\n') + '\n');
}

/** @param {string} folder @param {number} since @returns {string[]} */
function sessionFiles(folder, since) {
  /** @type {string[]} */
  const found = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== 'artifacts') found.push(...sessionFiles(path, since));
    else if (entry.isFile() && entry.name.endsWith('.jsonl') && statSync(path).mtimeMs >= since) found.push(path);
  }
  return found;
}

function main() {
  const args = process.argv.slice(2);
  let since = 0;
  const paths = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = /** @type {string} */ (args[index]);
    if (arg === '-h' || arg === '--help') {
      console.log(usage);
      return;
    }
    if (arg === '--since') {
      since = Date.parse(`${args[++index]}T00:00:00`);
      if (!Number.isFinite(since)) throw new UsageError('--since needs a date like 2026-11-01');
    } else if (arg.startsWith('-')) throw new UsageError(`unknown flag ${arg}`);
    else paths.push(arg);
  }
  if (!paths.length) paths.push(join(homedir(), '.pi', 'agent', 'sessions'));

  /** @type {ReturnType<typeof analyze>[]} */
  const reports = [];
  for (const path of paths) {
    if (statSync(path).isFile()) {
      reports.push(analyze(path, readEntries(path)));
      continue;
    }
    for (const file of sessionFiles(path, since)) {
      // Most sessions name poteto-mode in their skill list, so look for the
      // exact JSON of a marker before parsing a file.
      const bytes = readFileSync(file);
      if (!markers.some((marker) => bytes.includes(marker))) continue;
      const entries = readEntries(file);
      if (entries.some(startsPoteto)) reports.push(analyze(file, entries));
    }
  }
  if (!reports.length) console.log('No poteto-mode sessions found.');
  for (const report of reports.sort((a, b) => (a.potetoAt ?? 0) - (b.potetoAt ?? 0))) print(report);
}

class UsageError extends Error {}

try {
  main();
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(`${error.message}\n\n${usage}`);
  process.exitCode = 2;
}
