import { readingLauncher } from "../../attachments/reading/gate.ts";
import { extract, takeSlot, type Launcher, type ReadFailure } from "../../attachments/reading/launch.ts";
import { DOCX_MIME, PDF_MIME, shownContent } from "../../attachments/making/document.ts";
import { madeOf } from "../../attachments/making/store.ts";
import { modelView, XLSX_MIME } from "../../attachments/making/table.ts";
import { findDownloadable, type Downloadable } from "../../attachments/store.ts";
import { weight } from "../../metering/tokens.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import { askerLine, readPrefix } from "../context.ts";
import { CALL_ATTACHMENT_MAX_BYTES, fileText, startsLikeText, UTF8_MAX_BYTES_PER_CHAR } from "../runtime/context.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { TOOL_MATERIAL, withoutMark } from "../runtime/prompt.ts";
import type { RunScope, ToolDeps } from "./index.ts";
import { fileNumber } from "./refs.ts";

/**
 * The file tool (README "Agents and runs", Tools in a reply): the text of a file the reply was shown the number of — by
 * its context's labels or a search's results (refs.ts) — read in pages. Only a file the Agent can see now
 * (`findDownloadable`, the Agent as reader) and, in a group, only one of that group sent after the reply's asker's line
 * and no later than what it had heard when it began (the calls it answers at or before the line are shown as their text
 * only: their files are not read either); in the Agent's own conversation also a file a search found in one of its groups.
 * Text, decided by the bytes (runtime/context.ts `fileText`); an image or a PDF is refused. A negative `from` is refused as
 * such (`BAD_FROM`).
 *
 * Where reading is on (attachments/reading/gate.ts; design 2026-12-09), a file that is not UTF-8 text is also read when it is
 * a Word, Excel or PowerPoint file or text in an old encoding: its visible text, extracted afresh by a child process for every
 * call (attachments/reading), nothing kept between calls. Only this tool does so — the context, external Agents' MCP tools
 * and errands never start a child. Each refusal is one plain fact for the model.
 */

export const READ_FILE = "read_file";

/** Characters of a file the tool reads into at most (`from` may not go past them). */
export const FILE_READ_MAX_CHARS = 1_000_000;

// The fixed sentences the model is answered with.
export const NO_SUCH_FILE = "没有这个文件编号。";
export const FILE_NOT_SEEN = "这个文件现在看不到了。";
export const CANNOT_READ = "这种文件不是文本，读不了内容。";
export const FILE_MISSING = "这个文件的内容找不到了。";
export const FROM_PAST_END = "from 超出了文件的长度。";
export const BAD_FROM = "from 要写 0 或更大的整数。";
export const FROM_TOO_FAR = "这个文件太长了，只能读前 100 万个字。";
export const READ_ON = "只读了一部分，可以用 from 接着读。";
// Reading Word, Excel, PowerPoint and old encodings (design 2026-12-09 §6): one fact each. Busy and not-now say nothing about the file.
export const TOO_BIG = "这个文件太大了，读不了。";
export const TOO_SLOW = "读这个文件花的时间太长，没读出来。";
export const DAMAGED = "这个文件坏了，或者设了密码，读不了。";
export const OLD_OFFICE = "这是旧版的 Office 文件，读不了；存成 .docx、.xlsx 或 .pptx 就能读。";
/** A Word, Excel or PowerPoint file encrypted with a password: Office keeps it in the old container, so saving it again does not help. */
export const ENCRYPTED_OFFICE = "这个 Office 文件设了打开密码，内容是加密的，读不了；要发它的人去掉密码再发一次。";
/** Reading is off here (gate.ts): a zip or an old Office container, whatever it holds, is not read. */
export const OFFICE_OFF = "这里现在读不了 Word、Excel 和 PPT 文件，只能读文本文件。";
export const UNKNOWN_ENCODING = "认不出这个文件的文字编码；存成 UTF-8 就能读。";
export const BUSY = "现在要读的文件太多，过一会儿再试。";
export const NOT_NOW = "现在读不了这个文件，过一会儿再试。";
/** The first page of a Word, Excel or PowerPoint file, whether or not anything was left out. */
export const VISIBLE_ONLY = "只读了看得见的文字，批注、删掉的修订、隐藏的内容和公式都没读。";
/**
 * The first page of a workbook an Agent made here: the structure it was made from, calc cells and totals filled in with what the
 * file shows. A change is a new structure (send-file.ts, `from`).
 */
export const MADE_NOTE = "这是这个表格的结构，calc 列和 totals 的数是系统算的。要在它的基础上改，就把整个结构改好，用 send_file 发一个新的 .xlsx，from 写这个文件的编号。";
/** The first page of a Word file or a PDF an Agent made here: the Markdown it was made from. */
export const MADE_DOCUMENT_NOTE = "这是这个文档的内容（Markdown）。要在它的基础上改，就把整篇改好，用 send_file 发一个新的 .docx 或 .pdf，from 写这个文件的编号；图片照样写成 ![说明](编号)。";
/** The types of a file an Agent may have made here (send-file.ts). */
const MADE_MIMES: ReadonlySet<string> = new Set([XLSX_MIME, DOCX_MIME, PDF_MIME]);
/** What each failure of a reading child tells the model; `not_document` is what any file that is not text was always told. */
const FAILED_AS: Readonly<Record<ReadFailure, string>> = {
  too_big: TOO_BIG,
  damaged: DAMAGED,
  not_document: CANNOT_READ,
  encoding: UNKNOWN_ENCODING,
  timeout: TOO_SLOW,
  failed: NOT_NOW,
};
/** A zip's first bytes (every .docx, .xlsx and .pptx), and an old Office file's (.doc, .xls, .ppt). */
const ZIP_START = [0x50, 0x4b, 0x03, 0x04];
const OLE_START = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const startsWith = (bytes: Uint8Array, start: readonly number[]) => start.every((b, i) => bytes[i] === b);

/** The stream an encrypted Word, Excel or PowerPoint file keeps its package in (MS-OFFCRYPTO), as an old container's directory names it. */
const ENCRYPTED_PACKAGE = Buffer.from("EncryptedPackage\0", "utf16le");
/** The names of a modern Office file: one in the old container is, as Office writes them, encrypted. */
const MODERN_OFFICE_NAME = /\.(docx|docm|xlsx|xlsm|pptx|pptm)$/i;

/**
 * Whether an old Office container (`OLE_START`) is an encrypted modern Office file: a directory entry of the bytes read so far — 128
 * bytes each, from the first sector (byte 512) on — names the stream `EncryptedPackage` (its name's length in bytes after it, a stream
 * by type); or else its name is a modern Office file's.
 */
function encryptedOffice(head: Uint8Array, name: string): boolean {
  const bytes = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  for (let at = 512; at + 128 <= bytes.length; at += 128) {
    if (bytes.readUInt16LE(at + 64) === ENCRYPTED_PACKAGE.length && bytes[at + 66] === 2 && bytes.subarray(at, at + ENCRYPTED_PACKAGE.length).equals(ENCRYPTED_PACKAGE)) return true;
  }
  return MODERN_OFFICE_NAME.test(name);
}

/**
 * `read_file` as every request is offered it: since design 2026-12-09 it names Word, Excel and PPT, in the 288 bytes of its text
 * before albums (40fd7def), so no request reserves or holds more for it. A request whose rendered context shows an album is sent
 * `albumFileSpec` instead (index.ts `withAlbumWording`, port-impl.ts `begin`).
 */
export const fileSpec: ToolSpec = {
  name: READ_FILE,
  description:
    "读对话里一个文件的文字，用文件编号（文件名前的那个，或查找结果里 file 的 ref，原样照抄；只写 f1 这样的编号也行）。Word、Excel 和 PPT 能读，图片和 PDF 读不了。一次读一部分：没读完会给出 next，用 from 接着读。",
  parameters: {
    type: "object",
    properties: {
      file: { type: "string", description: "文件编号，比如 f1。" },
      from: { type: "integer", description: "从第几个字开始读，默认 0。" },
    },
    required: ["file"],
    additionalProperties: false,
  },
};

/**
 * `read_file` as a request whose context shows an album is sent it: an album's `files[].ref` named beside a single file's `file.ref`.
 * Exactly `fileSpec`'s utf-8 bytes (288): what the definitions reserve is decided before the context is read, and holds whichever
 * wording is sent (its weight, ceil(bytes / 3); its hold, its bytes) — coverage-record.test.ts.
 */
export const albumFileSpec: ToolSpec = {
  ...fileSpec,
  description:
    "读对话里一个文件的文字，用文件编号（文件名前的那个，或查找结果里 file 或 files 的 ref，原样照抄；只写 f1、f2 也行）。Word、Excel 和 PPT 能读，图片和 PDF 读不了。一次读一部分：没读完会给出 next，用 from 接着读。",
};

interface FileInput {
  file: string;
  from?: number;
}

/**
 * What one page of a file is: `TOOL_MATERIAL`, its name, where it starts, where to go on (null at the end) and, then, a
 * note — before the text, so that a cut of the result (runtime/loop.ts) keeps them — and the text from `from`.
 */
interface Page {
  about: string;
  name: string;
  from: number;
  next: number | null;
  note?: string;
  text: string;
}

/**
 * The file `attachmentId` as `scope`'s reply may see it now, or null (attachments/store.ts `findDownloadable`, the Agent as reader): in a
 * group, this group after its asker's line (read afresh at each call) and no later than what it had heard; in a social conversation,
 * that conversation; in its own conversation, any file it may read in a conversation that is not a social one. What `read_file` reads,
 * and what `send_file` may name (its `from`, a table's source cells).
 */
export async function visibleFile(deps: Pick<ToolDeps, "db">, scope: Pick<RunScope, "place" | "conversationId" | "id" | "heardTo" | "agentId">, attachmentId: string): Promise<Downloadable | null> {
  const within = scope.place === "own" ? null : { conversationId: scope.conversationId, after: scope.place === "group" ? await askerLine(deps.db, scope.id) : 0, upTo: scope.heardTo };
  return findDownloadable(deps.db, scope.agentId, attachmentId, within, true);
}

/**
 * Reads one page of the file `input.file` names for `scope`'s reply: at most `TOOLS.resultMaxWeight` in all (the page as
 * JSON), from character `from` of the file's text (as `fileText` gives it). The read is bounded by what the page can hold:
 * the file's first `from` + 3 × that weight characters at most (a character weighs at least a third), read as at most four
 * bytes each, and never past `FILE_READ_MAX_CHARS`. A blob that is gone, or a number it was never given, is said so.
 */
export async function readFile(deps: ToolDeps, scope: RunScope, input: FileInput, signal: AbortSignal): Promise<ToolOutcome> {
  const attachmentId = scope.refs.fileOf(input.file);
  if (attachmentId === null) return { output: { error: NO_SUCH_FILE } };
  const from = input.from ?? 0;
  if (from < 0) return { output: { error: BAD_FROM } };
  if (from >= FILE_READ_MAX_CHARS) return { output: { error: FROM_TOO_FAR } };

  // A group: this group, after its asker's line; a social conversation: this conversation, all it can see; the own conversation: any
  // file its Agent may read in a conversation that is not a social one. One statement decides it (attachments/store.ts
  // `findDownloadable`, `notSocial`): the own conversation's `read_file` cannot be made to read a stranger's file by any number it is handed.
  // Asked again, as it is then, when a call waited for the reading child (`readOther`): the asker's line is read afresh, so one who left
  // and joined again while the call waited is not shown a file from before their new joining.
  const visible = (): Promise<Downloadable | null> => visibleFile(deps, scope, attachmentId);
  const found = await visible();
  if (found === null) return { output: { error: FILE_NOT_SEEN } };
  // A file an Agent made here (design 2026-12-16 §1): what it was made from, never its bytes — what a change is made to. A table's
  // structure; a document's Markdown, each picture by its number in this run (one it can see now) or said to be gone.
  const made = !found.inline && MADE_MIMES.has(found.mime) ? await madeOf(deps.db, attachmentId) : null;
  if (made !== null) {
    // (`paged` is given the characters from `from` on, as for every other file: a later page never repeats an earlier one.)
    if (made.kind === "xlsx") return paged(deps, scope, { attachmentId, found, from }, Array.from(JSON.stringify(modelView(made))).slice(from), false, MADE_NOTE);
    const numbers = new Map<string, string>();
    for (const id of new Set(made.pictures)) {
      const seen = await visibleFile(deps, scope, id);
      const token = seen === null ? null : scope.refs.file(id, { conversationId: scope.conversationId, seq: 0 });
      if (token !== null) numbers.set(id, fileNumber(token));
    }
    return paged(deps, scope, { attachmentId, found, from }, Array.from(shownContent(made, (id) => numbers.get(id) ?? null)).slice(from), false, MADE_DOCUMENT_NOTE);
  }
  if (found.inline || found.mime === "application/pdf") return { output: { error: CANNOT_READ } };

  const max = deps.config.tools.resultMaxWeight;
  const chars = Math.min(FILE_READ_MAX_CHARS, from + 3 * max + 1);
  const got = await readPrefix(deps.blobs, found.blobKey, Math.min(found.size, chars * UTF8_MAX_BYTES_PER_CHAR), { probe: startsLikeText, signal });
  if (got === null) return { output: { error: FILE_MISSING } };
  const text = fileText(got.data, got.complete, chars);
  if (text === null) {
    const launcher = readingLauncher();
    // Off (the start-up check has not passed here): what the description promises of Word, Excel and PowerPoint is said not to hold.
    if (launcher === null) return { output: { error: startsWith(got.data, ZIP_START) || startsWith(got.data, OLE_START) ? OFFICE_OFF : CANNOT_READ } };
    const read = { attachmentId, found, head: got.data, from, chars, recheck: visible };
    const other = await readOther(deps, launcher, read, signal);
    if ("error" in other) return { output: { error: other.error } };
    return paged(deps, scope, read, Array.from(other.text), !other.end, other.visibleOnly ? VISIBLE_ONLY : "");
  }
  const shown = Array.from(text.text);
  // `fileText` marks a text it cut (or whose bytes were cut) after the characters of the file it shows.
  return paged(deps, scope, { attachmentId, found, from }, shown.slice(0, text.chars).slice(from), shown.length > text.chars, "");
}

/**
 * The page of `rest` — the file's characters from `from` on, as far as they were read, with `more` when the file goes on past them —
 * that fits `TOOLS.resultMaxWeight`. A first page may carry a note of what kind of text it is (`firstNote`: a Word, Excel or PowerPoint
 * file's says only its visible text was read; a made workbook's says it is the structure), and is given even when that text is empty.
 */
function paged(
  deps: ToolDeps,
  scope: RunScope,
  { attachmentId, found, from }: { attachmentId: string; found: Downloadable; from: number },
  rest: string[],
  more: boolean,
  firstNote: string,
): ToolOutcome {
  const first = firstNote !== "" && from === 0;
  if (rest.length === 0 && !first) return { output: { error: FROM_PAST_END } };
  const max = deps.config.tools.resultMaxWeight;
  // In a group the run's mark is taken out; the rest is shown as it is (what looks like a citation in it is what someone
  // wrote). `from` and `next` count the file's own characters.
  const clean = (s: string): string => withoutMark(s, scope.place !== "own" ? scope.mark : null);
  const name = clean(found.name);
  const page = (n: number): Page => {
    const next = n < rest.length || more ? from + n : null;
    const note = (first ? firstNote : "") + (next === null ? "" : READ_ON);
    return { about: TOOL_MATERIAL, name, from, next, ...(note === "" ? {} : { note }), text: clean(rest.slice(0, n).join("")) };
  };
  // The most characters whose page fits (JSON escapes count): found by halving.
  let [low, high] = [0, rest.length];
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (weight(JSON.stringify(page(mid))) <= max) low = mid;
    else high = mid - 1;
  }
  // What the page shows of what anyone wrote is read for numbers they typed (refs.ts `RunRefs.plant`): none is cited.
  const shownPage = page(low);
  scope.refs.plant(shownPage.name);
  scope.refs.plant(shownPage.text);
  // And kept for this reply's own checks of what it says came from the file (a table's source column: send-file.ts).
  scope.refs.noteRead(attachmentId, shownPage.text);
  // What this run showed of the file (design 2026-12-01 §6.4), in a run whose record has a file not shown: the characters `[from,
  // from + low)` of its text, credited only once a model call that carried this page — or what a cut of it kept — was answered (the
  // worker, runtime/loop.ts `creditAfterCut`; port-impl.ts `credit`), and folded into the record when the reply posts (the union of what
  // was delivered, runtime/context.ts `withReads`). A page that holds no character credits nothing (T4 part 4, item A).
  const credit = scope.creditsFiles && low > 0 ? { credit: { id: attachmentId, from, to: from + low, total: shownPage.next === null ? from + low : null } } : {};
  return { output: shownPage, ...credit };
}

interface OtherRead {
  attachmentId: string;
  found: Downloadable;
  /** The bytes today's read got (at least its first bytes). */
  head: Uint8Array;
  from: number;
  /** The characters `[from, chars)` are what the page may show. */
  chars: number;
  /** `findDownloadable` again, as the call first asked it — the asker's line read again too. */
  recheck: () => Promise<Downloadable | null>;
}

/**
 * A file that is not UTF-8 text, read in a child (design 2026-12-09 §1 steps 3–6): the bytes already read decide — a zip is a Word,
 * Excel or PowerPoint job if it is stored at no more than `CALL_ATTACHMENT_MAX_BYTES` (larger: too big, and the blob is not opened
 * again), an old Office file is refused as such (an encrypted modern one as encrypted: `encryptedOffice`), anything else is a text job on the file's first `FILE_READ_MAX_CHARS` ×
 * `UTF8_MAX_BYTES_PER_CHAR` bytes whatever its size. Then the one child slot; a call that waited for it asks again whether the Agent
 * may see the file. The text the child gives must be what `fileText` keeps, and no longer than the page asked: anything else is a
 * failure of ours. One log line per child: the attachment, how it went, how long it took — never a word of the file.
 */
async function readOther(deps: ToolDeps, launcher: Launcher, read: OtherRead, signal: AbortSignal): Promise<{ error: string } | { text: string; end: boolean; visibleOnly: boolean }> {
  const { attachmentId, found, head, from, chars } = read;
  if (startsWith(head, OLE_START)) return { error: encryptedOffice(head, found.name) ? ENCRYPTED_OFFICE : OLD_OFFICE };
  const office = startsWith(head, ZIP_START);
  if (office && found.size > CALL_ATTACHMENT_MAX_BYTES) return { error: TOO_BIG };
  const slot = await takeSlot(signal);
  if (slot === null) return { error: BUSY };
  try {
    if (slot.waited && (await read.recheck()) === null) return { error: FILE_NOT_SEEN };
    let bytes: { data: Buffer; complete: boolean } | null;
    try {
      bytes = await readPrefix(deps.blobs, found.blobKey, office ? found.size : Math.min(found.size, FILE_READ_MAX_CHARS * UTF8_MAX_BYTES_PER_CHAR), { signal });
    } catch (err) {
      if (signal.aborted) throw err;
      return { error: NOT_NOW };
    }
    if (bytes === null) return { error: FILE_MISSING };
    // A stored Office file longer than its record says is none of the file's doing.
    if (office && !bytes.complete) return { error: NOT_NOW };
    const started = Date.now();
    const out = await extract(launcher, office ? { kind: "office", from, chars } : { kind: "text", from, chars, complete: bytes.complete }, bytes.data, signal);
    const trusted = out.ok && (out.text === "" || fileText(Buffer.from(out.text, "utf8"), true, Number.MAX_SAFE_INTEGER)?.text === out.text) && Array.from(out.text).length <= chars - from;
    deps.log.info({ attachmentId, code: !out.ok ? out.code : trusted ? "ok" : "untrusted", ms: Date.now() - started }, "read_file: a reading child");
    if (!out.ok) return { error: FAILED_AS[out.code] };
    if (!trusted) return { error: NOT_NOW };
    return { text: out.text, end: out.end, visibleOnly: office };
  } finally {
    slot.release();
  }
}
