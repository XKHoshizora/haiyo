import { cleanToolText } from "./clean.ts";
import { FILE_READ_MAX_CHARS, mayBeDocument, readPage, type PageFailure } from "../../attachments/reading/page.ts";
import { DOCX_MIME, PDF_MIME, shownContent } from "../../attachments/making/document.ts";
import { madeOf } from "../../attachments/making/store.ts";
import { modelView, XLSX_MIME } from "../../attachments/making/table.ts";
import { findDownloadable, type Downloadable } from "../../attachments/store.ts";
import { weight } from "../../metering/tokens.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import { askerLine } from "../context.ts";
import { turnLine } from "../friends/groups.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { TOOL_MATERIAL } from "../runtime/prompt.ts";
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
 * call (attachments/reading), nothing kept between calls. Uploads share the reader. The context, external Agents' MCP tools
 * and errands never start a child. Each refusal is one plain fact for the model.
 */

export const READ_FILE = "read_file";

export { FILE_READ_MAX_CHARS };
/** What a reply offered `read_file` knows of a file the context does not show as text (agents/context.ts `ContextRun.opens`): whether to try the tool. */
export { mayBeDocument };

// The fixed sentences the model is answered with.
export const NO_SUCH_FILE = "没有这个文件编号。";
export const FILE_NOT_SEEN = "这个文件现在看不到了。";
export const CANNOT_READ = "这种文件不是文本，读不了内容。";
export const FILE_MISSING = "这个文件的内容找不到了。";
export const FROM_PAST_END = "from 超出了文件的长度。";
export const BAD_FROM = "from 要写 0 或更大的整数。";
export const FROM_TOO_FAR = "这个文件太长了，只能读前 100 万个字。";
export const READ_ON = "只读了一部分，可以用 from 接着读。";
/** On every page of a table but the last, to a reply that may make one: told only to read on, a model reads a long table to the end of its rounds and draws nothing. */
export const TABLE_READ_ON = "后面还有没读的。要加总、画图或加一列，现在就能用 send_file 做，系统会用上全部的行，不用读完；只有要看后面写了什么，才用 from 接着读。";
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
export const MADE_NOTE = "这是这个表格的结构，calc 列和 totals 的数是系统算的。要在它的基础上改，就把整个结构改好，用 send_file 发一个新的 .xlsx，from 写这个文件的编号；只加一列或改一列的算法，sheets 里就只写那一列、不写 rows。";
/** The same for a workbook with a chart (`chart` in its structure): a drawing changed is not a table written again. */
export const MADE_CHART_NOTE = `${MADE_NOTE}只换图的画法，就不用写表：send_file 只写 name、from 和 chart。`;
/** The first page of a table somebody sent, to a reply that may make one: the way on, for its numbers are not to be added up or copied by a model. */
export const SENT_TABLE_NOTE = "要加总、画图或加一列，就用 send_file：from 写这个文件的编号，不写 rows；数由系统算，不要自己加。";
/** Whether a file of this name is a table, by its kind. */
export const isTableName = (name: string): boolean => /\.(?:xlsx|csv|tsv)$/i.test(name.trim());
/** The first page of a Word file or a PDF an Agent made here: the Markdown it was made from. */
export const MADE_DOCUMENT_NOTE = "这是这个文档的内容（Markdown）。要在它的基础上改，就把整篇改好，用 send_file 发一个新的 .docx 或 .pdf，from 写这个文件的编号；图片照样写成 ![说明](编号)。";
/** The types of a file an Agent may have made here (send-file.ts). */
const MADE_MIMES: ReadonlySet<string> = new Set([XLSX_MIME, DOCX_MIME, PDF_MIME]);
/** What each refusal of the reader tells the model; `not_document` is what any file that is not text was always told. */
export const FAILED_AS: Readonly<Record<PageFailure, string>> = {
  missing: FILE_MISSING,
  off: OFFICE_OFF,
  old: OLD_OFFICE,
  encrypted: ENCRYPTED_OFFICE,
  busy: BUSY,
  not_seen: FILE_NOT_SEEN,
  too_big: TOO_BIG,
  damaged: DAMAGED,
  not_document: CANNOT_READ,
  encoding: UNKNOWN_ENCODING,
  timeout: TOO_SLOW,
  failed: NOT_NOW,
};

/**
 * `read_file` as every request is offered it: since design 2026-12-09 it names Word, Excel and PPT, in the 288 bytes of its text
 * before albums (40fd7def), so no request reserves or holds more for it. A request whose rendered context shows an album is sent
 * `albumFileSpec` instead (index.ts `withAlbumWording`, port-impl.ts `begin`).
 */
export const fileSpec: ToolSpec = {
  name: READ_FILE,
  description:
    "读对话里一个文件的文字，用文件编号（文件名前的那个，或查找结果里 file 的 ref，照抄；只写 f1 这样的编号也行）。Word、Excel、CSV 和 PPT 能读，图片和 PDF 不用它读。一次读一部分：没读完会给 next，用 from 接着读。",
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
    "读对话里一个文件的文字，用文件编号（文件名前的那个，或查找结果里 file 或 files 的 ref，照抄；只写 f1、f2 也行）。Word、Excel、CSV 和 PPT 能读，图片和 PDF 不用它读。一次读一部分：没读完会给 next，用 from 接着读。",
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
 * that conversation, in a group of Agents after the line of the people it answers (friends/groups.ts `turnLine`, afresh too); in its own
 * conversation, any file it may read in a conversation that is not a social one. What `read_file` reads, and what `send_file` may name (its
 * `from`, a table's source cells).
 */
export async function visibleFile(deps: Pick<ToolDeps, "db">, scope: Pick<RunScope, "place" | "conversationId" | "id" | "heardTo" | "agentId">, attachmentId: string): Promise<Downloadable | null> {
  const within = scope.place === "own" ? null : { conversationId: scope.conversationId, after: await (scope.place === "group" ? askerLine : turnLine)(deps.db, scope.id), upTo: scope.heardTo };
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

  // A group: this group, after its asker's line; a social conversation: this conversation, all it can see (a group of Agents: after the line of the people it answers); the own conversation: any
  // file its Agent may read in a conversation that is not a social one. One statement decides it (attachments/store.ts
  // `findDownloadable`, `notSocial`): the own conversation's `read_file` cannot be made to read a stranger's file by any number it is handed.
  // Asked again, as it is then, when a call waited for the reading child (`readPage`): the asker's line is read afresh, so one who left
  // and joined again while the call waited is not shown a file from before their new joining.
  const visible = (): Promise<Downloadable | null> => visibleFile(deps, scope, attachmentId);
  const found = await visible();
  scope.refs.opened.add(attachmentId);
  if (found === null) return { output: { error: FILE_NOT_SEEN } };
  // A file an Agent made here (design 2026-12-16 §1): what it was made from, never its bytes — what a change is made to. A table's
  // structure; a document's Markdown, each picture by its number in this run (one it can see now) or said to be gone.
  const made = !found.inline && MADE_MIMES.has(found.mime) ? await madeOf(deps.db, attachmentId) : null;
  if (made !== null) {
    // (`paged` is given the characters from `from` on, as for every other file: a later page never repeats an earlier one.)
    if (made.kind === "xlsx") return paged(deps, scope, { attachmentId, found, from }, Array.from(JSON.stringify(modelView(made))).slice(from), false, made.chart === undefined ? MADE_NOTE : MADE_CHART_NOTE);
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
  const page = await readPage(deps.blobs, found, { from, chars, signal }, {
    recheck: visible,
    onChild: (code, ms) => deps.log.info({ attachmentId, code, ms }, "read_file: a reading child"),
  });
  if (!page.ok) return { output: { error: FAILED_AS[page.code] } };
  const table = scope.tables === true && isTableName(found.name);
  return paged(deps, scope, { attachmentId, found, from }, Array.from(page.text), !page.end, `${page.kind === "text" ? "" : VISIBLE_ONLY}${table ? SENT_TABLE_NOTE : ""}`, table ? TABLE_READ_ON : READ_ON);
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
  readOn = READ_ON,
): ToolOutcome {
  const first = firstNote !== "" && from === 0;
  if (rest.length === 0 && !first) return { output: { error: FROM_PAST_END } };
  const max = deps.config.tools.resultMaxWeight;
  // In a group the run's mark is taken out; the rest is shown as it is (what looks like a citation in it is what someone
  // wrote). `from` and `next` count the file's own characters.
  const clean = cleanToolText(scope);
  const name = clean(found.name);
  const page = (n: number): Page => {
    const next = n < rest.length || more ? from + n : null;
    const note = (first ? firstNote : "") + (next === null ? "" : readOn);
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
  scope.refs.plant(shownPage.text, isTableName(found.name));
  // And kept for this reply's own checks of what it says came from the file (a table's source column: send-file.ts).
  scope.refs.noteRead(attachmentId, shownPage.text);
  // What this run showed of the file (design 2026-12-01 §6.4), in a run whose record has a file not shown: the characters `[from,
  // from + low)` of its text, credited only once a model call that carried this page — or what a cut of it kept — was answered (the
  // worker, runtime/loop.ts `creditAfterCut`; port-impl.ts `credit`), and folded into the record when the reply posts (the union of what
  // was delivered, runtime/context.ts `withReads`). A page that holds no character credits nothing (T4 part 4, item A).
  const credit = scope.creditsFiles && low > 0 ? { credit: { id: attachmentId, from, to: from + low, total: shownPage.next === null ? from + low : null } } : {};
  return { output: shownPage, ...credit };
}
