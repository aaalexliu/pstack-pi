import type { ContextEvent, ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Messages = ContextEvent['messages'];

const imageBudgetBytes = 16 * 1024 * 1024;
const dropStepBytes = 8 * 1024 * 1024;

const droppedNote =
  '[image left out of this request: the session holds more than 16 MiB of images, so only the newest are sent. Read the file again if you need it.]';

function limitImages(messages: Messages): Messages | undefined {
  let total = 0;
  for (const message of messages) {
    if (!('content' in message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) if (block.type === 'image') total += block.data.length;
  }
  if (total <= imageBudgetBytes) return undefined;
  const dropImagesStartingBefore = Math.ceil((total - imageBudgetBytes) / dropStepBytes) * dropStepBytes;
  let offset = 0;
  return messages.map((message) => {
    if (!('content' in message) || !Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type !== 'image') return block;
      const start = offset;
      offset += block.data.length;
      if (start >= dropImagesStartingBefore) return block;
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
