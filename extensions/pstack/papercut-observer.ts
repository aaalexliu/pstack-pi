import { formatDuration } from './papercut-model.ts';

const slowToolCallMs = 10_000;

function formatToolTrailer(durationMs: number): string {
  return `[pstack: took ${formatDuration(durationMs)}]`;
}

export class PapercutObserver {
  private readonly starts = new Map<string, number>();

  start(toolCallId: string, startedAt: number): void {
    this.starts.set(toolCallId, startedAt);
  }

  finish(toolCallId: string, finishedAt: number): string | undefined {
    const startedAt = this.starts.get(toolCallId);
    if (startedAt === undefined) return undefined;
    this.starts.delete(toolCallId);
    const durationMs = Math.max(0, finishedAt - startedAt);
    return durationMs >= slowToolCallMs ? formatToolTrailer(durationMs) : undefined;
  }
}
