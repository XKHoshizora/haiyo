import { newBlobKey, type BlobStore } from "../../attachments/blob.ts";
import { CHART_KINDS, CHART_ONLY_TABLES } from "../../attachments/making/chart.ts";
import { protectDelimited } from "../../attachments/making/delimited.ts";
import { DOCX_MIME, PDF_MIME } from "../../attachments/making/document.ts";
import { withoutMarkToken } from "../../attachments/making/mark.ts";
import { picksRows, withoutRows } from "../../attachments/making/sent.ts";
import type { SentFile } from "../../attachments/making/sent-cells.ts";
import type { Picture } from "../../attachments/making/docx.ts";
import { makeFile } from "../../attachments/making/run.ts";
import { isMadeDocument, isTable, madeOf, nameMade, type Made } from "../../attachments/making/store.ts";
import type { GuardWhere } from "../../attachments/making/guard.ts";
import type { MakeJob, MakeQuestion, MakeReply, TypedNumbers } from "../../attachments/making/worker.ts";
import { reencodeImage } from "../../attachments/reencode.ts";
import { COLUMN_TYPES, DECIMALS_MAX, problemLines, TOTAL_KINDS, XLSX_MIME, type Problem, type Table } from "../../attachments/making/table.ts";
import { sanitizeFileName } from "../../attachments/names.ts";
import { discardBlob, holdBlob } from "../../attachments/pending.ts";
import { readTable } from "../../attachments/reading/page.ts";
import { previewOfWritten } from "../../attachments/reading/preview.ts";
import { storeGenerated, type AttachmentQuotas, type Downloadable, type NewAttachment } from "../../attachments/store.ts";
import type { Db, Tx } from "../../db.ts";
import { AppError } from "../../errors.ts";
import type { AttachmentRef } from "../../messages/model.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import { isRecord } from "../../record.ts";
import { guardHit } from "../../vault/verbatim.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import { RunNotRunning, type ToolOutcome } from "../runtime/port.ts";
import { TOOL_MATERIAL } from "../runtime/prompt.ts";
import { FAILED_AS, FILE_NOT_SEEN, isTableName, NO_SUCH_FILE, visibleFile } from "./file.ts";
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
 *    limit — and, as for any file the Agent holds, the Agent and site quotas (`SendScope.quotas`). How many a reply carries: what ONE
 *    message can carry on this site (`SendScope.perMessage`: 1, or an album's 10 — a picture the reply drew counts): past it, said
 *    plainly as that, nothing stored. Nor a count of calls: a call past the message's room is refused before anything is written, and
 *    the reply's rounds are bounded as every reply's are (runtime/loop.ts `LoopGuard`).
 *  - What may go into a file is what may go into the reply's words there. In the Agent's own conversation: anything (its owner is its
 *    only reader). In a group or a social conversation the reply is never shown a vault note, so nothing checks its words for one —
 *    but a file is not a way around that: its name and content are held to the verbatim guard (vault/verbatim.ts `guardHit`) over the
 *    owner's vault notes and this Agent's, and lose the run's delimited labels. An errand's turn and a friend chat's line post only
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
 * `send_file` as a reply whose model may make Office files is offered it (design 2026-12-16 §1; `SITE_MODEL_OFFICE`): a `.xlsx` is written as
 * `sheets` — typed columns and rows, `calc` and `total` for what is calculated — never as content; a `.docx` or `.pdf` as Markdown in
 * `content`; `chart` draws a table's columns in the chat (design 2026-12-23), so that no number of a drawing is typed a second time;
 * `from` names the earlier file it replaces, or the table — made here or sent by somebody (design 2026-12-24) — it draws or adds a column to,
 * whose rows are then never written out; `only` and `without` say which of those rows count (sent.ts), for the model has read them and what was
 * asked. Everything a weak model could get wrong is a word from a list or a key it may leave out.
 */
export const sendFileOfficeSpec: ToolSpec = {
  name: SEND_FILE,
  description:
    "发一个文件：要给出的是一份文件而不是一段聊天文字时用。文件会附在你这条回复里，内容不要再贴一遍。文本类文件（.md、.csv 等）、Word（.docx）和 PDF（.pdf）写 content；Word 和 PDF 的 content 用 Markdown，对话里的图片单独一行写 ![说明](f3)。Excel（.xlsx）写 sheets 不写 content；数字用引号写成文字，单位和货币写在 unit 上；要算的数写 calc，要合计在列上写 total，不要自己算，也不写合计行。要把数字画成图就发 .xlsx 并写 chart。改你做过的文件：先 read_file 读它，改好整个再发，from 写它的编号。给表加列，sheets 只写那一列、不写 rows；别人发来的 .xlsx、.csv 也一样，数由系统取，不要抄；只要一部分行写 only 或 without。PPT 发不了。",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", minLength: 1, maxLength: NAME_MAX, description: "带扩展名的文件名，如 报价.xlsx" },
      content: { type: "string", minLength: 1, description: "文件的完整文字" },
      sheets: {
        type: "array",
        minItems: 1,
        description: "每张表一项",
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
                  type: { type: "string", enum: [...COLUMN_TYPES], description: "number 数字、money 金额：数字加引号；percent 写 “15” 表示 15%；date 写 2026-12-16；source 出处，如 f1 第4行" },
                  unit: { type: "string", description: "如 元、kg" },
                  decimals: { type: "integer", minimum: 0, maximum: DECIMALS_MAX, description: "数字列显示几位小数；有除法的 calc 按它取整" },
                  calc: { type: "string", description: "算这一列：[列名]、数字、+ - * / ( )，如 [单价]*[数量]；累计写 累计([金额])；格子写 null" },
                  total: { type: "string", enum: [...TOTAL_KINDS], description: "sum 合计，avg 平均；百分比只用 avg" },
                },
                required: ["title", "type"],
              },
            },
            rows: { type: "array", description: "每行一个列表，顺序同 columns", items: { type: "array", items: { type: ["string", "number", "null"] } } },
          },
          required: ["columns"],
        },
      },
      chart: {
        type: "object",
        description:
          "要图就写。流水账一笔一行带日期，不要月份列和小计；要相加或算占比的列写 total。画做过的或别人发来的表、换画法：只写 name、from、chart",
        properties: {
          kind: { type: "string", enum: [...CHART_KINDS] },
          labels: { type: "string", description: "名字列或日期列的 title" },
          values: { type: "array", items: { type: "string" }, description: "数字列的 title" },
          by: { type: "string", enum: ["month"], description: "按月合起来" },
        },
        required: ["kind", "labels", "values"],
      },
      from: { type: "string", description: "改或画的文件的编号，如 f5" },
      only: { type: "object", description: "只用 from 里 column 列写着 words 之一的行", properties: { column: { type: "string" }, words: { type: "array", items: { type: "string" } } } },
      without: { type: "array", items: { type: "string" }, description: "去掉 from 里写着这些词的行" },
    },
    required: ["name"],
    additionalProperties: false,
  },
  // (A chart is an extra: one written in any other shape is a chart that is not drawn, and the table goes out all the same. Which rows are wanted
  // is read in every way it may be written, and one that cannot be is told: sent.ts.)
  asWritten: ["chart", "only", "without"],
};

/** Whether a reply with `tools` may draw a chart: then real numbers go into one, and its prompt says so (runtime/prompt.ts). */
export const offersChart = (tools: readonly ToolSpec[]): boolean => tools.some((t) => t.name === SEND_FILE && isRecord(t.parameters.properties) && Object.hasOwn(t.parameters.properties, "chart"));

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
/** An Office file holding what may not be said here: where in it (its kind of text), never what. Nothing of it is sent. */
export const fileNotHere = (where: GuardWhere): string => `这个文件的${GUARD_WHERE_WORDS[where]}里有这里不能说的内容，整个文件没有发，也没有保存。回复里不要提到那些内容；去掉它们再做一次，或者不发这个文件。`;
const GUARD_WHERE_WORDS: Record<GuardWhere, string> = {
  name: "文件名",
  sheet: "表名",
  cell: "格子",
  formula: "算式（calc）",
  link: "链接",
  properties: "标题",
  together: "几个格子合在一起的内容",
  words: "文字",
  caption: "图片说明",
  chart: "图",
};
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
  "表格已经附在你这条回复上，会和这条回复一起显示成一张可以下载的文件卡片，卡片下面有前几行的预览。回复里简单说一句它是什么就行，不要把表再贴一遍；提到表里算出来的数，只用这里 totals 和 calculated 的数，它们就是文件里显示的。这个文件没有图；对方要的是图，就再用 send_file 发一次，只写 name、from（这个文件的编号）和 chart，图会补进同一张卡片。";
/** The same with a chart of it: what it shows is in `chart`, and those numbers may be said too. */
export const CHART_ATTACHED =
  "表格已经附在你这条回复上，会和这条回复一起显示成一张可以下载的文件卡片，卡片下面就是画好的图。回复里说一两句从图里看出什么就行，不要把数再列一遍；提到数，只用这里 chart、totals 和 calculated 的数，它们就是图和文件里显示的。";
/** What to write to be drawn a table that is there already: all of it only where the table itself has to change. */
const CHART_AGAIN = "写 name、from（这个文件的编号）和改好的 chart，不用再写 sheets；原因里说要改表的，才连改好的 sheets 一起写。";
/** No chart came of what was asked, though the table is right: its reason is `chart.why`, and how to ask again. */
export const CHART_NOT_DRAWN =
  `表格已经附在你这条回复上，但是图没有画，原因在 chart 的 why 里。要补上图，就再用 send_file 发一次：${CHART_AGAIN}补上的会放进同一张卡片。没有补上就不要说有图；提到表里算出来的数，只用这里 totals 和 calculated 的数。`;
/** A table with a chart was replaced by one without: a fact, for the person may miss it. */
export const CHART_LEFT_OUT = "原来那个文件有图，这个没有写 chart，所以没有图。还要图，就再用 send_file 发一次，只写 name、from（这个新文件的编号）和 chart。";
const NOTHING_SENT = "没有做新的文件，也没有发。";
/** No new file came of a call that left its rows to the file `from` names: said after the reason. (A model that gives up types the rows itself.) */
export const NOTHING_NEW = `${NOTHING_SENT}不要自己编数写成表，把原因告诉对方。`;
/** `from` is no number of a file. */
export const NO_SUCH_FROM = `${NO_SUCH_FILE}${NOTHING_SENT}from 照抄文件名前面的编号，再发一次。`;
/** `from` was to give the rows, and names a file that holds no table: a document, a picture, a PDF, a text of this same reply. */
export const chartNoTable = (ref: string): string => `${ref} 不是可以取数的表格（.xlsx、.csv 这样的）。${NOTHING_SENT}把表写在 sheets 里再发，要图就带上 chart。`;
/** An earlier table whose chart could not be drawn: the same table is not sent a second time. */
export const chartNotSent = (why: string): string => `${why}没有发新的文件。再发一次：${CHART_AGAIN}`;
/** A Word file or a PDF stored: its number, its pages, what changed. */
export const DOCUMENT_ATTACHED = "文档已经附在你这条回复上，会和这条回复一起显示成一张可以下载的文件卡片，卡片下面有开头几行的预览。回复里简单说一句它是什么就行，不要把内容再贴一遍。";
/** `.xlsx` with `content` and no `sheets`. */
export const TABLE_NEEDS_SHEETS = ".xlsx 不写 content，写 sheets：每张表的 columns（每列 title 和 type）和 rows（每行一个列表）。";
/**
 * What was to be added up, worked out or drawn has no number — or (`unopened`) has some that nobody wrote and that are not out of the table that
 * came with the message, which was never looked at —, and there is a table that may have them: where, before a model makes some up.
 */
export const numbersAreIn = (refs: readonly string[], unopened = false): string =>
  `${unopened ? `rows 里的数没有人写过，对方发来的表（${refs.join("、")}）你又还没有打开：先用 read_file 看它有哪些列，再发一次。` : `要算、要画的格子里一个数都没有。数在已有的表里（${refs.join("、")}）：`}不要抄，也不要自己编。from 写它的编号，列名用它里面的，数由系统取：加列，sheets 只写那一列、不写 rows；只要图，写 chart，不写 sheets。${unopened ? "" : "要的就是空表，就去掉 calc、total、chart 和 from。"}`;
/** Checks failed: nothing stored, nothing charged; the problems follow, each a fact. */
export const TABLE_NOT_MADE = "表格没有做，也没有保存。改好下面这些，再用 send_file 发一次：";
export const DOCUMENT_NOT_MADE = "文档没有做，也没有保存。改好下面这些，再用 send_file 发一次：";
/** A document written as `sheets`. */
export const DOCUMENT_NEEDS_CONTENT = ".docx 和 .pdf 写 content（Markdown），不写 sheets；要表格就在 content 里写表格，或者发 .xlsx。";
/** The making ran out of memory: what it was given is that large, and will be. */
export const TOO_MUCH = "内容太多，这个文件做不出来，没有发。只留要用的那一部分再做。";
/** One is being made already, and as many wait as may: busy, said as such. */
export const MAKING_BUSY = "现在要做的文件太多，这个文件没有做。过一会儿再试。";
/** The built file is larger than one upload may be. */
export const madeTooBig = (bytes: number): string => `文件做出来有 ${Math.ceil(bytes / (1024 * 1024))} MB，超过了一个文件的上限，没有发。分成几个小一点的文件再发。`;
/** `from` named no file the reply can see, or one that is not a file of this kind made here: said beside the file made. */
export const fromUnknown = (ref: string): string => `from 写的 ${ref} 不是这里看得到的、你做过的同类文件，没有和它比较。`;
/** `from` named a file of this same reply: the new one stands in its place, under its number. */
export const fileReplaced = (ref: string): string => `换掉了这条回复里原来的 ${ref}：还是一张卡片，编号也没变。`;
/** The rows came out of a file somebody sent: what became of theirs. */
export const sentUntouched = (ref: string): string => `${ref} 没有动过：这是照它里面的内容新做的一个文件，原来的格式和公式没有带过来。`;
/** What `read` is, where there is something in it. */
export const READ_SAID = "read 写的是数从哪几行来、怎么合在一起的、什么没算进去；会让对方看错结果的，用一句话告诉对方。";
/** `from` named a file somebody sent: there is no structure to compare with. */
export const fromNotMade = (ref: string): string => `${ref} 不是你做的文件，新文件是重新做的，原来的格式没有保留。`;
/** A row the model wrote as its own total matched the rows above it: made a real total, said so. */
/** Cells of a .csv or .tsv that a spreadsheet would read as a formula now start with `'`. */
export const delimitedProtected = (n: number): string => `有 ${n} 个以 = + - @ 这类符号开头的格子前面加了 '，免得被表格软件当成公式。`;
/** A document's picture: each a fact of its own. */
export const pictureUnknown = (ref: string): string => `![…](${ref}) 里的 ${ref} 没有这个文件编号。`;
export const pictureNotSeen = (ref: string): string => `${ref} 现在看不到了，放不进文档。`;
export const pictureNotPicture = (ref: string): string => `${ref} 不是图片，放不进文档。`;
export const pictureUnreadable = (ref: string): string => `${ref} 这张图片读不出来，放不进文档。`;

/** What a run that may send files gives its tool call (port-impl.ts `tool`): the site's limits and the run's own hands. */
export interface SendScope {
  /** How many attachments one message may carry on this site (`Config.attachmentsPerMessage`: 1, or an album's 10). */
  perMessage: number;
  /** The same storage limits as for a picture the Agent draws. */
  quotas: AttachmentQuotas;
  /** The largest one file may be, in bytes (`Config.attachmentMaxBytes`): what a made file may not exceed. */
  maxBytes?: number;
  /**
   * Whether the reply may make Excel, Word and PDF files (`SITE_MODEL_OFFICE`), by whose model it runs on: a site model's or a person's own.
   * Absent: it was offered `sendFileSpec`, and those kinds are refused as any kind it may not send.
   */
  office?: "site" | "provider";
  /** The files of the messages the reply answers whose content its call did not show (`RunFlags.coverage`), by attachment id. */
  unshown?(): readonly string[];
  /** How many files this reply holds already (`RunFlags.files`). */
  held(): number;
  /** The file `id` of this reply (`RunFlags.files`), which no message carries yet, or null for any other. */
  mine(id: string): AttachmentRef | null;
  /** The file of this reply that is called `name`, or null. */
  named(name: string): AttachmentRef | null;
  /** Whether this reply holds a picture, or a call of it is still drawing one (`RunFlags.picture`, `drawing`): it takes one place. */
  pictured(): boolean;
  /** One transaction under the run's locks (as `DrawScope.locked`): the run `running`, else it rejects with `RunNotRunning`. */
  locked<T>(fn: (t: Tx, state: { interrupted: string | null }) => Promise<T>): Promise<T>;
  /**
   * The file was stored: the run's post carries it (`RunFlags.files`). False when the reply had no room for it after all (another call
   * of the same round took the last place while this one was written): the post does not carry it, and the run's end retires it.
   * `instead`: the file of this reply it takes the place of, which is then the one the run's end retires.
   */
  stored(file: AttachmentRef, instead: AttachmentRef | null): boolean;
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
  /** What an answer may weigh (config.ts `resultMaxWeight`). */
  resultMaxWeight: number;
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
  chart?: unknown;
  from?: unknown;
  only?: unknown;
  without?: unknown;
}

/**
 * What a call wants, however it wrote it. With a `chart` the file is a workbook whatever it was called (「销售额.png」), unless it holds a text of
 * its own; and `from` inside the chart is the same as beside it.
 */
export function wantedOf(input: SendInput, name: string, office: boolean): { name: string; from: string } {
  const chart = office ? (input.chart ?? null) : null;
  const from = input.from ?? (isRecord(chart) ? chart.from : undefined);
  const [, stem = "", extension = ""] = /^(.*?)(?:\.([a-z][a-z0-9]{0,7}))?$/is.exec(name) ?? [];
  const text = typeof input.content === "string" && input.content.trim() !== "" && (Object.hasOwn(OFFICE_MIMES, extension.toLowerCase()) || mimeOf(extension) !== null);
  return { name: chart === null || text ? name : `${stem.trim() || "图"}.xlsx`, from: typeof from === "string" ? from.trim() : "" };
}
/**
 * Whether a table a model wrote has no number where it was to have some: in a column worked out of others, or — `asked`: it was to be drawn and is
 * not, or came with the number of a file — in any column of numbers.
 */
export const hollow = (table: Table, asked: boolean): boolean =>
  table.sheets.some(({ columns, rows }) => {
    const empty = columns.filter((_, c) => rows.every((row) => row[c] === null));
    const numbers = columns.filter((c) => ["number", "money", "percent"].includes(c.type));
    return empty.some((c) => c.calc !== undefined) || (asked && numbers.length > 0 && numbers.every((c) => empty.includes(c)));
  });

/** The numbers a model wrote into the columns of `sheets` that hold them, those of a `calc` aside; one in a column of percents as `15%`. */
function* typedIn(sheets: readonly unknown[]): Generator<string> {
  for (const sheet of sheets) {
    if (!isRecord(sheet) || !Array.isArray(sheet.columns) || !Array.isArray(sheet.rows)) continue;
    const typed = sheet.columns.flatMap((c, i) => (isRecord(c) && ["number", "money", "percent"].includes(String(c.type)) && (c.calc ?? "") === "" ? [[i, c.type === "percent" ? "%" : ""] as const] : []));
    for (const row of sheet.rows) if (Array.isArray(row)) for (const [i, sign] of typed) if (typeof row[i] === "number" || (typeof row[i] === "string" && row[i].trim() !== "")) yield `${String(row[i]).trim().replace(/%$/, "")}${sign}`;
  }
}
/** Whether a table written out by a model has a number that stands nowhere in what the run was shown: read out of nothing it was given. */
export const numbersOfNobody = (sheets: readonly unknown[], refs: Pick<RunRefs, "hasNumbers">): boolean => {
  for (const n of typedIn(sheets)) if (!refs.hasNumbers(n)) return true;
  return false;
};
/** The numbers of a table written out by a model that nobody said and no text has: to be looked up in the tables it opened. */
export const numbersToLookUp = (sheets: readonly unknown[], refs: Pick<RunRefs, "hasNumbers">): string[] => [...new Set(typedIn(sheets))].filter((n) => !refs.hasNumbers(n, true));

/** The most files looked at for the table that is meant. */
const IN_REACH_MAX = 20;
/** The numbers of the tables `scope`'s reply can see now — `sent`: that somebody sent; `among`: of these files —, those it has read where there are any. */
async function tablesInReach(deps: Deps, scope: Scope, sent: boolean, among: readonly string[] | null): Promise<string[]> {
  for (const read of [true, false]) {
    const found: string[] = [];
    for (const ref of scope.refs.fileRefs(read).filter((f) => among === null || among.includes(scope.refs.fileOf(f)!)).slice(-IN_REACH_MAX)) {
      const id = scope.refs.fileOf(ref)!;
      if (isTableName((await visibleFile(deps, scope, id))?.name ?? "") && !(sent && (await madeOf(deps.db, id)) !== null)) found.push(ref);
    }
    if (found.length > 0) return found;
  }
  return [];
}
/** The bytes of a table somebody sent, by the one way that asks again who may read it. */
const openTable = (deps: Deps, scope: Scope, attachmentId: string, file: Parameters<typeof readTable>[1], signal: AbortSignal): ReturnType<typeof readTable> =>
  readTable(deps.blobs, file, signal, {
    recheck: () => visibleFile(deps, scope, attachmentId),
    onChild: (code, ms) => deps.log.info({ attachmentId, code, ms }, "send_file: a reading child"),
  });
/** The tables this reply opened, with the numbers `sheets` has beside them, for the worker to look up; null where there are none, or one of them cannot be read now. */
async function typedBeside(deps: Deps, scope: Scope, sheets: readonly unknown[], signal: AbortSignal): Promise<TypedNumbers | null> {
  const opened = scope.refs.fileRefs(false).filter((ref) => scope.refs.opened.has(scope.refs.fileOf(ref)!)).slice(-IN_REACH_MAX);
  const numbers = opened.length === 0 ? [] : numbersToLookUp(sheets, scope.refs);
  const out: TypedNumbers = { numbers, refs: [], files: [], tables: [] };
  for (const ref of numbers.length === 0 ? [] : opened) {
    const id = scope.refs.fileOf(ref)!;
    const file = scope.send?.mine(id) ? null : await visibleFile(deps, scope, id);
    // (One this very reply made is its own numbers again.)
    if (file === null || !isTableName(file.name)) continue;
    const made = await madeOf(deps.db, id);
    if (made !== null && isTable(made)) out.tables.push(made);
    else {
      const got = await openTable(deps, scope, id, file, signal).catch(() => null);
      if (got === null || !got.ok) return null;
      out.files.push({ kind: got.kind, bytes: got.bytes, name: file.name });
    }
    out.refs.push(ref);
  }
  return out.refs.length === 0 ? null : out;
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
export async function sendFileTool(deps: Deps, scope: Scope, input: SendInput, signal: AbortSignal, written?: string): Promise<ToolOutcome> {
  const send = scope.send;
  if (!send || typeof input.name !== "string") return error(UNUSABLE);
  const refused = (by: string, text: string): ToolOutcome => {
    deps.log.info({ metric: "file_refused", by }, "send_file: a file was not sent");
    return error(text);
  };
  const mark = scope.place === "own" ? null : scope.mark;
  const clean = (text: string): string => withoutMarkToken(text, mark);
  const wanted = wantedOf(input, sanitizeFileName(clean(input.name)), send.office !== undefined);
  const { from } = wanted;
  let { name } = wanted;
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
    const out = await store(deps, scope, send, { name, bytes: Buffer.from(content, "utf8"), mime, preview: previewOfWritten({ name, mime }, content) }, signal, fullText, refused);
    if ("output" in out) return out;
    const note = parts.extension === "svg" ? "这张图已附在回复里，会在聊天里直接显示，不用在浏览器里打开。不要再贴图的代码。" : FILE_ATTACHED;
    return { output: { ...(out.ref === null ? {} : { file: out.ref }), note, ...(protectedCells > 0 ? { cells: delimitedProtected(protectedCells) } : {}), ...((input.chart ?? undefined) === undefined ? {} : { chart: CHART_ONLY_TABLES }) } };
  }

  // An Excel, Word or PDF file (design 2026-12-16). The model's input goes to a making worker as it came, with the run's mark and the
  // place's vault notes: its mark taken out, read, checked, calculated, laid out, written, read back and guarded there, under its heap,
  // its deadline and the reply's Stop. Here: only what the service alone knows — the file it replaces, the notes, the files a table
  // cites, a document's pictures.
  const counted = (outcome: string, extra: Record<string, unknown>) =>
    deps.log.info({ metric: "office_checked", kind: office, outcome, model: send.office, ...extra }, "send_file: an Office file was checked");
  const notMade = (problems: readonly Problem[]): ToolOutcome => {
    counted("refused", { checks: [...new Set(problems.map((p) => p.check))], problems: problems.length });
    return { output: { error: office === "xlsx" ? TABLE_NOT_MADE : DOCUMENT_NOT_MADE, problems: problemLines(problems) } };
  };
  const chart = input.chart ?? undefined;
  const items: unknown[] = Array.isArray(input.sheets) ? input.sheets : [];
  // A table that is there already, asked for as a chart and nothing else of it.
  const redrawn = office === "xlsx" && chart !== undefined && from !== "" && (input.sheets === undefined || input.sheets === null || (Array.isArray(input.sheets) && items.length === 0));
  // That, or with columns laid over it: its rows are where they are — stored here, or in a file somebody sent — and never written out by the model.
  const laid = redrawn || (office === "xlsx" && from !== "" && items.some(withoutRows));
  /** Where the numbers are that a table came without, if there is such a place. */
  const pointed = async (sent: boolean, among: readonly string[] | null = null): Promise<ToolOutcome | null> => {
    const there = await tablesInReach(deps, scope, sent, among);
    return there.length > 0 ? notMade([{ check: "empty", text: numbersAreIn(there, among !== null) }]) : null;
  };
  if (office === "xlsx" && !laid && (input.sheets === undefined || input.sheets === null)) return (chart === undefined ? null : await pointed(false)) ?? refused("table_sheets", TABLE_NEEDS_SHEETS);
  // (A table came with what is answered here, and nothing of it was looked at: no number of the model's own can be out of it.)
  const unopened = office === "xlsx" && !laid ? (send.unshown?.() ?? []).filter((f) => !scope.refs.opened.has(f)) : [];
  if (unopened.length > 0 && numbersOfNobody(items, scope.refs)) {
    const there = await pointed(true, unopened);
    if (there !== null) return there;
  }
  if (office !== "xlsx" && input.content === undefined && input.sheets !== undefined) return notMade([{ check: "shape", text: DOCUMENT_NEEDS_CONTENT }]);

  // The file it replaces (`from`): one this reply can see, of the same family, made here.
  let earlier: { ref: string; made: Made } | null = null;
  let fromSaid: string | null = null;
  let again: Table | null = null;
  /** The file somebody sent whose rows are used (design 2026-12-24). */
  let theirs: { id: string; file: Downloadable } | null = null;
  /**
   * The file of this same reply whose place the new one takes: no message holds it, so nobody has seen it, and a second card would only
   * show the mistake. (Not a drawing asked of a table that has one: 「柱状图和饼图各一张」 is two cards.)
   */
  let instead: AttachmentRef | null = null;
  /** Whether a drawing was there before, which a table sent without `chart` leaves behind. */
  let hadChart = false;
  const id = from === "" ? null : scope.refs.fileOf(from);
  const mine = id === null ? null : send.mine(id);
  if (laid) {
    if (id === null) return refused("chart_from", NO_SUCH_FROM);
    const seen = mine === null ? await visibleFile(deps, scope, id) : null;
    const found = mine ?? seen;
    if (found === null) return refused("chart_from", `${FILE_NOT_SEEN}${NOTHING_NEW}`);
    const made = await madeOf(deps.db, id);
    if (made !== null && isTable(made)) {
      again = made;
      hadChart = made.chart !== undefined;
      if (!redrawn && mine === null) earlier = { ref: from, made };
      if (mine !== null && (!redrawn || !hadChart)) instead = mine;
    } else if (made !== null || seen === null || seen.inline || seen.mime === PDF_MIME) return refused("chart_from", chartNoTable(from));
    else theirs = { id, file: seen };
    const same = name.toLowerCase() === sanitizeFileName(found.name).toLowerCase();
    const asked = name;
    if (instead === null && same && mine === null) name = nextName(name);
    // Asked again with other rows, or a column put together another way, under the name of one drawn a moment ago: that one was wrong, and gives its
    // place; and so does one whose numbers the model had written itself, now that they come out of the file.
    const otherwise = picksRows(input) || items.some((i) => isRecord(i) && Array.isArray(i.columns) && i.columns.length > 0);
    for (const called of instead === null ? new Set([name, asked]) : []) {
      const before = send.named(called);
      const drawn = before === null ? null : await madeOf(deps.db, before.id);
      if (instead === null && drawn !== null && isTable(drawn) && (drawn.sent === true ? otherwise && called === name : mine === null)) instead = before;
    }
    if (instead === null && same && mine !== null) name = nextName(name);
  } else if (mine !== null && mine.mime === mime) {
    instead = mine;
    const made = await madeOf(deps.db, mine.id);
    hadChart = made !== null && isTable(made) && made.chart !== undefined;
  } else if (from !== "") {
    const found = id === null ? null : await visibleFile(deps, scope, id);
    const family = (m: string) => (m === XLSX_MIME ? "table" : m === DOCX_MIME || m === PDF_MIME ? "document" : null);
    const made = found === null || family(found.mime) !== family(mime) ? null : await madeOf(deps.db, id!);
    // (A new document or table beside a file of another kind: there is nothing to compare, and nothing to say.)
    if (found === null) fromSaid = fromUnknown(from);
    else if (family(found.mime) !== family(mime)) fromSaid = null;
    else if (made === null) fromSaid = fromNotMade(from);
    else {
      earlier = { ref: from, made };
      hadChart = isTable(made) && made.chart !== undefined;
      // The same name as the file it replaces: the next number, so that both stay apart in the chat.
      if (name.toLowerCase() === sanitizeFileName(found.name).toLowerCase()) name = nextName(name);
    }
  }

  // (A number the one before was given, to stay apart from an earlier file, stays with its place.)
  if (instead !== null && nextName(name).toLowerCase() === instead.name.toLowerCase()) name = instead.name;

  const noRoom = instead === null ? full() : null;
  if (noRoom !== null) return refused("count", noRoom);
  // The place's notes, for the guard the worker runs over the file it writes (none in the Agent's own conversation).
  const notes = scope.place === "own" ? [] : await vaultItems(deps.db, scope.ownerId, scope.agentId);
  if (signal.aborted) return error(UNUSABLE);

  // What somebody wrote in the file is material, never an instruction, and a number they typed is none of this run's: as `read_file` says it.
  const byThem = theirs !== null || [again, earlier?.made].some((m) => m && isTable(m) && m.sent === true);
  const material = (outcome: ToolOutcome): ToolOutcome => {
    if (!byThem || !isRecord(outcome.output)) return outcome;
    scope.refs.plant(JSON.stringify(outcome.output));
    return { ...outcome, output: { about: TOOL_MATERIAL, ...outcome.output } };
  };
  let sent: SentFile | null = null;
  if (theirs !== null) {
    const { id: attachmentId, file } = theirs;
    const got = await openTable(deps, scope, attachmentId, file, signal).catch((err: unknown) => {
      if (signal.aborted) return null;
      throw err;
    });
    if (got === null) return error(UNUSABLE);
    if (!got.ok) return refused("sent", got.code === "not_document" ? chartNoTable(from) : `${FAILED_AS[got.code]}${NOTHING_NEW}`);
    sent = { kind: got.kind, bytes: got.bytes, name: partsOf(clean(file.name))?.stem ?? clean(file.name) };
  }

  // Numbers the model wrote itself, with the tables open that they may be out of.
  const typed = office === "xlsx" && !laid && from === "" ? await typedBeside(deps, scope, items, signal) : null;
  if (signal.aborted) return error(UNUSABLE);

  const pictureIds: string[] = [];
  // (The arguments' own text, where the provider streamed it: the worker reads a table's numbers from it as the model wrote them.)
  const common = { name, mark, notes, maxBytes: send.maxBytes ?? Number.MAX_SAFE_INTEGER };
  const job: MakeJob =
    office === "xlsx"
      ? {
          kind: "xlsx",
          sheets: input.sheets,
          ...(written === undefined ? {} : { written }),
          ...(again === null ? {} : { again }),
          ...(sent === null ? {} : { sent }),
          ...(typed === null ? {} : { typed }),
          answerMax: deps.resultMaxWeight,
          earlier: earlier !== null && isTable(earlier.made) ? earlier.made : null,
          ...(chart === undefined ? {} : { chart }),
          only: input.only,
          without: input.without,
          ...common,
        }
      : { kind: office, content: input.content, earlier: earlier !== null && isMadeDocument(earlier.made) ? earlier.made.content : null, ...common };
  const ask = (q: MakeQuestion, ended: AbortSignal): Promise<MakeReply> =>
    q.kind === "table" ? answerTable(deps, scope, q, clean, ended) : answerDocument(deps, scope, q, pictureIds, AbortSignal.any([signal, ended]));
  const built = await makeFile(job, signal, ask).catch((err: unknown) => {
    if (signal.aborted) return null;
    throw err;
  });
  if (built === null) return error(UNUSABLE);
  // (Withdrawn, or its reader gone, while the file was made: nothing of it is sent, or told, after that; of one made here before no more than of one sent.)
  if (id !== null && mine === null && (theirs ?? again ?? earlier) !== null && (await visibleFile(deps, scope, id)) === null) return refused("sent", `${FILE_NOT_SEEN}${NOTHING_NEW}`);
  const said = built.ok && isRecord(built.said.chart) ? built.said.chart : null;
  if (office === "xlsx" && !laid && (built.ok ? isTable(built.made) && hollow(built.made, said?.drawn === null || (from !== "" && earlier === null && instead === null)) : built.why === "problems" && built.problems.some((p) => p.check === "empty"))) {
    const there = await pointed(true);
    if (there !== null) return there;
  }
  if (!built.ok) {
    if (built.why === "problems") return material(notMade(built.problems));
    if (built.why === "vault") {
      counted("refused", { checks: ["vault"], where: built.where, problems: 1 });
      return refused("vault", fileNotHere(built.where));
    }
    if (built.why === "busy") return refused("busy", MAKING_BUSY);
    if (built.why === "too_big") {
      counted("refused", { checks: ["size"], problems: 1 });
      return refused("size", madeTooBig(built.size));
    }
    // (Somebody's sheet may be more than the making has time for: that is the sheet's size, and no trouble of ours to try again.)
    if (built.why === "timeout" && theirs !== null) return refused("slow", `${FAILED_AS.timeout}${NOTHING_NEW}`);
    if (built.why === "memory") return refused("size", TOO_MUCH);
    // Ours to mend, never the model's: one line, how it ended.
    deps.log.error({ outcome: built.why, kind: office }, "send_file: an Office file could not be made");
    return error(FILE_NOT_STORED);
  }
  // A document's pictures are the attachments the service found for it, in order.
  const made: Made = isMadeDocument(built.made) ? { ...built.made, pictures: pictureIds } : built.made;
  if (redrawn && (!isTable(made) || made.chart === undefined)) return material(refused("chart", chartNotSent(typeof said?.why === "string" ? said.why : "")));
  const out = await store(deps, scope, send, { name, bytes: built.bytes, mime }, signal, fullText, refused, { beside: (t, stored) => nameMade(t, stored, made, built.preview), instead });
  if ("output" in out) return out;
  counted("made", { ...built.counts, ...(laid ? { [redrawn ? "drawn" : "laid"]: theirs !== null ? "sent" : instead === null ? "earlier" : "same_reply" } : {}), ...(built.pages === undefined ? {} : { pages: built.pages }) });
  /** The number of the place the new file took, as the model writes it. */
  const placeOf = (ref: string | null): string => ref?.replace(/[〔〕]/g, "") ?? from;
  const changes = fromSaid ?? (theirs !== null ? `${sentUntouched(from)}${instead === null ? "" : fileReplaced(placeOf(out.ref))}` : null) ?? (instead !== null ? fileReplaced(placeOf(out.ref)) : null) ?? (earlier !== null && built.changes !== null ? `比 ${earlier.ref}：${built.changes.join("；")}。` : null);
  const note = office !== "xlsx" ? DOCUMENT_ATTACHED : said === null ? TABLE_ATTACHED : said.drawn === null ? CHART_NOT_DRAWN : CHART_ATTACHED;
  // (The numbers of single rows come last: an answer that is too long is cut at its end, runtime/loop.ts `cutResult`.)
  const { calculated, ...told } = built.said;
  return material({
    output: {
      ...(out.ref === null ? {} : { file: out.ref }),
      name,
      ...told,
      ...(built.pages === undefined ? {} : { pages: built.pages }),
      ...(changes === null ? {} : { changes }),
      ...(chart !== undefined && office !== "xlsx" ? { chart: CHART_ONLY_TABLES } : {}),
      ...(chart === undefined && hadChart ? { chart: CHART_LEFT_OUT } : {}),
      note: built.said.read === undefined ? note : `${note}${READ_SAID}`,
      ...(calculated === undefined ? {} : { calculated }),
    },
  });
}

/** The most cited files a table's source cells are named by (their names, and what this reply read of them). */
const CITED_MAX = 20;

/** The worker's question for a table: the files its source cells cite — each one's name, and what this reply read of it. */
async function answerTable(deps: Deps, scope: Scope, q: Extract<MakeQuestion, { kind: "table" }>, clean: (s: string) => string, ended: AbortSignal): Promise<MakeReply> {
  const names: Record<string, string> = {};
  const read: Record<string, string> = {};
  for (const f of q.cited.slice(0, CITED_MAX)) {
    // (The making is over — stopped, out of time —: nothing more is looked up.)
    if (ended.aborted) break;
    const id = scope.refs.fileOf(f);
    const found = id === null ? null : await visibleFile(deps, scope, id);
    if (found === null) continue;
    names[f] = clean(found.name);
    const text = scope.refs.readText(f);
    if (text !== null) read[f] = text;
  }
  return { kind: "table", names, read };
}

/** The longest side a picture in a document is given (pixels): more than either writer shows it at, never the original's size. */
const PICTURE_LONG_SIDE = 1600;

/**
 * The worker's question for a document: its pictures — each one the reply could show today (`visibleFile`, as `read_file` asks) and a picture, shrunk and re-encoded here (attachments/reencode.ts).
 * The pictures' attachments go into `ids`, in order.
 */
async function answerDocument(deps: Deps, scope: Scope, q: Extract<MakeQuestion, { kind: "document" }>, ids: string[], signal: AbortSignal): Promise<MakeReply> {
  const problems: Problem[] = [];
  const pictures: Picture[] = [];
  for (const ref of q.pictures) {
    if (signal.aborted) break;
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
  return problems.length > 0 ? { kind: "document", problems } : { kind: "document", pictures };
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
 * `instead`: the file of this reply it takes the place and the number of.
 */
async function store(
  deps: Deps,
  scope: Scope,
  send: SendScope,
  file: { name: string; bytes: Buffer; mime: string; preview?: NewAttachment["preview"] },
  signal: AbortSignal,
  fullText: string,
  refused: (by: string, text: string) => ToolOutcome,
  { beside, instead = null }: { beside?: (t: Tx, attachmentId: string) => Promise<void>; instead?: AttachmentRef | null } = {},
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
      const ref = await storeGenerated(t, { conversationId: scope.conversationId, uploaderId: scope.agentId, blobKey, name: file.name, size: file.bytes.length, mime: file.mime, preview: file.preview }, send.quotas, false);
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
  if (!send.stored(stored, instead)) return refused("count", fullText);
  if (instead !== null) scope.refs.refile(instead.id, stored.id);
  deps.log.info({ metric: "file_sent", bytes: file.bytes.length }, "send_file: a file was stored for its reply");
  // Its number in the run (no message holds it yet, so the number cites nothing), as a picture's.
  return { ref: scope.refs.file(stored.id, { conversationId: scope.conversationId, seq: 0 }) };
}
