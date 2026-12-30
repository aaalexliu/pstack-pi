import {
  createBashToolDefinition,
  createReadToolDefinition,
  SettingsManager,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import type { Static } from 'typebox';
import { changesCheckout, fetchesCommits } from './search-guard.ts';

interface Call {
  name: string;
  args: unknown;
  failed: Promise<boolean>;
  end: (failed: boolean) => void;
}

const readWaitsFor = (call: Call): boolean => call.name !== 'read';

const commandOf = (call: Call): string => String((call.args as { command?: unknown }).command);

const isCheckoutChange = (call: Call): boolean => call.name === 'bash' && changesCheckout(commandOf(call));

const bashWaitsFor = (call: Call): boolean =>
  call.name === 'write' ||
  call.name === 'edit' ||
  isCheckoutChange(call) ||
  (call.name === 'bash' && fetchesCommits(commandOf(call)));

type EarlierCallsEnd = (toolCallId: string, waitsFor: (call: Call) => boolean) => Promise<{ failed: Call[] }>;

function trackCalls(pi: ExtensionAPI): EarlierCallsEnd {
  const messageCalls = new Map<string, Call>();

  pi.on('turn_start', () => messageCalls.clear());
  pi.on('tool_execution_start', (event) => {
    if (event.parentToolCallId) return;
    let end: Call['end'] = () => undefined;
    const failed = new Promise<boolean>((resolve) => {
      end = resolve;
    });
    messageCalls.set(event.toolCallId, { name: event.toolName, args: event.args, failed, end });
  });
  pi.on('tool_execution_end', (event) => messageCalls.get(event.toolCallId)?.end(event.isError));

  return async (toolCallId, waitsFor) => {
    const earlier = [...messageCalls.values()].slice(0, Math.max(0, [...messageCalls.keys()].indexOf(toolCallId)));
    const waited = earlier.filter(waitsFor);
    const failures = await Promise.all(waited.map((call) => call.failed));
    return { failed: waited.filter((_, index) => failures[index]) };
  };
}

function notRunAfter(command: string): string {
  const shown = command.length > 200 ? `${command.slice(0, 200)}...` : command;
  return `Not run: an earlier bash call in the same message failed, so nothing in this call ran. If this call does not depend on that one, send it again. The failed command: ${shown}`;
}

function registerRead(pi: ExtensionAPI, earlierCallsEnd: EarlierCallsEnd): void {
  const read = (cwd: string) =>
    createReadToolDefinition(cwd, { autoResizeImages: pi.getSettings().images?.autoResize ?? true });

  const definition = createReadToolDefinition(process.cwd());
  pi.registerTool({
    ...definition,
    prepareArguments(args) {
      const prepared = { ...(args as Record<string, unknown>) };
      for (const key of ['offset', 'limit']) if (prepared[key] === 'null') delete prepared[key];
      return prepared as Static<typeof definition.parameters>;
    },
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await earlierCallsEnd(toolCallId, readWaitsFor);
      return read(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

function registerBash(pi: ExtensionAPI, earlierCallsEnd: EarlierCallsEnd): void {
  const bash = (cwd: string) => {
    const settings = SettingsManager.inMemory(pi.getSettings());
    const commandPrefix = settings.getShellCommandPrefix();
    const shellPath = settings.getShellPath();
    return createBashToolDefinition(cwd, { ...(commandPrefix && { commandPrefix }), ...(shellPath && { shellPath }) });
  };

  pi.registerTool({
    ...createBashToolDefinition(process.cwd()),
    defaultActive: false,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const { failed } = await earlierCallsEnd(toolCallId, bashWaitsFor);
      const failedChange = failed.find(isCheckoutChange);
      if (failedChange) throw new Error(notRunAfter(commandOf(failedChange)));
      return bash(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

export function registerCallOrder(pi: ExtensionAPI): void {
  const earlierCallsEnd = trackCalls(pi);
  registerRead(pi, earlierCallsEnd);
  registerBash(pi, earlierCallsEnd);
}
