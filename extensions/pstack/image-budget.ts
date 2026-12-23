import type { ContextEvent, ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Messages = ContextEvent['messages'];

// Anthropic turns down a request over 32 MB, and Pi sends every image in the session on every
// call, so a lead that read 37 screenshots could never make another call. Text alone stays far
// under the limit, since the context window caps it at a few MB. So each request carries only the
// newest images, up to this many bytes of base64; the session file keeps them all.
const budgetBytes = 16 * 1024 * 1024;
// Old images go in steps of this size, not one per new image, so the prompt prefix, and the
// provider's cache of it, changes once every few screenshots instead of on every call.
const stepBytes = 8 * 1024 * 1024;

const droppedNote =
  '[image left out of this request: the session holds more than 16 MiB of images, so only the newest are sent. Read the file again if you need it.]';

function limitImages(messages: Messages): Messages | undefined {
  let total = 0;
  for (const message of messages) {
    if (!('content' in message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) if (block.type === 'image') total += block.data.length;
  }
  if (total <= budgetBytes) return undefined;
  // Drop every image that starts before this offset, counting from the oldest. The offset moves
  // only when the total crosses another step, so the dropped set stays put between steps.
  const dropBefore = Math.ceil((total - budgetBytes) / stepBytes) * stepBytes;
  let offset = 0;
  return messages.map((message) => {
    if (!('content' in message) || !Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type !== 'image') return block;
      const start = offset;
      offset += block.data.length;
      if (start >= dropBefore) return block;
      changed = true;
      return { type: 'text' as const, text: droppedNote };
    });
    return changed ? ({ ...message, content } as typeof message) : message;
  });
}

export function registerImageBudget(pi: ExtensionAPI): void {
  pi.on('context', (event) => {
    const messages = limitImages(event.messages);
    return messages ? { messages } : undefined;
  });
}
