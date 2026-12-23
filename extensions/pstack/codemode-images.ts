import type { ExtensionAPI, ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { readFile, writeFile } from 'node:fs/promises';

type Content = ToolResultEvent['content'][number];
type ImageContent = Extract<Content, { type: 'image' }>;
type TextContent = Extract<Content, { type: 'text' }>;
type ReadImage = { path: string; image: ImageContent };

// A run of base64 this long is image data, not prose.
const base64Run = /[A-Za-z0-9+/]{64,}={0,2}/gu;

// Swap each base64 run that belongs to a read image for a marker, and note which images it found.
function stripImageData(text: string, images: ReadImage[], printed: Set<ReadImage>): string {
  return text.replace(base64Run, (run) => {
    const found = images.find(({ image }) => image.data.includes(run));
    if (!found) return run;
    printed.add(found);
    return `[image data of ${found.path}: the image follows the output]`;
  });
}

// A codemode script that prints a read image with text(), console or return gets its base64 as
// text: up to the whole output cap, which pushes the rest of the output out, and no picture. Pi's
// docs say to show images with image(), but agents slip often. So this swaps that base64 for a
// marker, puts back the output Pi cut when it fits again, and shows the images as image() would.
export function registerCodemodeImages(pi: ExtensionAPI): void {
  // Images that nested reads returned, by the codemode call that made them.
  const reads = new Map<string, ReadImage[]>();

  pi.on('tool_execution_end', (event) => {
    if (!event.parentToolCallId) reads.delete(event.toolCallId);
  });

  pi.on('tool_result', async (event) => {
    if (event.toolName === 'read' && event.parentToolCallId) {
      const image = event.content.find((item): item is ImageContent => item.type === 'image');
      if (!image || event.isError) return;
      const list = reads.get(event.parentToolCallId) ?? [];
      list.push({ path: String(event.input.path), image });
      reads.set(event.parentToolCallId, list);
      return;
    }
    if (event.toolName !== 'codemode' || event.parentToolCallId) return;
    const images = reads.get(event.toolCallId);
    reads.delete(event.toolCallId);
    if (!images) return;

    const printed = new Set<ReadImage>();
    let content = event.content.map((item) =>
      item.type === 'text' ? { ...item, text: stripImageData(item.text, images, printed) } : item,
    );
    // When Pi cut the output to its cap, it saved all of it to this file, where an image printed
    // in the cut middle still shows up.
    const fullOutputPath = (event.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
    const full = fullOutputPath
      ? await readFile(fullOutputPath, 'utf8').then(
          (text) => stripImageData(text, images, printed),
          () => undefined,
        )
      : undefined;
    if (printed.size === 0) return;

    // Without the image data the full output may fit in the room the cut output took, so put it
    // back whole; else make the file cheap to read.
    if (fullOutputPath && full !== undefined) {
      const notice = `[Full output: ${fullOutputPath} (read with offset/limit)]`;
      const index = event.content.findIndex((item) => item.type === 'text' && item.text.includes(notice));
      // The cut output, with its image data, filled the room up to the notice.
      const room = index === -1 ? -1 : (event.content[index] as TextContent).text.indexOf(notice) + notice.length;
      const item = content[index] as TextContent | undefined;
      if (item && full.length <= room) {
        content = content.map((other, position) =>
          position === index
            ? { ...item, text: full + item.text.slice(item.text.indexOf(notice) + notice.length) }
            : other,
        );
      } else {
        // On failure the cut output stays, without image data.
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
