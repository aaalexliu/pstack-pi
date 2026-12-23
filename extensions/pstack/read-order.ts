import { createReadToolDefinition, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Static } from 'typebox';

interface RunningCall {
  name: string;
  ended: Promise<void>;
  end: () => void;
}

export function registerReadOrder(pi: ExtensionAPI): void {
  const runningInMessageOrder = new Map<string, RunningCall>();

  pi.on('tool_execution_start', (event) => {
    if (event.parentToolCallId) return;
    let end = (): void => undefined;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    runningInMessageOrder.set(event.toolCallId, { name: event.toolName, ended, end });
  });
  pi.on('tool_execution_end', (event) => {
    runningInMessageOrder.get(event.toolCallId)?.end();
    runningInMessageOrder.delete(event.toolCallId);
  });

  const earlierWrites = (toolCallId: string): Promise<void>[] => {
    if (!runningInMessageOrder.has(toolCallId)) return [];
    const waits: Promise<void>[] = [];
    for (const [id, call] of runningInMessageOrder) {
      if (id === toolCallId) break;
      if (call.name !== 'read') waits.push(call.ended);
    }
    return waits;
  };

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
      await Promise.all(earlierWrites(toolCallId));
      return read(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}
