import { newBlobKey, type BlobStore } from "../../attachments/blob.ts";
import { sanitizeFileName } from "../../attachments/names.ts";
import { discardBlob, holdBlob } from "../../attachments/pending.ts";
import { storeGenerated } from "../../attachments/store.ts";
import type { Db, Tx } from "../../db.ts";
import { AppError } from "../../errors.ts";
import type { AttachmentRef } from "../../messages/model.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import { guardHit } from "../../vault/verbatim.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import { RunNotRunning, type ToolOutcome } from "../runtime/port.ts";
import { withoutMark } from "../runtime/prompt.ts";
import { vaultItems } from "./image.ts";
import type { RunRefs } from "./refs.ts";
import { SEND_FILE } from "./send-file-words.ts";

/**
 * `send_file` (an Agent can hand over a file, design 2026-12-10, docs/design/2026-12-10-agent-sends-files.md): the Agent writes a TEXT
 * file — a document, a table, a page, a script — and its reply carries it as an ordinary attachment, exactly as a drawn picture rides
 * on a reply: stored here, unlinked, under the run's locks (attachments/store.ts `storeGenerated`: the Agent the uploader, under its
 * quota), kept by the run (port-impl.ts `RunFlags.files`) and linked by the run's own post (conversation.ts `postAsAgent`). Nobody can
 * fetch a file no message carries (`findDownloadable` joins its message), so a reply that never posts shows nothing; its row is
 * retired at the run's end (port-impl.ts `finish`), or by the attachment sweep.
 *
 *  - Its kind is told by the name's extension, from a short list of text kinds (`SEND_FILE_EXTENSIONS`); anything else is refused, with
 *    the list. The extension decides only that and the recorded type: every file is a download (`inline` false), served with the
 *    headers every attachment is (attachments/routes.ts), and markup a browser could render or run is recorded as the opaque type an
 *    uploaded one gets (`mimeOf`).
 *  - The name is cleaned as an upload's is (attachments/names.ts `sanitizeFileName`: no path, no control or bidi character).
 *  - No limit of its own (design "No limits of its own"). How long a file is: what the model can write in one reply — its own output
 *    limit — and, as for any file the Agent holds, its uploader's quota (`SendScope.quotaBytes`). How many a reply carries: what ONE
 *    message can carry on this site (`SendScope.perMessage`: 1, or an album's 10 — a picture the reply drew counts): past it, said
 *    plainly as that, nothing stored. Nor a count of calls: a call past the message's room is refused before anything is written, and
 *    the reply's rounds are bounded as every reply's are (runtime/loop.ts `LoopGuard`).
 *  - What may go into a file is what may go into the reply's words there. In the Agent's own conversation: anything (its owner is its
 *    only reader). In a group or a social conversation the reply is never shown a vault note, so nothing checks its words for one —
 *    but a file is not a way around that: its name and content are held to the verbatim guard (vault/verbatim.ts `guardHit`) over the
 *    owner's vault notes and this Agent's, and lose the run's mark as its words do. An errand's turn and a friend chat's line post only
 *    the very text their guards read: neither is offered the tool (index.ts `createToolbox`; a friend chat is offered no tool at all).
 *
 * Nothing here logs the name or a character of the content: counts and outcome classes only.
 */

export { SEND_FILE };
/** The longest `name` the schema takes, in characters (the cleaning cuts it to an upload's 120). */
const NAME_MAX = 200;

/** The type markup and script are recorded as, as an uploaded one is (attachments/routes.ts `decideType`: never a type a browser renders). */
const OPAQUE = "application/octet-stream";
const PLAIN = "text/plain";

/**
 * The kinds a file may be, by its extension (lower case), each with the type it is recorded as. Text only: no Office file, PDF,
 * archive or image (design "Not in this slice"), and no script a double click runs on its reader's machine (.bat, .cmd, .ps1, .vbs).
 */
const KINDS: Readonly<Record<string, string>> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: PLAIN,
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  // Markup and script a browser could render or run: opaque, as an upload of one is.
  html: OPAQUE,
  htm: OPAQUE,
  xml: OPAQUE,
  svg: OPAQUE,
  js: OPAQUE,
  mjs: OPAQUE,
  // Code and configuration, as plain text.
  css: PLAIN,
  ts: PLAIN,
  tsx: PLAIN,
  jsx: PLAIN,
  py: PLAIN,
  java: PLAIN,
  c: PLAIN,
  h: PLAIN,
  cpp: PLAIN,
  cs: PLAIN,
  go: PLAIN,
  rs: PLAIN,
  rb: PLAIN,
  php: PLAIN,
  swift: PLAIN,
  kt: PLAIN,
  sh: PLAIN,
  sql: PLAIN,
  toml: PLAIN,
  ini: PLAIN,
  log: PLAIN,
  tex: PLAIN,
};

/** The extensions `send_file` takes (lower case, no dot), in the order the model is told them. */
export const SEND_FILE_EXTENSIONS: readonly string[] = Object.keys(KINDS);

/** The type a file of extension `extension` is recorded as, or null for a kind that is not sent. */
export const mimeOf = (extension: string): string | null => (Object.hasOwn(KINDS, extension.toLowerCase()) ? KINDS[extension.toLowerCase()]! : null);

/** A cleaned name's stem and extension (after its last dot, lower case), or null when it has no stem or no extension. */
function partsOf(name: string): { stem: string; extension: string } | null {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  const stem = name.slice(0, dot).trim();
  return stem === "" ? null : { stem, extension: name.slice(dot + 1).toLowerCase() };
}

export const sendFileSpec: ToolSpec = {
  name: SEND_FILE,
  description:
    "发一个文件：要给出的是一份文件（文档、表格、网页、要保存的代码）而不是一段聊天文字时用，比如对方要一份文件、一张表、一篇文档。name 是带扩展名的文件名（比如 报告.md、数据.csv），content 是文件的完整文字。文件会作为附件显示在你这条回复里，可以下载；回复里说一句它是什么就行，不要把内容再贴一遍。只能发文本类文件，Word、Excel、PPT、PDF 发不了。",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", minLength: 1, maxLength: NAME_MAX, description: "文件名，带扩展名，比如 报告.md" },
      content: { type: "string", minLength: 1, description: "文件的完整文字内容" },
    },
    required: ["name", "content"],
    additionalProperties: false,
  },
};

// What the tool tells the model: situations, never sentences to repeat.
/** Stored: with the file's number in the run (`file`). */
export const FILE_ATTACHED = "文件已经附在你这条回复上，会和这条回复一起显示成一张可以下载的文件卡片。回复里简单说一句它是什么就行，不要把文件内容再贴一遍。";
export const FILE_EMPTY = "content 是空的，没有发。把文件的完整内容写进 content 再试。";
export const FILE_BAD_NAME = "这个文件名用不了，没有发。写成「名字.扩展名」，比如 报告.md。";
export const fileBadKind = (): string => `这种文件发不了。能发的是文本类文件，扩展名是这些之一：${SEND_FILE_EXTENSIONS.map((e) => `.${e}`).join("、")}。换一个再试；Word、Excel、PPT、PDF、压缩包和图片现在发不了。`;
/** The message is full: it carries as many attachments as one message may (`perMessage`, the album's size) — nothing else is the rule. */
export const fileMessageFull = (perMessage: number): string => `一条消息最多带 ${perMessage} 个附件，这条回复已经带满了，这个没有发。可以下一条回复再发。`;
/** The site's switch is at one attachment a message (`ATTACHMENTS_PER_MESSAGE` 1): the reply already carries its one. */
export const FILE_ONE_ONLY = "这里一条回复只能带一个附件，这条回复已经带了一个，这个没有发。可以把内容合在一个文件里，或者下一条回复再发。";
/** The name or the content holds something that may not be sent in this place (a vault note's words): nothing stored. */
export const FILE_NOT_HERE = "内容里有这里不能发的东西，文件没有发，也没有保存。去掉那部分再试。";
/**
 * `generate_image` asked of a reply that already holds a file it wrote, where one message carries one attachment (port-impl.ts `tool`):
 * nothing drawn, nothing reserved.
 */
export const IMAGE_AFTER_FILE = "这里一条回复只能带一个附件，这条回复已经带了一个文件，这次不画图，也没有扣点数。可以下一条回复再画。";
/**
 * `generate_image` asked of a reply whose files already fill what one message carries where a message may be an album (`perMessage`,
 * port-impl.ts `tool`): nothing drawn, nothing reserved.
 */
export const imageMessageFull = (perMessage: number): string => `一条消息最多带 ${perMessage} 个附件，这条回复已经带满了，这次不画图，也没有扣点数。可以下一条回复再画。`;
export const FILE_NO_ROOM ="存文件的空间满了，这个文件没有发。";
export const FILE_NOT_STORED = "文件没存上，这次没有发。过一会儿再试。";

/** What a run that may send files gives its tool call (port-impl.ts `tool`): the site's limits and the run's own hands. */
export interface SendScope {
  /** How many attachments one message may carry on this site (`Config.attachmentsPerMessage`: 1, or an album's 10). */
  perMessage: number;
  /** The uploader's quota, in bytes (`Config.attachmentQuotaBytes`): the Agent's, as for a picture it draws. */
  quotaBytes: number;
  /** How many files this reply holds already (`RunFlags.files`). */
  held(): number;
  /** Whether this reply holds a picture, or a call of it is still drawing one (`RunFlags.picture`, `drawing`): it takes one place. */
  pictured(): boolean;
  /** One transaction under the run's locks (as `DrawScope.locked`): the run `running`, else it rejects with `RunNotRunning`. */
  locked<T>(fn: (t: Tx, state: { interrupted: string | null }) => Promise<T>): Promise<T>;
  /**
   * The file was stored: the run's post carries it (`RunFlags.files`). False when the reply had no room for it after all (another call
   * of the same round took the last place while this one was written): the post does not carry it, and the run's end retires it.
   */
  stored(file: AttachmentRef): boolean;
}

/** The run a call is for, as the tool reads it (index.ts `RunScope`, with `send`). */
interface Scope {
  id: string;
  agentId: string;
  ownerId: string;
  conversationId: string;
  place: "own" | "group" | "social";
  refs: RunRefs;
  mark: string | null;
  send?: SendScope;
}

interface Deps {
  db: Db;
  blobs: BlobStore;
  log: { info(details: Record<string, unknown>, msg: string): void; error(details: Record<string, unknown>, msg: string): void };
}

/** The run was interrupted: nothing more of it is stored. */
class NotStorable extends Error {}

const error = (text: string): ToolOutcome => ({ output: { error: text } });

/**
 * One call of `send_file` for `scope`'s reply. Every check comes before anything is written, in this order: the name's kind, the
 * content (not empty), the message's room for one more, the place's guard. Then the bytes (held in the pending-blob
 * journal first) and — under the run's locks, the run still running and not interrupted — the unlinked row. Never rejects for a call
 * it cannot answer (`{ error }`); a failure of the database it cannot place rejects (the worker answers the model with its own error),
 * the bytes left to the journal's sweep.
 */
export async function sendFileTool(deps: Deps, scope: Scope, input: { name?: unknown; content?: unknown }, signal: AbortSignal): Promise<ToolOutcome> {
  const send = scope.send;
  if (!send || typeof input.name !== "string" || typeof input.content !== "string") return error(UNUSABLE);
  const refused = (by: string, text: string): ToolOutcome => {
    deps.log.info({ metric: "file_refused", by }, "send_file: a file was not sent");
    return error(text);
  };
  // Outside its own conversation the run's mark goes from the name and the content, as from its words (conversation.ts `postAsAgent`).
  const mark = scope.place === "own" ? null : scope.mark;
  const name = sanitizeFileName(withoutMark(input.name, mark));
  const parts = partsOf(name);
  if (parts === null) return refused("name", name.includes(".") ? FILE_BAD_NAME : fileBadKind());
  const mime = mimeOf(parts.extension);
  if (mime === null) return refused("kind", fileBadKind());
  const content = withoutMark(input.content, mark);
  if (content.trim() === "") return refused("empty", FILE_EMPTY);
  // (No length of its own to hold it to: the model's output is its bound, and the uploader's quota below.)
  const bytes = Buffer.from(content, "utf8");
  const fullText = send.perMessage <= 1 ? FILE_ONE_ONLY : fileMessageFull(send.perMessage);
  /** Why the reply's message has no room for one more attachment now, or null. */
  const full = (): string | null => (send.held() + (send.pictured() ? 1 : 0) >= send.perMessage ? fullText : null);
  const noRoom = full();
  if (noRoom !== null) return refused("count", noRoom);
  // What may not be said here may not be sent as a file here: the owner's vault notes and this Agent's, word for word.
  if (scope.place !== "own" && guardHit(`${name}\n${content}`, await vaultItems(deps.db, scope.ownerId, scope.agentId))) return refused("vault", FILE_NOT_HERE);
  if (signal.aborted) return error(UNUSABLE);

  const blobKey = newBlobKey("att");
  const blobLog = { error: ({ outcome }: { outcome: string }, msg: string) => deps.log.error({ outcome }, msg) };
  await holdBlob(deps.db, blobKey);
  try {
    await deps.blobs.put(blobKey, bytes, { signal });
  } catch (err) {
    await discardBlob(deps, blobKey, blobLog);
    if (signal.aborted) return error(UNUSABLE);
    deps.log.error({ failure: err instanceof Error ? err.name : typeof err }, "send_file: the file could not be written to the blob store");
    return error(FILE_NOT_STORED);
  }
  let file: AttachmentRef;
  try {
    file = await send.locked(async (t, state) => {
      if (state.interrupted !== null) throw new NotStorable();
      return storeGenerated(t, { conversationId: scope.conversationId, uploaderId: scope.agentId, blobKey, name, size: bytes.length, mime }, send.quotaBytes, false);
    });
  } catch (err) {
    // Refused by the run's own state or the quota: its transaction rolled back, so the bytes are nobody's — discarded now. Any other
    // failure may have come after its COMMIT (the answer lost): the bytes are left — rolled back, to the pending-blob sweep; committed,
    // the unlinked row names them and is retired with the run's other files, or by the attachment sweep.
    const quota = err instanceof AppError && err.code === "too_large";
    if (!quota && !(err instanceof RunNotRunning) && !(err instanceof NotStorable)) throw err;
    await discardBlob(deps, blobKey, blobLog);
    return quota ? refused("quota", FILE_NO_ROOM) : error(UNUSABLE);
  }
  // (Another call of the same round may have taken the reply's last place meanwhile: this file is then not carried, and said so.)
  if (!send.stored(file)) return refused("count", fullText);
  deps.log.info({ metric: "file_sent", bytes: bytes.length }, "send_file: a file was stored for its reply");
  // Its number in the run (no message holds it yet, so the number cites nothing), as a picture's.
  const ref = scope.refs.file(file.id, { conversationId: scope.conversationId, seq: 0 });
  return { output: { ...(ref === null ? {} : { file: ref }), note: FILE_ATTACHED } };
}
