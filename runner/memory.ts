import type { Comment } from './linear.ts';

export const newMemory = () => ({
  quiet: new Map<string, { mark: string; mine: Comment[] }>(),
  reacted: new Set<string>(),
  typedAt: new Map<string, number>(),
  handled: new Set<string>(),
  webhookAt: new Map<string, string>(),
  listeningSince: new Date().toISOString(),
  queue: Promise.resolve() as Promise<unknown>,
  said: new Set<string>(),
  saidThisPass: new Set<string>(),
  repoLocks: new Map<string, Promise<unknown>>(),
  alex: undefined as { id: string; displayName: string } | undefined,
});
export type Memory = ReturnType<typeof newMemory>;
