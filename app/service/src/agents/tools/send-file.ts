import { newBlobKey, type BlobStore } from "../../attachments/blob.ts";
import { protectDelimited } from "../../attachments/making/delimited.ts";
import { checkDocument, documentChanges, documentPreview, DOCX_MIME, PDF_MIME, pictureRefs, storedContent, textsOf, type DocumentKind, type DocumentPreview, type MadeDocument } from "../../attachments/making/document.ts";
import type { Picture } from "../../attachments/making/docx.ts";
import { makeFile } from "../../attachments/making/run.ts";
import { madeOf, nameMade, type Made } from "../../attachments/making/store.ts";
import type { MakeWork } from "../../attachments/making/worker.ts";
import { reencodeImage } from "../../attachments/reencode.ts";
import {
  changesSince,
  checkTable,
  COLUMN_TYPES,
  TOTAL_KINDS,
  citedFiles,
  previewOf,
  problemLines,
  sizeSaid,
  sourceMisses,
  totalsSaid,
  withFileNames,
  XLSX_MIME,
  type Preview,
  type Problem,
  type Table,
} from "../../attachments/making/table.ts";
import { workbookOf } from "../../attachments/making/xlsx.ts";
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
import { visibleFile } from "./file.ts";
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

/** The Office kinds a reply whose model may make them can send (`SendScope.office`), each with the type it is recorded as. */
const OFFICE_MIMES = { xlsx: XLSX_MIME, docx: DOCX_MIME, pdf: PDF_MIME } as const;
type OfficeKind = keyof typeof OFFICE_MIMES;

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

/**
 * `send_file` as a reply whose model may make Office files is offered it (design 2026-12-16 §1; `officeAllowed`): a `.xlsx` is written as
 * `sheets` — typed columns and rows, `calc` and `total` for what is calculated — never as content; a `.docx` or `.pdf` as Markdown in
 * `content`; `from` names the earlier file it replaces. Everything a weak model could get wrong is a word from a list or a key it may
 * leave out.
 */
export const sendFileOfficeSpec: ToolSpec = {
  name: SEND_FILE,
  description:
    "发一个文件：要给出的是一份文件（文档、表格、网页、代码）而不是一段聊天文字时用。文件会作为附件显示在你这条回复里，回复里说一句它是什么就行，不要把内容再贴一遍。文本类文件（.md、.csv 等）、Word（.docx）和 PDF（.pdf）写 content；Word 和 PDF 的 content 用 Markdown：# 标题、列表、| 表格 |、**粗体**，对话里的图片单独一行写 ![说明](f3)。Excel（.xlsx）写 sheets 不写 content；要算的数不要自己算，写 calc 和 total，系统算好告诉你。改你做过的文件：先 read_file 读它，改好整个再发，from 写它的编号。别人发来的 Office 文件改了再发，原来的格式不会保留。PPT 发不了。",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", minLength: 1, maxLength: NAME_MAX, description: "文件名，带扩展名，比如 报告.md、报价.xlsx" },
      content: { type: "string", minLength: 1, description: "文件的完整文字；.docx 和 .pdf 用 Markdown" },
      sheets: {
        type: "array",
        minItems: 1,
        description: "只用于 .xlsx，每张表一项",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            columns: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  type: { type: "string", enum: [...COLUMN_TYPES], description: "money 金额，单位写进 title；percent 写 15 表示 15%；date 如 2026-12-16；source 出处，如 f1 第4行" },
                  calc: { type: "string", description: "按算式算这一列：[列名]、数字、+ - * / ( )，如 [单价]*[数量]；格子写 null" },
                  total: { type: "string", enum: [...TOTAL_KINDS], description: "在表下面算这一列" },
                },
                required: ["title", "type"],
              },
            },
            rows: { type: "array", description: "每行一个列表，顺序同 columns", items: { type: "array", items: { type: ["string", "number", "null"] } } },
          },
          required: ["columns", "rows"],
        },
      },
      from: { type: "string", description: "改的是你以前做的哪个文件：它的编号，比如 f5" },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

/**
 * Whether a reply's model may make Excel, Word and PDF files (design 2026-12-16 §4): a person's own model always — whoever pays
 * chooses —; the site's models only where the site's setting says so (`SITE_MODEL_OFFICE`, off until a bench has shown the free model
 * makes them well).
 */
export const officeAllowed = (source: "site" | "provider", setting: "off" | "on"): boolean => source !== "site" || setting === "on";

// What the tool tells the model: situations, never sentences to repeat.
/** Stored: with the file's number in the run (`file`). */
export const FILE_ATTACHED = "文件已经附在你这条回复上，会和这条回复一起显示成一张可以下载的文件卡片。回复里简单说一句它是什么就行，不要把文件内容再贴一遍。";
export const FILE_EMPTY = "content 是空的，没有发。把文件的完整内容写进 content 再试。";
export const FILE_BAD_NAME = "这个文件名用不了，没有发。写成「名字.扩展名」，比如 报告.md。";
/** A kind it may not send: the kinds it may (with Excel, Word and PDF where the reply may make them: `office`), and what it may not. */
export const fileBadKind = (office = false): string =>
  office
    ? `这种文件发不了。能发的是 .xlsx、.docx、.pdf 和文本类文件（扩展名是这些之一：${SEND_FILE_EXTENSIONS.map((e) => `.${e}`).join("、")}）。换一个再试；PPT、压缩包和图片现在发不了。`
    : `这种文件发不了。能发的是文本类文件，扩展名是这些之一：${SEND_FILE_EXTENSIONS.map((e) => `.${e}`).join("、")}。换一个再试；Word、Excel、PPT、PDF、压缩包和图片现在发不了。`;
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
// A made file (design 2026-12-16 §1): what the model is told — situations and facts, never a sentence to repeat.
/** Stored: the file's number, what it holds, the totals we calculated, and what changed since the table it replaces. */
export const TABLE_ATTACHED =
  "表格已经附在你这条回复上，会和这条回复一起显示成一张可以下载的文件卡片，卡片下面有前几行的预览。回复里简单说一句它是什么就行，不要把表再贴一遍；要说合计这类数，用这里 totals 的数。";
/** A Word file or a PDF stored: its number, its pages, what changed. */
export const DOCUMENT_ATTACHED = "文档已经附在你这条回复上，会和这条回复一起显示成一张可以下载的文件卡片，卡片下面有开头几行的预览。回复里简单说一句它是什么就行，不要把内容再贴一遍。";
/** `.xlsx` with `content` and no `sheets`. */
export const TABLE_NEEDS_SHEETS = ".xlsx 不写 content，写 sheets：每张表的 columns（每列 title 和 type）和 rows（每行一个列表）。";
/** Checks failed: nothing stored, nothing charged; the problems follow, each a fact. */
export const TABLE_NOT_MADE = "表格没有做，也没有保存。改好下面这些，再用 send_file 发一次：";
export const DOCUMENT_NOT_MADE = "文档没有做，也没有保存。改好下面这些，再用 send_file 发一次：";
/** One is being made already, and as many wait as may: busy, said as such. */
export const MAKING_BUSY = "现在要做的文件太多，这个文件没有做。过一会儿再试。";
/** The built file is larger than one upload may be. */
export const madeTooBig = (bytes: number): string => `文件做出来有 ${Math.ceil(bytes / (1024 * 1024))} MB，超过了一个文件的上限，没有发。分成几个小一点的文件再发。`;
/** `from` named no file the reply can see, or one that is not a file of this kind made here: said beside the file made. */
export const fromUnknown = (ref: string): string => `from 写的 ${ref} 不是这里看得到的、你做过的同类文件，没有和它比较。`;
/** `from` named a file somebody sent: there is no structure to compare with. */
export const fromNotMade = (ref: string): string => `${ref} 不是你做的文件，新文件是重新做的，原来的格式没有保留。`;
/** A row the model wrote as its own total matched the rows above it: made a real total, said so. */
export const claimedTotal = (titles: readonly string[]): string => `你写的合计行改成了表下面算出来的合计：${titles.map((t) => `「${t}」`).join("")}。`;
/** Cells of a .csv or .tsv that a spreadsheet would read as a formula now start with `'`. */
export const delimitedProtected = (n: number): string => `有 ${n} 个以 = + - @ 这类符号开头的格子前面加了 '，免得被表格软件当成公式。`;
/** A document's picture: each a fact of its own. */
export const pictureUnknown = (ref: string): string => `![…](${ref}) 里的 ${ref} 没有这个文件编号。`;
export const pictureNotSeen = (ref: string): string => `${ref} 现在看不到了，放不进文档。`;
export const pictureNotPicture = (ref: string): string => `${ref} 不是图片，放不进文档。`;
export const pictureUnreadable = (ref: string): string => `${ref} 这张图片读不出来，放不进文档。`;
/** A PDF whose characters its fonts cannot draw (a colour emoji, a script they lack). */
export const glyphsMissing = (chars: readonly string[]): string => `PDF 里显示不出这些字：${chars.join(" ")}。去掉或换成文字再发。`;

/** What a run that may send files gives its tool call (port-impl.ts `tool`): the site's limits and the run's own hands. */
export interface SendScope {
  /** How many attachments one message may carry on this site (`Config.attachmentsPerMessage`: 1, or an album's 10). */
  perMessage: number;
  /** The uploader's quota, in bytes (`Config.attachmentQuotaBytes`): the Agent's, as for a picture it draws. */
  quotaBytes: number;
  /** The largest one file may be, in bytes (`Config.attachmentMaxBytes`): what a made file may not exceed. */
  maxBytes?: number;
  /**
   * Whether the reply may make Excel, Word and PDF files (`officeAllowed`), by whose model it runs on: a site model's or a person's own.
   * Absent: it was offered `sendFileSpec`, and those kinds are refused as any kind it may not send.
   */
  office?: "site" | "provider";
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
  heardTo: number;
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

/** What `send_file` was asked: the model's input as its schema takes it (the worker checked its top-level shape). */
interface SendInput {
  name?: unknown;
  content?: unknown;
  sheets?: unknown;
  from?: unknown;
}

/**
 * One call of `send_file` for `scope`'s reply. Every check comes before anything is written, in this order: the name's kind, the
 * content (not empty; an Office file's own checks — a table's calculation, a document's pictures — and, for a change, what it changes),
 * the message's room for one more, the place's guard. Then the bytes (an Office file made in a worker of its own first,
 * attachments/making/run.ts), held in the pending-blob journal, and — under the run's locks, the run still running and not
 * interrupted — the unlinked row (an Office file's structure and preview beside it). Never rejects for a call it cannot answer
 * (`{ error }`); a failure of the database it cannot place rejects (the worker answers the model with its own error), the bytes left to
 * the journal's sweep.
 */
export async function sendFileTool(deps: Deps, scope: Scope, input: SendInput, signal: AbortSignal): Promise<ToolOutcome> {
  const send = scope.send;
  if (!send || typeof input.name !== "string") return error(UNUSABLE);
  const refused = (by: string, text: string): ToolOutcome => {
    deps.log.info({ metric: "file_refused", by }, "send_file: a file was not sent");
    return error(text);
  };
  // Outside its own conversation the run's mark goes from the name and the content, as from its words (conversation.ts `postAsAgent`).
  const mark = scope.place === "own" ? null : scope.mark;
  const clean = (text: string): string => withoutMark(text, mark);
  let name = sanitizeFileName(clean(input.name));
  const parts = partsOf(name);
  if (parts === null) return refused("name", name.includes(".") ? FILE_BAD_NAME : fileBadKind(send.office !== undefined));
  const office = send.office !== undefined && Object.hasOwn(OFFICE_MIMES, parts.extension) ? (parts.extension as OfficeKind) : null;
  const mime = office ? OFFICE_MIMES[office] : mimeOf(parts.extension);
  if (mime === null) return refused("kind", fileBadKind(send.office !== undefined));
  const fullText = send.perMessage <= 1 ? FILE_ONE_ONLY : fileMessageFull(send.perMessage);
  /** Why the reply's message has no room for one more attachment now, or null. */
  const full = (): string | null => (send.held() + (send.pictured() ? 1 : 0) >= send.perMessage ? fullText : null);
  /** The place's guard over what a file holds: the owner's vault notes and this Agent's, word for word, outside its own conversation. */
  const guarded = async (words: string): Promise<boolean> => scope.place !== "own" && guardHit(`${name}\n${words}`, await vaultItems(deps.db, scope.ownerId, scope.agentId));

  if (office === null) {
    if (typeof input.content !== "string" || clean(input.content).trim() === "") return refused("empty", FILE_EMPTY);
    let content = clean(input.content);
    // (No length of its own to hold it to: the model's output is its bound, and the uploader's quota below.)
    // A .csv or .tsv opens in a spreadsheet: no cell of it may be read there as a formula.
    let protectedCells = 0;
    if (parts.extension === "csv" || parts.extension === "tsv") ({ text: content, protectedCells } = protectDelimited(content, parts.extension === "csv" ? "," : "\t"));
    const noRoom = full();
    if (noRoom !== null) return refused("count", noRoom);
    // What may not be said here may not be sent as a file here.
    if (await guarded(content)) return refused("vault", FILE_NOT_HERE);
    if (signal.aborted) return error(UNUSABLE);
    const out = await store(deps, scope, send, { name, bytes: Buffer.from(content, "utf8"), mime }, signal, fullText, refused);
    if ("output" in out) return out;
    return { output: { ...(out.ref === null ? {} : { file: out.ref }), note: FILE_ATTACHED, ...(protectedCells > 0 ? { cells: delimitedProtected(protectedCells) } : {}) } };
  }

  // An Excel, Word or PDF file (design 2026-12-16): checked and laid out before anything else; nothing stored while a problem stands.
  const counted = (outcome: string, extra: Record<string, unknown>) =>
    deps.log.info({ metric: "office_checked", kind: office, outcome, model: send.office, ...extra }, "send_file: an Office file was checked");
  const prepared = office === "xlsx" ? await prepareTable(deps, scope, input, clean) : await prepareDocument(deps, scope, input, clean, office, parts.stem, signal);
  if ("problems" in prepared) {
    counted("refused", { checks: [...new Set(prepared.problems.map((p) => p.check))], problems: prepared.problems.length });
    return { output: { error: office === "xlsx" ? TABLE_NOT_MADE : DOCUMENT_NOT_MADE, problems: problemLines(prepared.problems) } };
  }
  if ("refusal" in prepared) return refused(prepared.by, prepared.refusal);

  // The file it replaces (`from`): one this reply can see, of the same family, and what changed since — counted by us, so that a change
  // nobody asked for is the model's to see before it speaks.
  let changes: string | null = null;
  const from = typeof input.from === "string" ? input.from.trim() : "";
  if (from !== "") {
    const id = scope.refs.fileOf(from);
    const found = id === null ? null : await visibleFile(deps, scope, id);
    const family = (m: string) => (m === XLSX_MIME ? "table" : m === DOCX_MIME || m === PDF_MIME ? "document" : null);
    const earlier = found === null || family(found.mime) !== family(mime) ? null : await madeOf(deps.db, id!);
    if (found === null || family(found.mime) !== family(mime)) changes = fromUnknown(from);
    else if (earlier === null) changes = fromNotMade(from);
    else {
      const facts = earlier.kind === "xlsx" ? changesSince(earlier, prepared.made as Table) : documentChanges((earlier as MadeDocument).content, (prepared.made as MadeDocument).content);
      changes = `比 ${from}：${facts.join("；")}。`;
      // The same name as the file it replaces: the next number, so that both stay apart in the chat.
      if (name.toLowerCase() === sanitizeFileName(found.name).toLowerCase()) name = nextName(name);
    }
  }

  const noRoom = full();
  if (noRoom !== null) return refused("count", noRoom);
  if (await guarded(prepared.words)) return refused("vault", FILE_NOT_HERE);
  if (signal.aborted) return error(UNUSABLE);

  const built = await makeFile({ ...prepared.job, maxBytes: send.maxBytes ?? Number.MAX_SAFE_INTEGER }, signal).catch((err: unknown) => {
    if (signal.aborted) return null;
    throw err;
  });
  if (built === null) return error(UNUSABLE);
  if (!built.ok) {
    if (built.why === "busy") return refused("busy", MAKING_BUSY);
    if (built.why === "too_big") {
      counted("refused", { checks: ["size"], problems: 1 });
      return refused("size", madeTooBig(built.size ?? 0));
    }
    if (built.why === "glyphs") {
      counted("refused", { checks: ["glyphs"], problems: 1 });
      return { output: { error: DOCUMENT_NOT_MADE, problems: [glyphsMissing(built.missing)] } };
    }
    // Ours to mend, never the model's: one line, how it ended.
    deps.log.error({ outcome: built.why, kind: office }, "send_file: an Office file could not be made");
    return error(FILE_NOT_STORED);
  }
  const preview = prepared.preview(built.pages);
  const out = await store(deps, scope, send, { name, bytes: built.bytes, mime }, signal, fullText, refused, (t, id) => nameMade(t, id, prepared.made, preview));
  if ("output" in out) return out;
  counted("made", { ...prepared.counts, ...(built.pages === undefined ? {} : { pages: built.pages }) });
  return {
    output: {
      ...(out.ref === null ? {} : { file: out.ref }),
      name,
      ...prepared.said,
      ...(built.pages === undefined ? {} : { pages: built.pages }),
      ...(changes === null ? {} : { changes }),
      note: office === "xlsx" ? TABLE_ATTACHED : DOCUMENT_ATTACHED,
    },
  };
}

/** An Office file ready to be made: its worker job, what is stored beside it, its preview, what the answer says and the guard reads. */
interface Prepared {
  job: MakeWork;
  made: Made;
  preview: (pages?: number) => Preview | DocumentPreview;
  /** What the answer tells the model of it, beside its number. */
  said: Record<string, unknown>;
  /** What is counted of it (never a word of it). */
  counts: Record<string, number>;
  /** Every word in it, for the place's guard. */
  words: string;
}
type Preparation = Prepared | { problems: Problem[] } | { refusal: string; by: string };

/** A table (`sheets`): checked and calculated (table.ts); its source cells' file numbers named. */
async function prepareTable(deps: Deps, scope: Scope, input: SendInput, clean: (s: string) => string): Promise<Preparation> {
  if (input.sheets === undefined || input.sheets === null) return { refusal: TABLE_NEEDS_SHEETS, by: "table_sheets" };
  const checked = checkTable(input.sheets, clean);
  if (!checked.ok) return { problems: checked.problems };
  // What the model says came from a file it read in this reply, compared with what it was shown of that file: counted, never refused
  // (a judgement that can be wrong until a bench has measured it; design §1 "Sources").
  const misses = sourceMisses(checked.checked.table, (f) => scope.refs.readText(f));
  // Its source cells name files by their names, never by a number that meant something only in this reply.
  const names = new Map<string, string>();
  for (const f of citedFiles(checked.checked.table).slice(0, 20)) {
    const id = scope.refs.fileOf(f);
    const found = id === null ? null : await visibleFile(deps, scope, id);
    if (found !== null) names.set(f, clean(found.name));
  }
  const table: Table = withFileNames(checked.checked.table, (f) => names.get(f) ?? null);
  const done = { ...checked.checked, table };
  const totals = totalsSaid(done);
  return {
    job: { kind: "xlsx", book: workbookOf(done) },
    made: table,
    preview: () => previewOf(done),
    said: { table: sizeSaid(table), ...(totals.length > 0 ? { totals } : {}), ...(done.claimed.length > 0 ? { claimed: claimedTotal(done.claimed.flatMap((c) => c.titles)) } : {}) },
    counts: { sheets: table.sheets.length, rows: table.sheets.reduce((n, sh) => n + sh.rows.length, 0), source_misses: misses },
    words: table.sheets.flatMap((sh) => [sh.name, ...sh.columns.map((c) => c.title), ...sh.rows.flatMap((r) => r.filter((v): v is string => typeof v === "string"))]).join("\n"),
  };
}

/** The longest side a picture in a document is given (pixels): more than either writer shows it at, never the original's size. */
const PICTURE_LONG_SIDE = 1600;

/**
 * A document (`content`, Markdown): read and checked (document.ts); each picture one the reply could show today (`visibleFile`, as
 * `read_file` asks) and a picture, shrunk and re-encoded here (attachments/reencode.ts) before it goes to the worker.
 */
async function prepareDocument(deps: Deps, scope: Scope, input: SendInput, clean: (s: string) => string, kind: DocumentKind, stem: string, signal: AbortSignal): Promise<Preparation> {
  if (input.content === undefined && input.sheets !== undefined) return { problems: [{ check: "shape", text: ".docx 和 .pdf 写 content（Markdown），不写 sheets；要表格就在 content 里写表格，或者发 .xlsx。" }] };
  const checked = checkDocument(input.content, stem, clean);
  if (!checked.ok) return { problems: checked.problems };
  const refs = pictureRefs(checked.doc);
  const problems: Problem[] = [];
  const pictures: Picture[] = [];
  const ids: string[] = [];
  for (const ref of refs) {
    const id = scope.refs.fileOf(ref);
    const found = id === null ? null : await visibleFile(deps, scope, id);
    if (id === null) problems.push({ check: "picture", text: pictureUnknown(ref) });
    else if (found === null) problems.push({ check: "picture", text: pictureNotSeen(ref) });
    else if (!found.inline && !/^image\/(png|jpeg|webp|gif)$/.test(found.mime)) problems.push({ check: "picture", text: pictureNotPicture(ref) });
    else {
      try {
        const chunks: Buffer[] = [];
        for await (const c of await deps.blobs.get(found.blobKey)) chunks.push(c as Buffer);
        signal.throwIfAborted();
        const shrunk = await reencodeImage(Buffer.concat(chunks), { longSide: PICTURE_LONG_SIDE, format: "jpeg" });
        pictures.push({ data: new Uint8Array(shrunk.data), type: "jpg", width: shrunk.width, height: shrunk.height });
        ids.push(id);
      } catch (err) {
        if (signal.aborted) throw err;
        problems.push({ check: "picture", text: pictureUnreadable(ref) });
      }
    }
  }
  if (problems.length > 0) return { problems };
  const doc = checked.doc;
  const made: MadeDocument = { kind, content: storedContent(input.content as string, clean, refs), pictures: ids };
  const texts = textsOf(doc.blocks);
  return {
    job: { kind, doc, pictures },
    made,
    preview: (pages) => documentPreview(doc, kind === "pdf" ? pages : undefined),
    said: {},
    counts: { blocks: doc.blocks.length, pictures: pictures.length, chars: texts.reduce((n, t) => n + t.length, 0) },
    words: [doc.title, ...texts, ...doc.blocks.flatMap((b) => (b.k === "picture" ? [b.alt] : []))].join("\n"),
  };
}

/** `报价.xlsx` → `报价 2.xlsx`, `报价 2.xlsx` → `报价 3.xlsx`: the next number of a name used before. */
export function nextName(name: string): string {
  const dot = name.lastIndexOf(".");
  const stem = name.slice(0, dot);
  const numbered = /^(.*\S) (\d{1,4})$/.exec(stem);
  return numbered ? `${numbered[1]} ${Number(numbered[2]) + 1}${name.slice(dot)}` : `${stem} 2${name.slice(dot)}`;
}

/**
 * Stores a file's bytes for the reply (held in the pending-blob journal first, then the unlinked row under the run's locks, with
 * `beside` — a table's structure and preview — in the same transaction): its number in the run, or the outcome the call ends with.
 */
async function store(
  deps: Deps,
  scope: Scope,
  send: SendScope,
  file: { name: string; bytes: Buffer; mime: string },
  signal: AbortSignal,
  fullText: string,
  refused: (by: string, text: string) => ToolOutcome,
  beside?: (t: Tx, attachmentId: string) => Promise<void>,
): Promise<{ ref: string | null } | ToolOutcome> {
  const blobKey = newBlobKey("att");
  const blobLog = { error: ({ outcome }: { outcome: string }, msg: string) => deps.log.error({ outcome }, msg) };
  await holdBlob(deps.db, blobKey);
  try {
    await deps.blobs.put(blobKey, file.bytes, { signal });
  } catch (err) {
    await discardBlob(deps, blobKey, blobLog);
    if (signal.aborted) return error(UNUSABLE);
    deps.log.error({ failure: err instanceof Error ? err.name : typeof err }, "send_file: the file could not be written to the blob store");
    return error(FILE_NOT_STORED);
  }
  let stored: AttachmentRef;
  try {
    stored = await send.locked(async (t, state) => {
      if (state.interrupted !== null) throw new NotStorable();
      const ref = await storeGenerated(t, { conversationId: scope.conversationId, uploaderId: scope.agentId, blobKey, name: file.name, size: file.bytes.length, mime: file.mime }, send.quotaBytes, false);
      if (beside) await beside(t, ref.id);
      return ref;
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
  if (!send.stored(stored)) return refused("count", fullText);
  deps.log.info({ metric: "file_sent", bytes: file.bytes.length }, "send_file: a file was stored for its reply");
  // Its number in the run (no message holds it yet, so the number cites nothing), as a picture's.
  return { ref: scope.refs.file(stored.id, { conversationId: scope.conversationId, seq: 0 }) };
}
