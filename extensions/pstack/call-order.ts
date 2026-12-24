import {
  createBashToolDefinition,
  createReadToolDefinition,
  SettingsManager,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import type { Static } from 'typebox';
import { changesCheckout } from './search-guard.ts';

interface RunningCall {
  name: string;
  args: unknown;
  ended: Promise<void>;
  end: () => void;
}

const readWaitsFor = (call: RunningCall): boolean => call.name !== 'read';

const bashWaitsFor = (call: RunningCall): boolean =>
  call.name === 'write' ||
  call.name === 'edit' ||
  (call.name === 'bash' && changesCheckout(String((call.args as { command?: unknown }).command)));

type EarlierCallsEnd = (toolCallId: string, waitsFor: (call: RunningCall) => boolean) => Promise<void>;

function trackCalls(pi: ExtensionAPI): EarlierCallsEnd {
  const runningInMessageOrder = new Map<string, RunningCall>();

  pi.on('tool_execution_start', (event) => {
    if (event.parentToolCallId) return;
    let end = (): void => undefined;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    runningInMessageOrder.set(event.toolCallId, { name: event.toolName, args: event.args, ended, end });
  });
  pi.on('tool_execution_end', (event) => {
    runningInMessageOrder.get(event.toolCallId)?.end();
    runningInMessageOrder.delete(event.toolCallId);
  });

  return async (toolCallId, waitsFor) => {
    if (!runningInMessageOrder.has(toolCallId)) return;
    const waits: Promise<void>[] = [];
    for (const [id, call] of runningInMessageOrder) {
      if (id === toolCallId) break;
      if (waitsFor(call)) waits.push(call.ended);
    }
    await Promise.all(waits);
  };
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
      await earlierCallsEnd(toolCallId, bashWaitsFor);
      return bash(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

export function registerCallOrder(pi: ExtensionAPI): void {
  const earlierCallsEnd = trackCalls(pi);
  registerRead(pi, earlierCallsEnd);
  registerBash(pi, earlierCallsEnd);
}
