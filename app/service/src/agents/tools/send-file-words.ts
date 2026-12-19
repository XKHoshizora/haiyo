/**
 * `send_file`'s name and what a reply keeps of a call of it (agents/replay.ts `storedToolCalls`), in a module of their own: a leaf
 * (it imports nothing), so that the replay reads them whatever order the agents' modules load in — as search-words.ts and
 * web/words.ts are for their tools. The tool itself: send-file.ts.
 */

export const SEND_FILE = "send_file";

/**
 * Older replies kept the UTF-8 byte count in place of the content. Recognise those rows on read so
 * their other calls can return. No new trace writes this string and no request shows it as an argument.
 */
// Test seam: Build historical traces to check compatibility without writing new ones.
export const contentPlaceholder = (bytes: number): string => `（内容不在这里，${bytes} 字节）`;
/** A string `contentPlaceholder` writes, and nothing else. */
export const CONTENT_PLACEHOLDER = /^（内容不在这里，(0|[1-9][0-9]{0,15}) 字节）$/;
