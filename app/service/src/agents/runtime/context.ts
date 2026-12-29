import { CALL_ATTACHMENT_MAX_BYTES } from "../../attachments/limits.ts";
import { IMAGE_TOKENS, pdfTokens } from "../../metering/prices.ts";
import { CONTEXT_HEADROOM, estimateTokens, lastToWeight, TOOL_TEXT_FACTOR, weight, weightWithin } from "../../metering/tokens.ts";
import type { AttachmentCoverage, CoverageItem, CoverageReason } from "../../messages/model.ts";
import type { ModelCall, Part, ReplayCall, ReplayResult, TurnPart } from "../../models/gateway.ts";
import { characters as countCharacters, stripUnsafeText } from "../../schemas.ts";
import { notePart } from "./beside.ts";
import { type Day, DayCost, dayLines } from "./days.ts";
import { systemTokens, type SystemText } from "./prompt.ts";

/**
 * What the model is shown (spec 6.5 "发给模型的内容"; README "Agents and runs"), as pure functions: the budget, how a
 * message becomes parts, what of a file is text, and which turns and attachment contents fit. The queries and blob
 * reads that feed them are in `src/agents/context.ts`, outside the runtime (they need the database and the blob store).
 */

/** Characters of a quoted message shown before the quoting one. */
export const QUOTE_MAX_CHARS = 200;
/** The largest image shown to a model as an image. */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** The image formats shown to a model as images: those all four protocols take. Others (GIF) are shown by name. */
export const MODEL_IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
/**
 * Tokens the conversation must have at least for a call to be made: the owner's newest message whole, or this many of
 * it, whichever is fewer. Less, and the run fails `context_too_small` instead of answering a fragment.
 */
export const MIN_CONVERSATION_TOKENS = 200;
/** Images one call shows at most: the newest. */
export const IMAGES_PER_CALL = 10;
/** The largest PDF handed to a model that reads PDFs. */
export const PDF_MAX_BYTES = 10 * 1024 * 1024;
/** Characters of one file shown as text at most. */
export const FILE_MAX_CHARS = 100_000;
/** Characters of files shown as text in one call at most. */
export const CALL_FILE_MAX_CHARS = 200_000;
/**
 * Bytes of attachments one call holds at most — images, PDFs and files' text together (four images of 5 MiB, or two
 * PDFs of 10 MiB, fill it). With `AGENT_MAX_RUNS_IN_FLIGHT` replies at once, and up to about five copies of what a call
 * sends at its peak (the bytes, their base64 text, the request body holding it, its encoded bytes), this bounds the
 * memory replies take for attachments: 8 × 20 MiB × 5, about 800 MiB, at the default.
 */
export { CALL_ATTACHMENT_MAX_BYTES };
/** Each binary part is padded separately. No need to allocate its base64 to measure it. */
const base64Bytes = (bytes: number): number => 4 * Math.ceil(bytes / 3);
/** UTF-8 takes at most this many bytes per character: reading 4 × n bytes yields at least n characters of a text. */
export const UTF8_MAX_BYTES_PER_CHAR = 4;
/** Ends a file's text that was cut. */
export const CUT_MARK = "…（已截断）";
/** Starts the newest message's text when it alone was over the budget and lost its beginning. */
export const CUT_FRONT = "…";

/**
 * A file message's attachment, as the message names it. `image`: one the site shows as a picture (PNG, JPEG, WebP, GIF).
 * `ref`: its number in a reply offered tools (agents/tools/refs.ts), which its label then carries; none otherwise.
 */
export interface ContextAttachment {
  id: string;
  name: string;
  image: boolean;
  audio?: true;
  /** Only an earlier recording, by the record of this Agent's posted answer. A missing record cannot tell us whether the Agent got the audio. */
  audioHistory?: "sent" | "omitted" | "unknown";
  ref?: string;
  /**
   * A numbered picture's place in what the reply answers (agents/context.ts `toAttachment`; pictures-see-pictures, 2026-12-09): one OF
   * THE MESSAGE BEING ANSWERED (`answered`), or one of a message someone quoted (`quoted`). Its label says so (`attachmentLabel`), so
   * that the model reads which numbers this request brought, apart from every older picture's. Absent: any other file, and every
   * label without a number.
   */
  of?: "answered" | "quoted";
  /**
   * Sent alone, it says as an album's file does that the model cannot take its kind (`notShownSuffix`), so that nobody is asked to send it
   * again and nothing is made up about it. A group of Agents alone says so: no tool there takes a picture by its number.
   */
  saysWhy?: true;
}

/**
 * One round of an earlier reply's tool use as it returns in history (agents/replay.ts `replayOf`; harness design §3): its
 * calls, then their placeholder results.
 */
export interface ReplayRound {
  calls: ReplayCall[];
  results: ReplayResult[];
  /** The dated state may omit the labels only when this call actually fits. */
  cardSeq?: number;
  /** The reply ended with words and this call together, with no later answering round. */
  terminal?: true;
  /** The errand whose reports one of its results gives (agents/replay.ts `AskedFacts`). */
  reported?: string;
}

/** One message as it may be shown: the owner's as `user`, the Agent's as `assistant`. */
export interface ContextEntry {
  role: "user" | "assistant";
  /** The day it was said on (runtime/days.ts), on what stands on the input side alone: written before it where that day begins. Absent: none is said of it. */
  day?: Day;
  /**
   * An album (two files or more) in a group: the speaker's label (agents/context.ts `labelledEntry`), shown first, before its
   * files (design 2026-12-01 §6.2). A message with one file or none carries its label at the start of `text`, as before albums.
   * Of a forwarded one, in any conversation, also what says whose it is (messages/forwarded.ts `forwardForModel`).
   */
  lead?: string;
  /** The quote (`> ` lines) and the message's own text or caption; may be empty when there is an attachment. */
  text: string;
  /**
   * Older words to put before `text` for this call alone, in the same part (agents/context.ts `olderWords`; messages/passages.ts): only
   * where what is left once everything else is placed holds them, so weighed nowhere before (`ContextPlan.build`), and never before a message
   * that is cut. They are nobody's now, so what asks who said `text` leaves them out (agents/given.ts).
   */
  before?: string;
  /** It holds words of somebody who is neither the Agent nor its owner: a line of theirs, or the owner's quoting one (agents/given.ts). */
  others?: true;
  /**
   * The message's files in the sender's order (messages/model.ts `attachmentsOf`): two or more make an album. Absent: `attachment`
   * (`filesOf`).
   */
  attachments?: readonly ContextAttachment[];
  /** Its one file, as entries were written before albums (read only when `attachments` is absent: `filesOf`). */
  attachment?: ContextAttachment | null;
  /** A message with files: its seq and sender, which the run's coverage record names (`ContextPlan.coverage`). */
  source?: { seq: number; senderId: string };
  /**
   * An Agent's reply that looked something up, in a plan offered the tools it called (agents/context.ts `loadPage`): its
   * rounds, returned before its text (`ContextPlan.build`), kept or left out with it. Absent: none (every other entry).
   */
  replay?: ReplayRound[];
  /** Keep the full fact in the budget. The call it describes can fall outside the final window. */
  cardFact?: { seq: number; brief: string };
  /** A delivery without a replay. Count it with its reply even when the reply had no words. It belongs on the input
   * side of the exchange, never in the Agent's speech (agents/replay.ts, withDeliveries). */
  receipt?: string;
  /** A fact correcting the preceding answer. Keep and cost it with that answer, so trimming
   * older turns can neither detach the fact nor leave the claim as an example of success. */
  after?: string;
  /**
   * An Agent's acknowledgement (agents/context.ts `loadPage`, a plan that replays): right before an entry with a replay it
   * is sent at the head of that answer's turn, after the last result, not before the first call (`ContextPlan.build`), so
   * that a lookup has no preface to copy. A terminal card is part of the answer itself (harness
   * design §3).
   */
  ack?: true;
  /**
   * A call of the reply's assignment when it answers two or more (agents/context.ts `loadPage`; T2 fix 1, F11): kept whatever else is
   * left out — cut from the front to what the budget holds when it does not fit whole (`ContextPlan`).
   */
  pinned?: true;
  /**
   * Words somebody forwarded (messages/forwarded.ts `forwardForModel`), where the entry does not fit whole: `head`, what says whose they are
   * (its speaker's label with it), then the end of `rest`. The words never stand without their head. Absent: it is cut as any text is.
   */
  cut?: { head: string; rest: string };
  /**
   * The turn a new Agent's greeting answered (agents/context.ts `loadPage`; fix round, review #6): what is so, in the system's voice — no
   * message of anyone's, so never "something to answer" (`hasOwnerTurn`). Absent on every other entry.
   */
  created?: true;
  /**
   * The last entry, a word of the system's about the message being answered (agents/friends/said-before.ts `yourTurn`). Its room is set
   * aside and nothing else changes: the newest message is still the one somebody wrote (`ContextPlan`, `holdsNewest`). What it holds is
   * the words alone, with nothing to say whose they are, for a model that is given them as the system's (models/gateway.ts `asSystem`).
   */
  closes?: string;
}

/** What an attachment is shown as instead of its name: an image, a PDF, or the text of a file (cut already). */
export type AttachmentContent =
  | Omit<Extract<Part, { type: "audio" }>, "label">
  | { type: "image"; mime: string; data: Uint8Array }
  | { type: "pdf"; data: Uint8Array; pages?: number }
  /** `table`: one `send_file` takes a table out of (`TABLE_WORDS`). */
  | { type: "text"; text: string; chars: number; cut?: boolean; table?: true };

/** What a numbered picture's label calls it, by its place in what the reply answers (`ContextAttachment.of`). */
const PICTURE_OF = { answered: "这次发来的图片", quoted: "引用的图片" } as const;

/**
 * `[图片：name]` or `[文件：name]`: an attachment shown by its name; with its number in a reply offered tools,
 * `[图片 〔f2〕：name]` or `[文件 〔f1〕：name]` (what the file tool and `generate_image` are called with). A numbered picture of the
 * message being answered reads `[这次发来的图片 〔f2〕：name]`, one of a quoted message `[引用的图片 〔f1〕：name]` (`ContextAttachment.of`).
 */
export const attachmentLabel = (a: Pick<ContextAttachment, "name" | "image" | "ref" | "of">): string =>
  `[${a.image ? (a.of !== undefined && a.ref !== undefined ? PICTURE_OF[a.of] : "图片") : "文件"}${a.ref === undefined ? "" : ` ${a.ref}`}：${a.name}]`;

/** An entry's files (`ContextEntry.attachments`, else its one `attachment`), in the sender's order. */
export const filesOf = (e: Pick<ContextEntry, "attachments" | "attachment">): readonly ContextAttachment[] => e.attachments ?? (e.attachment ? [e.attachment] : []);

/** Whether an entry is an album: two files or more (design 2026-12-01 §2). One file or none is shown as before albums. */
export const isAlbumEntry = (e: Pick<ContextEntry, "attachments" | "attachment">): boolean => filesOf(e).length > 1;

/** What the model is told after an album's file it was not shown, by why (design §6.3): the label's suffix (`notShownSuffix`). */
const NOT_SHOWN: Readonly<Record<CoverageReason, string>> = {
  budget: "这次放不下",
  call_bytes: "超出一次能看的总量",
  images_max: "超出一次能看的图片张数",
  image_size: "图片超过 5 MB",
  image_format: "这种图片格式看不了",
  no_vision: "你用的模型看不了图片，重发也一样",
  pdf_size: "PDF 超过 10 MB",
  no_pdf: "你用的模型读不了 PDF，重发也一样",
  pdf_locked: "这个 PDF 是加密的，打不开",
  pdf_refused: "这个 PDF 这次没能打开",
  no_audio: "本轮未附上这段录音",
  audio_format: "不支持这种音频格式",
  audio_size: "音频超过本次附件大小上限",
  audio_length: "音频时长未知或超限",
  text_budget: "文字超出一次能读的总量",
  not_text: "内容不是文字",
  // Never in a label: such a file's says how to open it (`OPEN_FIRST`), or carries the mark alone. Here for the record's type only.
  not_opened: "这次没有打开",
  read_failed: "暂时读不出来",
  // Never in a label: such a file is not named to the model at all (agents/context.ts `loadPage`); here for the record's type only.
  not_visible: "发在新成员进群之前",
};

/** After an album's file the model was not shown: `（未展示：why）` (`ALBUM_NOTE` says what it means). */
export const notShownSuffix = (reason: CoverageReason): string => `（未展示：${NOT_SHOWN[reason]}）`;

/**
 * After an album's file the model was not shown, when the budget leaves no room to say why (`notShownSuffix`): the mark alone. Neither
 * is reserved: an album's file is planned at its label alone (`nameText`, what its fallback rendering costs), and once every content is
 * placed, what is left marks each file not shown, then says why where it holds that too (`ContextPlan.build`), so the call never goes
 * over its budget and no budget that holds the album's labels is refused.
 */
export const NOT_SHOWN_MARK = "（未展示）";

/**
 * After a file the call shows by name alone while the reply's `read_file` reaches it: that its text is not here, and the tool. Said of
 * every such file, in an album or alone, and never "not shown" (`notShownSuffix`): told of a workbook that its content is no text and that it
 * has not seen it, a model believes it is out of reach and answers from the other files (GPT-6 Luna, 2026-12-22). `OPEN_FIRST`: one of the
 * messages the reply answers — whoever sends files, with a word or without, wants them looked at. `OPEN_WANTED`: any other, so that an old
 * file is not read again for every answer after it.
 */
export const OPEN_FIRST = "（这里只有文件名，先用 read_file 读内容）";
export const OPEN_WANTED = "（这里只有文件名，要看内容就用 read_file 读）";
type OpenNote = typeof OPEN_FIRST | typeof OPEN_WANTED;
/**
 * After a CSV whose words the call shows, in a reply that may make a table: no `read_file` is needed of it, and so its answer never says what to
 * do with its numbers (tools/file.ts `SENT_TABLE_NOTE`). Without it a model adds them up, or types them, itself.
 */
export const TABLE_WORDS = "（要加总、画图或加一列，就用 send_file：from 写这个编号，不写 rows；数由系统算）";

/**
 * What stands in a PDF's place in a request made again without it, after the vendor refused the one that carried it (models/gateway.ts
 * `instead`), and in every later one, which is made without it at once.
 */
export const PDF_NOT_OPENED = notShownSuffix("pdf_refused");

/** After a file whose very content the call shows once already, at `label`: `where` it is from here (`ContextPlan.sameAs`). */
export const sameFileNote = (where: "上面" | "下面", label: string): string => `（和${where}的${label}是同一份文件，内容只在那里）`;

/**
 * The one sentence a system text gains when the call shows an album (agents/context.ts `loadContext`; design §6.2): what the
 * suffix after a file means. A call without an album is sent exactly the system text it was before albums.
 */
export const ALBUM_NOTE = "附件后若注明“未展示”，说明你没有看到它的内容，不要猜测。";

/**
 * What an attachment is planned at by name: its label — an album's too, which is what its file costs at least, shown or not (a mark or
 * a reason after it is added only from what is left: `ContextPlan.build`).
 */
// Reserve the fact along with the name, even when the plan can afford no optional album notes.
// An earlier recording never travels again. Say that it was heard in its own turn, and why only the name is
// here now: told merely that it "was sent then", the real model took its own right answer for an invention when
// asked whether it had heard the clip (GPT-6.3 Astra, 2026-12-16: 8 of 8; with these words 2 of 24). Said only
// of a clip that went with the answer it got. A current recording still needs the name-only label for a refusal.
const AUDIO_LABEL = {
  sent: "（你在收到它的那一轮听过这段录音；音频只随那一轮发送，这里只留文件名）",
  omitted: "（本轮仅收到文件名，未收到音频内容）",
  unknown: `（${NOT_SHOWN.no_audio}）`,
};
const nameText = (a: ContextAttachment): string => attachmentLabel(a) + (a.audio ? AUDIO_LABEL[a.audioHistory ?? "omitted"] : "");

/** An album's text parts besides its files: its lead, and its quote and caption (`text`); either may be empty. */
const albumTexts = (e: ContextEntry): string[] => [e.lead ?? "", e.text];

/**
 * Tokens the conversation may take: of what the model's context leaves beside its output limit, the system text (as
 * `systemTokens` counts its parts at `ratio`) and `reserved`, all but `CONTEXT_HEADROOM` of it, rounded down — the one
 * place the headroom is kept. `ratio`: what the context is planned at (metering/tokens.ts `planRatio`), which every count
 * of the plan uses too. `reserved`: tokens the call sends besides the system text and the conversation, at that ratio (a
 * reply's tool definitions and what providers add around them, agents/port-impl.ts `begin`); none by default.
 */
export function contextBudget(contextTokens: number, maxOutputTokens: number, system: Pick<SystemText, "rest" | "passage">, ratio = 1, reserved = 0): number {
  return Math.floor((contextTokens - maxOutputTokens - systemTokens(system, ratio) - reserved) * (1 - CONTEXT_HEADROOM));
}

/** The first `QUOTE_MAX_CHARS` characters of a quoted message, each line as `> line`. */
export function quoteLines(quoted: string): string {
  return Array.from(quoted)
    .slice(0, QUOTE_MAX_CHARS)
    .join("")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/**
 * A message's text as shown: what it quotes (`quoteLines`), if anything, then its own text. `files`: the labels of the quoted message's
 * numbered files shown after its text (agents/context.ts `loadPage`), each a quote line of its own, never cut — a number is whole or absent.
 */
export function entryText(own: string, quoted: string | null, files: readonly string[] = []): string {
  const quote = [...(quoted === null ? [] : [quoteLines(quoted)]), ...files.map((label) => `> ${label}`)].join("\n");
  if (quote === "") return own;
  return own === "" ? quote : `${quote}\n${own}`;
}

/**
 * THE text a part is weighed as (harness design §3, Holds): a text part its text; an earlier reply's call
 * `{"id","name","input"}` and its result `{"id","name","output"}` as JSON — what the wire carries of them, and more; null
 * for an image or a PDF, which are counted at their constants instead. The plan (`partTokens`), admission (port-impl.ts
 * `begin`) and the worker's holds (worker.ts `toolReply`) all weigh a call's turns by it, so a replay is held as it is
 * planned, once.
 */
export function partText(p: TurnPart): string | null {
  switch (p.type) {
    case "text":
      return p.text;
    case "tool-call":
      return JSON.stringify({ id: p.id, name: p.name, input: p.input });
    case "tool-result":
      return JSON.stringify({ id: p.id, name: p.name, output: p.output });
    default:
      return null;
  }
}

/**
 * Tokens a part is counted as (metering/tokens.ts, prices.ts): a text its weight times `ratio` (the plan's); a replayed
 * call or result its `partText` at `ratio` times `TOOL_TEXT_FACTOR`, as every tool text is planned; an image
 * `IMAGE_TOKENS`, a PDF `pdfTokens` (by its pages, where they are known) — constants, at any ratio.
 */
export function partTokens(p: TurnPart, ratio = 1): number {
  switch (p.type) {
    case "text":
      return estimateTokens(p.text, ratio);
    case "tool-call":
    case "tool-result":
      return estimateTokens(partText(p)!, ratio * TOOL_TEXT_FACTOR);
    case "audio":
      return p.windowTokens;
    case "image":
      return IMAGE_TOKENS;
    case "file":
      return pdfTokens(p.data.length, p.pages ?? null);
  }
}

/** The parts of an entry's replay, in the order they are sent. */
const replayParts = (e: ContextEntry): TurnPart[] => (e.replay ?? []).flatMap((r) => [...r.calls, ...r.results]);

/** The attachment's part: its content. */
function attachmentPart(a: ContextAttachment, content: AttachmentContent): Part {
  switch (content.type) {
    case "audio":
      return { ...content, label: nameText(a) };
    case "image":
      return { type: "image", mime: content.mime, data: content.data };
    case "pdf":
      return { type: "file", mime: "application/pdf", name: a.name, instead: attachmentLabel(a) + PDF_NOT_OPENED, data: content.data, ...(content.pages === undefined ? {} : { pages: content.pages }) };
    case "text":
      return labelPart(a, content, `\n${content.text}`);
  }
}
/** The label of a file whose content follows it: in a part of its own, or, `then`, in this one. */
function labelPart(a: ContextAttachment, content: AttachmentContent, then = ""): Part {
  const table = content.type === "text" && content.table === true;
  return { type: "text", text: `${attachmentLabel(a)}${table ? TABLE_WORDS : ""}${then}`, ...(table ? { whenNoTools: attachmentLabel(a) + then } : {}) };
}

/**
 * A file not shown: its name, and what `ContextPlan.noteNotShown` had room to say of it (`note`). A note that names `read_file` is not said
 * in a request that sends no tools: the name is then followed by `bare`.
 */
const namePart = (a: ContextAttachment, note: string, bare: string): Part => ({
  type: "text",
  text: nameText(a) + note,
  ...(note === OPEN_FIRST || note === OPEN_WANTED ? { whenNoTools: nameText(a) + bare } : {}),
});

/**
 * A message's one file as it is shown: its name (`namePart`), or its content (`attachmentPart`) — and, a picture sent as image content
 * in a reply offered tools, its numbered label in a text part right before it: an image part carries no number, and a picture the model
 * may list (`generate_image`'s `images`) is listed by the number it reads where the picture is shown (pictures-see-pictures, 2026-12-09:
 * a picture without one was picked by guessing a number). A PDF the same: told to cite a file by the number before its name, a model that
 * was shown neither wrote about the missing number (2026-12-27). Without a number: the content alone.
 */
function fileParts(a: ContextAttachment, content: AttachmentContent | null, note = ""): Part[] {
  if (content === null) return [namePart(a, note, "")];
  const part = attachmentPart(a, content);
  if (a.ref === undefined || (part.type !== "image" && part.type !== "file")) return [part];
  // (Its label stands before it already.)
  return [{ type: "text", text: attachmentLabel(a) }, part.type === "file" ? { ...part, instead: PDF_NOT_OPENED } : part];
}

/**
 * An album's file as it is shown (design §6.2): a text part with its label, then its content as a part of its own — an image, a PDF
 * or the file's text — or, not shown, its name (`namePart`).
 */
function albumFileParts(a: ContextAttachment, content: AttachmentContent | null, note = ""): Part[] {
  if (content === null) return [namePart(a, note, NOT_SHOWN_MARK)];
  const label = attachmentLabel(a);
  if (content.type === "audio") return [{ type: "text", text: label }, { ...content, label: AUDIO_LABEL.omitted }];
  const part = content.type === "text" ? { type: "text" as const, text: content.text } : attachmentPart(a, content);
  // (Its label stands before it already.)
  return [labelPart(a, content), part.type === "file" ? { ...part, instead: PDF_NOT_OPENED } : part];
}

/**
 * Tokens the message takes at least, planned at `ratio`: its text, its attachment's name, and its replay (one unit with it). An
 * album: its mandatory part (design §6.2) — its lead, every file's label with its number (`nameText`: what each file costs at least,
 * shown or not), its quote and its whole caption.
 */
export function minimalTokens(e: ContextEntry, ratio = 1): number {
  const files = filesOf(e);
  const own = isAlbumEntry(e)
    ? albumTexts(e).reduce((n, s) => n + estimateTokens(s, ratio), 0) + files.reduce((n, a) => n + estimateTokens(nameText(a), ratio), 0)
    : estimateTokens(e.text, ratio) + (files[0] ? estimateTokens(nameText(files[0]), ratio) : 0);
  return own + (e.after ? estimateTokens(e.after, ratio) : 0) + (e.receipt ? estimateTokens(e.receipt, ratio) : 0) + replayParts(e).reduce((n, p) => n + partTokens(p, ratio), 0);
}

/** The newest message of a call, the tokens it takes whole, and those beside it: the system's last word (`ContextEntry.closes`), and the line that says its day. */
function newestOf(entries: readonly ContextEntry[], ratio: number): { newest: ContextEntry; whole: number; beside: number } | null {
  const last = entries.at(-1);
  const newest = entries.findLast((e) => e.role === "user" && !e.closes);
  if (newest === undefined) return null;
  return { newest, whole: minimalTokens(newest, ratio), beside: (last?.closes ? minimalTokens(last, ratio) : 0) + (newest.day?.past ? estimateTokens(newest.day.line, ratio) : 0) };
}

/**
 * Whether `budget` holds what a call needs at least (`MIN_CONVERSATION_TOKENS`), planned at `ratio`; false when there is
 * no owner's message. When the newest is an album, all of its mandatory part (`minimalTokens`) and nothing less: no file's
 * label and no word of its caption is cut (design §6.2; else the run ends `context_too_small`). When it is a forward, as much of its words
 * as of any message, beside what says whose they are (`ContextEntry.cut`).
 */
export function holdsNewest(entries: readonly ContextEntry[], budget: number, ratio = 1): boolean {
  const n = newestOf(entries, ratio);
  if (n === null) return false;
  const { cut } = n.newest;
  return budget - n.beside >= (cut ? Math.min(estimateTokens(cut.head, ratio) + MIN_CONVERSATION_TOKENS, n.whole) : isAlbumEntry(n.newest) ? n.whole : Math.min(MIN_CONVERSATION_TOKENS, n.whole));
}

/** Whether `budget` holds the newest message whole (true when there is none). */
export function fitsWhole(entries: readonly ContextEntry[], budget: number, ratio = 1): boolean {
  const n = newestOf(entries, ratio);
  return n === null || n.whole + n.beside <= budget;
}

/**
 * Whether messages loaded newest first already reach past the budget, planned at `ratio`: from the owner's newest message
 * (the Agent's later ones are never shown) their least sizes, with the lines that say their days, add up to more than it, so nothing older
 * can be shown.
 */
export function pastBudget(newestFirst: readonly ContextEntry[], budget: number, ratio = 1): boolean {
  const from = newestFirst.findIndex((e) => e.role === "user");
  if (from < 0) return false;
  const shown = newestFirst.slice(from);
  let total = dayLines([...shown].reverse()).reduce((n, line) => n + (line === null ? 0 : estimateTokens(line, ratio)), 0);
  for (const e of shown) {
    total += minimalTokens(e, ratio);
    if (total > budget) return true;
  }
  return false;
}

/**
 * What model calls that were answered actually received of one file (T4 part 4, item A): the non-empty character ranges `[from, to)`
 * of its text (tools/file.ts `FileCredit`, after any cut), and where the text ends once a page reached it (else null).
 */
export interface FileReads {
  ranges: Array<readonly [number, number]>;
  total: number | null;
}

/** Adds `credit` to `reads` (an empty range adds nothing); a credit that reached the end says where the text ends. */
export function addRead(reads: Map<string, FileReads>, credit: { id: string; from: number; to: number; total: number | null }): void {
  if (credit.to <= credit.from) return;
  const got = reads.get(credit.id) ?? { ranges: [], total: null };
  got.ranges.push([credit.from, credit.to]);
  if (credit.total !== null) got.total = credit.total;
  reads.set(credit.id, got);
}

/** Whether `ranges` together cover `[0, total)` (an unknown end is never covered). */
export function coversWhole(ranges: ReadonlyArray<readonly [number, number]>, total: number | null): boolean {
  if (total === null) return false;
  let reached = 0;
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (from > reached) break;
    reached = Math.max(reached, to);
  }
  return reached >= total;
}

/**
 * A run's record (`ContextPlan.coverage`) with what its `read_file` calls delivered (`FileReads`, by attachment id), as the final reply
 * posts it (design 2026-12-01 §6.4; T4 part 4, item A): `shown` only when the union of the ranges received — with the first characters
 * the context itself showed of a text it cut (`shownChars`, `BuiltContext.shownChars`) — covers the whole text; any other read turns
 * an `omitted` file `truncated` (keeping why it was not shown). A file with no read is as it was. Nothing else changes.
 */
export function withReads(record: AttachmentCoverage, filesRead: ReadonlyMap<string, FileReads>, shownChars: ReadonlyMap<string, number> = new Map()): AttachmentCoverage {
  return record.map((entry) => ({
    ...entry,
    items: entry.items.map((it): CoverageItem => {
      const read = filesRead.get(it.id);
      if (read === undefined || read.ranges.length === 0 || it.state === "shown") return it;
      const shown = shownChars.get(it.id) ?? 0;
      if (coversWhole(shown > 0 ? [[0, shown], ...read.ranges] : read.ranges, read.total)) return { i: it.i, id: it.id, state: "shown" };
      return it.state === "omitted" ? { ...it, state: "truncated" } : it;
    }),
  }));
}

// --- files ------------------------------------------------------------------------------------------------------------

/** Control characters other than the white space text files use (tab, line feed, carriage return, form feed). */
const STRAY_CONTROLS = /(?![\t\n\r\f])\p{Cc}/gu;

/** The length of the longest prefix of `b` that does not end inside a UTF-8 sequence (a read cut short may). */
function wholeCharacters(b: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, b.length); back++) {
    const byte = b[b.length - back]!;
    if ((byte & 0xc0) === 0x80) continue; // a continuation byte: its sequence starts further back
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? b.length - back : b.length;
  }
  return b.length;
}

/**
 * A file's bytes as text for the model, decided by the bytes alone (not the name, not the stored type): they must be
 * UTF-8 (a leading byte-order mark is dropped; when `complete` is false the bytes were cut short and a character cut in
 * two at the end is dropped), contain no NUL, and at most 1 in 100 characters may be a control character other than
 * tab, line feed, carriage return and form feed. Otherwise null, as for a file with no characters. The text then
 * loses what message text may not hold (`stripUnsafeText`: bidi controls, control characters, lone surrogates) and is
 * cut to `maxChars` characters, marked `CUT_MARK` when it was cut here or the bytes were. `chars`: the characters of the
 * file shown, without the mark.
 */
export function fileText(bytes: Uint8Array, complete: boolean, maxChars: number): { text: string; chars: number } | null {
  let b = bytes;
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  if (!complete) b = b.subarray(0, wholeCharacters(b));
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return null;
  }
  if (decoded === "" || decoded.includes("\u0000")) return null;
  const stray = decoded.match(STRAY_CONTROLS)?.length ?? 0;
  if (stray * 100 > countCharacters(decoded)) return null;
  const characters = Array.from(stripUnsafeText(decoded));
  const cut = !complete || characters.length > maxChars;
  const shown = characters.slice(0, maxChars);
  if (shown.length === 0) return null;
  return { text: shown.join("") + (cut ? CUT_MARK : ""), chars: shown.length };
}

/** Whether the first bytes of a file could start a text (`fileText`): reading the rest is pointless otherwise. */
export const startsLikeText = (head: Uint8Array): boolean => fileText(head, false, Number.MAX_SAFE_INTEGER) !== null;

// --- the plan ---------------------------------------------------------------------------------------------------------

interface Kept {
  entry: ContextEntry;
  /** What each of its files (`filesOf`, index for index) is shown as; null: its name. */
  contents: Array<AttachmentContent | null>;
  /** Why each of its files is not shown as its content, once that was found out (`offer`, `omit`); null: not known. */
  reasons: Array<CoverageReason | null>;
  /** What follows the name of each of its files not shown (`ContextPlan.noteNotShown`): "" for nothing. */
  notes: string[];
  /** The older words sent before its text (`ContextPlan.putOlderWords`): "" for none. */
  before: string;
  /** For each of its files `read_file` reaches, how to say so (`toOpen`); null: it does not. */
  opens: Array<OpenNote | null>;
  /** For each of its files that is another copy of one shown already, that one's content (`sameAs`); null: it is not. */
  same: Array<AttachmentContent | null>;
  /**
   * An album's files left out of a pinned album that did not fit whole (`keepPinned`): neither label nor content is shown, and the
   * record has each as the budget's. All false otherwise.
   */
  dropped: boolean[];
  /** Where it is in the entries the plan was made of (`shownAt`). */
  at: number;
  /** Shown cut to one text (`keepNewest`, `keepPinned`: `bare`); absent otherwise. */
  cut?: true;
}

/**
 * One entry as `ContextPlan.build` wrote it — the plan's own account of what it showed, which nothing else may derive again (external
 * Agents, wiring 2026-12-08 EI-1: the external view renders from these, never from a part's position or look). `parts` are the very
 * part objects of the built turns, in order (a numbered picture's label before its image is one of them, and no file's content). `files`: each file of the entry the turns name (a pinned album's dropped files are not
 * there), with the part that carries its CONTENT (`content`; `labelled`: that part starts with the file's label and a line break — a
 * message's one text file — else it is the content alone) or null when the plan shows only its name (and, an album's, why not).
 */
export interface PlanStamp {
  /** Its index in the entries the plan was made of (`LoadedContext.entries`, `LoadedContext.places`). */
  at: number;
  role: ContextEntry["role"];
  parts: TurnPart[];
  /** The entry is shown cut from the front to one text (no lead, no file). */
  cut: boolean;
  files: Array<{ index: number; attachment: ContextAttachment; content: TurnPart | null; labelled: boolean }>;
}

/**
 * Entry indices, still in answered order: the newest request first, then the exchanges nearest it first. A group may have
 * a whole page of other speakers between them. The indices survive numbering the files and measuring the reply again
 * after a length refusal; a turn number would not even survive putting two consecutive lines into one turn.
 */
export interface ConversationFloor {
  window: number;
  units: number[][];
}

/** An entry as kept with none of its files' contents (yet). */
const kept = (entry: ContextEntry, at: number): Kept => {
  const n = filesOf(entry).length;
  return {
    entry,
    contents: new Array<null>(n).fill(null),
    reasons: new Array<null>(n).fill(null),
    notes: new Array<string>(n).fill(""),
    before: "",
    opens: new Array<null>(n).fill(null),
    same: new Array<null>(n).fill(null),
    dropped: new Array<boolean>(n).fill(false),
    at,
  };
};

/** `e` cut to `text` alone: no lead and no file is shown of it (`keepNewest`, `keepPinned`). */
function bare(e: ContextEntry, text: string): ContextEntry {
  const out: ContextEntry = { ...e, text, attachments: [] };
  delete out.lead;
  delete out.before;
  return out;
}

/** All of `e` as one text, to be cut from the front: an album's lead, labels and text; else its text and its file's label. Of a forward, without its head (`cut`). */
const wholeText = (e: ContextEntry): string =>
  e.cut ? [...filesOf(e).map(nameText), e.cut.rest].join("\n> ") : (isAlbumEntry(e) ? [e.lead ?? "", ...filesOf(e).map(nameText), e.text] : [e.text, ...filesOf(e).slice(0, 1).map(nameText)]).filter((s) => s !== "").join("\n");

/** An entry with where it is in the entries the plan was made of. */
interface Placed {
  entry: ContextEntry;
  at: number;
}

/**
 * Which messages a call shows and which attachment contents, within `budget` tokens (`contextBudget`), every text counted
 * at `ratio` (the plan's: metering/tokens.ts `planRatio`). Built from the
 * messages after the latest new topic in the order they were answered, oldest first; Agent messages after the owner's
 * newest are left out (a call ends on the owner's turn; answered order leaves none there but after a manual retry), and
 * so are messages with nothing to show. What fits, in this order:
 *
 * 1. The current turn — the owner's messages after the Agent's last — by name only, newest first, while they fit.
 *    The owner's newest message is always shown: when it alone is over the budget, it is cut from the front
 *    (`CUT_FRONT`, then its end).
 * 2. Its attachments' contents, newest first and, within an album, first to last, each if it fits (`offer`).
 * 3. Older messages by name only, newest first, while they fit (`keepOlder`): no gaps, nothing older than one that did
 *    not fit.
 * 4. Their attachments' contents, in the same order, each if it fits.
 *
 * So when the budget runs short, older messages' attachment contents go (leaving the name) before older messages do,
 * and the newest attachments are the last to go. At most `IMAGES_PER_CALL` images, `CALL_FILE_MAX_CHARS` characters
 * of files and `CALL_ATTACHMENT_MAX_BYTES` bytes of attachments in all are shown in one call, the newest first; the
 * caller reads nothing larger than `bytesLeft`, and files with `fileCharsLeft` as their limit. What became of each file
 * of the current turn is its record (`coverage`; design 2026-12-01 §6.3).
 */
export class ContextPlan {
  /** Newest first: the current turn's (`current` of them), then older ones. */
  private readonly kept: Kept[] = [];
  private readonly current: number;
  private readonly older: Placed[];
  /** The system's last word (`ContextEntry.closes`), written after everything that is shown; null: none. */
  private readonly closing: Kept | null;
  /** The current turn, newest first, every message of it whether kept or not (`coverage`). */
  private readonly turn: Placed[];
  private left: number;
  private imagesLeft = IMAGES_PER_CALL;
  /** Characters of files a text may still take in this call. */
  fileCharsLeft = CALL_FILE_MAX_CHARS;
  /** Bytes attachments may still take in this call. */
  bytesLeft = CALL_ATTACHMENT_MAX_BYTES;
  /** What remains after encoding the files already chosen, including pictures and PDFs.
   * Keep the ordinary memory allowance for calls that never send a recording. */
  private inlineLeft = CALL_ATTACHMENT_MAX_BYTES;

  constructor(
    private readonly entries: readonly ContextEntry[],
    budget: number,
    private readonly ratio = 1,
    private readonly floor?: ConversationFloor,
  ) {
    const last = entries.at(-1);
    this.days = new DayCost(entries, ratio);
    this.closing = last?.closes ? kept(last, entries.length - 1) : null;
    this.left = budget - (last?.closes ? minimalTokens(last, ratio) : 0);
    const newestFirst = entries.flatMap((entry, at): Placed[] => (!entry.closes && (entry.text !== "" || entry.receipt || entry.replay?.length || filesOf(entry).length > 0 || (entry.lead ?? "") !== "") ? [{ entry, at }] : [])).reverse();
    const newestOwn = newestFirst.findIndex((p) => p.entry.role === "user");
    const shown = newestOwn < 0 ? [] : newestFirst.slice(newestOwn);
    const agentAt = shown.findIndex((p) => p.entry.role === "assistant");
    const turn = agentAt < 0 ? shown : shown.slice(0, agentAt);
    this.turn = turn;
    // Set the room aside here, BEFORE even a file of the newest message can spend it. Give it back to its own entry as
    // we reach it, so the order of the parts, the attachment slots and the ordinary plan are unchanged. The half-window
    // bound is on the promise only: if everything fits as before, nothing is thrown out for being over that line.
    if (floor) {
      // The system's own last line (a timer's moment, what the Agent announced and did not do) is what the turn is about, and is in no
      // exchange: before any of them, so that it is not cut from its front, which would take off that it is the system's. (One longer than
      // the whole budget still is: `keepNewest`.)
      const word = last?.created && !last.closes ? this.costOf([entries.length - 1], this.left) : null;
      if (word !== null) {
        this.left -= word;
        this.reserved.add(entries.length - 1);
      }
      let room = Math.min(this.left, Math.floor(floor.window / 2));
      let reserving = true;
      const reserve = (unit: number[]) => {
        const cost = reserving ? this.costOf(unit, room) : null;
        if (cost === null) {
          reserving = false;
          // The ordinary walk may still have room beyond the half-window promise. At its first encounter
          // with a longer turn check the price of the whole exchange; don't silently lose its first line.
          if (unit.length > 1) this.whole.set(unit.at(-1)!, unit);
          return;
        }
        room -= cost;
        this.left -= cost;
        for (const at of unit) this.reserved.add(at);
      };
      // Buy the full fact first so it survives even if the replay cannot fit. A recent poll
      // may already have its own place, and a tap with the same sequence is a separate input.
      const dated = new Set<number>();
      for (const unit of floor.units) {
        for (const at of unit) {
          const fact = entries[at + 1]?.cardFact;
          if (fact && entries[at]!.replay?.some(r => r.cardSeq === fact.seq) && !this.reserved.has(at + 1)) {
            reserve([at + 1]);
            dated.add(at + 1);
          }
        }
        reserve(unit.filter(at => !dated.has(at) && (at !== entries.length - 1 || !this.reserved.has(at))));
      }
    }
    let fits = true;
    for (const [i, p] of turn.entries()) {
      if (this.keepReserved(p)) continue;
      if (i === 0) this.keepNewest(p);
      else if (fits && (fits = this.keep(p))) continue;
      // Past what fits, only a call of its assignment is kept (`ContextEntry.pinned`), cut if it must be.
      else if (p.entry.pinned) this.keepPinned(p);
    }
    this.current = this.kept.length;
    this.older = fits ? shown.slice(turn.length) : shown.slice(turn.length).filter((p) => p.entry.pinned === true || this.reserved.has(p.at));
  }

  private readonly reserved = new Set<number>();
  private readonly days: DayCost;

  /** The entries at `ats` whole, with the lines that say their days: their tokens, or null, and nothing taken, where `room` does not hold them. */
  private costOf(ats: readonly number[], room: number): number | null {
    const own = ats.reduce((n, at) => n + minimalTokens(this.entries[at]!, this.ratio), 0);
    const days = this.days.take(ats, room - own);
    return days === null ? null : own + days;
  }

  private readonly whole = new Map<number, readonly number[]>();

  private keepReserved(p: Placed): boolean {
    if (!this.reserved.has(p.at)) return false;
    this.kept.push(kept(p.entry, p.at));
    return true;
  }

  /**
   * What was shown whole, including files by label and any replay. A cut or a missing older unit is worth knowing
   * about even when the cap or the room for the answer made keeping it impossible.
   */
  floorKept(): boolean {
    if (!this.floor) return false;
    const shown = new Set(this.shownAt());
    for (const k of this.kept) if (k.cut || k.dropped.includes(true)) shown.delete(k.at);
    return this.floor.units.every((unit) => unit.every((at) => shown.has(at)));
  }

  /**
   * A call of the assignment (`ContextEntry.pinned`): kept whole when it fits, else cut from the front to what is left — but an album,
   * which is never cut (a cut would show its caption's end without its speaker or its files; design §6.2): its files are left out one
   * by one, the last first, until its lead, quote, caption and the labels of the files left fit — each file left out recorded as the
   * budget's (`coverage`); when not even its lead, quote and caption fit, it is left out whole. A forward (`ContextEntry.cut`) is cut
   * whatever files it has.
   */
  private keepPinned(p: Placed): void {
    if (this.keep(p)) return;
    if (isAlbumEntry(p.entry) && !p.entry.cut) return this.keepAlbumInPart(p);
    this.keepEnd(p);
  }

  /** `p` cut from the front to what is left: its end, behind what a forward's words never go without (`ContextEntry.cut`), or nothing where that does not fit. */
  private keepEnd(p: Placed): void {
    const front = (p.entry.cut?.head ?? "") + CUT_FRONT;
    const least = this.floor || p.entry.cut || p.entry.day?.past ? estimateTokens(front, this.ratio) : -Infinity;
    // (The line that says its day is not cut with it.)
    const day = this.days.take([p.at], this.left - least);
    if (day === null) return;
    this.left -= day;
    const text = front + lastToWeight(wholeText(p.entry), weightWithin(this.left, this.ratio) - weight(front));
    this.kept.push({ ...kept(bare(p.entry, text), p.at), cut: true });
    this.left -= estimateTokens(text, this.ratio);
  }

  /** `keepPinned` of an album that does not fit whole: item by item. */
  private keepAlbumInPart(p: Placed): void {
    const files = filesOf(p.entry);
    const labels = files.map((a) => estimateTokens(nameText(a), this.ratio));
    let cost = minimalTokens(p.entry, this.ratio);
    let keep = files.length;
    const day = this.days.take([p.at], this.left - cost + labels.reduce((n, l) => n + l, 0));
    if (day === null) return;
    cost += day;
    while (keep > 0 && cost > this.left) cost -= labels[--keep]!;
    const k = kept(p.entry, p.at);
    for (let i = keep; i < files.length; i++) k.dropped[i] = true;
    this.kept.push(k);
    this.left -= cost;
  }

  /**
   * The owner's newest message: as it is when it fits, else cut from the front to what the budget holds (its end, in weight).
   * (An album that does not fit never reaches a call: `holdsNewest` ends its run first.) Nothing of it where what was set aside before
   * it leaves no room for a word.
   */
  private keepNewest(p: Placed): void {
    if (!this.keep(p)) this.keepEnd(p);
  }

  /** Keeps the entry by name when it fits. */
  private keep(p: Placed): boolean {
    // An answer and the calls it answered need not be neighbours in a group. Once we keep the answer,
    // the calls have been bought too: leave no part of their room for the lines in between. They take
    // their places in the ordinary walk even if one of those intervening lines does not fit.
    const unit = this.whole.get(p.at);
    const cost = this.costOf(unit ?? [p.at], this.left);
    if (cost === null) return false;
    if (unit) for (const at of unit) this.reserved.add(at);
    this.kept.push(kept(p.entry, p.at));
    this.left -= cost;
    return true;
  }

  /** The current turn's files cost more than the preview had left for them beside all of history. Try them in the
   * same order with room for saying so. Match by entry, as a different number of messages may fit this time. */
  withLessRoom(entries: readonly ContextEntry[], budget: number): ContextPlan {
    const next = new ContextPlan(entries, budget, this.ratio, this.floor);
    const byEntry = new Map(this.kept.map((k) => [k.at, k]));
    for (const [slot, , index] of next.attachments(false)) {
      const old = byEntry.get(next.kept[slot]!.at);
      const content = old?.contents[index];
      next.toOpen(slot, index, old?.opens[index] ?? null);
      const same = old?.same[index];
      if (content) next.offer(slot, content, index);
      else if (same) next.sameAs(slot, index, same);
      else next.omit(slot, index, old?.reasons[index] ?? "budget");
    }
    next.keepOlder();
    return next;
  }

  /** Step 3: older messages by name, newest first, while they fit. */
  keepOlder(): void {
    let fits = true;
    for (const p of this.older) {
      if (this.keepReserved(p)) continue;
      if (fits && (fits = this.keep(p))) continue;
      if (p.entry.pinned) this.keepPinned(p);
    }
    this.older.length = 0;
  }

  /**
   * Where, in the entries the plan was made of, the messages `build` shows are, oldest first: those kept, but the Agent's a
   * call does not start with — so the first is always one of the owner's (in a group, anyone else's). Everything before them
   * in that order was left out (agents/context.ts `LoadedContext.leftOut`).
   */
  shownAt(): number[] {
    const oldestFirst = [...this.kept].reverse();
    const from = oldestFirst.findIndex((k) => k.entry.role === "user");
    return from < 0 ? [] : oldestFirst.slice(from).map((k) => k.at);
  }

  /**
   * The attachments whose contents may still be offered: the current turn's (`older` false), or those of the older messages
   * kept by `keepOlder` (`older` true) — messages newest first, an album's files first to last (design §6.2). Each is
   * `[slot, attachment, index]`: pass the slot and the index (its place among its message's files) to `offer`.
   */
  attachments(older: boolean): Array<[number, ContextAttachment, number]> {
    const out: Array<[number, ContextAttachment, number]> = [];
    for (const [slot, k] of this.kept.entries()) {
      if ((slot >= this.current) === older) filesOf(k.entry).forEach((a, index) => k.dropped[index] || out.push([slot, a, index]));
    }
    return out;
  }

  /** The seq of the message at `slot` (`ContextEntry.source`), which its files are looked up as (agents/context.ts); null: none. */
  sourceOf(slot: number): number | null {
    return this.kept[slot]!.entry.source?.seq ?? null;
  }

  /** Tokens an attachment's content may take at most: what is left, plus its name's, which the content replaces. */
  room(slot: number, index = 0): number {
    const e = this.kept[slot]!.entry;
    return this.left + estimateTokens(nameText(filesOf(e)[index]!), this.ratio);
  }

  /**
   * Tokens `content` takes shown for file `index` of `e`: an album's with its label before it (`albumFileParts`). A PDF or a recording the
   * vendor refuses gives its place to a line (models/gateway.ts `instead`, `label`), which can be the longer of the two: room is kept for
   * either.
   */
  private contentTokens(e: ContextEntry, index: number, content: AttachmentContent): number {
    const a = filesOf(e)[index]!;
    const parts = isAlbumEntry(e) ? albumFileParts(a, content) : fileParts(a, content);
    const line = (p: Part): string => (p.type === "file" ? p.instead ?? "" : p.type === "audio" ? p.label : "");
    return parts.reduce((n, p) => n + Math.max(partTokens(p, this.ratio), estimateTokens(line(p), this.ratio)), 0);
  }

  /**
   * File `index` of the message at `slot` is not shown, and why (agents/context.ts `buildContext`, before anything is offered or
   * read): what its label says (an album's) and the run's record (`coverage`). One shown already is left as it is.
   */
  omit(slot: number, index: number, reason: CoverageReason): void {
    const k = this.kept[slot]!;
    if (k.contents[index] === null) k.reasons[index] = reason;
  }

  /**
   * File `index` of the message at `slot` is one `read_file` reaches (agents/context.ts `buildContext`), or not after all (null): should
   * its content not be shown, `note` follows its name, where what is left holds that.
   */
  toOpen(slot: number, index: number, note: OpenNote | null): void {
    this.kept[slot]!.opens[index] = note;
  }

  /**
   * File `index` of the message at `slot` is another copy of a file the call shows already, with `content`: it is not sent twice. Its place
   * says which one it is the same as (`sameFileNote`), where what is left holds that, and it counts as shown (`coverage`).
   */
  sameAs(slot: number, index: number, content: AttachmentContent): void {
    this.kept[slot]!.same[index] = content;
  }

  /** Where the call shows the content file `at` of `k` is a copy of, from its place; null: it is no copy, or that one is not shown after all. */
  private shownCopy(k: Kept, at: number): { where: "上面" | "下面"; file: ContextAttachment } | null {
    const content = k.same[at];
    if (!content) return null;
    for (const o of this.kept) {
      const i = o.contents.indexOf(content);
      if (i >= 0) return { where: o.at > k.at || (o === k && i > at) ? "下面" : "上面", file: filesOf(o.entry)[i]! };
    }
    return null;
  }

  /** Tokens `text` is planned at (its weight at the plan's ratio): what the caller compares with `room`. */
  textTokens(text: string): number {
    return estimateTokens(text, this.ratio);
  }

  /** Whether one more image may be shown. */
  canShowImage(): boolean {
    return this.imagesLeft > 0;
  }

  /** Even an otherwise empty request needs room for the JSON around the recording. */
  canShowAudio(bytes: number): boolean {
    return base64Bytes(bytes) < this.inlineLeft;
  }

  /**
   * Shows `content` instead of file `index`'s name (of the message at `slot`) when it fits (and is within the per-call limits);
   * true if so. Refused, why is kept (`coverage`, an album's label): the budget, the call's bytes, its images, its text.
   */
  offer(slot: number, content: AttachmentContent, index = 0): boolean {
    const k = this.kept[slot]!;
    const cost = this.contentTokens(k.entry, index, content);
    const bytes = content.type === "text" ? Buffer.byteLength(content.text, "utf8") : content.data.length;
    const refused: CoverageReason | null =
      cost > this.room(slot, index)
        ? "budget"
        : content.type === "audio" && !this.canShowAudio(bytes)
          ? "audio_size"
          : bytes > this.bytesLeft
            ? "call_bytes"
            : content.type === "image" && this.imagesLeft === 0
              ? "images_max"
              : content.type === "text" && content.chars > this.fileCharsLeft
                ? "text_budget"
                : null;
    if (refused !== null) {
      this.omit(slot, index, refused);
      return false;
    }
    this.left = this.room(slot, index) - cost;
    this.bytesLeft -= bytes;
    this.inlineLeft -= content.type === "text" ? bytes : base64Bytes(bytes);
    k.contents[index] = content;
    k.reasons[index] = null;
    if (content.type === "image") this.imagesLeft--;
    if (content.type === "text") this.fileCharsLeft -= content.chars;
    return true;
  }

  /**
   * Whether what `build` renders holds an album with a file of it (its label at least): what decides the request's album sentence
   * (`ALBUM_NOTE`) and `read_file`'s album wording (agents/context.ts `buildContext`; T2 rereview 3, item B). Never what was read: an
   * older album the budget leaves out, or one kept with none of its files, renders none. Asked once the plan is complete.
   */
  showsAlbum(): boolean {
    return this.kept.some((k) => isAlbumEntry(k.entry) && filesOf(k.entry).some((_, at) => !k.dropped[at]));
  }

  /** Whether `noteNotShown` has run: it spends what is left once. */
  private notesMade = false;

  /**
   * Once every content is placed, what is left is spent on an album's files not shown — the newest message first, within an album
   * first to last: first each one's mark (`NOT_SHOWN_MARK`) where it holds it, then, where it holds that too, why instead
   * (`notShownSuffix`; the budget's when nothing was found out), or how to open it (`toOpen`: a message's one file too, which has no
   * mark; so is the reason of a locked PDF and of a refused one: its sender can do something about it; and that the model cannot take its
   * kind, where the chat says so: `ContextAttachment.saysWhy`). Their labels were planned alone (`nameText`): each step is charged to what is
   * left, so the call stays within the budget; a file it holds no mark for is its label alone.
   */
  private noteNotShown(): void {
    if (this.notesMade) return;
    this.notesMade = true;
    // An earlier recording already says what was sent. The album's optional mark would tell
    // the model it never saw the contents, even for a recording the earlier reply was given.
    const notShown = this.kept.flatMap((k) => {
      return filesOf(k.entry).flatMap((a, at) => {
        if (k.contents[at] !== null || k.dropped[at] || a.audioHistory !== undefined) return [];
        const copy = this.shownCopy(k, at);
        if (copy) return [{ k, a, at, mark: "", whole: sameFileNote(copy.where, attachmentLabel(copy.file)) }];
        const mark = isAlbumEntry(k.entry) ? NOT_SHOWN_MARK : "";
        const why = k.reasons[at] ?? "budget";
        const says = mark !== "" || why === "pdf_locked" || why === "pdf_refused" || (a.saysWhy === true && (why === "no_vision" || why === "no_pdf"));
        return [{ k, a, at, mark, whole: k.opens[at] ?? (says ? notShownSuffix(why) : "") }];
      });
    });
    for (const step of ["mark", "whole"] as const) {
      for (const { k, a, at, ...said } of notShown) {
        if (step === "whole" && k.notes[at] !== said.mark) continue;
        const more = estimateTokens(nameText(a) + said[step], this.ratio) - estimateTokens(nameText(a) + k.notes[at]!, this.ratio);
        if (more > this.left) continue;
        this.left -= more;
        k.notes[at] = said[step];
      }
    }
  }

  /**
   * The last thing planned: the older words an entry may have before its text (`ContextEntry.before`), where what is left holds them — so no
   * message, no file's content and nothing said of a file gives way to them.
   */
  private putOlderWords(): void {
    for (const k of this.kept) {
      const { before = "", text } = k.entry;
      const more = estimateTokens(before + text, this.ratio) - estimateTokens(text, this.ratio);
      if (before === "" || k.before !== "" || more > this.left) continue;
      this.left -= more;
      k.before = before;
    }
  }

  /**
   * The run's record of the current turn's files (design 2026-12-01 §6.3; messages/model.ts `AttachmentCoverage`): one entry per
   * message of it with files and a `source` — an album, and one file too — oldest first, each file `shown`, `truncated` (a text
   * cut to fit, `AttachmentContent.cut`) or `omitted` with why (the budget's when nothing else was found out, also for a message
   * left out or cut to its text). The caller decides what of it is stored (agents/port-impl.ts). `answers`: the messages the reply
   * answers, by seq, where they are known: the record is of these, one older than the Agent's own last word among them.
   */
  coverage(answers?: readonly number[]): AttachmentCoverage {
    const out: AttachmentCoverage = [];
    const of = answers === undefined ? [...this.turn].reverse() : this.entries.flatMap((entry, at) => (entry.source !== undefined && answers.includes(entry.source.seq) ? [{ entry, at }] : []));
    for (const p of of) {
      const files = filesOf(p.entry);
      if (p.entry.source === undefined || p.entry.role !== "user" || files.length === 0) continue;
      const k = this.kept.find((x) => x.at === p.at);
      const whole = k !== undefined && filesOf(k.entry).length === files.length;
      const items = files.map((a, at): CoverageItem => {
        const i = at + 1;
        const content = whole ? k.contents[at] : null;
        if (content) return content.type === "text" && content.cut === true ? { i, id: a.id, state: "truncated" } : { i, id: a.id, state: "shown" };
        // A recording the Agent was given with a posted answer is heard, though this call carries only its label; another copy of a file
        // shown is that file (`sameAs`).
        if (whole && (a.audioHistory === "sent" || this.shownCopy(k, at))) return { i, id: a.id, state: "shown" };
        return { i, id: a.id, state: "omitted", reason: (whole ? k.reasons[at] : null) ?? "budget" };
      });
      out.push({ seq: p.entry.source.seq, senderId: p.entry.source.senderId, n: files.length, items });
    }
    return out;
  }

  /** The recordings whose bytes the call carries, by attachment id: what a posted answer records as given (`agent_heard`). */
  clips(): string[] {
    return this.kept.flatMap((k) => filesOf(k.entry).flatMap((a, at) => (k.contents[at]?.type === "audio" ? [a.id] : [])));
  }

  /**
   * The first characters of each file whose text the call shows cut (`AttachmentContent.cut`), by attachment id: what every model call
   * of the run receives of it, before any `read_file` (`withReads`; T4 part 4, item A).
   */
  shownChars(): Map<string, number> {
    const out = new Map<string, number>();
    for (const k of this.kept) {
      filesOf(k.entry).forEach((a, at) => {
        const content = k.contents[at];
        if (content?.type === "text" && content.cut === true && content.chars > 0) out.set(a.id, Math.max(out.get(a.id) ?? 0, content.chars));
      });
    }
    return out;
  }

  /**
   * The call's turns, oldest first: a turn of the Agent's first is left out (a call starts with the owner's), and
   * consecutive messages of one side are one turn, their parts in order; what begins another day has the line that says so before it
   * (runtime/days.ts `dayLines`). The turns never end with the Agent's own: what is shown starts at the person's newest message (the constructor: an Agent's message after it — its acknowledgement a
   * retry answers after, its own reply a told reply's group ends with — is not shown).
   * An Agent's reply with a replay (`ContextEntry.replay`) returns as its rounds first — each round's calls in an
   * Agent's turn, then a `tool` turn of their results — and then its text in a turn of its own, headed by its
   * acknowledgement (`ContextEntry.ack`, held back from before the first call) (harness design §3, the layout); a later
   * round's text before its calls is part of that text. Only a terminal card goes with it, before its result. Lowered (gateway.ts
   * `ModelCall.messages`), that is the turns as they were: `[acknowledgement, answer]` in one turn.
   * `tokens`: what they are counted as at ratio 1 (`partTokens`: the estimate admission corrects and settlement learns
   * from, not the plan's count; a replayed call or result at `TOOL_TEXT_FACTOR`); `fixed`: the part of it that is images
   * and PDFs at their constants — never a replayed part, which is text (`partText`) wherever it is weighed.
   * `reported`: the errands whose reports those turns give (`ReplayRound.reported`).
   */
  build(): { messages: ModelCall["messages"]; tokens: number; fixed: number; stamps: PlanStamp[]; reported: string[] } {
    this.noteNotShown();
    this.putOlderWords();
    const oldestFirst = [...this.kept].reverse();
    while (oldestFirst[0]?.entry.role === "assistant") oldestFirst.shift();
    if (this.closing) oldestFirst.push(this.closing);
    const messages: ModelCall["messages"] = [];
    let tokens = 0;
    let fixed = 0;
    const add = (role: ModelCall["messages"][number]["role"], parts: TurnPart[]): void => {
      for (const p of parts) {
        const n = partTokens(p);
        tokens += n;
        if (p.type === "image" || p.type === "file" || p.type === "audio") fixed += n;
      }
      const last = messages[messages.length - 1];
      if (last?.role === role && role !== "tool") last.parts.push(...parts);
      else messages.push({ role, parts });
    };
    /** An acknowledgement held back to head its answer's turn after the results (`ContextEntry.ack`). */
    let held: Part[] = [];
    const days = dayLines(oldestFirst.map((k) => k.entry));
    const cards = new Set(oldestFirst.flatMap(({ entry }) => entry.replay?.flatMap(r => r.cardSeq ?? []) ?? []));
    /** What each entry was written as (`PlanStamp`): said here, where the parts are made. */
    const stamps: PlanStamp[] = [];
    const reported: string[] = [];
    for (const [i, { entry, contents, notes, before, dropped, at: entryAt, cut }] of oldestFirst.entries()) {
      const parts: Part[] = days[i] ? [{ type: "text", text: days[i] }] : [];
      const files = filesOf(entry);
      const text = before + entry.text;
      const shown: PlanStamp["files"] = [];
      if (isAlbumEntry(entry)) {
        // An album (design §6.2): its lead, each file's label and content in the sender's order (but those a pinned album that did
        // not fit left out), then its quote and caption.
        if ((entry.lead ?? "") !== "") parts.push({ type: "text", text: entry.lead! });
        files.forEach((a, at) => {
          if (dropped[at]) return;
          const made = albumFileParts(a, contents[at] ?? null, notes[at]);
          parts.push(...made);
          shown.push({ index: at, attachment: a, content: contents[at] ? made[1]! : null, labelled: false });
        });
        if (text !== "") parts.push({ type: "text", text });
      } else {
        if (!cut && entry.cardFact && cards.has(entry.cardFact.seq)) {
          parts.push({ type: "text", text: before + entry.cardFact.brief, whenLowered: text });
        } else if (text !== "") parts.push({ type: "text", text, ...(entry.closes ? { asSystem: entry.closes } : {}) });
        if (files[0]) {
          // (A numbered picture shown as image content: its label, then the image — `fileParts`.)
          const made = fileParts(files[0], contents[0] ?? null, notes[0]);
          parts.push(...made);
          shown.push({ index: 0, attachment: files[0], content: contents[0] ? made.at(-1)! : null, labelled: contents[0]?.type === "text" });
        }
      }
      if (entry.receipt) {
        const record: Part[] = [{ type: "text", text: entry.receipt }];
        add("user", record);
        stamps.push({ at: entryAt, role: "user", parts: record, cut: false, files: [] });
      }
      stamps.push({ at: entryAt, role: entry.role, parts, cut: cut === true, files: shown });
      if (entry.ack && oldestFirst[i + 1]?.entry.replay) {
        held = parts;
        continue;
      }
      const words = [...held, ...parts];
      for (const round of entry.replay ?? []) {
        add("assistant", round.terminal ? [...words, ...round.calls] : round.calls);
        add("tool", round.results);
        if (round.reported !== undefined) reported.push(round.reported);
      }
      if (words.length && !entry.replay?.at(-1)?.terminal) add(entry.role, words);
      if (entry.after) {
        const fact: Part[] = [notePart(entry.after)];
        add("user", fact);
        stamps.push({ at: entryAt, role: "user", parts: fact, cut: false, files: [] });
      }
      held = [];
    }
    return { messages, tokens, fixed, stamps, reported };
  }
}
