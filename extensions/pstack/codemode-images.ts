import type { ExtensionAPI, ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { readFile, writeFile } from 'node:fs/promises';

type Content = ToolResultEvent['content'][number];
type ImageContent = Extract<Content, { type: 'image' }>;
type TextContent = Extract<Content, { type: 'text' }>;
type ReadImage = { path: string; image: ImageContent };

const longBase64Run = /[A-Za-z0-9+/]{64,}={0,2}/gu;

function stripImageData(text: string, images: ReadImage[], printed: Set<ReadImage>): string {
  return text.replace(longBase64Run, (run) => {
    const found = images.find(({ image }) => image.data.includes(run));
    if (!found) return run;
    printed.add(found);
    return `[image data of ${found.path}: the image follows the output]`;
  });
}

export function registerCodemodeImages(pi: ExtensionAPI): void {
  const readImagesByCall = new Map<string, ReadImage[]>();

  pi.on('tool_execution_end', (event) => {
    if (!event.parentToolCallId) readImagesByCall.delete(event.toolCallId);
  });

  pi.on('tool_result', async (event) => {
    if (event.toolName === 'read' && event.parentToolCallId) {
      const image = event.content.find((item): item is ImageContent => item.type === 'image');
      if (!image || event.isError) return;
      const list = readImagesByCall.get(event.parentToolCallId) ?? [];
      list.push({ path: String(event.input.path), image });
      readImagesByCall.set(event.parentToolCallId, list);
      return;
    }
    if (event.toolName !== 'codemode' || event.parentToolCallId) return;
    const images = readImagesByCall.get(event.toolCallId);
    readImagesByCall.delete(event.toolCallId);
    if (!images) return;

    const printed = new Set<ReadImage>();
    let content = event.content.map((item) =>
      item.type === 'text' ? { ...item, text: stripImageData(item.text, images, printed) } : item,
    );
    const fullOutputPath = (event.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
    const full = fullOutputPath
      ? await readFile(fullOutputPath, 'utf8').then(
          (text) => stripImageData(text, images, printed),
          () => undefined,
        )
      : undefined;
    if (printed.size === 0) return;

    if (fullOutputPath && full !== undefined) {
      const notice = `[Full output: ${fullOutputPath} (read with offset/limit)]`;
      const index = event.content.findIndex((item) => item.type === 'text' && item.text.includes(notice));
      const cutOutputRoom =
        index === -1 ? -1 : (event.content[index] as TextContent).text.indexOf(notice) + notice.length;
      const item = content[index] as TextContent | undefined;
      if (item && full.length <= cutOutputRoom) {
        content = content.map((other, position) =>
          position === index
            ? { ...item, text: full + item.text.slice(item.text.indexOf(notice) + notice.length) }
            : other,
        );
      } else {
        await writeFile(fullOutputPath, full).catch(() => undefined);
      }
    }

    const shown = new Set(content.flatMap((item) => (item.type === 'image' ? [item.data] : [])));
    const missing = images.filter((read) => printed.has(read) && !shown.has(read.image.data));
    if (missing.length > 0) {
      content = [
        ...content,
        {
          type: 'text',
          text: `\nNote: the script printed ${missing.length === 1 ? 'a read image' : `${missing.length} read images`} as text, so pstack-pi swapped the base64 for markers and shows ${missing.length === 1 ? 'it' : 'them'} here. Show a read image with image(block).`,
        },
        ...missing.flatMap(({ path, image }) => [{ type: 'text' as const, text: `[Image read from ${path}]` }, image]),
      ];
    }
    return {
      content,
      details: event.details,
      ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
    };
  });
}
