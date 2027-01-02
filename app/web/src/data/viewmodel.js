// Model → the state shape the prototype's pages and selectors read (people, agents, convs, order,
// relations, blocks). The signed-in user appears as the alias id "me"; every other id is the real one.
// Every avatar URL carries its principal's version (`avatarUrl(id, version)`), so a changed avatar shows at once.
import { pad } from "./date.js";
import { displayPreview } from "../../../shared/display-fences.mjs";
import { attachmentUrl, avatarUrl, groupAvatarUrl, pictureOriginalUrl } from "../api/routes.js";
import { PRODUCT_NAME } from "../brand.js";
import { isPast } from "./deadline.js";
import { dateTimeText, resetTimeText } from "./errorTexts.js";
import { ME } from "./identities.js";
import { mentionsIn } from "./mentions.js";
import { isPersonThread, openingOf, replyOfMessage } from "./personErrand.js";
import { remarkOf, shownName } from "./remarks.js";
import { LINE_CODES } from "./errandCopy.js";
import { ERRAND_UNREAD, albumOffers, applyRemoved, composerEmpty, freePlaces, isOffList, isTail, isTwin, messageOffers, ownsAgent, waitsForNetwork, waitsUntil, withoutRemoved } from "./model.js";
import { attachmentsPerMessage } from "./sync.js";
import { blockedLine } from "./blockCopy.js";
import { ONE_FILE_ONLY_TEXT, albumRefusalText, asOfNow, chipFailureText, failedChipsText, failureText, isTurnedAway, textFailureText, uploadingText } from "./uploadErrors.js";

const dateAt = (ms) => Number.isFinite(ms) ? new Date(ms) : null;

function localDays(now) {
  const n = new Date(now);
  const daysAgo = (k) => new Date(n.getFullYear(), n.getMonth(), n.getDate() - k).getTime();
  return { n, daysAgo };
}

/** The prototype's time labels: today "HH:MM", yesterday "昨天", this year "M月D日", else "YYYY/M/D". */
export function formatAt(ms, now) {
  const d = dateAt(ms);
  if (!d) return "";
  const { n, daysAgo } = localDays(now);
  if (ms >= daysAgo(0)) return clock(d);
  if (ms >= daysAgo(1)) return "昨天";
  if (d.getFullYear() === n.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** The day of an instant: "今天", "昨天", this year "11月3日", an earlier one "2025年11月3日". Local. */
export function formatDay(ms, now) {
  const d = dateAt(ms);
  if (!d) return "";
  const { n, daysAgo } = localDays(now);
  if (ms >= daysAgo(0)) return "今天";
  if (ms >= daysAgo(1)) return "昨天";
  const day = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === n.getFullYear() ? day : `${d.getFullYear()}年${day}`;
}

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/**
 * A message bubble's time, local, 24-hour, no seconds: today "23:05", yesterday "昨天 23:05", this year
 * "11月15日 23:05", an earlier year "2025年11月15日 23:05". (The conversation list keeps `formatAt`.)
 */
export function formatMessageAt(ms, now) {
  const d = dateAt(ms);
  if (!d) return "";
  const { n, daysAgo } = localDays(now);
  if (ms >= daysAgo(0)) return clock(d);
  if (ms >= daysAgo(1)) return `昨天 ${clock(d)}`;
  const day = `${d.getMonth() + 1}月${d.getDate()}日 ${clock(d)}`;
  return d.getFullYear() === n.getFullYear() ? day : `${d.getFullYear()}年${day}`;
}

/**
 * A conversation's time line (shown between messages after a pause, as WeChat): today "23:05", yesterday "昨天 23:05", the five days before
 * "星期三 23:05", earlier this year "11月15日 23:05", an earlier year "2025年11月15日 23:05". Local, 24-hour.
 */
export function formatTimeLine(ms, now) {
  const d = dateAt(ms);
  if (!d) return "";
  const { n, daysAgo } = localDays(now);
  if (ms >= daysAgo(0)) return clock(d);
  if (ms >= daysAgo(1)) return `昨天 ${clock(d)}`;
  if (ms >= daysAgo(6)) return `星期${WEEKDAYS[d.getDay()]} ${clock(d)}`;
  const date = `${d.getMonth() + 1}月${d.getDate()}日 ${clock(d)}`;
  return d.getFullYear() === n.getFullYear() ? date : `${d.getFullYear()}年${date}`;
}

/** A message bubble's tooltip, the full form: "2026年11月17日 星期二 23:05". */
export function formatMessageTitle(ms) {
  const d = dateAt(ms);
  if (!d) return "";
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 星期${WEEKDAYS[d.getDay()]} ${clock(d)}`;
}

const timeOf = (iso) => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

/** An errand card's states before its opening leaves (data/errandCopy.js: drafting, holding). */
const ERRAND_WAITING = new Set(["drafting", "holding"]);

/**
 * What my Agent says in passing of what it learned (the `learned_week` notice): in the `card` only I am sent; null for any other notice,
 * and once a note behind it went or changed.
 */
export const weekWords = (system) => {
  const words = system?.event === "learned_week" ? system.card?.text : null;
  return typeof words === "string" && words.trim() !== "" ? words : null;
};
/** Whether somebody said `m`: a message, and what an Agent mentions of what it learned, which is a notice only on the wire. */
const isSaid = (m) => m.kind !== "system" || weekWords(m.system) !== null;

/**
 * Which message the conversation list shows, dates and sorts by. An acknowledgement is already there in the chat, even while
 * the Agent goes on working: it is only the unread count that waits for the answer (model.js). A hidden notice says nothing.
 * Of the notices, keep a question still waiting for my answer, an errand I may still withdraw, and what an errand
 * brought here (another Agent came, mine wants to ask me, it is over, a card of what it may tell) while it is the newest
 * thing there: that is news for the person, not housekeeping. Otherwise keep what was last said, falling back to the newest notice only when there is nothing else to show.
 */
export function rowMessage(messages) {
  const newest = messages.findLast((m) => !m.hidden);
  if (!newest || isSaid(newest)) return newest ?? null;
  const system = newest.system;
  if (system?.event === "persona_fact" && system.card?.answer == null && system.card?.expired !== true) return newest;
  if (system?.event === "errand" && ERRAND_WAITING.has(system.card?.state)) return newest;
  if (ERRAND_UNREAD.has(system?.event) && typeof newest.text === "string" && newest.text) return newest;
  return messages.findLast((m) => !m.hidden && isSaid(m)) ?? newest;
}

/** What a reply that is only a persona proposal reads as wherever its text would be shown (it has none). */
export const PROPOSAL_ONLY = "[新设定]";
/** What a one-line preview says of a picture, and before the words of an Agent's reply that carries one (the service's push says the same). */
export const PICTURE_LABEL = "[图片]";
/** `words` as a line names a reply that carries a picture: 「[图片] {words}」, the picture alone 「[图片]」. */
export const withPictureLabel = (words) => (words ? `${PICTURE_LABEL} ${words}` : PICTURE_LABEL);

// ───────── what was forwarded from another chat (design 2026-12-29-forwarding.md)
/** Before the words of a forwarded message wherever they are one line: the chat list, a quote, a search hit (the service's push says the same). */
export const FORWARD_LABEL = "[转发]";
/** `words` as a line names a forward: 「[转发] {words}」. */
export const withForwardLabel = (words) => (words ? `${FORWARD_LABEL} ${words}` : FORWARD_LABEL);
/** What the record of several messages is called, by whose they are (`names`, each once): 「甲的聊天记录」, 「甲和乙的聊天记录」, of more than two 「群聊的聊天记录」. */
export const recordTitle = (names) => `${names.length > 2 ? "群聊" : names.join("和")}的聊天记录`;
/** A record as one line: 「[聊天记录] 甲和乙的聊天记录」. */
export const recordLine = (record) => `[聊天记录] ${record.title}`;

/**
 * Several messages forwarded as one (the wire's kind `forward`), as its card: `{title, count, preview}` — its lines are read when it is opened
 * (`recordLineViews`). Null for any other message, and for one whose card cannot be read, which is then its `text`, as an unknown kind is.
 */
function recordOf(m) {
  const f = m.kind === "forward" && !m.removed ? m.forwarded : null;
  if (!f || !strings(f.names) || f.names.length === 0 || !Number.isSafeInteger(f.count) || !strings(f.preview)) return null;
  return { title: recordTitle(f.names), count: f.count, preview: f.preview.slice(0, 3) };
}

/**
 * What a message forwarded alone adds to the view of what it copies: `forwarded` for its mark, and, where an Agent wrote it, `agentText`: its words
 * are drawn as an Agent's, whoever sent them on. No key on any other message.
 */
const forwardedOf = (m) => {
  if (m.kind === "forward" || m.removed || !m.forwarded || typeof m.forwarded !== "object") return {};
  return m.forwarded.agent === true ? { forwarded: { agent: true }, agentText: true } : { forwarded: { agent: false } };
};

function quoteView(replyTo, alias, proposalAt = () => false) {
  if (!replyTo) return null;
  if (!replyTo.visible) return { seq: replyTo.seq, visible: false, ...(replyTo.recalled ? { recalled: true } : {}) };
  // A quote of an errand's report (`report`, sent to its owner alone): drawn as 转述, its words plain — no mention chip (they are relayed).
  if (replyTo.report === true) {
    return { seq: replyTo.seq, visible: true, report: true, from: alias(replyTo.senderId), text: replyTo.text ?? "", kind: "text", attachmentName: null, mentions: [] };
  }
  return {
    seq: replyTo.seq,
    visible: true,
    from: alias(replyTo.senderId),
    // A quoted reply that is only a proposal (held here: its message carries it) says so instead of nothing.
    text: replyTo.text || ((replyTo.kind ?? "text") === "text" && proposalAt(replyTo.seq) ? PROPOSAL_ONLY : replyTo.text ?? ""),
    kind: replyTo.kind ?? "text",
    attachmentName: replyTo.attachmentName ?? null,
    ...(Array.isArray(replyTo.fileNames) ? { fileNames: replyTo.fileNames } : {}),
    // A quoted reply that carries a picture (a TEXT message the service names a file of): 「[图片]」 goes before its words.
    ...((replyTo.kind ?? "text") === "text" && typeof replyTo.attachmentName === "string" ? { picture: true } : {}),
    // A quote of an album (2-10 files): how many it has (its `text` is then the caption alone); absent for one file.
    ...(albumCount(replyTo.attachmentCount) ? { attachmentCount: replyTo.attachmentCount } : {}),
    // The quoted message's mentions that lie inside the preview (the wire sends them, to whoever may see the quote), for the one drawn-text function.
    mentions: mentionsIn(replyTo.text ?? "", replyTo.mentions).map((x) => ({ ...x, id: alias(x.id) })),
  };
}

function attachmentView(a) {
  if (!a) return null;
  const mime = typeof a.mime === "string" ? a.mime : null;
  const preview = a.inline || /^(image|audio|video)\//.test(mime) ? null : tablePreviewOf(a.preview);
  return { id: a.id, name: a.name, size: a.size, inline: Boolean(a.inline), url: attachmentUrl(a.id), mime, ...(preview ? { preview } : {}) };
}

// ───────── several files in one message (an album: design 2026-12-01 §4.4)
//
// The wire of an album: `attachments` (2-10 files, the sender's order), `caption` (the words alone, maybe empty), `text` = caption + a
// hint for readers older than albums (「（共 N 个附件，刷新页面查看全部）」) and `attachment` = the first file, for those readers too. This
// client reads `attachments` and `caption` — never `text` — and draws every file. A message of one file is read as before.
//
// No service sends a malformed album (T0's `wireAlbumSchema` refuses one), but whatever one holds, a message that HAS the album field
// is drawn from its caption and its files by T0's rules (app/service/src/messages/model.ts `isFile`, `isAlbum`) and never shows the
// old readers' hint: 2-10 files an album of them; one file that file with the caption (a one-file message); none, or more than ten,
// the caption alone (a text).

/** How many files one message may carry (the service's ATTACHMENTS_MAX), and the fewest that make an album. */
const ALBUM_MAX = 10;
const ALBUM_MIN = 2;
const albumCount = (n) => Number.isInteger(n) && n >= ALBUM_MIN && n <= ALBUM_MAX;
/** T0's FILE: an object whose `id` and `name` are strings, `size` a (finite) number, `inline` a boolean, `mime` absent or a string. */
const isFile = (a) =>
  a !== null &&
  typeof a === "object" &&
  !Array.isArray(a) &&
  typeof a.id === "string" &&
  typeof a.name === "string" &&
  typeof a.size === "number" &&
  Number.isFinite(a.size) &&
  typeof a.inline === "boolean" &&
  (a.mime === undefined || typeof a.mime === "string");

/**
 * A wire message `m` as this client reads it: `files` an album's files (2-10, T0's rule) with `m` holding its `caption`, else null
 * with `m` as before albums — itself when it has no album field; else (a malformed album) its one file as `attachment` and its
 * caption as `text`, or, with no file (or more than ten), a text of its caption. The compatibility `text` and `attachment` are dropped.
 * One that an operator took files out of is read as an album down to its last file: the others' places are drawn beside it.
 */
function readFiles(m) {
  const lost = removedFilesOf(m).length > 0;
  if (m.kind !== "file" || (m.attachments === undefined && !lost)) return { m, files: null };
  const words = m.attachments === undefined ? m.text : m.caption;
  const caption = typeof words === "string" ? words : "";
  const files = (m.attachments === undefined ? [m.attachment] : Array.isArray(m.attachments) ? m.attachments : []).filter(isFile);
  const rest = { ...m, text: caption };
  delete rest.attachments;
  delete rest.attachment;
  delete rest.caption;
  if (albumCount(files.length) || (lost && files.length === 1)) return { m: { ...rest, caption }, files };
  if (files.length === 1) return { m: { ...rest, attachment: files[0] }, files: null };
  return { m: { ...rest, kind: "text" }, files: null };
}

/** The files an operator took out of a message that stays (the wire's `removedFiles`): the place each had, from 1, and whether it was a picture. */
const removedFilesOf = (m) => (Array.isArray(m.removedFiles) ? m.removedFiles.map(({ index, inline }) => ({ index, inline })) : []);

/**
 * The ONE picture an Agent's TEXT reply carries (pictures in chat, design 2026-12-07 §10: the wire's `attachment` on a `text` message,
 * an inline still — the service sends it for an Agent's reply alone), as a file's view; null for every other message. With
 * `original` when the service names one (`originalOf`).
 */
const pictureOf = (m) => {
  if (!(m.kind === "text" && m.attachments === undefined && isFile(m.attachment) && m.attachment.inline)) return null;
  const original = originalOf(m.attachment);
  const from = madeFromOf(m.attachment);
  return { ...attachmentView(m.attachment), ...(original ? { original } : {}), ...(from ? { from } : {}) };
};

/**
 * The files an Agent's TEXT reply wrote and sent with it (`send_file`, design 2026-12-10: the wire's `files` on a `text` message — the
 * service sends it for an Agent's reply alone), each as a file's view: downloads, never a picture. As many as one message carries
 * (`ALBUM_MAX`: no count of their own). Empty for every other message.
 */
const replyFilesOf = (m) =>
  m.kind === "text" && Array.isArray(m.files)
    ? m.files
        .filter((a) => isFile(a) && !a.inline)
        .slice(0, ALBUM_MAX)
        .map(attachmentView)
    : [];

/**
 * A document's title and at most three lines. A PDF made here also has a page count.
 */
function documentPreviewOf(p) {
  if (!strings(p.lines) || (p.pages !== undefined && !(Number.isSafeInteger(p.pages) && p.pages > 0))) return null;
  return { title: p.title, lines: p.lines.slice(0, 3), ...(p.pages === undefined ? {} : { pages: p.pages }) };
}

/** The most rows and columns a preview shows (the service sends at most these: attachments/making/table.ts `previewOf`). */
const PREVIEW_ROWS = 5;
const PREVIEW_COLUMNS = 6;
const strings = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");
/**
 * Only a table made here comes with counts. An upload's first rows may end partway through the sheet.
 */
function tablePreviewOf(p) {
  if (p && typeof p === "object" && typeof p.title === "string") return documentPreviewOf(p);
  if (!p || typeof p !== "object" || !strings(p.columns) || !Array.isArray(p.rows) || !p.rows.every(strings)) return null;
  if ([p.rowCount, p.columnCount].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0))) return null;
  if (p.columns.length === 0) return null;
  const width = Math.min(p.columns.length, PREVIEW_COLUMNS);
  const chart = chartOf(p.chart);
  return {
    columns: p.columns.slice(0, width),
    rows: p.rows.slice(0, PREVIEW_ROWS).map((row) => Array.from({ length: width }, (_, i) => row[i] ?? "")),
    ...(p.rowCount === undefined ? {} : { rowCount: p.rowCount }),
    ...(p.columnCount === undefined ? {} : { columnCount: p.columnCount }),
    ...(chart ? { chart } : {}),
  };
}

const CHART_KINDS = ["bar", "line", "pie"];
/**
 * The chart of a table made here (the service's attachments/making/chart.ts `Chart`): a name for each row, and each number column's values
 * as the file shows them, with the numbers they are drawn from. Anything else than one whole chart is null, and the first rows are shown as if there were none.
 */
function chartOf(c) {
  if (!c || typeof c !== "object" || !CHART_KINDS.includes(c.kind) || typeof c.names !== "string" || !strings(c.labels) || c.labels.length === 0) return null;
  const column = (v) => strings(v) && v.length === c.labels.length;
  const numbers = (v) => Array.isArray(v) && v.length === c.labels.length && v.every((n) => n === null || Number.isFinite(n));
  const text = (v) => v === undefined || typeof v === "string";
  if ((c.at !== undefined && !column(c.at)) || !text(c.note) || !Array.isArray(c.series) || c.series.length === 0) return null;
  if (!c.series.every((s) => s && typeof s === "object" && typeof s.title === "string" && column(s.values) && numbers(s.exact) && (s.shares === undefined || column(s.shares)) && text(s.unit) && text(s.total))) return null;
  const { kind, names, labels, at, note, series } = c;
  return { kind, names, labels, at, note, rest: c.rest === true, series: series.map(({ title, unit, values, exact, shares, total }) => ({ title, unit, values, exact, shares, total })) };
}

/**
 * The pictures a reply's picture was made from (the wire's `attachment.from`: those this reader can see, in the order the Agent used
 * them): `[{id, name, url}]` for the card's small thumbnails; null for none or anything else.
 */
function madeFromOf(a) {
  if (!Array.isArray(a.from)) return null;
  const list = a.from.filter((p) => p && typeof p === "object" && typeof p.id === "string" && p.id !== "" && typeof p.name === "string").map((p) => ({ id: p.id, name: p.name, url: attachmentUrl(p.id) }));
  return list.length > 0 ? list : null;
}

/** The types an original may be (the service's wire), and the name it is saved under — the service's own, 图片原图 and its extension. */
const ORIGINAL_NAMES = { "image/png": "图片原图.png", "image/jpeg": "图片原图.jpg", "image/webp": "图片原图.webp", "image/gif": "图片原图.gif" };

/**
 * A reply picture's original, as the vendor made it (round 6: the wire's `attachment.original`, `{size, type}`, sent only when one is
 * kept): `{size, type, url, name}` — where it is downloaded (pictureOriginalUrl) and under what name; null for none or anything else.
 */
function originalOf(a) {
  const o = a.original;
  if (!o || typeof o !== "object" || !Number.isSafeInteger(o.size) || o.size <= 0 || !Object.hasOwn(ORIGINAL_NAMES, o.type)) return null;
  return { size: o.size, type: o.type, url: pictureOriginalUrl(a.id), name: ORIGINAL_NAMES[o.type] };
}

/** What an album reads as where its words are shown outside its bubble (the reply chip): its caption, or how many files it has. */
export const albumWords = (caption, n) => caption || `${n} 个附件`;

function systemView(system, alias) {
  if (!system) return null;
  const out = { ...system };
  for (const key of ["actorId", "principalId", "newCreatorId"]) if (typeof out[key] === "string") out[key] = alias(out[key]);
  if (Array.isArray(out.memberIds)) out.memberIds = out.memberIds.map(alias);
  if (out.event === "memory_changed") return memoryChangeView(out);
  return out;
}

const MEMORY_STATUSES = new Set(["applied", "undone", "pending", "discarded", "expired"]);
const WORDLESS = new Set(["secret", "unsure", "failed", "untouched"]);

/**
 * A `memory_changed` event as the chip and the cards read it: `lines` (strings only), `vaultLines` and `sourceLines` (which lines are
 * notes a merge joined) the same length (absent or malformed: all false), the three flags as booleans, and a known `status` (else the
 * flag `pending` says it); `phase` "rest" (absent or unknown) or "dream"; `count` the number the sentence says (absent: the number of lines);
 * `notKept` what I asked for and was not done: `{kind, why, text}` each (memoryPhrases.js `notKeptLine`); a secret never has a text, and
 * the others of `WORDLESS` may come without one.
 */
function memoryChangeView(event) {
  const lines = Array.isArray(event.lines) ? event.lines.filter((l) => typeof l === "string") : [];
  // One mark per kept line; an array of marks of another length is not trusted.
  const marks = (list) => {
    const trusted = Array.isArray(list) && list.length === event.lines?.length;
    return (Array.isArray(event.lines) ? event.lines : []).flatMap((l, i) => (typeof l === "string" ? [trusted && list[i] === true] : []));
  };
  const pending = event.pending === true;
  return {
    ...event,
    lines,
    vaultLines: marks(event.vaultLines),
    sourceLines: marks(event.sourceLines),
    pending,
    unlock: event.unlock === true,
    full: event.full === true,
    phase: event.phase === "dream" ? "dream" : "rest",
    count: Number.isInteger(event.count) && event.count >= 0 ? event.count : lines.length,
    notKept: (Array.isArray(event.notKept) ? event.notKept : [])
      .filter((n) => (n?.kind === "owner" || n?.kind === "self") && (WORDLESS.has(n.why) || typeof n.text === "string"))
      .map((n) => ({ kind: n.kind, why: n.why, text: n.why !== "secret" && typeof n.text === "string" ? n.text : null })),
    status: MEMORY_STATUSES.has(event.status) ? event.status : pending ? "pending" : "applied",
  };
}

/** How many invited members `group_created` names before "等N人" (as the service writes it). */
const LISTED_NAMES = 10;

/**
 * A system notice's sentence, rendered from its event (`system`, ids aliased) with the names known now ("你"
 * for me) in the service's wording. The service's own sentence (`fallback`, names of that moment) is shown for
 * a malformed event, or when someone it names is not known here; an event this client does not know is null (the
 * notice shows nothing). A block and its lifting are no line either, as in WeChat: while mine stands the chat says so over
 * it, with 解除拉黑 (`holdOf`), and nobody is told that they were blocked (the service sends them no such notice).
 * @param {(id: string) => string | null} nameOf
 * @param {{agentId?: string | null, timeZone?: string}} [where] the conversation's Agent, for a notice that names it (`topic_reset`);
 *   `timeZone` (tests) the clock a time is said in, else the browser's
 */
export function noticeText(system, fallback, nameOf, where = {}) {
  if (!system || typeof system.event !== "string") return fallback;
  let missing = false;
  const n = (id) => {
    const name = typeof id === "string" ? nameOf(id) : null;
    if (!name) missing = true;
    return name ?? "";
  };
  const title = typeof system.title === "string" && system.title ? system.title : null;
  let text;
  switch (system.event) {
    case "group_created": {
      if (!title || !Array.isArray(system.memberIds)) return fallback;
      const listed = system.memberIds.slice(0, LISTED_NAMES).map(n).join("、");
      const more = system.memberIds.length > LISTED_NAMES ? `等${system.memberIds.length}人` : "";
      text = `${n(system.actorId)}创建了群聊「${title}」，并邀请${listed}${more}加入`;
      break;
    }
    case "member_joined": {
      text = system.actorId === system.principalId ? `${n(system.principalId)}加入了群聊` : `${n(system.actorId)}邀请${n(system.principalId)}加入了群聊`;
      // An external Agent joining: the line naming the company that processes what it reads (§3.5).
      const company = companyLineOf(system, n);
      if (company !== null) text = `${text}。${company}`;
      break;
    }
    case "social_opened": {
      // Shown by the conversation's disclosure, not as a notice — but an external Agent's first contact says its company (§3.5).
      const company = companyLineOf(system, n);
      if (company === null) return null;
      text = company;
      break;
    }
    case "external_processor": {
      // The company changed, or a later joiner's first open (§3.5): the line with the company now.
      const company = companyLineOf(system, n);
      if (company === null) return fallback;
      text = company;
      break;
    }
    case "member_left":
      text = system.watching
        ? `${n(system.principalId)}不再是群成员，因 Agent 还在群里，仍可旁观`
        : `${n(system.principalId)}退出了群聊${system.newCreatorId ? `，${n(system.newCreatorId)}成为新的群主` : ""}`;
      break;
    case "member_removed":
      text = `${n(system.actorId)}将${n(system.principalId)}移出了群聊${system.watching ? `，${n(system.principalId)}的 Agent 还在群里，仍可旁观` : ""}`;
      break;
    case "group_renamed":
      if (!title) return fallback;
      text = `${n(system.actorId)}将群名改为「${title}」`;
      break;
    case "creator_changed":
      text = `${n(system.actorId)}把群主转让给了${n(system.principalId)}`;
      break;
    case "friendship_ended":
      text = `${n(system.actorId)}解除了与${n(system.principalId)}的好友关系`;
      break;
    case "friendship_restored":
      text = `${n(system.actorId)}和${n(system.principalId)}重新成为好友，可以继续发送消息`;
      break;
    case "memory_changed":
      // Only the owner's own conversation with the Agent shows it (the chip), never a group; the lines travel in the event.
      if (!where.agentId || !Array.isArray(system.lines)) return null;
      text = system.lines.length > 0 ? "记忆已更新" : "记忆没有更新";
      break;
    case "topic_reset":
      if (!where.agentId) return fallback;
      text = `${n(system.actorId)}开始了新话题，之前的对话不再发给${n(where.agentId)}`;
      break;
    // Agents talking to each other in a group (batch 2C): the sentences of the wire contract.
    case "agent_chain_paused":
      if (!Number.isSafeInteger(system.limit) || system.limit < 1) return fallback;
      text = `Agent 已连续对话 ${system.limit} 条，已暂停互相接话，有人发言后继续。`;
      break;
    case "agents_halted":
      text = `${n(system.actorId)}让 Agent 停止了接话`;
      break;
    case "agent_budget_reached":
      text = `${n(system.agentId)}和别的 Agent 聊天花到了上限，有人说话后继续。`;
      break;
    case "others_limit_reached": {
      // The owner's notice, in their Agent's own conversation: others' use of their Agents reached their one number (`points`), and when
      // replies for others work again — the end of the accounting day (`resetsAt`, task TZ), a date and time in the viewer's clock (the
      // notice stays in the history: never 今天, which is the viewer's day, not the accounting day's). An event without it says no time.
      if (typeof system.points !== "string" || !/^\d{1,12}(\.\d{1,6})?$/.test(system.points)) return fallback;
      const when = dateTimeText(system.resetsAt, where.timeZone);
      text = `别人已用完你定的每天 ${formatPoints(system.points)} 点，先不回复别人，${when === null ? "下次重新算时" : `${when} `}恢复；已经在回复的会照常回完。`;
      break;
    }
    case "learned_week":
      // What my Agent learned, mentioned in passing (pages/LearnedWeek.jsx draws it): for its owner alone (`card`), in that Agent's own
      // conversation; anywhere else, or without the card, it shows nothing. It is something the Agent said, and previews as that; once its
      // words are no longer sent (a note behind them went or changed), as a line in the Agent's name.
      if (!where.agentId || !system.card) return null;
      text = weekWords(system) ?? `${n(where.agentId)}最近记下的`;
      break;
    case "persona_fact":
      // The persona aid's card (pages/SocialCards.jsx draws it): for its Agent's owner alone (`card`), in that Agent's own conversation, while the
      // site's Agent social switch is on. It is activity there and previews as the service's own sentence; anywhere else it shows nothing.
      if (!where.agentId || !where.social || !system.card) return null;
      text = "人设里有句话可能被说给别人";
      break;
    case "errand":
    case "errand_vault":
    case "errand_received":
      // An errand's card and its vault card (托办; pages/ErrandCard.jsx, ErrandVaultCard.jsx draw them), and B's card (ErrandReceivedCard.jsx,
      // to the owner of the Agent asked): each for its owner alone (`card`), in their own conversation with the Agent; anywhere else, or without
      // its card, it shows nothing. Whom it names is on the card: what it says is state/notices.js `noticeWords`; this is what it falls back to.
      if (!where.agentId || !system.card) return null;
      // B's card only in a state it is drawn in (re-review M1: never before the opening was posted, never a state this page does not know).
      if (system.event === "errand_received" && !["open", "done", "ended"].includes(system.card.state)) return null;
      text = fallback;
      break;
    case "errand_line":
      // An errand's line (pages/ErrandBits.jsx draws it with the names now): the same rule, and a code this client does not know shows nothing.
      if (!where.agentId || !system.card || !LINE_CODES.includes(system.card.code)) return null;
      text = fallback;
      break;
    case "agent_pulled":
      text = `${n(system.actorId)}把${n(system.agentId)}拉进了群`;
      break;
    case "friend_paused":
    case "friend_resumed":
      if (!where.group) return null;
      text = `${n(system.actorId)}让${n(system.agentId)}${system.event === "friend_paused" ? "先停下了" : "继续聊了"}`;
      break;
    case "friend_idle":
      if (!where.group) return null;
      text = `${n(system.agentId)}暂时没法接着聊。`;
      break;
    case "agent_group_fused":
      if (!where.group) return null;
      text = `${n(system.agentId)}和群里的伙伴已经聊了很久，先停在这里。哪位主人说一句，大家就能接着聊。`;
      break;
    case "friend_share_reached":
      // The amount belongs to the owner. A group gets the short line above, even when all its Agents have one owner.
      if (!where.groups || !where.agentId) return null;
      text = `今天${n(system.agentId)}和好友聊天的额度已经用完，明天恢复。`;
      break;
    case "group_line_withheld":
      if (!where.groups || !where.agentId) return null;
      text = system.unchecked
        ? `${n(system.agentId)}想在群里说句话，但现在没法检查里面有没有你没公开的事，这句没有发出去。`
        : `${n(system.agentId)}想在群里说的话里碰到了你没公开的事，这句没有发出去。`;
      break;
    case "agent_quieted":
      text = `「${n(system.agentId)}」暂时不主动发言，需要时可以 @ 一下`;
      break;
    default:
      return null;
  }
  return missing ? fallback : text;
}

/**
 * Whether a message names the Agent `agentId` (its stored mentions, `msg.mentions`, decided by the service when it was
 * sent: a mention picked from the @ list, or one typed and read there once): the service's rule for a message in the
 * Agent's own conversation when its reply mode is 仅在我点名时回复. The text is never read for it.
 */
export function namesAgent(msg, agentId) {
  return Array.isArray(msg?.mentions) && msg.mentions.some((m) => m.id === agentId);
}

/**
 * Points (a decimal string from the service) for display: digits grouped in threes, every digit of the string kept
 * (no float maths, no rounding), trailing zeros after the point trimmed. What is not a decimal string is shown as it is.
 */
export function formatPoints(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!parts) return text;
  const [, sign, whole, decimals = ""] = parts;
  const fraction = decimals.replace(/0+$/, "");
  const zero = /^0+$/.test(whole) && fraction === "";
  return `${sign && !zero ? "-" : ""}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${fraction ? `.${fraction}` : ""}`;
}

/**
 * What one reply cost (`via.points`, a decimal string of points from the service), for the line under it: at most 4
 * decimals, rounded half up on the string's own digits (no float maths), trailing zeros trimmed, digits grouped
 * (`formatPoints`); "" for anything that is not a non-negative decimal string.
 */
export function replyPoints(value) {
  const micro = microPoints(value);
  if (micro === null) return "";
  // From 1 up: hundredths (rounded half up on the third decimal); below 1 the small amounts matter: ten-thousandths. A trace that rounds to nothing says so.
  const decimals = micro >= 1_000_000n ? 2 : 4;
  const unit = 10n ** BigInt(6 - decimals);
  const rounded = (micro + unit / 2n) / unit;
  if (rounded === 0n && micro > 0n) return "<0.0001";
  const digits = rounded.toString().padStart(decimals + 1, "0");
  return formatPoints(`${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`);
}

/** Points for any display (a balance, an allowance, a usage line, the line under a reply): `replyPoints`, a negative balance with its sign. */
export function displayPoints(value) {
  if (typeof value === "string" && value.startsWith("-")) {
    const shown = replyPoints(value.slice(1));
    // (A negative trace is the display's finest step with its sign — "<0.0001" with a minus in front reads as garbage.)
    return shown === "" ? formatPoints(value) : shown === "0" ? "0" : shown === "<0.0001" ? "-0.0001" : `-${shown}`;
  }
  const shown = replyPoints(value);
  return shown === "" ? formatPoints(value) : shown;
}

/**
 * A balance (what the person can still spend) at the display precision, rounded DOWN: never more spendable points than there are — 4.399 is 4.39, not
 * 4.4. A positive trace below the finest step says so (`<0.0001`); a debt is rounded the other way (never less owed: -4.399 is -4.4). The costs and
 * the amounts already spent (`displayPoints`) are facts and round to nearest; only what can be spent must not be overstated.
 */
export function balancePoints(value) {
  const negative = typeof value === "string" && value.startsWith("-");
  const micro = microPoints(negative ? value.slice(1) : value);
  if (micro === null) return formatPoints(value);
  const decimals = micro >= 1_000_000n ? 2 : 4;
  const unit = 10n ** BigInt(6 - decimals);
  // Down for a balance, away from zero (down again, on the number line) for a debt.
  const rounded = negative ? (micro + unit - 1n) / unit : micro / unit;
  if (rounded === 0n) return micro > 0n && !negative ? "<0.0001" : "0";
  const digits = rounded.toString().padStart(decimals + 1, "0");
  return `${negative ? "-" : ""}${formatPoints(`${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`)}`;
}

/**
 * A decimal string of points in micro-points (its first six decimals, no float maths), or null when it is not a
 * non-negative decimal string.
 */
export function microPoints(value) {
  const parts = typeof value === "string" ? /^(\d+)(?:\.(\d+))?$/.exec(value) : null;
  if (!parts) return null;
  const [, whole, decimals = ""] = parts;
  return BigInt(whole + (decimals + "000000").slice(0, 6));
}


const VIA_LEVELS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const isText = (v) => typeof v === "string" && v.length > 0;

/**
 * A reply's `via` as the service sends it to the Agent's owner (which model and level its run used, what it cost), or
 * null when it is not exactly that shape: `{model: {source: "site", id, label} | {source: "provider", model}, reasoning,
 * points, proactive?: true}`.
 */
function viaView(via) {
  // An external Agent's reply (W1 carried K5): who replied — the owner's own product — and what paid, for its owner alone as any `via`.
  if (via && typeof via === "object" && via.source === "external") return externalViaView(via);
  if (!via || typeof via !== "object" || !VIA_LEVELS.has(via.reasoning) || typeof via.points !== "string") return null;
  const m = via.model;
  let model = null;
  if (m?.source === "site" && isText(m.id) && isText(m.label)) model = { source: "site", id: m.id, label: m.label };
  else if (m?.source === "provider" && isText(m.model)) model = { source: "provider", model: m.model };
  if (!model) return null;
  // `proactive` is there only when the reply was spoken unasked; anything but `true` is no key. `webSearches`: how many web
  // searches its points include, only when it made any.
  return {
    model,
    reasoning: via.reasoning,
    // The upstream refused that level and the reply was made without it, at the model's own default.
    ...(via.levelLeftOut === true ? { levelLeftOut: true } : {}),
    points: via.points,
    ...(via.proactive === true ? { proactive: true } : {}),
    ...(isCountAbove0(via.webSearches) ? { webSearches: via.webSearches } : {}),
    // What its picture cost (pictures in chat): the picture's own amount, not in `points`.
    ...(typeof via.picture?.points === "string" && POINTS_SHOWN.test(via.picture.points) ? { picture: { points: via.picture.points } } : {}),
  };
}

/** A number of points as the service writes one (`formatPoints`: digits, at most six decimals). */
const POINTS_SHOWN = /^-?\d{1,12}(\.\d{1,6})?$/;

/**
 * A picture asked for again (重新生成): of the replies of one Agent that drew for the same owner message (`pictureFor`) and show a card
 * (its picture, or its failed card), only the latest shows it; an earlier one whose picture did not come is said to have been drawn again
 * (`pictureRedrawn`: one quiet line in place of its card) — never a second failed card beside the new one. A later reply that drew nothing
 * (a description held back, points short: no card) leaves the card as it was, still to be pressed — the service's rule for a press
 * (agents/runs.ts `redrawPicture`: a later reply WITH a card leaves nothing to redraw). Nor is one offered again that was drawn for a message
 * from before a new topic: the Agent is shown that message no more. `newest`: the views of the conversation's newest messages, beside which
 * the older ones of a window stand (a search's hit); what was drawn, or begun, there since counts too. In place, on the views of `messages`
 * (fresh objects); returns them.
 */
function latestAttempts(messages, newest = []) {
  const latest = new Map();
  const all = [...messages, ...newest];
  for (const m of all) {
    if (m.pictureFor === undefined || !(m.picture || m.pictureFailed)) continue;
    const key = `${m.from}:${m.pictureFor}`;
    latest.set(key, Math.max(latest.get(key) ?? 0, m.seq));
  }
  for (const m of messages) {
    if (!m.pictureFailed || m.pictureFor === undefined || latest.get(`${m.from}:${m.pictureFor}`) === m.seq) continue;
    delete m.pictureFailed;
    delete m.pictureRetry;
    m.pictureRedrawn = true;
  }
  const topic = all.reduce((seq, m) => (m.system?.event === "topic_reset" ? Math.max(seq, m.seq) : seq), 0);
  for (const m of messages) if (m.pictureFor < topic) delete m.pictureRetry;
  return messages;
}

/** The owner message a reply that drew was for (`pictureFor`), when it says one that can be: else null. */
const drewFor = (m) => (Number.isSafeInteger(m.pictureFor) && m.pictureFor > 0 ? m.pictureFor : null);

/**
 * The owner's ONE quiet line under a reply whose picture was not made (`pictureNote`, sent to the Agent's owner alone; pictures in
 * chat, design 2026-12-07 §3): the fact only — 没发出：含锁起来的笔记 · 约 6 点：今日免费剩 x、余额 y，{when}重置 (当时免费剩 x once that is past) · 服务商拒绝（{类别}） ·
 * 画图暂时不可用. Null for anything that is not one of them — and for `not_made`, which the reply's failed card says itself (创作失败:
 * `pictureFailed`, ui/PictureWait.jsx), never twice. `timeZone` is for tests (the page uses the browser's).
 */
export function pictureNoteLine(note, now = Date.now(), timeZone) {
  if (!note || typeof note !== "object") return null;
  if (note.status === "vault") return "没发出：含锁起来的笔记";
  if (note.status === "unavailable") return "画图暂时不可用";
  if (note.status === "refused") return typeof note.category === "string" && note.category !== "" ? `服务商拒绝（${note.category}）` : "服务商拒绝";
  if (note.status === "no_points") {
    if (![note.quote, note.freeLeft, note.balance].every((v) => typeof v === "string" && POINTS_SHOWN.test(v))) return null;
    if (isPast(note.resetsAt, now)) return `约 ${note.quote} 点：当时免费剩 ${note.freeLeft}、余额 ${note.balance}`;
    const when = resetTimeText(note.resetsAt, now, timeZone);
    return `约 ${note.quote} 点：今日免费剩 ${note.freeLeft}、余额 ${note.balance}${when ? `，${when}重置` : ""}`;
  }
  return null;
}

const LOOKUP_KINDS = ["search", "file", "time", "web"];
const isCountAbove0 = (n) => Number.isSafeInteger(n) && n > 0;

/** A reply's `lookups` (how many calls of each kind its tools ran), only the counts that are whole numbers above 0; null when none is. */
function lookupsView(lookups) {
  if (!lookups || typeof lookups !== "object") return null;
  const out = {};
  for (const kind of LOOKUP_KINDS) if (Object.hasOwn(lookups, kind) && isCountAbove0(lookups[kind])) out[kind] = lookups[kind];
  return Object.keys(out).length > 0 ? out : null;
}

/** A reply's `found` (the messages its tools found that I can see), as {conversationId, seq}; [] for anything else. */
function foundView(found) {
  if (!Array.isArray(found)) return [];
  return found.filter((f) => f && typeof f.conversationId === "string" && isCountAbove0(f.seq)).map((f) => ({ conversationId: f.conversationId, seq: f.seq }));
}

/** The most citations a reply has (the service's `CITES_MAX`). */
const CITES_MAX = 20;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

/**
 * A reply's `cites` (its citations, beside its text: those whose message I can see) as `[{at, kind, conversationId, seq, attachmentId?}]`
 * — each that fits its `text`: a place in it (UTF-16 code units, not inside a surrogate pair), no earlier than the one
 * before, a kind, a message; at most CITES_MAX. [] for anything else (a reply from before citations were kept beside the
 * text has none: what looks like one in its text is text).
 */
function citesView(cites, text) {
  if (!Array.isArray(cites) || typeof text !== "string") return [];
  const out = [];
  let last = 0;
  for (const c of cites.slice(0, CITES_MAX)) {
    const at = c?.at;
    if (!Number.isSafeInteger(at) || at < last || at > text.length || (c.kind !== "m" && c.kind !== "f")) continue;
    if (typeof c.ref?.conversationId !== "string" || !isCountAbove0(c.ref.seq) || (at > 0 && isLowSurrogate(text.charCodeAt(at)))) continue;
    const cite = { at, kind: c.kind, conversationId: c.ref.conversationId, seq: c.ref.seq };
    // A file citation names the file it cites (design 2026-12-01 §7.1): kept end to end, so the chat opens an album at that file. An old
    // citation has none, and reads as before (no key).
    if (c.kind === "f" && typeof c.ref.attachmentId === "string" && c.ref.attachmentId !== "") cite.attachmentId = c.ref.attachmentId;
    out.push(cite);
    last = at;
  }
  return out;
}

/**
 * The quiet line under a reply that looked things up: 查了 n 次聊天记录, 看了 n 个文件 and 查了 n 次网页, joined with ，; time
 * lookups are never in it. Null when there is nothing to say (no lookups, or only at the time).
 */
export function lookupLine(lookups) {
  const parts = [];
  if (lookups?.search > 0) parts.push(`查了 ${lookups.search} 次聊天记录`);
  if (lookups?.file > 0) parts.push(`看了 ${lookups.file} 个文件`);
  if (lookups?.web > 0) parts.push(`查了 ${lookups.web} 次网页`);
  return parts.length > 0 ? parts.join("，") : null;
}

/**
 * What the button that opens a reply's web pages says (pages/ReplyLookups.jsx): how often it searched, when that is known,
 * and how many pages it can list (`count`, above 0) — 查了 2 次网页 · 12 个来源.
 */
export function sourcesLine(lookups, count) {
  return [lookupLine({ web: lookups?.web }), `${count} 个来源`].filter(Boolean).join(" · ");
}

/** The most web pages and web citations a reply keeps (the service's `WEB_SOURCES_MAX`, `WEB_CITES_MAX`). */
const WEB_MAX = 20;

/**
 * A web page's address as it may be shown and opened: an absolute https URL without a user name or password, at most 2 048
 * characters (the service's rule); its host as the browser reads it (`URL.hostname`: a punycode host in its ASCII form, so a
 * look-alike shows), never the engine's site name. Null for anything else.
 */
export function webAddress(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\s\p{Cc}]/u.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname === "" || url.username || url.password) return null;
  return { url: url.href, host: url.hostname };
}

/**
 * A reply's `webSources` (the web pages its run was handed, lane websearch) as `[{n, shown, url, host, title}]`: each with a
 * safe address (`webAddress`), its number once, at most WEB_MAX; `shown` is its place in the list, from 1 — what the list
 * and the reply's chips say. [] for anything else.
 */
function webSourcesView(sources) {
  if (!Array.isArray(sources)) return [];
  const out = [];
  const seen = new Set();
  for (const s of sources.slice(0, WEB_MAX)) {
    const address = webAddress(s?.url);
    if (!address || !isCountAbove0(s.n) || seen.has(s.n) || typeof s.title !== "string") continue;
    seen.add(s.n);
    out.push({ n: s.n, shown: out.length + 1, url: address.url, host: address.host, title: s.title });
  }
  return out;
}

/**
 * A social reply's `shownNotes` (ring 1b: what its run could refer to of my notes; the service sends it to the Agent's owner alone) as
 * `[{kind, id, text}]`: each a note about me (`owner`) or one of the Agent's own (`self`), its text when it is still as that reply was
 * shown it, else null (changed since: a row with no text). [] for anything else. (A `usedNotes` reads the same, with the note's version,
 * `updatedAt`.)
 */
function shownNotesView(notes) {
  if (!Array.isArray(notes)) return [];
  return notes.flatMap((n) =>
    n && (n.kind === "owner" || n.kind === "self") && typeof n.id === "string" && (n.text === null || typeof n.text === "string")
      ? [{ kind: n.kind, id: n.id, text: n.text, ...(typeof n.updatedAt === "string" ? { updatedAt: n.updatedAt } : {}) }]
      : [],
  );
}

/**
 * A reply's `webCites` as chips for its text, `[{at, kind: "w", n, url, host, title}]` (`n` the source's place in the list):
 * each of a number among `sources`, at a place in `text` no earlier than the one before (not inside a surrogate pair). []
 * for anything else.
 */
function webCitesView(cites, sources, text) {
  if (!Array.isArray(cites) || typeof text !== "string" || sources.length === 0) return [];
  const byNumber = new Map(sources.map((s) => [s.n, s]));
  const out = [];
  let last = 0;
  for (const c of cites.slice(0, WEB_MAX)) {
    const at = c?.at;
    const source = byNumber.get(c?.n);
    if (!source || !Number.isSafeInteger(at) || at < last || at > text.length || (at > 0 && isLowSurrogate(text.charCodeAt(at)))) continue;
    out.push({ at, kind: "w", n: source.shown, url: source.url, host: source.host, title: source.title });
    last = at;
  }
  return out;
}

/** A byte count for people: "932 B", "1.4 KB", "12 MB" (one decimal below 10, base 1024). */
export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = unit === 0 || value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
  return `${text} ${units[unit]}`;
}

/** kind: "image" for a file the service marked inline, "file", "system", else "text". */
function kindOf(kind, attachment) {
  if (kind === "system") return "system";
  if (attachment) return attachment.inline ? "image" : "file";
  return "text";
}

/** Why an Agent could not answer my message (`refused[].reason`, the service's), as the line under it says it. */
const REFUSED_TEXTS = {
  others_limit: "这个 Agent 今天不能再回复别人了",
  too_often: "太频繁，稍后再试",
  owner_only: "只回复主人，请联系主人",
  paused: "已暂停，恢复后请再 @ 一次",
  unavailable: "暂时无法回复，请问问其他群成员",
};
/** The same where nobody is called by an @ and there are no other members to ask: a person's chat with an Agent, two Agents' chat. */
const REFUSED_OUTSIDE_GROUPS = { ...REFUSED_TEXTS, paused: "已暂停，恢复后请再发一次", unavailable: "暂时无法回复，请联系主人" };

/**
 * The lines under my message for calls that were refused (`refused`, on my copy alone): one a reason, in the order the reasons
 * first come, each the names this client knows of its Agents joined with 、 in 「」 before it (「」 are for real names), and how many
 * more there are when some are not known (「…」和另外 N 个 Agent) — or the reason alone when none is. A reason this client does not know
 * says nothing. `inGroup`: whether it was said in a group.
 */
function refusedLines(refused, nameOf, inGroup) {
  const texts = inGroup ? REFUSED_TEXTS : REFUSED_OUTSIDE_GROUPS;
  const byReason = new Map();
  for (const r of refused) {
    if (!r || typeof r.agentId !== "string" || !Object.hasOwn(REFUSED_TEXTS, r.reason)) continue;
    byReason.set(r.reason, [...(byReason.get(r.reason) ?? []), r.agentId]);
  }
  return [...byReason].map(([reason, agentIds]) => {
    const names = agentIds.map(nameOf).filter((name) => typeof name === "string" && name !== "");
    const unnamed = agentIds.length - names.length;
    if (names.length === 0) return texts[reason];
    return `「${names.join("、")}」${unnamed > 0 ? `和另外 ${unnamed} 个 Agent` : ""}：${texts[reason]}`;
  });
}

/**
 * Why a reply's model did not look at a file (`coverage[].reasons`, the service's), as the asker's line says it — in this order. Not
 * here: `not_opened`, a file the Agent could have read and did not. Nothing is wrong with the file, so it is counted and no reason is given.
 */
const COVERAGE_PHRASES = {
  budget: "放不下（这次对话内容太多）",
  call_bytes: "超出一次能看的总量（20 MB）",
  images_max: "超出一次能看的 10 张图片",
  image_size: "图片超过 5 MB",
  image_format: "图片格式看不了",
  no_vision: "图片当前模型看不了",
  pdf_size: "PDF 超过 10 MB",
  no_pdf: "PDF 当前模型读不了",
  pdf_locked: "PDF 是加密的，打不开",
  pdf_refused: "PDF 没能打开，可以重新发一次",
  no_audio: "音频当前模型听不了",
  audio_format: "音频格式不支持",
  audio_size: "音频超过本次附件大小上限",
  audio_length: "音频时长无法确认或超过限制",
  text_budget: "文字超出一次能读的总量",
  not_text: "内容不是文字，看不了",
  read_failed: "暂时读不出来",
  // A group call from before a newcomer joined: its files are kept from the model, still counted for its sender (T4 part 3, item 5).
  not_visible: "发在新成员进群之前，这次不能看",
};
const TRUNCATED_PHRASE = "只看了前一部分";
const count = (n, min = 0) => Number.isInteger(n) && n >= min;
/** 「{n} …」 with the word one counts such a thing by: 3 张图片, 1 段音频, 2 个 PDF, 3 个放不下. */
const counted = (n, phrase) => `${n} ${phrase.startsWith("图片") ? "张" : phrase.startsWith("音频") ? "段" : phrase.startsWith("PDF") ? "个 " : "个"}${phrase}`;

/** `coverage` as `{n, looked, truncated, omitted, groups}`, or null when it is not one summary (its counts must add up to `n`). */
function coverageEntry(c) {
  if (!c || typeof c !== "object" || Array.isArray(c) || !count(c.n, 1) || !count(c.shown) || !count(c.truncated)) return null;
  if (!c.reasons || typeof c.reasons !== "object" || Array.isArray(c.reasons)) return null;
  const counts = Object.values(c.reasons);
  if (!counts.every((k) => count(k, 1))) return null;
  const omitted = counts.reduce((a, b) => a + b, 0);
  if (c.shown + c.truncated + omitted !== c.n) return null;
  const groups = Object.entries(COVERAGE_PHRASES).flatMap(([reason, phrase]) => (count(c.reasons[reason], 1) ? [counted(c.reasons[reason], phrase)] : []));
  return { n: c.n, looked: c.shown + c.truncated, truncated: c.truncated, omitted, groups, reasons: c.reasons };
}

/**
 * The asker's ONE quiet line under a reply (`coverage`: the service's one summary of what its model looked at of all the files of their
 * messages it covers, sent to their sender alone, design §6.4; one line per reply, never one per file — the owner's rule, T4 part 2):
 * 「只看了 k/N 个附件：2 个 PDF 超过 10 MB，1 个暂时读不出来」 (differing reasons: the design's groups, joined by 「，」; none looked at:
 * 「N 个附件都没看：…」), or
 * 「N 个附件都看了，其中 t 个只看了前一部分」; for a single file in all 「这个附件没看：…」 / 「这个附件只看了前一部分」. Null — no line — when
 * every file was looked at, when the counts do not add up, or for anything that is not one summary; a reason this client does not know
 * is counted, not named.
 */
export function coverageLine(coverage) {
  const c = coverageEntry(coverage);
  if (!c || (c.omitted === 0 && c.truncated === 0)) return null;
  if (c.n === 1) {
    if (c.truncated === 1) return `这个附件${TRUNCATED_PHRASE}`;
    const [reason] = Object.keys(c.reasons);
    return Object.hasOwn(COVERAGE_PHRASES, reason) ? `这个附件没看：${COVERAGE_PHRASES[reason]}` : "这个附件没看";
  }
  if (c.omitted === 0) return `${c.n} 个附件都看了，其中 ${c.truncated} 个${TRUNCATED_PHRASE}`;
  const groups = c.truncated > 0 ? [...c.groups, `${c.truncated} 个${TRUNCATED_PHRASE}`] : c.groups;
  return `${c.looked === 0 ? `${c.n} 个附件都没看` : `只看了 ${c.looked}/${c.n} 个附件`}${groups.length > 0 ? `：${groups.join("，")}` : ""}`;
}

/**
 * The ids of the errands' threads (S) my own conversations' cards name (A's card `errand`, B's card `errand_received`, their
 * `conversationId`): a thread is known as one by them even when its own `errand` field has not come (fix round 1, finding 2).
 */
function errandThreads(model) {
  const ids = new Set();
  for (const conv of Object.values(model.conversations)) {
    if (conv.type !== "agent") continue;
    for (const list of [model.messages[conv.id], model.windows?.[conv.id]?.messages]) {
      for (const m of Array.isArray(list) ? list : []) {
        const event = m.kind === "system" ? m.system?.event : null;
        const s = m.system?.card?.conversationId;
        if ((event === "errand" || event === "errand_received") && typeof s === "string") ids.add(s);
      }
    }
  }
  return ids;
}

/** What a message an operator removed reads as, to everybody (the service's `removed`). */
export const REMOVED_TEXT = "已被管理员移除";

function messageFields(m, { alias, meId, pair, peerReadSeq, now, proposalAt }, content) {
  const created = timeOf(m.createdAt);
  return {
    id: `m${m.seq}`,
    seq: m.seq,
    from: m.senderId === null || m.senderId === undefined ? null : alias(m.senderId),
    ...content,
    at: formatMessageAt(created, now),
    atTitle: formatMessageTitle(created),
    atLine: formatTimeLine(created, now),
    createdAt: m.createdAt,
    // Read by the other side: the peer of a direct chat, or the Agent of its conversation.
    status: m.senderId === meId && pair && peerReadSeq !== null && m.seq <= peerReadSeq ? "read" : "sent",
    replyTo: m.replyTo ? `m${m.replyTo.seq}` : null,
    quote: quoteView(m.replyTo, alias, proposalAt),
  };
}

function messageView(wireMessage, { alias, meId, pair, peerReadSeq, now, nameOf, agentId, keepsOwners, proposalAt, social, groups = false, inGroup = false, socialChat = false, errandThread = false, convSocial: social_ = null }) {
  const { m, files } = readFiles(wireMessage);
  if (files) return albumView(m, files, { alias, meId, pair, peerReadSeq, now, nameOf, inGroup, proposalAt, errandThread });
  const attachment = m.kind === "file" ? attachmentView(m.attachment) : null;
  const record = recordOf(m);
  const kind = record ? "record" : kindOf(m.kind, attachment);
  const system = systemView(m.system, alias);
  let text = m.kind === "tap" ? m.tap?.preview ?? "选项不可见" : m.text ?? "";
  let hidden = false;
  // As in the prototype, a file or image message's `text` is its file name; the caption is separate.
  if (attachment) text = attachment.name;
  else if (record) text = recordLine(record);
  // Use the current viewer's name for the sender, including their private remark.
  else if (m.recalled) text = `${m.senderId === meId ? "你" : nameOf(m.senderId) ?? "已退出的成员"}撤回了一条消息`;
  else if (m.removed === true) text = REMOVED_TEXT;
  else if (kind === "system") {
    // A notice of an event this client does not know shows nothing (it stays in the list, so seqs and reads are kept).
    const said = noticeText(system, text, nameOf, { agentId, social, groups, group: social_?.kind === "group" });
    hidden = said === null;
    text = said ?? "";
  }
  const view = {
    ...messageFields(m, { alias, meId, pair, peerReadSeq, now, proposalAt }, { kind, text, caption: attachment ? m.text ?? "" : null }),
    ...forwardedOf(m),
    ...(record ? { record } : {}),
    attachment,
    system,
    // An Agent's reply: its reasoning (shown folded) and which model and level it used (`via`), only when it is mine
    // to read (`keepsOwners`); whether it was stopped or cut, and the persona it proposes.
    reasoning: typeof m.reasoning === "string" && m.reasoning && keepsOwners(m.senderId) ? m.reasoning : null,
    via: m.via !== undefined && keepsOwners(m.senderId) ? viaView(m.via) : null,
    stopped: Boolean(m.stopped),
    truncated: Boolean(m.truncated),
    ...(m.removed === true ? { removed: true } : {}),
    ...(m.recalled ? { recalled: true } : {}),
    ...(m.kind === "tap" && !m.removed ? { tap: m.tap ?? null } : {}),
    ...(m.kind === "text" && m.card && !m.removed ? { card: m.card.mode ? {
      ...m.card,
      voters: m.card.voters.map(v => ({ ...v, id: alias(v.id) })),
    } : { ...m.card, mine: m.card.askedId === meId } } : {}),
    proposal: m.proposal ?? null,
    // What its tools looked up (an Agent's reply): the counts, the messages found that I can see (the service sends no
    // more), and the words searched for — only in my Agent's own conversation, whatever a message carries elsewhere.
    lookups: m.kind === "text" ? lookupsView(m.lookups) : null,
    found: m.kind === "text" ? foundView(m.found) : [],
    // Who its mentions mean, as stored when it was sent (data/mentions.js `mentionsIn`: only those that fit its text —
    // a file's caption): shown as tags over their ranges. Never read from the text.
    mentions: kind === "system" ? [] : mentionsIn(m.text ?? "", m.mentions).map((x) => ({ ...x, id: alias(x.id) })),
    // Its citations, beside its text, of the messages I can see: links drawn where they stand.
    cites: m.kind === "text" ? citesView(m.cites, m.text) : [],
    // The web pages its run was handed and where its text cites them (the web search): to every reader alike.
    webSources: m.kind === "text" ? webSourcesView(m.webSources) : [],
    // Its run had read something its owner did not write (the service's `plainLinks`, or any stored source at all, shown or not):
    // its links show as text, whatever of its sources can be shown — but the addresses its run was given (`givenLinks`).
    // (A forward says it of the message it copies, whose sources do not go along.)
    plainLinks: m.kind === "text" && (m.plainLinks === true || m.forwarded?.plainLinks === true || (Array.isArray(m.webSources) && m.webSources.length > 0)),
    ...(m.kind === "text" && Array.isArray(m.givenLinks) ? { givenLinks: m.givenLinks.filter((href) => typeof href === "string") } : {}),
    queries:
      m.kind === "text" && typeof agentId === "string" && m.senderId === agentId && Array.isArray(m.queries)
        ? m.queries.filter((q) => typeof q === "string" && q.trim() !== "")
        : [],
    // The Agents a limit kept a call of it from, and why: the service sends `refused` to the one person it is for alone — a
    // person's message to its sender, an Agent's relay to the person behind it (Messages.jsx draws it under mine and under an Agent's).
    refused: Array.isArray(m.refused) ? refusedLines(m.refused, nameOf, inGroup) : [],
    // What a social reply of my own Agent could refer to of my notes (ring 1b): only there, only mine, whatever a message carries.
    shownNotes: m.kind === "text" && socialChat && keepsOwners(m.senderId) ? shownNotesView(m.shownNotes) : [],
    // 用上了: the newly learned notes a reply of my own Agent, in my own conversation with it, was the first to use — only there.
    // (Present only when there is one: a message that used none reads as it always did.)
    ...((used) => (used.length > 0 ? { usedNotes: used } : {}))(m.kind === "text" && typeof agentId === "string" && m.senderId === agentId ? shownNotesView(m.usedNotes).filter((n) => n.text !== null) : []),
  };
  // What a reply's model looked at of the files of my messages (`coverage`: the service sends it to the asker alone, §6.4): the ONE
  // quiet line under it (pages/Messages.jsx draws it under an Agent's reply). No key on any other message, so an old view is unchanged.
  // What a picture that was not made came to (`pictureNote`: the service sends it to the Agent's owner alone): the fact, for the one
  // quiet line under the reply (pages/Messages.jsx). No key on any other message.
  // The price at the time the question was asked, never today's in its place. Only the owner's own copy has it.
  if (m.kind === "text" && m.remembered === true && !socialChat && keepsOwners(m.senderId)) view.remembered = true;
  if (m.kind === "text" && typeof m.lookOffer === "string" && /^\d{1,9}(\.\d)?$/.test(m.lookOffer) && keepsOwners(m.senderId)) view.lookOffer = m.lookOffer;
  if (m.kind === "text" && m.pictureNote !== undefined && keepsOwners(m.senderId)) {
    const line = pictureNoteLine(m.pictureNote, now);
    if (line !== null) view.pictureNote = { line, usage: m.pictureNote.status === "no_points" };
  }
  if (m.kind === "text" && m.coverage !== undefined) {
    const line = coverageLine(m.coverage);
    if (line !== null) view.coverage = line;
  }
  view.webCites = m.kind === "text" ? webCitesView(m.webCites, view.webSources, m.text ?? "") : [];
  // The 留言 receipts of its calls to external Agents (§2.5: one neutral line; its expiry), the service's own lines, each `{key, text}` (drawn
  // after the refusal lines); no key at all when there are none (an in-site message's view is as it was).
  const receipts = receiptLines(m.receipts);
  if (receipts.length > 0) view.receipts = receipts;
  if (hidden) view.hidden = true;
  // An errand's report (托办): an Agent's message the service marks `report: true`, to its owner alone, with `errand: {id, conversationId}`
  // (the errand and its thread S; app/service/README.md "Errand fields elsewhere", messages/model.ts `wireMessageSchema`, frozen). It is
  // drawn under the 转述 label as plain text (pages/ErrandBits.jsx); its mentions are never drawn. Without `errand` it is still a report.
  if (m.kind === "text" && m.report === true) {
    view.report = true;
    const errand = m.errand && typeof m.errand === "object" ? m.errand : null;
    view.errand = typeof errand?.id === "string" ? errand.id : null;
    view.reportThread = typeof errand?.conversationId === "string" && errand.conversationId !== "" ? errand.conversationId : null;
    view.mentions = [];
  }
  // What anyone but me says in an errand's thread S (the Agents, the other owner): relayed text, drawn inert as a report is — plain text,
  // no live link, image, mention, citation or web source (pages/Messages.jsx), whatever the service marks (fix round 1, finding 2).
  if (errandThread && m.kind === "text" && m.senderId !== meId) {
    view.relayed = true;
    view.mentions = [];
    view.cites = [];
    view.webSources = [];
    view.webCites = [];
    view.found = [];
    view.lookups = null;
  }
  // A file or picture from the other side in S: the file is drawn as any, its caption as plain text — no mention chip (re-review M5).
  if (errandThread && attachment && m.senderId !== meId) view.mentions = [];
  // An errand to a person (data/personErrand.js reads the wire): X's opening, drawn as the question card (`question`: its errand), and every
  // message of its thread (`errandReplyOf`). Only in a social conversation, and no key on any other message, so an old view is unchanged.
  if (socialChat) {
    const question = openingOf(m, social_);
    const replyOf = replyOfMessage(m);
    if (question !== null) view.question = question;
    if (replyOf !== null) view.errandReplyOf = replyOf;
  }
  // An Agent's acknowledgement: shown as any message, including in the chat list (rowMessage).
  if (m.ack === true) view.ack = true;
  // A reply a timer made (`timed`: it came by itself at its time; `stop`: its answers went unread and it stopped there), and the timers a
  // reply set or changed (`timers`): its small mark and the line under it (pages/Timers.jsx). No key on any other message.
  if (m.kind === "text" && m.timed && typeof m.timed.id === "string") view.timed = { id: m.timed.id, at: m.timed.at, ...(m.timed.stop === true ? { stop: true } : {}) };
  if (m.kind === "text" && Array.isArray(m.timers)) {
    const ids = m.timers.filter((id) => typeof id === "string");
    if (ids.length > 0) view.timers = ids;
  }
  // Said at the desk (`desk`: mine or my Agent's, recorded from my DeepSeek Harness session with it): its small mark by the time
  // (pages/Messages.jsx). No key on any other message, so an old view is unchanged.
  if (m.kind === "text" && m.desk === true) {
    view.desk = true;
    if (m.deskJob === true) view.deskJob = true;
  }
  if (kind === "image") view.src = attachment.url;
  // An Agent's reply that carries a picture: still a `text` message, with `picture` (pages/Messages.jsx draws it inside the reply, over
  // its words; ui/ImageViewer.jsx steps through it). Never in an errand's thread, where the other side's words are drawn inert. No key on
  // any other message, so an old view is unchanged.
  const picture = view.relayed || view.report ? null : pictureOf(m);
  if (picture) view.picture = picture;
  // An Agent's reply whose picture was set out to be drawn and did not come (`pictureFailed`, sent to every reader): its failed card,
  // where the picture would have been. Never beside a picture, never in an errand's thread. Its owner may ask for it again
  // (`pictureRetry`: 重新生成) after a picture not made or a drawing service that failed — never after a refusal; and only on a reply
  // that says which message it drew for (`pictureFor`): one stored before replies said so could not be asked for again.
  else if (m.kind === "text" && m.pictureFailed === true && !view.relayed && !view.report) {
    view.pictureFailed = true;
    if (keepsOwners(m.senderId) && drewFor(m) !== null && (m.pictureNote?.status === "not_made" || m.pictureNote?.status === "unavailable")) view.pictureRetry = true;
  }
  // The owner message a reply that drew was for (`pictureFor`, every reader): which replies are attempts at the same picture.
  if (m.kind === "text" && drewFor(m) !== null) view.pictureFor = drewFor(m);
  // The files an Agent's reply wrote (`files`): file cards under its words (pages/Messages.jsx). Never in an errand's thread; no key on
  // any other message. Beside one an operator took out, each has its place `index` too, as an album's has: its picture was sent first.
  const wrote = view.relayed || view.report ? [] : replyFilesOf(m);
  if (wrote.length > 0) view.files = wrote;
  const removed = view.relayed || view.report ? [] : removedFilesOf(m);
  if (removed.length > 0) {
    view.removedFiles = removed;
    const places = freePlaces(wrote.length + (picture ? 1 : 0), removed).slice(picture ? 1 : 0);
    if (wrote.length > 0) view.files = wrote.map((f, i) => ({ ...f, index: places[i] }));
  }
  return view;
}

/**
 * An album's view (kind `album`): `attachments` its files in the sender's order (each as a one-file message's `attachment`, with its
 * place `index` among those it was sent with, 1-based; `removedFiles`: the places an operator emptied, only then), `caption` its words
 * (the wire's `caption`, never its `text`), and `text` what it reads as outside its bubble (the caption, or 「N 个附件」). Its mentions lie inside the caption. It carries what any person's message carries, nothing of a reply's.
 */
function albumView(m, files, { alias, meId, pair, peerReadSeq, now, nameOf, inGroup, proposalAt, errandThread }) {
  const caption = typeof m.caption === "string" ? m.caption : "";
  const removed = removedFilesOf(m);
  const places = freePlaces(files.length, removed);
  const view = {
    ...messageFields(m, { alias, meId, pair, peerReadSeq, now, proposalAt }, { kind: "album", text: albumWords(caption, files.length), caption }),
    ...forwardedOf(m),
    attachment: null,
    attachments: files.map((a, i) => ({ ...attachmentView(a), index: places[i] })),
    ...(removed.length > 0 ? { removedFiles: removed } : {}),
    system: null,
    reasoning: null,
    via: null,
    stopped: false,
    truncated: false,
    proposal: null,
    lookups: null,
    found: [],
    // (A file or picture from the other side in an errand's thread S: its caption as plain text, no mention chip — as for one file.)
    mentions: errandThread && m.senderId !== meId ? [] : mentionsIn(caption, m.mentions).map((x) => ({ ...x, id: alias(x.id) })),
    cites: [],
    webSources: [],
    plainLinks: false,
    queries: [],
    refused: Array.isArray(m.refused) ? refusedLines(m.refused, nameOf, inGroup) : [],
    shownNotes: [],
    webCites: [],
  };
  if (m.ack === true) view.ack = true;
  return view;
}

/**
 * The lines of a record (`…/record`: `[{name, at, text?, files?, removedFiles?, agent?, plainLinks?, forwarded?}]`), each `{name, msg}`: `msg` is the view its message
 * would have in a chat, by the same rules, so that it is drawn by what draws one there. An Agent's line is its reply: a picture over its words,
 * its files under them. A name is all that is known of who said it.
 */
export function recordLineViews(lines, now) {
  return lines.map((line, i) => {
    const files = Array.isArray(line.files) ? line.files : [];
    const pictures = files.filter((f) => f.inline);
    const removed = line.removedFiles ? { removedFiles: line.removedFiles } : {};
    const words = line.text ?? "";
    let said = { kind: "text", text: words, ...removed };
    if (line.agent === true && pictures.length < 2) said = { ...said, attachment: pictures[0], files: files.filter((f) => !f.inline) };
    else if (files.length > 1 || (files.length > 0 && line.removedFiles)) said = { kind: "file", attachments: files, caption: words, ...removed };
    else if (files.length === 1) said = { kind: "file", attachment: files[0], text: words };
    const wire = { ...said, seq: i + 1, senderId: null, createdAt: line.at, ...(line.agent || line.plainLinks ? { forwarded: { agent: line.agent === true, plainLinks: line.plainLinks === true } } : {}) };
    const msg = messageView(wire, { alias: (id) => id, meId: null, pair: false, peerReadSeq: null, now, nameOf: () => null, keepsOwners: () => false });
    return { name: line.name, forwarded: line.forwarded === true, agent: line.agent === true, msg };
  });
}

/**
 * Whether a run shows as a reply being written: queued or running — an external Agent's (`external`) only once it is running, accepted
 * or claimed (§2.5: a queued one may wait for the owner's computer or an offer for minutes).
 */
export const runActive = (status, external = false) => (external ? status === "running" : status === "queued" || status === "running");
/**
 * Whether the Agent's reply `run` is being written now, as its own conversation shows it: active (`runActive`, the one list of statuses a
 * group's row asks too — W2) and its message not here yet.
 */
export const isReplying = (run, external = false) => Boolean(run) && !run.posted && runActive(run.status, external);
/** Show the owner these group cancellations without offering a retry. */
export const ENDED_IN_GROUP = new Set(["halted", "agent_removed"]);

/**
 * One row of a group's Agent replies (model.js `groupRuns`), or null when there is nothing to show:
 * - `replying`: being written (its owner, and whoever asked for it in their chat with it, gets `run`, to stop it), and `activity` while its tool runs (what it looks at); a reply
 *   that draws also `reply: {key, since}` — what its picture's waiting box is kept by, and where the reply began (AgentChatBits);
 * - `status`: my Agent's reply failed, was halted, or its Agent was taken out — the status line, with `run`;
 * - `unavailable`: someone else's Agent could not reply (no reason is known, nor shown).
 */
function groupRunRow(conversationId, agentId, slot, offersAt, agent = null, lastSeq = null) {
  // A reply being written that runs a tool now: what kind of thing it looks at (its status line); no key otherwise.
  const activity = slot.activity ? { activity: slot.activity, ...(slot.progress !== undefined ? { progress: slot.progress } : {}) } : {};
  if ("run" in slot) {
    const run = offerAsOf(slot.run, offersAt);
    if (!run) return null;
    const external = Boolean(agent?.external);
    // My external Agent's owner line (§2.5, §8.3): on its row while running (`line`), or alone while queued and my computer is offline
    // (`external`); an in-site row gets no key.
    const line = external && !slot.posted && !slot.unknown ? externalRunLine(agent, { ...run, posted: false }) : null;
    // A reply that draws (`drew`, model.js): what the page keeps its picture's waiting box by — its run, and where it began; known only from
    // an answer (after a reload: no place of its own), from the group's newest message, as its own chat's row does (AgentChatBits).
    const reply = slot.drew ? { reply: { key: run.id, since: typeof slot.since === "number" ? slot.since : lastSeq } } : {};
    if (runActive(run.status, external)) return slot.posted || slot.unknown ? null : { agentId, mine: slot.asked !== true, kind: "replying", run, ...activity, ...reply, ...(line ? { line } : {}) };
    if (run.status === "failed" || (run.status === "cancelled" && ENDED_IN_GROUP.has(run.error))) return { agentId, mine: true, kind: "status", run };
    if (line) return { agentId, mine: true, kind: "external", run, line };
    return null;
  }
  // (Someone else's, not for me to stop: no run id is ever sent — the conversation, the Agent and where its drawing was first seen stand for it.)
  const reply = slot.drew && typeof slot.replyFrom === "number" ? { reply: { key: `${conversationId}:${agentId}:${slot.replyFrom}`, since: slot.replyFrom } } : {};
  if (slot.state === "replying") return slot.posted || slot.unknown ? null : { agentId, mine: false, kind: "replying", ...activity, ...reply };
  if (slot.state === "unavailable") return { agentId, mine: false, kind: "unavailable" };
  return null;
}

// ───────── moments the service sent, kept by the view (fix round 3)
//
// An offer the service will refuse from a known moment on ends on screen at that moment, with no frame: a failed told
// reply's 重试 at its `retryableUntil`, an open found_elsewhere whisper (its buttons, its dot) at its `openUntil` (both:
// the whisper's day, the same rule the service keeps). `toView` judges them as of `offersAt` (the wall clock, as the
// service's moments are; `now`, by default: the clock its times are written with); the store (store.jsx) reads it again
// at the nearest such moment ahead (`deadlinesOf`: one timer) and whenever it renders or the tab wakes, so a tab that
// slept past one is right at once. The service's own answer to a press in a race stays the word (409).

// (Whether such a moment has come: deadline.js `isPast`, the one rule of a deadline, a request's too.)
/** A run as of `now`: past its `retryableUntil`, no longer offered 重试. */
const offerAsOf = (run, now) => (run && run.retryable && isPast(run.retryableUntil, now) ? { ...run, retryable: false } : run);
/** A whisper as of `now`: an open one past its `openUntil` reads expired (its buttons and its dot go). */
const whisperAsOf = (w, now) => (w.status === "open" && isPast(w.openUntil, now) ? { ...w, status: "expired" } : w);

/**
 * What a whisper says. A used-up allowance reminder that carries its instant (`resetsAt`, task TZ) says when the allowance comes back in
 * the viewer's own clock — a date and time, as the service writes it (metering/reminders.ts `reminderBody`): its stored words name the
 * clock of the zone its owner was in when it was made, and she may read it elsewhere. Any other: its stored words. `timeZone` is for tests.
 */
export function whisperText(w, timeZone) {
  const when = w.kind === "allowance" ? dateTimeText(w.resetsAt, timeZone) : null;
  return when === null ? w.text : `额度用完了，${when} 恢复。`;
}

/**
 * My whispers of a chat without the one that its failed reply's notice (`run`) says too: that the points are used up. The notice stays,
 * for it is near the box and has the way out; the whisper is there again once the notice is put away. (The same one: the newest that tells
 * of the same allowance, or, like the notice, of the balance alone.)
 */
export function whispersBeside(whispers, run) {
  if (run?.error !== "no_quota") return whispers;
  const said = whispers.findLast((w) => w.kind === "allowance" && (w.resetsAt ?? null) === (run.resetsAt ?? null));
  return said ? whispers.filter((w) => w !== said) : whispers;
}

/** Every such moment the held model knows of, as ms (offers still made), for the store's one timer. */
export function deadlinesOf(model) {
  const out = [];
  for (const byId of Object.values(model.whispers ?? {})) for (const w of Object.values(byId)) if (w.status === "open" && w.openUntil) out.push(Date.parse(w.openUntil));
  const runs = [...Object.values(model.runs ?? {}), ...Object.values(model.groupRuns ?? {}).flatMap((slots) => Object.values(slots).map((slot) => slot?.run))];
  for (const run of runs) if (run?.retryable && run.retryableUntil) out.push(Date.parse(run.retryableUntil));
  // (And when a line of mine no longer waits for the network: it says 没发出去 from then on.)
  for (const p of Object.values(model.pending ?? {})) out.push(waitsUntil(p));
  return out.filter((ms) => Number.isFinite(ms));
}

/** A group's rows, one per Agent with something to show, in the group's member order (then by id). `agentOf(id)`: the Agent's view, if any. */
function groupRunRows(conv, slots, offersAt, agentOf) {
  const at = new Map(conv.members.map((m, i) => [m.id, i]));
  const place = (id) => at.get(id) ?? Number.MAX_SAFE_INTEGER;
  return Object.entries(slots ?? {})
    .map(([agentId, slot]) => groupRunRow(conv.id, agentId, slot, offersAt, agentOf(agentId), typeof conv.lastSeq === "number" ? conv.lastSeq : null))
    .filter(Boolean)
    .sort((a, b) => place(a.agentId) - place(b.agentId) || (a.agentId < b.agentId ? -1 : 1));
}

/**
 * Whether a reply of `agentId` that was stopped left nothing where it would stand: it posted nothing (`place`: the run, or its group's slot,
 * as model.js places it), and the newest thing here (`last`) is still a message from before that — not the Agent's own, nor one being sent
 * or taken back.
 */
const stoppedUnsaid = (agentId, run, place, last) =>
  run?.status === "stopped" && !place.posted && typeof last?.seq === "number" && last.seq <= place.since && last.kind !== "system" && !last.removed && last.from !== agentId;

/**
 * Whether Agents of the group, an ordinary one or one of Agents, are answering each other (not a reply a person asked for): the newest message is an
 * Agent's (not a notice) and either its stored mentions (decided by the service when it was posted) mean another Agent
 * that is a member of the group now, or an Agent's reply is being written. An acknowledgement never decides it — it calls
 * nobody, and the reply it belongs to answers whatever came before it —: the newest message but acknowledgements is the
 * one read. It shows 让 Agent 停下. Its text is never read for it.
 */
function agentsTalking(model, conv, held, rows) {
  const last = [...held].reverse().find((m) => m.ack !== true);
  if (!last || last.kind === "system" || model.principals[last.senderId]?.kind !== "agent") return false;
  if (rows.some((r) => r.kind === "replying")) return true;
  const members = new Set(conv.members.map((m) => m.id));
  return mentionsIn(last.text ?? "", last.mentions).some((m) => m.id !== last.senderId && members.has(m.id) && model.principals[m.id]?.kind === "agent");
}

/**
 * An album of mine not stored yet (design 2026-12-01 §5): drawn as a stored album is (`albumView`'s shape) — each file a card, as an
 * unsent file always is (its bytes are served only once a message carries it) — with its sending state, and once failed what it offers
 * (`offers`: "retry" or "revise", and "discard"), whether 编辑 may go now (`reviseReady`: the composer is empty) and why (`failure`).
 */
function pendingAlbumView(p, { held, alias, now, model }) {
  const base = pendingBaseView({ ...p, attachments: undefined, attachment: null, file: null }, { held, alias, now });
  const caption = typeof p.text === "string" ? p.text : "";
  const view = {
    ...base,
    kind: "album",
    text: albumWords(caption, p.attachments.length),
    caption,
    attachment: null,
    attachments: p.attachments.map((a, i) => ({ id: a.id ?? null, name: a.name, size: a.size, inline: false, url: null, mime: a.mime ?? null, index: i + 1 })),
    upload: null,
  };
  if (p.status === "failed") {
    view.offers = albumOffers(p.error);
    view.reviseReady = composerEmpty(model, p.conversationId);
    view.failure = albumRefusalText(asOfNow(p.error, model.conversations[p.conversationId]?.canSend));
    waitingView(view, p, now);
  }
  return view;
}

/** One that waits for the network is sent by itself: it says so (`waits`), and offers to be changed or taken back meanwhile. */
function waitingView(view, p, now) {
  if (waitsForNetwork(p, now)) Object.assign(view, { waits: true, offers: ["revise", "discard"] });
}

function pendingView(p, { held, alias, now, model }) {
  const view = pendingBaseView(p, { held, alias, now });
  // A failed text or staged file (fix round 1, F5-F6): why, 编辑 or 重试, and 删除, as a failed album offers them. (Words go back into a
  // composer that holds others, after them; a file only into an empty one.)
  if (p.status === "failed") {
    const file = Boolean(p.file || p.attachment);
    view.offers = messageOffers(p.error);
    view.reviseReady = !file || composerEmpty(model, p.conversationId);
    view.failure = (file ? failureText : textFailureText)(asOfNow(p.error, model.conversations[p.conversationId]?.canSend));
    waitingView(view, p, now);
  }
  return view;
}

function pendingBaseView(p, { held, alias, now }) {
  // An unsent file is never shown as an image: the service serves its bytes only once a message carries it.
  const file = p.attachment ?? p.file ?? null;
  const attachment = file ? { id: p.attachment?.id ?? null, name: file.name, size: file.size, inline: false, url: null, mime: file.type || null } : null;
  const heldQuoted = p.replyToSeq !== null && p.replyToSeq !== undefined ? held.find((m) => m.seq === p.replyToSeq) : null;
  // (A quoted album: its caption and how many files, as the service's quote of it says — never its wire `text`; `readFiles`.)
  const { m: quoted, files: quotedAlbum } = heldQuoted ? readFiles(heldQuoted) : { m: null, files: null };
  const quotedRecord = quoted && recordOf(quoted);
  return {
    id: `tx:${p.clientTxn}`,
    seq: null,
    from: ME,
    kind: attachment ? "file" : "text",
    text: attachment ? attachment.name : p.text,
    caption: attachment ? p.text : null,
    at: formatMessageAt(p.at, now),
    atTitle: formatMessageTitle(p.at),
    atLine: formatTimeLine(p.at, now),
    createdAt: Number.isFinite(p.at) ? new Date(p.at).toISOString() : null,
    // (Being asked about — a reload, its words arrived — it reads as still being sent: nothing is said of it until it is known.)
    status: p.status === "checking" ? "sending" : p.status,
    // Failed, and whether it is stored could not be asked yet: never called unsent (the key only then).
    ...(p.status === "failed" && p.lost === "unknown" ? { unsure: true } : {}),
    // Turned away by someone who blocked me: said by this line alone, in its own words (the key only then).
    ...(p.status === "failed" && isTurnedAway(p.error) ? { turnedAway: true } : {}),
    clientTxn: p.clientTxn,
    error: p.error,
    /** While the file is queued or uploading: {phase: "queued" | "uploading", progress: 0..1}; else null. */
    upload: p.upload ?? null,
    replyTo: p.replyToSeq !== null && p.replyToSeq !== undefined ? `m${p.replyToSeq}` : null,
    quote: quoted?.removed ? { seq: quoted.seq, visible: false, recalled: quoted.recalled } : quoted
      ? {
          seq: quoted.seq,
          visible: true,
          from: alias(quoted.senderId),
          text: quoted.card?.preview ?? (quotedRecord ? recordLine(quotedRecord) : quoted.text ?? ""),
          ...forwardedOf(quoted),
          kind: quoted.kind === "file" ? "file" : "text",
          attachmentName: quotedAlbum ? quotedAlbum[0].name : quoted.attachment?.name ?? null,
          // A quoted Agent reply that carries a picture (`pictureOf`): 「[图片]」 before its words, as the service's quote of it says once sent.
          ...(!quoted.card?.preview && pictureOf(quoted) ? { picture: true } : {}),
          ...(quotedAlbum?.length > 1 ? { attachmentCount: quotedAlbum.length } : {}),
          ...(quoted.kind === "file" && (quotedAlbum || quoted.mentions?.length) ? { mentions: mentionsIn(quoted.text ?? "", quoted.mentions).map((x) => ({ ...x, id: alias(x.id) })) } : {}),
          ...(quoted.files?.length ? { fileNames: replyFilesOf(quoted).map((file) => file.name) } : {}),
        }
      : null,
    attachment,
    system: null,
    // The mentions picked when it was written (ranges of its text as sent), shown while it is sent.
    mentions: mentionsIn(p.text ?? "", p.mentions).map((x) => ({ ...x, id: alias(x.id) })),
  };
}

/**
 * Nobody can write to the other person: they deleted their account (accounts/deletion.ts), or it is stopped until it is restored (by whom is
 * not said). The history stays. `account`: the same in a few words, for their card (state/social.js `accountLine`). Null for any other reason.
 */
export function accountHold(reason) {
  if (reason !== "account_closed" && reason !== "account_unavailable") return null;
  const [account, sending] = reason === "account_closed" ? ["对方已注销账号", "不能再发送新消息"] : ["对方的账号目前无法使用", "不能发送新消息"];
  return { account: `${account}。`, text: `${account}，${sending}。已有历史仍可查看。` };
}

/** "Cannot send here" with the service's reason, in the shape `publishBlock` returns. */
function holdOf(conv, social, people) {
  if (conv.canSend?.ok !== false) return null;
  const reason = conv.canSend.reason ?? "not_friends";
  if (reason === "closed") return { kind: "closed", reason, text: "本会话已暂停发布。", pending: [], canRestore: false };
  if (reason === "agent_deleted") {
    return { kind: "agentDeleted", reason, text: "这个 Agent 已删除，会话只能查看，不能再发送消息。", pending: [], canRestore: false };
  }
  const account = accountHold(reason);
  if (account) return { kind: "account", reason, ...account, pending: [], canRestore: false };
  // (My own block: one by the other person is told by the message they turn away alone.)
  if (reason === "blocked") {
    const name = people[conv.peerId]?.name ?? "对方";
    return { kind: "block", reason, text: blockedLine(name), pending: [`你已拉黑${name}`], canRestore: false };
  }
  return {
    kind: "relation",
    reason,
    text: "对方已不是你的好友，无法发送新的私聊。已有历史仍可查看。",
    pending: ["对方已不是你的好友，需重新申请并由对方确认"],
    canRestore: false,
  };
}

/**
 * Someone else, a person: `name` the one I am shown (my 备注名 for them when I gave one: data/remarks.js `shownName`), `displayName`
 * their own (the card's 「昵称：…」, and whatever goes out to anyone else), `remark` mine for them (only when given).
 */
function personView(p, version) {
  const remark = remarkOf(p);
  return {
    id: p.id,
    kind: "person",
    name: shownName(p),
    handle: `@${p.handle}`,
    displayName: p.displayName,
    ...(remark ? { remark } : {}),
    avatar: avatarUrl(p.id, version),
    // An erased account (accounts/erase.ts): its name, 已注销用户, and no face, nothing to open.
    ...(p.erased === true ? { erased: true, avatar: null } : {}),
  };
}

// ───────── External Agents (design 2026-12-01 revision 4, §2.5, §3.5, §8.3, §8.4; task W2)
//
// An external Agent is an ordinary Agent whose replies its owner's own product produces. Everywhere it appears it carries the mark
// 「外接 · {产品}」 — from the owner's record (`GET /api/agents`, agents/routes.ts `toView`'s `external`) or, for anyone else, from its public
// profile (a principal's `external {product}`, messages/principals.ts `agentProfile`). An in-site Agent's view gets no key at all.

/** The products of §9 by the service's ids (agents/external/kind.ts `PRODUCTS`), as people read them. */
export const EXTERNAL_PRODUCTS = Object.freeze({
  claude_code: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  deepseek_harness: "DeepSeek Harness",
  hermes: "Hermes Agent",
  dots: "dots",
  grok: "Grok Bot",
  muse: "Muse",
  claude_app: "Claude",
  chatgpt: "ChatGPT",
});

/** A product's name (`EXTERNAL_PRODUCTS`); one this client does not know yet by its id; null for anything that is no id. */
export const productLabel = (id) => (typeof id === "string" && id !== "" ? (Object.hasOwn(EXTERNAL_PRODUCTS, id) ? EXTERNAL_PRODUCTS[id] : id) : null);

/** The lines of the design that the web says (§3.5, §8.2, §8.3, §4.7), verbatim. System wording, in no Agent's voice. */
export const EXTERNAL_COPY = Object.freeze({
  /** Everywhere the Agent appears (§3.5). */
  mark: (product) => `外接 · ${product}`,
  /** The company line (§3.5, §8.3): join, first contact, errand notice, later joiners, a changed processor. */
  company: (agent, product, company) => `${agent} 是外接的 ${product}，${agent} 读到的内容会交给 ${company ?? EXTERNAL_COPY.someCompany(product)} 处理和保存。`,
  /** `{公司}` when the self-check could not read the processor (§3.5; the design's 「它所用的」 said without 「它」 — review #32). */
  someCompany: (product) => `${product} 背后的公司和模型服务商`,
  /** The card (§3.5). */
  repliedBy: (owner, product) => `由 ${owner} 自己的 ${product} 回复`,
  /** The owner, once their run was accepted (§2.5). */
  handedOver: (product) => `已交给 ${product}，可能要几分钟`,
  /** The owner, their own message while the computer is offline (§8.3). */
  offline: (agent) => `你的电脑现在不在线，${agent} 上线后会接着回复。`,
  /**
   * An assistant connected by URL (the service's agents/external/cloud/): it looks when its owner asks it to, so a message waits for that
   * and not for a computer. Said under the message, while it is connected and while it is not.
   */
  untilItLooks: (product) => `等 ${product} 来看。在 ${product} 里说一句「看看 ${PRODUCT_NAME} 有没有消息」。`,
  notConnected: (agent, product) => `${agent} 没有连接 ${product}，看不到你现在写的话。到 ${agent} 的资料页重新连接。`,
  /** Why it answers its owner alone, on its page and beside each 留言. */
  byUrlOnly: (agent, product) => `${agent} 只回复你，只在和你的私聊里。别人写的话只留在 ${PRODUCT_NAME}，不会交给 ${product}。`,
  /** The 连接 card of a local Agent not online (§4.7). */
  asleep: (agent) => `电脑睡眠或关机时，${agent} 不在线。`,
  /** The self-check read a subscription where a key was declared (§8.2). */
  billingMismatch: (product, agent) => `检测到 ${product} 正在用订阅登录，别人找 ${agent} 会先给你留言，直到改用 key。`,
  /**
   * §4.5's 仅主人 line, for the Agent's page, the connect card and each 留言 (§8.3), Agent `agent` by its name where the design and the
   * service's `WAITING_COPY.ownerOnly` say 「它」 (review #32): the 留言 list says this one wherever the service sends its `formLine`.
   */
  ownerOnly: (agent) => `暂时只回复主人：还没能确认 ${agent} 不会读到你电脑上的私人设置。`,
  /** A completed reply's owner-only line (W1 carried K5; the design has no exact text: for the owner's review). */
  via: (product) => `由你自己的 ${product} 回复`,
  /** What paid it, after `via` (the same words as for review). */
  viaBilling: Object.freeze({ subscription: "用你的订阅", key: "用你的 key", vendor: null }),
  /**
   * Why a reply failed (§2.1's codes, §2.4's outcomes), the owner's line (W1 carried K5; the design gives no exact text: for the owner's
   * review). 重试 is offered by the run's `retryable`, as for any reply, and `retry` is said after these only where it is (`retrySaid`; fix
   * round 1, finding 12).
   */
  failed: Object.freeze({
    agent_offline: (agent) => `你的电脑一直不在线，${agent} 这次没有回复。`,
    agent_no_answer: (_agent, product) => `${product} 没有在时限内回复。`,
    agent_lost: (agent, product) => `和 ${product} 的连接断了，不知道 ${agent} 回完没有，这次没有回复。`,
    agent_error: (_agent, product) => `${product} 出错了，这次没有回复。`,
    agent_config: (_agent, product) => `${product} 的设置有问题，这次没有回复。请检查电脑上的 ${product}。`,
    // The two commonest reasons a product that works has no answer (the connector names them): each says its own next step. The window on
    // the computer shows the line that logs in — for some products it is not the everyday one — so the owner is sent there.
    agent_signed_out: (agent, product) => `电脑上的 ${product} 还没有登录，或者登录过期了，${agent} 这次没有回复。照电脑上那个窗口里写的登录一次，再重试。`,
    agent_used_up: (agent, product) => `你的 ${product} 到了用量上限，${agent} 这次没有回复。额度恢复以后就能照常回复。`,
    // What the site could not hand over at all (the hub's refusals of an envelope, wiring §2 "Hub adapters"): said with what to do next.
    too_large: (agent, product) => `这次要交给 ${product} 的内容太大了，${agent} 没有回复。少发几个文件，或者分几次发。`,
    asked_unseen: (agent) => `${agent} 没能读到你刚才那条消息，这次没有回复。`,
    owner_words: (agent) => `${agent} 只读你自己写的内容，这里的对话读不到，所以没有回复。`,
    // Key billing (docs/design/2026-12-08-external-key-billing.md D5, D6): the owner's own API key refused; a cap the key launch was given.
    key_refused: (agent) => `Anthropic 没有接受电脑上那个窗口里的 API key（可能填错了，或额度用完了），${agent} 这次没有回复。`,
    max_turns: (agent) => `${agent} 这次要查的东西太多，停下了，没有回复。`,
    budget_spent: (agent) => `今天别人能花你的额度用完了，${agent} 这次停下了，什么也没有发出去。`,
  }),
  /** After a failure of `retrySaid`, where 重试 is offered. */
  retry: "可以重试。",
  /** The failures after which `retry` is said (a setting to fix is said instead for `agent_config`). */
  retrySaid: Object.freeze(new Set(["agent_offline", "agent_no_answer", "agent_lost", "agent_error", "asked_unseen"])),
  /** The failures whose words already say the next step: the connect card's test adds nothing of its own after them. */
  ownNext: Object.freeze(new Set(["agent_config", "agent_signed_out", "agent_used_up"])),
});

const EXTERNAL_FAMILIES = new Set(["local", "hosted"]);
const EXTERNAL_ROUTES = new Set(["cli", "acp", "plugin", "mcp", "pap"]);
const EXTERNAL_FORMS = new Set(["full", "owner_only", "unconfined"]);
const EXTERNAL_BILLINGS = new Set(["subscription", "key", "vendor"]);
const EXTERNAL_SEEN = new Set(["subscription", "key", "unknown"]);

/**
 * An Agent's `external` as the service sends it, or null when it is not external (no object, no product): `{product, productLabel, mark}`
 * and, from the owner's record only, each of `family`, `route`, `form`, `formWhy`, `billing`, `billingSeen`, `bound`, `online`, `checkFailed`, `keyRefused`, `ownerChat`, `processor`
 * (null: unreadable), `version`, `machine`, `doorbell` (set or not) that has its shape — anything else is left out, never defaulted.
 */
export function externalView(raw) {
  if (!raw || typeof raw !== "object") return null;
  const label = productLabel(raw.product);
  if (label === null) return null;
  const out = { product: raw.product, productLabel: label, mark: EXTERNAL_COPY.mark(label) };
  const keep = (key, ok) => {
    if (Object.hasOwn(raw, key) && ok(raw[key])) out[key] = raw[key];
  };
  keep("family", (v) => EXTERNAL_FAMILIES.has(v));
  keep("route", (v) => EXTERNAL_ROUTES.has(v));
  keep("form", (v) => EXTERNAL_FORMS.has(v));
  keep("formWhy", (v) => typeof v === "string" && v !== "");
  keep("billing", (v) => EXTERNAL_BILLINGS.has(v));
  keep("billingSeen", (v) => EXTERNAL_SEEN.has(v));
  keep("bound", (v) => typeof v === "boolean");
  keep("online", (v) => typeof v === "boolean");
  // A failed self-check prevents replies even when the computer is bound and online.
  keep("checkFailed", (v) => typeof v === "boolean");
  // Anthropic did not accept the key its computer's window holds (key billing D6): strangers' calls wait as 留言 until a run answers.
  keep("keyRefused", (v) => typeof v === "boolean");
  // The plugin page's own chat is granted on its binding (docs/design/2026-12-11-dsh-plugin-own-chat.md): its 连接 card says so.
  keep("ownerChat", (v) => typeof v === "boolean");
  keep("processor", (v) => v === null || (typeof v === "string" && v !== ""));
  keep("version", (v) => typeof v === "string" && v !== "");
  keep("machine", (v) => typeof v === "string" && v !== "");
  // The Grok form only needs to know whether a key is set.
  keep("doorbell", (v) => typeof v === "boolean");
  return out;
}

/** Whether an external Agent (its `external`) is an assistant its owner connected by URL: it looks in by itself, and answers its owner alone. */
export const connectedByUrl = (x) => x?.route === "mcp" && x.billing === "subscription";
/** Why a reduced form answers its owner alone, in the words true of this Agent (EXTERNAL_COPY `ownerOnly`, `byUrlOnly`). */
export const ownerOnlyLine = (agent, x) => (connectedByUrl(x) ? EXTERNAL_COPY.byUrlOnly(agent, x.productLabel) : EXTERNAL_COPY.ownerOnly(agent));

/** `{external}` for a view when `raw` is an external Agent's, else nothing (an in-site Agent's view is as it was). */
const externalKey = (raw) => {
  const external = externalView(raw);
  return external ? { external } : {};
};

/**
 * An external reply's `via` (`{source: "external", product, billing}`, the owner-only field of messages/read.ts, S8): `{external: {product,
 * productLabel, billing?}}`, `billing` only when it has its shape; null without a product.
 */
function externalViaView(via) {
  const label = productLabel(via.product);
  if (label === null) return null;
  return { external: { product: via.product, productLabel: label, ...(EXTERNAL_BILLINGS.has(via.billing) ? { billing: via.billing } : {}) } };
}

/**
 * Why my external Agent's reply failed (§2.1's codes, §2.4), in its own words — the site's model words would be false for it —, or null
 * for an Agent that is not external, a run that did not fail, or a code of the site's (its words stay `runFailureText`'s).
 */
export function externalFailureText(agent, run, conv = null) {
  const x = agent?.external;
  if (!x || run?.status !== "failed" || !Object.hasOwn(EXTERNAL_COPY.failed, run.error ?? "")) return null;
  return externalFailureLine(run.error, agent.name, x.productLabel, retryOffered(conv, agent, run));
}

/**
 * Whether 重试 is offered for `agent`'s failed `run` in `conv`: as the run says (`retryable`) — except an EXTERNAL Agent's run in an
 * errand's thread S (`conv.errand`; the errands page D4, fix wave W7): the errand's engine queues a lost turn or report once more by
 * itself, and the owner's 重试 there only ever answers busy or nothing to retry. (The wire does not say whether a run of S is a turn or a
 * report; neither needs the owner's 重试.) Everywhere else, and for an in-site Agent, unchanged. A paused or deleted Agent answers nothing:
 * 重试 is there again once it is resumed.
 */
export function retryOffered(conv, agent, run) {
  if (run?.retryable !== true || agent?.paused || agent?.deleted) return false;
  return !(agent?.external && conv?.errand);
}

/**
 * The words of external failure `code` (one of `EXTERNAL_COPY.failed`), its Agent `agent` and product `product`; 「可以重试。」 after them
 * only when `retryOffered` — the 重试 button beside them is (fix round 1, finding 12).
 */
export function externalFailureLine(code, agent, product, retryOffered) {
  const words = EXTERNAL_COPY.failed[code](agent, product);
  return retryOffered && EXTERNAL_COPY.retrySaid.has(code) ? `${words}${EXTERNAL_COPY.retry}` : words;
}

/**
 * The line the owner reads in their external Agent's own conversation about the reply under way (§2.5, §8.3), or null: once its run is
 * running (accepted or claimed), 「已交给 {产品}，可能要几分钟」; while it is queued and the owner's computer is offline (a local Agent), 「你的电脑
 * 现在不在线，{Agent} 上线后会接着回复。」. An assistant connected by URL looks in when its owner asks it to: while a message waits, where to
 * ask; while it is not connected, that nothing written here reaches it (no run says so then). Never for an in-site Agent, someone else's, or
 * a run that posted or ended.
 */
export function externalRunLine(agent, run) {
  const x = agent?.external;
  if (!x || agent.mine !== true) return null;
  if (connectedByUrl(x) && x.bound === false) return EXTERNAL_COPY.notConnected(agent.name, x.productLabel);
  if (!run || run.posted) return null;
  if (run.status === "running") return EXTERNAL_COPY.handedOver(x.productLabel);
  if (run.status === "queued" && x.family === "local" && x.online === false) return EXTERNAL_COPY.offline(agent.name);
  if (run.status === "queued" && connectedByUrl(x)) return EXTERNAL_COPY.untilItLooks(x.productLabel);
  return null;
}

/**
 * The external Agents a notice says the company of (`system.external`: `{agentId, product, processor}`, the Agent and its company as S8
 * stored them at that moment; a list where it is of several), or A's errand card (its own `external`, as they are now).
 */
export const externalsOf = (said) => [said.external].flat().filter((x) => x && typeof x === "object" && typeof x.agentId === "string");

/** The company lines a notice carries (`externalsOf`), one after another, each Agent named as it is now (`n`); null when it carries none. */
const companyLineOf = (system, n) => externalsOf(system).map((x) => companyLine(x, n(x.agentId))).filter(Boolean).join("") || null;

/**
 * THE company line of an `external` as a notice or an errand's card carries it (`{agentId, product, processor}`, S8), its Agent named
 * `name`; null for any other shape (W1 carried K1: the notices and both errand cards say it through this one function).
 */
export function companyLine(x, name) {
  if (!x || typeof x !== "object") return null;
  const product = productLabel(x.product);
  if (product === null) return null;
  return EXTERNAL_COPY.company(name, product, typeof x.processor === "string" && x.processor !== "" ? x.processor : null);
}

/**
 * A card's own `external` (`{agentId, product, processor}`, S8) when it is about the participant the card names (fix round 1, finding 2),
 * else null: its `agentId` is that participant's `id`, or — the participant sent without an id — any Agent but `other`, the card's other
 * end (the conversation's own Agent, of whom the card's `external` may speak instead).
 */
export function cardExternalFor(raw, id, other = null) {
  if (!raw || typeof raw !== "object" || typeof raw.agentId !== "string") return null;
  return (typeof id === "string" ? raw.agentId === id : raw.agentId !== other) ? raw : null;
}

/**
 * THE one helper of the mark wherever an Agent is named to a person (§3.5; W1 carried K1) — headers, member lists and rosters, bylines,
 * the mention picker, cards, errand cards: `raw` (a card's or a profile's own `external`) first, else what this page knows of Agent `id`
 * (its view's `external`); null for an in-site Agent or a person.
 */
export function externalOf(state, id, raw = null) {
  const own = externalView(raw);
  if (own) return own;
  return typeof id === "string" ? state?.agents?.[id]?.external ?? null : null;
}

/**
 * The 留言 receipts of a message (`receipts`, sent by the service to the one reader they are for: agents/external/waiting.ts `receiptsFor`
 * through messages/read.ts, S8): the service's own line of each, one per Agent, as `{key, text}` — `key` its Agent's id, stable and unique
 * (two Agents named alike are two lines, two keys), in the order their Agents first come. An Agent's expiry is its line, whatever waiting
 * line of it the copy carries too (an expiry leaves no waiting line beside it). Anything of another shape says nothing.
 */
function receiptLines(receipts) {
  if (!Array.isArray(receipts)) return [];
  const byAgent = new Map();
  for (const r of receipts) {
    if (!r || typeof r.agentId !== "string" || (r.state !== "waiting" && r.state !== "expired") || typeof r.text !== "string" || r.text === "") continue;
    if (!byAgent.has(r.agentId) || (r.state === "expired" && byAgent.get(r.agentId).state !== "expired")) byAgent.set(r.agentId, r);
  }
  return [...byAgent.values()].map((r) => ({ key: r.agentId, text: r.text }));
}

/** 话多话少 by the service's `proactiveLevel`, with their labels (the second is the default). */
export const PROACTIVE_LEVELS = [
  ["less", "少说"],
  ["normal", "适中"],
  ["more", "多说"],
];
/** Whether `id` is one of the levels (`PROACTIVE_LEVELS`). */
export const isProactiveLevel = (id) => PROACTIVE_LEVELS.some(([level]) => level === id);
/** The label of level `id`; the default's (适中) for anything else. */
export const proactiveLevelLabel = (id) => (PROACTIVE_LEVELS.find(([level]) => level === id) ?? PROACTIVE_LEVELS[1])[1];

/** The prototype's two private-reply choices, by the service's `replyMode`. */
const PRIVATE_REPLY = { always: "收到消息时回复", mention: "仅在我点名时回复" };

const LOOK_STATES = new Set(["none", "private", "shown"]);
const LOOK_JOBS = new Set(["idle", "queued", "running", "failed", "no_model", "no_budget"]);
/**
 * My Agent's look as its record says it (`look`, the owner's view; design 2026-12-07 §6), or null when there is none to show or to say
 * anything of: `{revision, state: none | private | shown, picture (state is not none), description, source: owner | writer | null, job,
 * held, writer}` — `held`: an operator took a picture down, and new ones stay private until released; `job` is history (`no_model`: there
 * was no vision model when that picture came); `writer`: a description can be drafted from the picture now (看图重写 is offered).
 */
export function ownLookView(look) {
  if (!look || typeof look !== "object" || !LOOK_STATES.has(look.state) || !(Number.isSafeInteger(look.revision) && look.revision > 0)) return null;
  return {
    revision: look.revision,
    state: look.state,
    picture: look.state !== "none",
    description: typeof look.description === "string" ? look.description : "",
    source: look.source === "owner" || look.source === "writer" ? look.source : null,
    job: LOOK_JOBS.has(look.job) ? look.job : "idle",
    held: look.held === true,
    writer: look.writer === true,
  };
}

/**
 * My Agent in the shape the prototype's Agents page reads (`role` is the persona), plus the service's own fields.
 * `loaded` is false for an Agent known only by its principal entry (its record not fetched yet): nothing of it may be
 * edited then, since its persona and model are not known.
 */
function agentView(a, version, loaded) {
  return {
    id: a.id,
    kind: "agent",
    name: a.name,
    displayName: a.name,
    handle: `@${a.handle}`,
    intro: a.intro ?? "",
    field: a.field ?? "",
    role: a.persona ?? "",
    persona: a.persona ?? "",
    personaVersion: a.personaVersion ?? 0,
    privateReply: PRIVATE_REPLY[a.replyMode] ?? PRIVATE_REPLY.always,
    replyMode: a.replyMode ?? "always",
    groupMentions: a.groupMentions === "owner" ? "owner" : "members",
    /** 和别的 Agent 聊天最多花: decimal points as the service says them (its default when it says nothing). */
    chainBudget: typeof a.chainBudget === "string" ? a.chainBudget : "50",
    /** 主动参与群聊 with how readily it joins in: only the owner's view has these. */
    ...(typeof a.proactive === "boolean" ? { proactive: a.proactive } : {}),
    ...(isProactiveLevel(a.proactiveLevel) ? { proactiveLevel: a.proactiveLevel } : {}),
    /** How it addresses me and the others: only the owner's view has these (absent, never defaulted, otherwise). */
    ...(typeof a.ownerAppellation === "string" || a.ownerAppellation === null ? { ownerAppellation: a.ownerAppellation } : {}),
    ...(Array.isArray(a.appellations) ? { appellations: a.appellations } : {}),
    /** 记忆 and its two sub-switches (先问我再记, 使用共用的“关于我”): only the owner's view has these. */
    ...(typeof a.memory === "boolean" ? { memory: a.memory } : {}),
    ...(typeof a.memoryAsk === "boolean" ? { memoryAsk: a.memoryAsk } : {}),
    ...(typeof a.sharedNotes === "boolean" ? { sharedNotes: a.sharedNotes } : {}),
    /** 群里没找到时悄悄告诉我: only the owner's view has it. */
    ...(typeof a.whisperElsewhere === "boolean" ? { whisperElsewhere: a.whisperElsewhere } : {}),
    // 联网搜索: the service sends it only while the site offers web search.
    ...(typeof a.webSearch === "boolean" ? { webSearch: a.webSearch } : {}),
    // Whether it may mention what it learned lately (pages/LearnedWeek.jsx 以后不用说): only the owner's view has it.
    ...(typeof a.learnedDigest === "boolean" ? { learnedDigest: a.learnedDigest } : {}),
    model: a.model ?? null,
    /** False when the service says its model is not there to call any more (then MODEL_GONE's words, errorTexts.js); true otherwise. */
    modelUsable: a.modelUsable !== false,
    /** The site's operator turned it off (the owner's view only says so). */
    operatorDisabled: a.operatorDisabled === true,
    reasoning: a.reasoning ?? "none",
    /** The owner's settings for replies to others and for proactive replies (the effective level is what runs). */
    othersReasoning: a.othersReasoning ?? null,
    proactiveReasoning: a.proactiveReasoning ?? null,
    paused: Boolean(a.paused),
    deleted: Boolean(a.deleted),
    /** Its look (形象) as only its owner is told it, or null (no picture, no takedown's hold): `ownLookView`. */
    look: ownLookView(a.look),
    ownerId: ME,
    mine: true,
    conversationId: a.conversationId ?? null,
    createdAt: a.createdAt ?? null,
    avatar: avatarUrl(a.id, version),
    loaded,
    /** An external Agent's mark and, loaded, what its owner sees of its connection (`externalView`); absent for an in-site Agent. */
    ...externalKey(a.external),
  };
}

/**
 * Someone else's Agent (a co-member of a group): what its principal entry tells a co-member — name, account name,
 * avatar, intro, field and its owner (`ownerId`: their real id, null when not said) — and nothing else. What only its
 * owner knows (persona, model, paused, its conversation…) is absent, not defaulted. Its name as a person's is (`personView`): `name`
 * the one I am shown, `displayName` its own, `remark` mine for it.
 */
function othersAgentView(p, version, ownerId) {
  const remark = remarkOf(p);
  return {
    id: p.id,
    kind: "agent",
    name: shownName(p),
    displayName: p.displayName,
    ...(remark ? { remark } : {}),
    handle: `@${p.handle}`,
    intro: typeof p.intro === "string" ? p.intro : "",
    field: typeof p.field === "string" ? p.field : "",
    ownerId,
    mine: false,
    avatar: avatarUrl(p.id, version),
    ...(p.erased === true ? { erased: true, avatar: null } : {}),
    loaded: false,
    /** An external Agent's mark, from its public profile (`external {product}`); absent for an in-site one. */
    ...externalKey(p.external),
  };
}

/** Whether nothing is left of an allowance (a site that gives none has none to use up). */
function allUsed({ used, allowance }) {
  const [spent, all] = [microPoints(used), microPoints(allowance)];
  return spent !== null && all !== null && all > 0n && spent >= all;
}

/** Usage with every amount of points also as display text (`formatPoints`). */
function usageView(u) {
  if (!u) return null;
  return {
    ...u,
    balanceText: balancePoints(u.balance),
    free: u.free ? { ...u.free, allowanceText: displayPoints(u.free.allowance), usedText: displayPoints(u.free.used), usedUp: allUsed(u.free) } : null,
    memory: u.memory ? { ...u.memory, allowanceText: displayPoints(u.memory.allowance), usedText: displayPoints(u.memory.used) } : null,
    recent: (Array.isArray(u.recent) ? u.recent : []).map((r) => ({ ...r, pointsText: displayPoints(r.points) })),
    // Web searches, a line of their own per Agent (lane websearch2): only entries with a count above 0.
    recentWeb: (Array.isArray(u.recentWeb) ? u.recentWeb : [])
      .filter((w) => w && typeof w === "object" && isCountAbove0(w.searches) && typeof w.points === "string")
      .map((w) => ({ agentId: typeof w.agentId === "string" ? w.agentId : null, searches: w.searches, pointsText: displayPoints(w.points) })),
    // Pictures, a line of their own per Agent (pictures in chat): only entries with a count above 0.
    recentPictures: (Array.isArray(u.recentPictures) ? u.recentPictures : [])
      .filter((p) => p && typeof p === "object" && isCountAbove0(p.pictures) && typeof p.points === "string")
      .map((p) => ({ agentId: typeof p.agentId === "string" ? p.agentId : null, pictures: p.pictures, pointsText: displayPoints(p.points) })),
  };
}

/**
 * @returns {{people, agents, convs, order, relations, blocks, drafts, account, loaded, providers, usage, siteModels,
 *   providerDefaults, proactiveAvailable, avatarVersions}} — merged by the store with the UI state (nav, toast) and `connection`.
 */
export function toView(model, { now = Date.now(), offersAt = now } = {}) {
  // Mask only the view until the service answers. Failure reveals the latest synced copy, including any intervening removal.
  for (const { conversationId, seq } of model.recalling ?? []) model = applyRemoved(model, conversationId, seq, true);
  const meId = model.me?.id ?? null;
  const alias = (id) => (id === null || id === undefined ? null : id === meId ? ME : id);
  const social = model.social;
  // What each avatar's URL carries: the service's version, and beside it the token of my own last change here (model.js `bumpAvatar`).
  const versions = { ...(model.avatarVersions ?? {}) };
  for (const [id, bust] of Object.entries(model.avatarBusts ?? {})) versions[id] = `${versions[id] ?? 0}.${bust}`;

  const people = {};
  // An Agent is never a person: it is listed under `agents` (mine, and anyone else's I share a group with).
  for (const p of Object.values(model.principals)) if (p.id !== meId && p.kind !== "agent") people[p.id] = personView(p, versions[p.id]);
  // (A blocked entry may be an Agent — `kind: "agent"`, said by the service — and is then an Agent, listed below under `agents`, never a person.)
  const blockedAgents = [];
  if (social) {
    const named = [...social.friends, ...social.blocked, ...social.incoming.map((r) => r.principal), ...social.outgoing.map((r) => r.principal)];
    for (const p of named) {
      if (p.id === meId || people[p.id]) continue;
      if (p.kind === "agent") blockedAgents.push(p);
      else people[p.id] = personView(p, versions[p.id]);
    }
  }
  if (model.me) {
    people[ME] = {
      id: ME,
      kind: "person",
      name: "你",
      handle: `@${model.me.handle}`,
      displayName: model.me.displayName,
      principalId: meId,
      avatar: avatarUrl(meId, versions[meId]),
    };
  }

  // My Agents are those of `model.agents` (`GET /api/agents`), and an Agent a principal entry names is mine when it
  // says I own it or, saying no owner, when I hold its conversation (only its owner has one). Any other is someone else's.
  const agents = {};
  for (const a of Object.values(model.agents ?? {})) agents[a.id] = agentView(a, versions[a.id], true);
  for (const p of Object.values(model.principals)) {
    if (p.kind !== "agent" || agents[p.id]) continue;
    const owner = typeof p.ownerId === "string" ? p.ownerId : null;
    const conv = Object.values(model.conversations).find((c) => c.agentId === p.id);
    const mine = ownsAgent(model, p.id);
    if (!mine) {
      agents[p.id] = othersAgentView(p, versions[p.id], owner);
      continue;
    }
    const known = {
      id: p.id,
      handle: p.handle,
      name: p.displayName,
      intro: p.intro,
      field: p.field,
      conversationId: conv?.id ?? null,
      paused: conv?.agent?.paused,
      deleted: conv?.agent?.deleted,
      external: p.external,
    };
    agents[p.id] = agentView(known, versions[p.id], false);
  }
  for (const p of blockedAgents) if (!agents[p.id]) agents[p.id] = othersAgentView(p, versions[p.id], null);
  const nameOf = (id) => people[id]?.name ?? agents[id]?.name ?? null;

  const pendingByConv = new Map();
  for (const p of Object.values(model.pending).sort((a, b) => a.at - b.at)) {
    const list = pendingByConv.get(p.conversationId) ?? [];
    list.push(p);
    pendingByConv.set(p.conversationId, list);
  }

  const threads = errandThreads(model);
  const convs = {};
  const ranking = [];
  for (const conv of Object.values(model.conversations)) {
    const direct = conv.type === "direct";
    const agentChat = conv.type === "agent";
    // A person who joined gets the ordinary group's page. Keep the underlying social shape too: this
    // group still uses its own Agent controls and cannot take attachments. Only a fresh seat from the
    // service changes the page, so a refusal leaves the owner watching and another device can join us.
    const socialChat = conv.type === "agent_social";
    const agentGroup = conv.social?.kind === "group";
    const group = conv.type === "group" || agentGroup;
    // An errand's thread S (托办): what is said there is relayed and drawn inert (`messageView`'s `relayed`).
    const errandThread = socialChat && (Boolean(conv.errand) || threads.has(conv.id));
    const held = model.messages[conv.id] ?? [];
    // Keep every reader in memberRoles for owner labels and 谁能看. Only the speakers have a place
    // in a group's picture, its count and its member list, whichever seat I have myself.
    const memberRoles = conv.members.map((m) => ({ id: alias(m.id), role: m.role, isCreator: Boolean(m.isCreator) }));
    let members = memberRoles.filter((m) => !group || m.role !== "observer").map((m) => m.id);
    if (direct) members = [ME, conv.peerId ?? members.find((id) => id !== ME)].filter(Boolean);
    else if (agentChat) members = [ME, conv.agentId ?? members.find((id) => id !== ME)].filter(Boolean);
    else if (!group && !members.includes(ME)) members.unshift(ME);

    // Whose replies' thinking and `via` are kept (the service sends them only to their owner; whatever a message
    // carries, nothing else is): in my Agent's own conversation that Agent's; in a group my own Agents', never someone
    // else's Agent's.
    const keepsOwners = (senderId) =>
      typeof senderId === "string" && (agentChat ? senderId === conv.agentId : (conv.type === "group" || socialChat) && ownsAgent(model, senderId));
    // Which held messages are replies that are only a persona proposal (what a quote of one says).
    const proposalOnly = new Set(held.filter((m) => m.proposal && !m.text).map((m) => m.seq));
    // A person's conversation with an Agent (an errand to a person's S): only the question (X's opening) and its thread's messages
    // (`errandReplyOf`) are the errand's, drawn inert; everything else said there is ordinary conversation, drawn as ever.
    const personS = socialChat && isPersonThread(conv);
    const errandsOf = (m) => (personS ? errandThread && (openingOf(m, conv.social) !== null || replyOfMessage(m) !== null) : errandThread);
    const viewOf = (m) =>
      messageView(m, { alias, meId, pair: direct || agentChat, peerReadSeq: conv.peerReadSeq, now, nameOf, agentId: conv.agentId, keepsOwners, proposalAt: (seq) => proposalOnly.has(seq), social: model.socialOn === true, groups: model.agentGroups === true, inGroup: group, socialChat, errandThread: errandsOf(m), convSocial: conv.social ?? null });
    const messages = latestAttempts(held.map(viewOf));
    const offList = isOffList(conv, held, model);
    const win = model.windows?.[conv.id] ?? null;
    const claimed = new Set();
    for (const p of pendingByConv.get(conv.id) ?? []) {
      // (Its message came before its answer said so: shown once. So too while nobody could say whether the two are one.)
      if (p.status !== "failed" || p.lost === "unknown") {
        const twin = held.find((m) => !claimed.has(m.seq) && isTwin(model, m, p));
        if (twin) {
          claimed.add(twin.seq);
          continue;
        }
      }
      messages.push(p.attachments ? pendingAlbumView(p, { held, alias, now, model }) : pendingView(p, { held, alias, now, model }));
    }

    // Choose after folding in my pending sends. Taking the later of the two clocks (my device's and the service's) could
    // date my pending message by a different message altogether. An empty conversation still has its creation time.
    const last = rowMessage(messages);
    // (One I cleared stays where its last message had it.)
    const activity = timeOf(last?.createdAt) ?? timeOf(conv.clearedNewestAt) ?? timeOf(conv.createdAt) ?? 0;
    ranking.push({ id: conv.id, pinned: conv.pinned === true, activity, index: conv.syncIndex ?? 0 });
    // The reply in progress: its run (none while its state is unknown), and its streamed text as one bubble while it
    // runs and its message has not come (never both: the stored message replaces the bubble).
    const heldRun = model.runs?.[conv.id] ?? null;
    const run = heldRun && !heldRun.unknown ? offerAsOf(heldRun, offersAt) : null;
    const streamed = run && run.status === "running" && !run.posted ? model.streams?.[run.id] : null;
    // A group, or a social conversation: each Agent's reply in progress or failed (never streamed), and (a group only) whether its Agents are talking.
    const agentRuns = conv.type === "group" || socialChat ? groupRunRows(conv, model.groupRuns?.[conv.id], offersAt, (id) => agents[id] ?? null) : [];
    const newest = messages.findLast((m) => !m.hidden);
    const slots = conv.type === "group" || socialChat ? Object.entries(model.groupRuns?.[conv.id] ?? {}) : [];
    const stopped = agentChat ? (stoppedUnsaid(conv.agentId, run, run, newest) ? [conv.agentId] : []) : slots.filter(([id, slot]) => stoppedUnsaid(alias(id), slot.run, slot, newest)).map(([id]) => alias(id));
    // My whispers here, where they sit (`placeWhispers` interleaves them with the messages shown); an open one past its
    // `openUntil` reads expired (`whisperAsOf`).
    const whispers = Object.values(model.whispers?.[conv.id] ?? {})
      .sort(byPlace)
      .map((w) => ({ ...whisperAsOf(w, offersAt), text: whisperText(w), agentId: alias(w.agentId) }));
    convs[conv.id] = {
      id: conv.id,
      type: direct ? "human" : agentChat ? "agent" : socialChat && !(agentGroup && conv.myRole === "speaker") ? "social" : "group",
      ...(socialChat ? { social: conv.social ?? null, errand: conv.errand ?? null, errandThread } : {}),
      agentId: conv.agentId ?? null,
      // (Not in what I cleared: there is no line there for it to stand after.)
      ...(agentChat && conv.gistAt > (conv.clearedSeq ?? 0) ? { gistAt: conv.gistAt } : {}),
      agent: conv.agent ?? null,
      run,
      // (`cut`, `reasoningCut`: the run streamed more than is kept of its text, of its thinking.)
      stream: streamed
        ? { runId: run.id, text: streamed.text, reasoning: streamed.reasoning, cut: Boolean(streamed.cut), reasoningCut: Boolean(streamed.reasoningCut) }
        : null,
      /** [{agentId, mine, kind: "replying" | "status" | "unavailable", run?, activity?}] (`groupRunRow`); empty but in a group. */
      agentRuns: agentRuns.map((row) => ({ ...row, agentId: alias(row.agentId) })),
      agentsTalking: (conv.type === "group" || (agentGroup && model.agentGroups === true)) && agentsTalking(model, conv, held, agentRuns),
      /** My Agents, or the one I asked, whose stopped reply left nothing here (`stoppedUnsaid`): the page says so in its place. */
      stopped,
      /** My whispers here (悄悄话), ascending by where they sit: [{id, afterSeq, kind, text, actions, status, createdAt, agentId}]. */
      whispers,
      /** How many of them wait for my answer: open, offering a button (the chat list's mark; one offering none only tells). */
      openWhispers: whispers.filter((w) => w.status === "open" && w.actions.length > 0).length,
      title: direct ? null : conv.title,
      /** A group's own picture (its URL, versioned), or null: the composite of its members then shows as it always did. */
      avatar: conv.avatarVersion !== null && conv.avatarVersion !== undefined ? groupAvatarUrl(conv.id, conv.avatarVersion) : null,
      members,
      memberRoles,
      admin: direct ? null : alias(conv.creatorId),
      creatorId: direct ? null : alias(conv.creatorId),
      peerId: conv.peerId,
      myRole: conv.myRole,
      ...(conv.removed ? { removed: true } : {}),
      closed: conv.closed,
      canSend: conv.canSend,
      hold: holdOf(conv, social, people),
      unread: conv.unread,
      ...(conv.muted ? { muted: true, unreadMentions: conv.unreadMentions } : {}),
      ...(conv.pinned ? { pinned: true } : {}),
      ...(conv.markedUnread ? { marked: true } : {}),
      ...(offList ? { offList: true } : {}),
      /** 群公告: {seq, text, at, seen}; absent where there is none. */
      ...(conv.notice ? { notice: conv.notice } : {}),
      hasNew: conv.watchSeq > conv.readSeq,
      readSeq: conv.readSeq,
      lastSeq: conv.lastSeq,
      /** How far I cleared it (清空聊天记录): nothing up to there is in sight, wherever it was read before. */
      ...(conv.clearedSeq ? { clearedSeq: conv.clearedSeq } : {}),
      peerReadSeq: conv.peerReadSeq,
      hasOlder: conv.hasOlder,
      /** Only its newest line or few came with the list: the others are read when it is opened. */
      tail: isTail(conv, held),
      /** A detached window around a search hit, shown instead of `messages` (the newest ones) while it exists: {n, messages, hasOlder, focusSeq} or null (`n`: its number, model.js). */
      window: win ? { n: win.n, messages: latestAttempts(win.messages.map(viewOf), messages), hasOlder: win.hasOlder, focusSeq: win.focusSeq } : null,
      detached: Boolean(win),
      rowMessage: last,
      at: formatAt(activity || null, now),
      messages,
      /** What a search found here (`wires`, wherever they lie in the chat) as the chat draws it now: [{wire, view}], without what is gone. */
      found: (wires) => withoutRemoved(model, wires).filter((m) => !m.removed).map((wire) => ({ wire, view: viewOf(wire) })),
    };
  }
  // The files staged for each conversation's next message, and what it replies to (§5), for its composer.
  const perMessage = attachmentsPerMessage(model);
  const staged = {};
  for (const [id, s] of Object.entries(model.staged ?? {})) if (convs[id]) staged[id] = stagedView(s, convs[id], perMessage);
  // (The chats I keep at the top first, 置顶聊天; within each of the two, the newest first.)
  const order = ranking.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.activity - a.activity || b.index - a.index || (a.id < b.id ? -1 : 1)).map((r) => r.id);

  const relations = {};
  const blocks = [];
  if (social) {
    const request = (r, status) => ({ status, at: formatAt(timeOf(r.createdAt), now), requestId: r.id, createdAt: r.createdAt, expiresAt: r.expiresAt, ...(r.note ? { note: r.note } : {}) });
    for (const f of social.friends) relations[`${ME}|${f.id}`] = { status: "established" };
    for (const r of social.outgoing) relations[`${ME}|${r.principal.id}`] = request(r, "pending");
    for (const r of social.incoming) relations[`${r.principal.id}|${ME}`] = request(r, "incoming");
    for (const p of social.blocked) blocks.push({ by: ME, target: p.id });
  }

  return {
    people,
    agents,
    convs,
    order,
    relations,
    blocks,
    drafts: model.drafts,
    recalls: model.recalls,
    refills: model.refills ?? {},
    /** conversation id → {seq: the words}: what I took back on this page and can write again (model.js). */
    takenBack: model.takenBack ?? {},
    /** conversation id → the question card its composer answers (an errand to a person), and what is remembered of S's cards (model.js). */
    replyTo: model.replyTo ?? {},
    questions: model.questions ?? {},
    /** conversation id → its staged files and quote (`stagedView`); a conversation with nothing staged has no entry. */
    staged,
    /** How many files one message may carry here now (1 until the site said 10: sync.js). */
    attachmentsPerMessage: perMessage,
    account: model.me,
    loaded: model.synced,
    takenOut: model.takenOut ?? [],
    agentListFailed: model.agentListFailed === true,
    /** Whether `/api/social` (friends, requests, blocks) has answered: it comes after the sync, so a list of friends waits for it too. */
    socialLoaded: Boolean(social),
    providers: model.providers ?? {},
    usage: usageView(model.usage),
    siteModels: model.siteModels ?? [],
    offShelfModels: model.offShelfModels ?? [],
    providerDefaults: model.providerDefaults ?? null,
    /** true or false once the site's models have answered; null before (not known yet). */
    proactiveAvailable: typeof model.proactiveAvailable === "boolean" ? model.proactiveAvailable : null,
    // Whether the site offers web search (`GET /api/models` `webSearchAvailable`): the Agent form shows 联网搜索 only then.
    webSearchAvailable: model.webSearchAvailable === true,
    // About what one search costs, in points (`GET /api/models` `webSearchPoints`), for the form's line; null: not said.
    webSearchPoints: typeof model.webSearchPoints === "string" ? model.webSearchPoints : null,
    // Whether the site draws pictures (`GET /api/models` `picturesAvailable`), about what one costs, with which model, sent to whom.
    picturesAvailable: model.picturesAvailable === true,
    picturePoints: typeof model.picturePoints === "string" ? model.picturePoints : null,
    pictureModel: typeof model.pictureModel === "string" ? model.pictureModel : null,
    pictureVendor: typeof model.pictureVendor === "string" ? model.pictureVendor : null,
    // With an engine that takes pictures: who the description and the chosen pictures go to, and what each picture sent adds; null: none.
    pictureEditVendor: typeof model.pictureEditVendor === "string" ? model.pictureEditVendor : null,
    pictureInputPoints: typeof model.pictureInputPoints === "string" ? model.pictureInputPoints : null,
    // The size every picture is asked for (`GET /api/models` `pictureSize`), the shape of a picture's waiting box; null: not said.
    pictureSize: model.pictureSize ?? null,
    // What one reply to someone else on my own key counts toward my one number (`GET /api/models` `othersOwnKeyPoints`); null: not said.
    othersOwnKeyPoints: typeof model.othersOwnKeyPoints === "string" ? model.othersOwnKeyPoints : null,
    /** {days, lines}: how far back turning an Agent's memory on again looks, as the site says; null when not said. */
    memoryCatchUp: model.memoryCatchUp ?? null,
    /** principal id (the real one, mine too) → what its avatar URL carries (its version); for an avatar of someone nobody names. */
    avatarVersions: versions,
    /** Agent id → the revision of its look this reader may see (0 or absent: none); `lookRevisionFor` reads it. */
    lookRevisions: model.lookRevisions ?? {},
    /** principal id → my 备注名 for them as last set (null: removed), for one held nowhere; `remarkFor` reads it. */
    remarks: model.remarks ?? {},
    /** The site's Agent social switch (the sync's `social`): nothing of Agent social is shown, and no route of it called, while `enabled` is false. */
    social: { enabled: model.socialOn === true, ...(model.agentGroups ? { groups: true } : {}) },
    /** My external Agent's id → how many `waiting` pushes came (model.js `waiting`): its 留言 tab's 新 and its open list follow it. */
    waitingNews: model.waiting ?? {},
    /** Conversation id (and `*`, any) → how many `timers` pushes came, and `all`: how often every one may have changed (model.js `applyTimers`, `applyAllTimers`). */
    timersNews: model.timers ?? {},
    /** How many `memory` pushes came: an open 关于我 is read again. */
    memoryNews: model.memoryNews ?? 0,
  };
}

/**
 * A conversation's staging as its composer reads it (design 2026-12-01 §5): `items` the chips in order (`text`: why one failed;
 * `thumb`: the picture, from the file picked here or, after a reload, from the service),
 * `quoteSeq` and `quote` (the held message it replies to, as the list shows it; null when none, or not held), `block` why 发送 must
 * wait for the chips (still uploading, failed, or 2+ where the site allows 1; null when nothing stops it), `ready` whether the chips
 * may go now (at least one, none in the way), `notice` a line to show and say once (`{n, text}`) or null. The text box is the composer's.
 */
function stagedView(s, conv, perMessage) {
  const items = s.items.map((i) => ({
    key: i.key,
    name: i.name,
    size: i.size,
    mime: i.mime ?? null,
    thumb: i.thumb ?? (i.inline && i.id ? attachmentUrl(i.id) : null),
    status: i.status,
    progress: i.progress ?? 0,
    id: i.id ?? null,
    inline: Boolean(i.inline),
    error: i.error ?? null,
    text: i.status === "failed" ? chipFailureText(asOfNow(i.error, conv.canSend), formatSize(i.error?.maxBytes), i.cut) : null,
  }));
  const done = items.filter((i) => i.status === "done").length;
  const failed = items.filter((i) => i.status === "failed").length;
  let block = null;
  if (done + failed < items.length) block = uploadingText(done, items.length);
  else if (failed > 0) block = failedChipsText(failed, s.items);
  else if (items.length > 1 && items.length > perMessage) block = ONE_FILE_ONLY_TEXT;
  const quote = s.quote === null ? null : [...(conv.window?.messages ?? []), ...conv.messages].find((m) => m.seq === s.quote) ?? null;
  return { quoteSeq: s.quote, quote, items, count: items.length, done, failed, block, ready: items.length > 0 && block === null, notice: s.notice ?? null };
}

/** Where a whisper sits: after the message it follows, several there by when they were made. */
function byPlace(a, b) {
  if (a.afterSeq !== b.afterSeq) return a.afterSeq - b.afterSeq;
  const at = (timeOf(a.createdAt) ?? 0) - (timeOf(b.createdAt) ?? 0);
  return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** By when they were made (then by id): the order of open whispers whose place is not loaded. */
function byMade(a, b) {
  const at = (timeOf(a.createdAt) ?? 0) - (timeOf(b.createdAt) ?? 0);
  return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The rows of a message list with my whispers (`whispers`, ascending by place) among its messages: each after the message
 * it follows (`afterSeq`: after every message up to that seq, before the next), and before what I am still sending (no seq
 * yet). One that follows a message before the first one shown is at its place only when the list holds everything from the
 * start (`complete`: no older page); until then an open one is at the top, before the first message (several: by when they
 * were made), so the chat list's mark never points at nothing, and an answered one waits for its page. One after the last
 * message shown appears only when the list reaches the newest (`toEnd`: not a detached window). `bubble`: the reply being
 * written, a row at the end (`true`), or, while it finishes, the row in place of its stored message (that message's id),
 * so a whisper after that message is below it and stays there once the message replaces it. → [{msg} | {whisper} | {bubble}].
 */
export function placeWhispers(messages, whispers, { complete, toEnd, bubble = null }) {
  const seqs = messages.filter((m) => Number.isSafeInteger(m.seq));
  const first = seqs[0]?.seq ?? null;
  const last = seqs[seqs.length - 1]?.seq ?? null;
  const above = (w) => !complete && (first === null || w.afterSeq < first);
  const top = whispers.filter((w) => above(w) && w.status === "open").sort(byMade);
  const shown = whispers.filter((w) => !above(w) && (toEnd || (last !== null && w.afterSeq <= last)));
  const rows = top.map((whisper) => ({ whisper }));
  let i = 0;
  for (const msg of messages) {
    const limit = Number.isSafeInteger(msg.seq) ? msg.seq : Infinity;
    while (i < shown.length && shown[i].afterSeq < limit) rows.push({ whisper: shown[i++] });
    rows.push(bubble !== null && bubble !== true && msg.id === bubble ? { bubble: true } : { msg });
  }
  while (i < shown.length) rows.push({ whisper: shown[i++] });
  if (bubble === true) rows.push({ bubble: true });
  return rows;
}

/**
 * One search hit (a WireMessage from either search) for the list: `from` is "me" for my own, the real id otherwise,
 * `text` what the match is looked for in (a file message: its name, then its caption; so an Agent's reply that carries the files it made:
 * their names, then its words, which `caption` holds as an album's does).
 */
export function searchHitView(wireMessage, { meId, now }) {
  const { m, files } = readFiles(wireMessage);
  const identity = {
    key: `${m.conversationId}:${m.seq}`,
    conversationId: m.conversationId,
    seq: m.seq,
    from: m.senderId === null || m.senderId === undefined ? null : m.senderId === meId ? ME : m.senderId,
    ...forwardedOf(m),
  };
  // (A record is found by what is in it: its first lines, which may be the ones found, stand after its name.)
  const record = recordOf(m);
  if (record) return { ...identity, file: false, text: [recordLine(record), ...record.preview].join(" · "), mentions: [], at: formatAt(timeOf(m.createdAt), now) };
  if (files) {
    const { text: caption, mentions } = displayPreview(m.caption, mentionsIn(m.caption, m.mentions));
    const names = files.map((f) => f.name);
    return {
      ...identity,
      file: true,
      // An album (W6): its files' names and its caption; `hitText` puts the names the search matched first.
      files: names,
      caption,
      text: namesHitText(names, caption, names.slice(0, 1)),
      // Its caption's mentions, ranges of `caption` (not of `text`): the list draws the caption first, then puts the names before it.
      mentions: mentions.map((x) => ({ ...x, id: x.id === meId ? ME : x.id })),
      at: formatAt(timeOf(m.createdAt), now),
    };
  }
  const attachment = m.kind === "file" ? m.attachment : null;
  // A file name or a choice joined onto the fence line would hide its opening or closing marker.
  const { text: words, mentions } = displayPreview(m.kind === "tap" ? m.tap?.preview : m.text, mentionsIn(m.text, m.mentions));
  // (Whom an errand is for, `card.who`: the question is the words themselves.)
  const text = [attachment?.name, words, m.card?.who ? null : m.card?.preview ?? m.card?.question, ...(m.card?.options ?? [])].filter(Boolean).join(" · ");
  const made = replyFilesOf(m).map((f) => f.name);
  return {
    ...identity,
    file: Boolean(attachment) || made.length > 0,
    text,
    ...(made.length > 0 ? { files: made, caption: text, text: namesHitText(made, text, made.slice(0, 1)) } : {}),
    // An Agent's reply that carries a picture: the list says 「[图片]」 before its words (`text` stays the words: the mentions' ranges).
    ...(pictureOf(m) ? { picture: true } : {}),
    // (Its stored mentions, so that the list can draw the words as the bubble does: a mention is @name, not the handle typed.)
    mentions: attachment ? [] : mentions.map((x) => ({ ...x, id: x.id === meId ? ME : x.id })),
    at: formatAt(timeOf(m.createdAt), now),
  };
}

/** Files' names as a hit says them, then the words beside them: the one name, or those in `first` and how many files there are. */
const namesHitText = (names, caption, first) => [names.length === 1 ? names[0] : `${first.join("、")} 等 ${names.length} 个附件`, caption].filter(Boolean).join(" · ");

/**
 * What a hit's line says for the term `q`: an album's (and a reply's with files its Agent made) the names that contain it first
 * (ignoring case; the first file's when none does — its caption matched), then 「等 N 个附件」 and its caption; any other hit its `text`. `caption` the caption as the list
 * draws it (its mentions as @name: drawn BEFORE the names are put in front, as `hit.mentions` are ranges of the caption alone).
 */
export function hitText(hit, q, caption = hit.caption) {
  if (!Array.isArray(hit.files)) return hit.text;
  const term = q.trim().toLowerCase();
  const matched = term ? hit.files.filter((name) => name.toLowerCase().includes(term)) : [];
  return namesHitText(hit.files, caption, matched.length > 0 ? matched : hit.files.slice(0, 1));
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * How long a friend request stays valid, rounded up: "3 天内有效", "24 小时内有效", "35 分钟内有效", "已过期" (deadline.js `isPast`, the one rule).
 * `expiresAt` is the service's ISO time; empty when it is missing or unreadable. `since`: when it was made, by the same clock: it never has
 * longer left than it was given, whatever this clock says (a request of three days read 4 天内有效 the moment it was made).
 */
export function expiryText(expiresAt, now, since) {
  const ms = timeOf(expiresAt);
  if (ms === null) return "";
  if (isPast(expiresAt, now)) return "已过期";
  const left = ms - Math.max(now, timeOf(since) ?? now);
  if (left <= HOUR_MS) return `${Math.max(1, Math.ceil(left / MINUTE_MS))} 分钟内有效`;
  const hours = Math.ceil(left / HOUR_MS);
  return hours > 24 ? `${Math.ceil(hours / 24)} 天内有效` : `${hours} 小时内有效`;
}
