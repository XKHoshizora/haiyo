import { displayPreview } from "../../../shared/display-fences.mjs";

/**
 * What a push says of a message (`notificationDetail`, the owner's choice, 2026-12-07): the words of the conversation LIST's line for
 * it, as plain text. The list's line is the web's (app/web/src/state/selectors.js `lastPreview`, with ui/drawnText.js `drawnText` and
 * ui/markdownPreview.js `previewOfMarkdown`); the service had none, so this is a port of those three, function for function, and
 * tests/push-preview.test.ts runs the web's own functions on the same inputs to hold the two together. On top of the list's line a push
 * takes out every control character (a lock screen draws no bidirectional override, no zero-width tag) and is cut with 「…」.
 *
 * Pure: no database, no log. Nothing here is ever logged.
 */

/** The web's `PREVIEW_SOURCE_CHARS`: how much of an Agent's text is read. */
export const PREVIEW_SOURCE_CHARS = 600;
/** What a push's text is cut at (code points), 「…」 after it when cut. */
export const PUSH_TEXT_CHARS = 120;
/** What a name in a push is cut at: a person's display name's own limit (schemas.ts `DISPLAY_NAME_MAX`). */
export const PUSH_NAME_CHARS = 40;
/** What a group's name in a push is cut at: a group title's own limit (schemas.ts `groupTitle`). */
export const PUSH_TITLE_CHARS = 60;
/** The web's `PROPOSAL_ONLY` (data/viewmodel.js): a reply that is only a persona proposal. */
export const PROPOSAL_ONLY = "[新设定]";
/** What a one-line preview says of a picture: a picture message, and before the words of a reply that carries one. */
export const PICTURE_LABEL = "[图片]";

// ───────── ui/markdownRules.js, ui/mentionMarks.js, data/mentions.js (the parts drawnText reads)

const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const withoutBidiControls = (text: string): string => text.replace(BIDI_CONTROLS, "");
/** The marks of the web's Markdown pipeline (U+FDD0 to U+FDEF, noncharacters): never in a text a person reads. */
const MARK = /[\uFDD0-\uFDEF]/;
const MARKS = /[\uFDD0-\uFDEF]/g;

interface MentionLike {
  id: string;
  start: number;
  length: number;
}

function withoutMarksKeeping(text: string, mentions: readonly MentionLike[]): { text: string; mentions: MentionLike[] } {
  if (!MARK.test(text)) return { text, mentions: [...mentions] };
  const at: number[] = new Array<number>(text.length + 1);
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    at[i] = out.length;
    if (!MARK.test(text[i]!)) out += text[i];
  }
  at[text.length] = out.length;
  const moved = mentions
    .filter((m) => m && Number.isSafeInteger(m.start) && Number.isSafeInteger(m.length) && m.start >= 0 && m.start + m.length <= text.length)
    .map((m) => ({ id: m.id, start: at[m.start]!, length: at[m.start + m.length]! - at[m.start]! }));
  return { text: out, mentions: moved };
}

const MENTION_LIMIT = 20;
const isIndex = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

function mentionsIn(text: string, mentions: readonly MentionLike[]): MentionLike[] {
  const out: MentionLike[] = [];
  let end = 0;
  for (const m of mentions) {
    if (out.length === MENTION_LIMIT) break;
    if (!m || typeof m.id !== "string" || m.id === "" || !isIndex(m.start) || !isIndex(m.length) || m.length < 1) continue;
    if (m.start < end || m.start + m.length > text.length || text[m.start] !== "@") continue;
    out.push({ id: m.id, start: m.start, length: m.length });
    end = m.start + m.length;
  }
  return out;
}

function mentionSegments(text: string, mentions: readonly MentionLike[]): Array<{ text: string; mention: MentionLike | null }> {
  const parts: Array<{ text: string; mention: MentionLike | null }> = [];
  let at = 0;
  for (const m of mentionsIn(text, mentions)) {
    if (m.start > at) parts.push({ text: text.slice(at, m.start), mention: null });
    parts.push({ text: text.slice(m.start, m.start + m.length), mention: m });
    at = m.start + m.length;
  }
  if (at < text.length || parts.length === 0) parts.push({ text: text.slice(at), mention: null });
  return parts.filter((p) => p.text !== "" || parts.length === 1);
}

/**
 * The web's `drawnText`: a message's text with each mention as `@` and the name it shows now (`known(id)`: that name, or null — then
 * as it was sent); an Agent's text (`fromAgent`) without the pipeline's marks and without bidirectional controls (and, when it held a
 * control, with its mentions as written).
 */
export function drawnText(o: { text: unknown; mentions?: readonly MentionLike[] | null | undefined; fromAgent?: boolean; known: (id: string) => string | null }): string {
  const source = typeof o.text === "string" ? o.text : "";
  const list = Array.isArray(o.mentions) ? o.mentions : [];
  const clean = o.fromAgent ? withoutMarksKeeping(source, list) : { text: source, mentions: [...list] };
  const shown = o.fromAgent ? withoutBidiControls(clean.text) : clean.text;
  if (shown !== clean.text) return shown;
  return mentionSegments(shown, clean.mentions)
    .map((part) => {
      if (!part.mention) return part.text;
      const name = o.known(part.mention.id);
      return name ? `@${name}` : part.text;
    })
    .join("");
}

// ───────── ui/markdownPreview.js

const FENCE = /^(`{3,}|~{3,})/;
const QUOTE = /^(?:>[ \t]?)+/;
const LIST = /^(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const HEADING = /^#{1,6}[ \t]+/;
const HEADING_END = /[ \t]+#+[ \t]*$/;
const RULE = /^(?:[-*_][ \t]*){3,}$|^[|:\- \t]*-[|:\- \t]*$|^=+[ \t]*$/;
const DEFINITION = /^\[[^\]]*\]:[ \t]/;
const LINK = /!?\[([^[\]\n]*)\]\([^()\n]*\)/g;
const REFERENCE = /!?\[([^[\]\n]*)\]\[[^[\]\n]*\]/g;
const ANGLE = /<(https?:\/\/[^<>\s]*)>/g;
const EMPHASIS = /\*+|_+|~{2,}/g;
const CODE_AND_MATHS = /`+|\${2}/g;
const WORD = /[A-Za-z0-9]/;
const BLANK = /\s/;

function withoutMarkers(line: string): string {
  let text = line.trim();
  for (let i = 0; i < 4; i += 1) text = text.replace(QUOTE, "").replace(LIST, "");
  if (RULE.test(text) || DEFINITION.test(text)) return "";
  text = text.replace(HEADING, "").replace(HEADING_END, "");
  text = text.replace(LINK, "$1").replace(REFERENCE, "$1").replace(ANGLE, "$1").replace(CODE_AND_MATHS, "");
  const t = text;
  text = t.replace(EMPHASIS, (run: string, at: number) => {
    const before = t[at - 1] ?? " ";
    const after = t[at + run.length] ?? " ";
    return (WORD.test(before) && WORD.test(after)) || (BLANK.test(before) && BLANK.test(after) && at > 0) ? run : "";
  });
  return text.replace(/\|/g, " ");
}

/**
 * The web's `previewOfMarkdown`, all but its cut: an Agent's text on one line, its Markdown markers taken out (of its first
 * `PREVIEW_SOURCE_CHARS` characters); the web cuts it at 120 characters, `limit` here (Infinity: uncut — a push cuts it its own way).
 */
export function previewOfMarkdown(text: unknown, limit = 120): string {
  if (typeof text !== "string") return "";
  const source = withoutBidiControls(text.slice(0, PREVIEW_SOURCE_CHARS));
  const parts: string[] = [];
  let fence: string | null = null;
  let taken = false;
  for (const raw of source.split("\n")) {
    const line = raw.trim().replace(QUOTE, "").trim();
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence) fence = null;
      else if (!taken && line) {
        parts.push(line);
        taken = true;
      }
    } else if (marker) {
      fence = marker[0]!;
      taken = false;
    } else {
      parts.push(withoutMarkers(raw));
    }
  }
  const oneLine = (value: string) => {
    const all = Array.from(value.replace(/\s+/g, " ").trim());
    return (Number.isFinite(limit) ? all.slice(0, limit) : all).join("");
  };
  return oneLine(parts.join(" ")) || oneLine(source);
}

// ───────── state/selectors.js

/** The web's `albumLabel`: 「[3 张图片]」 (all pictures), 「[3 个文件]」 (none), 「[3 个附件]」 (both). */
export function albumLabel(files: ReadonlyArray<{ inline: boolean }>): string {
  const images = files.filter((f) => f.inline).length;
  if (images === files.length) return `[${files.length} 张图片]`;
  return images === 0 ? `[${files.length} 个文件]` : `[${files.length} 个附件]`;
}

/** What `messageLine` reads of a message as the receiver is sent it (messages/read.ts `toWireForReaders`): the wire's own fields. */
export interface LineInput {
  kind: string;
  tap?: { preview: string } | undefined;
  card?: { preview?: string | undefined } | undefined;
  text?: string | undefined;
  mentions?: readonly MentionLike[] | undefined;
  attachment?: { inline: boolean } | undefined;
  attachments?: ReadonlyArray<{ inline: boolean }> | undefined;
  caption?: string | undefined;
  proposal?: unknown;
  /** An Agent's text reply: the files it wrote and sent with it (`send_file`, design 2026-12-10; the wire's `files`). */
  files?: ReadonlyArray<unknown> | undefined;
  /** A forward (转发): of a single one whether an Agent wrote what it copies. */
  forwarded?: { agent?: true | undefined } | object | undefined;
}

/**
 * The list's line for one message (`lastPreview`'s body, before 「{sender}：」): a picture 「[图片]」, a file 「[文件]」, an album its label
 * and its caption, a text as drawn (an Agent's without its Markdown markers), a reply that is only a proposal 「[新设定]」, a reply
 * with a picture 「[图片] {its words}」, one that is only the files it wrote 「[文件]」; a single forward 「[转发] 」 and the line of what it
 * copies, drawn as its writer's, a record its own words (messages/forwarded.ts `forwardedShort`). Not cut
 * (the push cuts it: `cutText`); whether it was cut already at the source (an Agent's text longer than the part read) in `cut`.
 * Empty: the message has nothing to show (the caller falls back to the sender's form).
 */
export function messageLine(m: LineInput, o: { fromAgent: boolean; known: (id: string) => string | null }): { text: string; cut: boolean } {
  if (m.card?.preview) return { text: m.card.preview, cut: false };
  if (m.kind === "tap") return { text: m.tap?.preview ?? "", cut: false };
  if (m.kind === "forward") return { text: m.text ?? "", cut: false };
  if (m.forwarded) {
    const line = messageLine({ ...m, forwarded: undefined }, { ...o, fromAgent: "agent" in m.forwarded && m.forwarded.agent === true });
    return { ...line, text: `[转发] ${line.text}`.trimEnd() };
  }
  if (m.attachments && m.attachments.length > 1) {
    const caption = m.caption ? displayPreview(drawnText({ text: m.caption, mentions: m.mentions, ...o })).text : "";
    return { text: `${albumLabel(m.attachments)}${caption}`, cut: false };
  }
  if (m.attachment && m.kind !== "text") return { text: m.attachment.inline ? "[图片]" : "[文件]", cut: false };
  const drawn = displayPreview(drawnText({ text: m.text ?? "", mentions: m.mentions, ...o })).text;
  const body = o.fromAgent ? previewOfMarkdown(drawn, Infinity) : drawn;
  const cut = o.fromAgent && drawn.length > PREVIEW_SOURCE_CHARS;
  // An Agent's reply with a picture (pictures in chat, design 2026-12-07 §10): 「[图片] {words}」, the picture alone 「[图片]」.
  if (m.kind === "text" && m.attachment?.inline) return { text: body ? `${PICTURE_LABEL} ${body}` : PICTURE_LABEL, cut };
  // An Agent's reply that is only the files it wrote (`files`, send_file): 「[文件]」, as a file's line (the web's `lastPreview` too).
  if (m.kind === "text" && (m.files?.length ?? 0) > 0 && !body) return { text: "[文件]", cut: false };
  if (m.kind === "text" && m.proposal && !body) return { text: PROPOSAL_ONLY, cut: false };
  return { text: body, cut };
}

// ───────── a push's own

/**
 * Every control and format character a lock screen should not be handed: C0 and C1, the Arabic letter mark, the zero-width space and
 * the bidirectional marks (U+200B, U+200E, U+200F, U+202A to U+202E, U+2060 to U+206F), the line and paragraph separators, the BOM, a
 * lone surrogate. Not the zero-width joiner and non-joiner (U+200D, U+200C): they are part of what a person sees \u2014 \uD83D\uDC69\u200D\uD83D\uDCBB is three
 * characters joined, and some scripts join or part letters with them.
 */
const CONTROLS = /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u2028-\u202E\u2060-\u206F\uFEFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** What a person sees as one character (a grapheme cluster: an emoji sequence, a flag, a letter with its marks). */
const GRAPHEMES = new Intl.Segmenter("und", { granularity: "grapheme" });
const graphemes = (text: string): string[] => Array.from(GRAPHEMES.segment(text), (s) => s.segment);
/** How many characters a person sees in `text`. */
export const seenLength = (text: string): number => graphemes(text).length;
/** The bytes `text` takes inside the payload's JSON (as `JSON.stringify` writes it, UTF-8). */
export const jsonBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
const ELLIPSIS = "\u2026";

/**
 * The most bytes each part of an alert may take in the payload: a name (40 characters), a title (60), a body (120). A character a person
 * sees can be any number of code points (a letter with a thousand marks is one), so the counts alone bound nothing; with these the whole
 * payload stays far under APNs' 4 KB (`PUSH_PAYLOAD_BYTES`).
 */
export const PUSH_NAME_BYTES = 400;
export const PUSH_TITLE_BYTES = 800;
export const PUSH_TEXT_BYTES = 2000;
/** APNs' limit of a payload. */
export const PUSH_PAYLOAD_BYTES = 4096;

/** `text` on one line: a line break is a space, controls and the pipeline's marks out, white space runs one space, trimmed. */
export function plainLine(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]/g, " ")
    .replace(CONTROLS, "")
    .replace(MARKS, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * `text` on one line (`plainLine`), cut by what a person sees: at most `max` characters (grapheme clusters — never inside an emoji
 * sequence, a flag or a letter's marks) taking at most `maxBytes` (with the 「…」); when longer (or `cut` already), what fits and 「…」.
 */
export function cutText(text: string, max: number, cut = false, maxBytes = Number.POSITIVE_INFINITY): string {
  let out = "";
  let taken = 0;
  let bytes = 0;
  let over = false;
  for (const g of graphemes(plainLine(text))) {
    const b = jsonBytes(g);
    if (taken === max || bytes + b + jsonBytes(ELLIPSIS) > maxBytes) {
      over = true;
      break;
    }
    out += g;
    taken += 1;
    bytes += b;
  }
  if (over) return `${out.trimEnd()}${ELLIPSIS}`;
  return cut && out !== "" ? `${out}${ELLIPSIS}` : out;
}

/**
 * A body of `prefix` (「{sender}：」, 「{owner}想问：」: whole, its names cut already) and `text` (cut as `cutText`), the 120 characters
 * (`PUSH_TEXT_CHARS`) and the bytes (`PUSH_TEXT_BYTES`) covering the whole of it: the text is given what the prefix leaves. "" when
 * nothing of the text is left to show (the caller says its `sender` form then).
 */
export function bodyText(prefix: string, text: string, cut = false): string {
  const shown = cutText(text, Math.max(0, PUSH_TEXT_CHARS - seenLength(prefix)), cut, PUSH_TEXT_BYTES - jsonBytes(prefix));
  return shown === "" ? "" : `${prefix}${shown}`;
}
