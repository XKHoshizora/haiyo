/**
 * `send_file`'s name and what a reply keeps of a call of it (agents/replay.ts `storedToolCalls`), in a module of their own: a leaf
 * (it imports nothing), so that the replay reads them whatever order the agents' modules load in — as search-words.ts and
 * web/words.ts are for their tools. The tool itself: send-file.ts.
 */

export const SEND_FILE = "send_file";

/**
 * What stands for a file's content wherever a call of the tool is kept or shown again: how long the content was, in bytes of UTF-8,
 * and that it is not here. Never a character of the content: a reply's stored body (`toolCalls`) holds this in its place.
 */
export const contentPlaceholder = (bytes: number): string => `（内容不在这里，${bytes} 字节）`;
/** A string `contentPlaceholder` writes, and nothing else. */
export const CONTENT_PLACEHOLDER = /^（内容不在这里，(0|[1-9][0-9]{0,15}) 字节）$/;

/** What a replayed call of it is answered with (a tool result, never the Agent's words): the file went with that reply; its text is read with `read_file`. */
export const FILE_SENT_NOTE = "文件当时已经附在那次回复上；内容没有保存在这里，要看内容就用 read_file 读那个文件";
/** What a replayed call that was refused shows for its two arguments: nothing of what was written. */
export const NOT_SENT = "（没有发出）";
