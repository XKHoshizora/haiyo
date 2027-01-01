import { z } from "zod";
import { PRODUCTS } from "../agents/external/kind.ts";
import type { Chart } from "../attachments/making/chart.ts";
import { REASONING_LEVELS } from "../config.ts";
import { currentAlertSeatsSql } from "../conversations/attention.ts";
import type { Tx } from "../db.ts";
import type { LineCode } from "../errands/types.ts";
import type { Forwarded } from "./forwarded.ts";

/** `forward`: words of other people's, passed on (messages/forwarded.ts). They are in `body.forwarded`, never in `body.text`. */
export type MessageKind = "text" | "file" | "system" | "tap" | "forward";

/**
 * What an owner asked an Agent to keep, change or forget and was not done, as their memory notice says it. `text`: what was not kept, or
 * the note not forgotten or changed; null for a `secret` (a password, a key, a card's number), which is never repeated, for a note that holds
 * one, and for a `failed` nobody can say more of. `kind`: whose room it would be in. `rule`: what a model may not write into a note, though
 * its owner may; `long`: longer than an entry a model writes; `full`: no room; `unsure`: a note named beside words of forgetting that were
 * not taken for a request to forget it; `failed`: it could not be done this time; `untouched`: a note that was to be forgotten, locked or
 * changed and stands as it is, for the same reason.
 */
export interface Unkept {
  kind: "owner" | "self";
  why: "rule" | "secret" | "long" | "full" | "unsure" | "failed" | "untouched";
  text: string | null;
}

/** Machine-readable system notices. `actorId` is whoever caused it; it is also stored as `sender_id`. */
export type SystemEvent =
  | { event: "group_created"; actorId: string; title: string; memberIds: string[] }
  | { event: "member_joined"; actorId: string; principalId: string }
  | { event: "member_left"; actorId: string; principalId: string; newCreatorId: string | null; watching?: true }
  /** `watching`: only the person was taken out. Their Agents stayed, so they still read here. */
  | { event: "member_removed"; actorId: string; principalId: string; watching?: true }
  | { event: "agent_pulled"; actorId: string; agentId: string; ownerId: string }
  | { event: "agent_group_fused"; actorId: string; agentId: string }
  /** `unchecked`: nothing was found in the line; the check itself could not be made. */
  | { event: "group_line_withheld"; actorId: string; agentId: string; unchecked?: true }
  | { event: "group_renamed"; actorId: string; title: string }
  /** 转让群主: `actorId` was the group's creator and made `principalId` it. */
  | { event: "creator_changed"; actorId: string; principalId: string }
  /** In an Agent's conversation: its owner started a new topic; nothing before it is shown to the model again. */
  | { event: "topic_reset"; actorId: string }
  /** In a group: a member stopped Agents calling each other (`POST …/agents/halt`) until a person writes again. */
  | { event: "agents_halted"; actorId: string }
  /**
   * In a group: the last `limit` messages that are not notices were all Agents', so the message of Agent `actorId` called
   * no other Agent; nor will any Agent's until a person writes.
   */
  | { event: "agent_chain_paused"; actorId: string; limit: number }
  /**
   * In a group: Agent `agentId` (also `actorId`) has cost its owner its `chainBudget` in replies other Agents called for
   * since a person last wrote; Agents' messages do not call it until a person writes again.
   */
  | { event: "agent_budget_reached"; actorId: string; agentId: string }
  /**
   * In Agent `agentId`'s own conversation (also `actorId`), for its owner: others' use of the owner's Agents has reached the owner's
   * one daily number (`points`, as it was then) — a call on this Agent was refused for it; replies under way finish. Once a site
   * day per owner, whichever Agent it was (agents/runs.ts `othersReachedNotice`). `resetsAt` (ISO instant; task TZ): when replies for
   * others work again, the end of that accounting day — the web says it in its viewer's clock; absent on a notice stored before it.
   */
  | { event: "others_limit_reached"; actorId: string; agentId: string; points: string; resetsAt?: string }
  /**
   * In a group: someone's message asked Agent `agentId` (also `actorId`) to be quiet, and the judgement model was sure of
   * it, so it will hardly reply there unasked for a while; a mention still calls it. At most once an hour per group and
   * Agent.
   */
  | { event: "agent_quieted"; actorId: string; agentId: string }
  /**
   * In an Agent's own conversation, for its owner only: a review of what they said changed (or, when `pending`, proposes to
   * change) the Agent's notes. `changeId` is the `memory_changes` row; `lines` tell what changed, `vaultLines` (the same
   * length) whether each line's note is in the vault afterwards. `unlock`: a request to take notes out of the vault.
   * `full`: a room was too full to take an entry. `status` is stored as it was written; a reader is sent the change's
   * current one (messages/read.ts), or `expired` (with the lines it was stored with) once the record of the change has been swept: the
   * notice stays, and offers nothing to decide. No other reader is sent the notice at all.
   */
  | {
      event: "memory_changed";
      actorId: string;
      changeId: string;
      lines: string[];
      vaultLines: boolean[];
      /** Only when a merge was applied: one per line, true for each `原来：…` line (a note the merge above it joined), never told by its text. */
      sourceLines?: boolean[];
      pending: boolean;
      unlock: boolean;
      full: boolean;
      status: "applied" | "undone" | "pending" | "discarded" | "expired";
      /** Which tier of memory wrote it: after a conversation went quiet (`rest`, the default, and what every notice stored before was) or a consolidation of the notes alone (`dream`). */
      phase?: "rest" | "dream";
      /** The number of lines (`lines.length`); added when it is stored. */
      count?: number;
      /** What the owner asked for and was not done (memory/pipeline.ts `notDone`); absent when there is none of it. Its `changeId` may be of a change that changed nothing. */
      notKept?: Unkept[];
      /**
       * A hearsay notice (memory/hearsay.ts): per line, where, from whom and when it was heard — the link that lets an erasure or a removed
       * message change that line later (memory/heard-notices.ts). Absent on every other notice, and on hearsay notices from before.
       */
      heard?: Array<{ conversationId: string; speakerId: string | null; saidAt: string }>;
    }
  /**
   * In an `agent_social` conversation, its first message: a person (or Agent) reached Agent `agentIds` and was let in. `ownerIds`
   * are the owners who watch the conversation and may write in it (the disclosure names them). Rendered for both sides alike.
   */
  | { event: "social_opened"; actorId: string; agentIds: string[]; ownerIds: string[] }
  /**
   * In the Agent's own conversation, for its owner only (ring 1a): a sentence of the persona `personaVersion` looks like a fact
   * about the owner or someone else; the owner may move it to what the Agent knows about them. Answerable until `expiresAt`.
   */
  /**
   * In an Agent's own conversation, for its owner only: the Agent's few words about something it learned lately (memory/digest.ts), said
   * after a reply to its owner, once a week at most. Only the id is stored: the words and the notes are read when the notice is.
   */
  | { event: "learned_week"; actorId: string; digestId: string }
  | { event: "persona_fact"; actorId: string; agentId: string; sentence: string; personaVersion: number; expiresAt: string }
  /** Errands (托办; nothing posts these until the errands lanes land): in A's own conversation, A's card of errand `errandId` (actor X). */
  | { event: "errand"; actorId: string; errandId: string }
  /** In B's own conversation with Y, B's card of errand `errandId` (actor Y). */
  | { event: "errand_received"; actorId: string; errandId: string }
  /** In A's own conversation: vault notes that may serve revision `revision` of errand `errandId` (actor X). */
  | { event: "errand_vault"; actorId: string; errandId: string; revision: number }
  /** In an owner's own conversation: a line of errand `errandId` (`code`, `n`: errands/types.ts `LineCode`; actor: that conversation's Agent). */
  | { event: "errand_line"; actorId: string; errandId: string; code: LineCode; n: number }
  /**
   * Agent friends (step A): in a pair chat (the `agent_social` conversation of two Agent friends), each time the two become friends —
   * its first message, and again after a re-add. `actorId` the Agent that asked; `ownerIds` the two owners, who read it and may write.
   */
  | { event: "agents_befriended"; actorId: string; agentIds: string[]; ownerIds: string[] }
  /** In a pair chat: owner `actorId` stopped (or let go on) their own Agent `agentId` there; the other side is untouched. */
  | { event: "friend_paused" | "friend_resumed"; actorId: string; agentId: string }
  /** In a pair chat: `FRIENDS.fuse` messages in a row were the Agents'; nothing more is said until an owner writes (`actorId`: the last speaker). */
  | { event: "friend_chat_fused"; actorId: string; agentIds: string[] }
  /** In a pair chat, once a site day: Agent `agentId` (also `actorId`) cannot go on for now — nothing of why. */
  | { event: "friend_idle"; actorId: string; agentId: string }
  /**
   * In Agent `agentId`'s own conversation (also `actorId`), for its owner alone, once a site day: the friend chats of the owner's Agents
   * have used what friend chats may use of the owner's daily number today — the share is internal and no number of it is ever shown
   * (the controller's decision, 2026-12-07); `resetsAt` is the next site day's start.
   */
  | { event: "friend_share_reached"; actorId: string; agentId: string; resetsAt: string }
  /**
   * In Agent `agentId`'s own conversation (also `actorId`), for its owner alone: a line it wrote for its friend `friendId` touched
   * something the owner keeps private and was not posted. Nothing of the line, or of what it touched, is kept.
   */
  | { event: "friend_line_withheld"; actorId: string; agentId: string; friendId: string; unchecked?: true }
  | PairEvent;

/** Notices in a pair's direct conversation: `actorId` acted on `principalId`. */
export type PairEvent = {
  event: "friendship_ended" | "friendship_restored" | "blocked" | "unblocked";
  actorId: string;
  principalId: string;
};

/** A file message's attachment as stored in its body and shown on the wire (`attachments` row, frozen at send). */
export interface AttachmentRef {
  id: string;
  /** The sanitised display name; search matches it via `message_file_names(messages.body)` (migration 081; 007's `body->'attachment'->>'name'` before). */
  name: string;
  size: number;
  /** The server's sniffing verdict: safe to show in the browser (PNG, JPEG, WebP, GIF). */
  inline: boolean;
  /** The content type the server decided from the bytes (`Content-Type` of the download); absent on a message sent before it was kept. */
  mime?: string;
  /**
   * ON THE WIRE ONLY, never stored in a body: an Agent's reply picture whose original is kept (migration 094) — the vendor's file's size
   * in bytes and its type (`GET /api/pictures/:id/original`). Absent on everything else, and on a picture made before it was kept.
   */
  original?: { size: number; type: string };
  /**
   * ON THE WIRE ONLY, never stored in a body: an Agent's reply picture made FROM pictures (design 2026-12-09; migration 121) — those
   * pictures, in the order the Agent listed them, that THIS reader can see (each fetched as any attachment). Absent when it was drawn
   * from words, and when the reader can see none of them.
   */
  from?: Array<{ id: string; name: string; seq: number }>;
  /**
   * ON THE WIRE ONLY, never stored in a body. A file's first rows or lines come from its own attachment row.
   */
  preview?: { columns: string[]; rows: string[][]; rowCount?: number; columnCount?: number; chart?: Chart } | { title: string; lines: string[]; pages?: number };
}

/**
 * `messages.body`. Text messages carry `text` (and `replyToSeq` when quoting); file messages carry
 * `attachment` and an optional caption in `text` — or, for two to ten files (an album, design 2026-12-01 §2), `attachments` in the
 * sender's order and NO `attachment` key (read every file message through `attachmentsOf` / `attachmentsSql`, never the singular
 * field); system notices carry a `SystemEvent` plus the rendered
 * `text`. An Agent's reply (`postAsAgent`) may add `reasoning` (non-empty), `stopped: true`, `truncated: true` and
 * `proposalId` (the `persona_proposals` row it made), what its tools looked up (messages/lookups.ts: `lookups`,
 * `found`, and in its own conversation `queries` — never sent as stored: messages/read.ts) and its citations, beside its
 * text (`cites`, messages/lookups.ts `Cite`: its text holds none); its greeting `fixed: true`; and ONE picture, `attachment`, an inline
 * still (`replyPictureOf`; pictures in chat, design 2026-12-07 §10) — its `kind` stays `text`. It may also carry files it
 * WROTE (`replyFilesOf`; design 2026-12-10), never inline: alone as `attachment`, with its picture or each other as `attachments`
 * (the picture first) — its `kind` still `text`.
 * Later kinds (task cards...) add fields, so readers must not assume more than this.
 */
export type MessageBody = MessageBodyFields & (OneFileBody | AlbumBody | ForwardFilesBody);
/** What every body may carry beside its files. */
type MessageBodyFields = {
  remembered?: true;
  text?: string;
  replyToSeq?: number;
  event?: string;
  [field: string]: unknown;
};
/** A text message, a notice, or today's one-file message: maybe `attachment`, never `attachments`. */
type OneFileBody = { attachment?: AttachmentRef; attachments?: never };
/** An album: `attachments` (`ALBUM_MIN` to `ATTACHMENTS_MAX` files), never `attachment`. */
type AlbumBody = { attachments: AlbumFiles; attachment?: never };
/** A forward with two files or more: a record holds those of all its lines, up to `FORWARD_FILES_MAX`. (With one: `attachment`.) */
type ForwardFilesBody = { forwarded: Forwarded; attachments: AttachmentRef[]; attachment?: never };
type R = AttachmentRef;
/**
 * An album's files in the sender's order: 2 to 10 (`ALBUM_MIN`, `ATTACHMENTS_MAX`) BY TYPE — no other length compiles. Narrow a
 * list built at run time with `isAlbumFiles`; `insertMessage` checks it again before storing (`storedFilesProblem`).
 */
export type AlbumFiles = [R, R] | [R, R, R] | [R, R, R, R] | [R, R, R, R, R] | [R, R, R, R, R, R] | [R, R, R, R, R, R, R] | [R, R, R, R, R, R, R, R] | [R, R, R, R, R, R, R, R, R] | [R, R, R, R, R, R, R, R, R, R];

/** The fewest files an album (`MessageBody.attachments`) holds: one file is today's `attachment`, written only by today's route. */
export const ALBUM_MIN = 2;
/** The most files one message carries (design 2026-12-01 §9): the album route's schema and the composer's staging stop here. */
export const ATTACHMENTS_MAX = 10;
/** The most files one forwarded record holds (docs/design/2026-12-29-forwarding.md, Limits). */
export const FORWARD_FILES_MAX = 50;

/**
 * THE RULE all three readers of a body's files share — `attachmentsOf` here, `attachmentsSql` (SQL) and migration 081's
 * `message_file_names` (search and its index): a body that is not an object has no file; when it has the key `attachments`, that
 * key alone decides (an array: its files; anything else: none); else `attachment` when it is an object is its one file; else none.
 * A FILE is a well-formed `AttachmentRef`: an object whose `id` and `name` are strings, `size` a number, `inline` a boolean, and
 * `mime` absent or a string (what the wire schema requires); any other element (`{id, name}` alone included) is skipped. Nothing
 * raises on a malformed body: it gives fewer files (or none), the same in all three.
 */
const isFile = (v: unknown): v is AttachmentRef => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const f = v as Record<string, unknown>;
  return (
    typeof f.id === "string" &&
    typeof f.name === "string" &&
    // Finite: jsonb holds no NaN or Infinity (JSON.stringify writes null), so SQL could never see one as a number.
    typeof f.size === "number" &&
    Number.isFinite(f.size) &&
    typeof f.inline === "boolean" &&
    (f.mime === undefined || typeof f.mime === "string")
  );
};

/**
 * A message's files, in the sender's order: an album's `attachments`, else `[attachment]`, else none (the rule above). THE way any
 * TypeScript reader reaches a message's files (`attachmentsSql` is SQL's); never read `body.attachment` alone.
 */
export function attachmentsOf(body: MessageBody): AttachmentRef[] {
  const b: unknown = body;
  if (typeof b !== "object" || b === null || Array.isArray(b)) return [];
  const { attachments, attachment } = b as { attachments?: unknown; attachment?: unknown };
  if (attachments !== undefined) return Array.isArray(attachments) ? attachments.filter(isFile) : [];
  return isFile(attachment) ? [attachment] : [];
}

/**
 * A file an operator took out of a message that stays (messages/removed.ts `takeOutFiles`). In the body its place holds its id, whether
 * it was shown inline and `removed: true`, nothing of its name or size: no FILE by the rule above, so every reader goes past it and only
 * `removedFilesOf` knows it was there. `index`: its place among the files as they were sent, from 1.
 */
export interface RemovedFile {
  id: string;
  index: number;
  inline: boolean;
}
export function removedFilesOf(body: MessageBody): RemovedFile[] {
  const { attachments, attachment } = body as { attachments?: unknown; attachment?: unknown };
  const places: unknown[] = Array.isArray(attachments) ? attachments : [attachment];
  return places.flatMap((f, i) => {
    const mark = f as { id?: unknown; inline?: unknown; removed?: unknown } | null | undefined;
    return mark?.removed === true && typeof mark.id === "string" ? [{ id: mark.id, index: i + 1, inline: mark.inline === true }] : [];
  });
}
/** SQL (jsonb): the ids of those files of message `m`, in their order; `[]` for none. */
export const removedFileIdsSql = (m: string): string =>
  `jsonb_path_query_array(jsonb_build_array(${m}.body -> 'attachments', ${m}.body -> 'attachment'), '$[*][*] ? (@.removed == true).id')`;

/**
 * The ONE picture an Agent's text reply carries (pictures in chat, design 2026-12-07 §10), or null: of a text body's files (its
 * `attachment`, or — when it also carries files it wrote, `replyFilesOf` — its `attachments`), the well-formed one that is an inline
 * still (the server's own re-encoded picture: attachments/reencode.ts; a file the Agent wrote is never inline); never a file that is
 * not shown inline. Written by `postAsAgent` alone — a person's send with a file is a `file` message (messages/send.ts)
 * — and read by every reader through messages/read.ts `filesOf`.
 */
export function replyPictureOf(body: MessageBody): AttachmentRef | null {
  return attachmentsOf(body).find((f) => f.inline) ?? null;
}

/**
 * The files an Agent's text reply carries that it WROTE (`send_file`, design 2026-12-10; agents/tools/send-file.ts), in the order it
 * wrote them: the well-formed files of a text body that are not shown inline — its `attachment`, or those of its `attachments` after
 * its picture (`postAsAgent` writes the picture first). None for a reply that carries a picture alone, or nothing. As many as the
 * message holds: no count of their own (what one message carries is their only bound, `ATTACHMENTS_MAX`). Written by `postAsAgent`
 * alone; read by every reader through messages/read.ts (`files` on the wire).
 */
export function replyFilesOf(body: MessageBody): AttachmentRef[] {
  return attachmentsOf(body).filter((f) => !f.inline);
}

/**
 * Whether a body is an album: it has `attachments`, holding `ALBUM_MIN` to `ATTACHMENTS_MAX` files (by `attachmentsOf`). A one-file
 * message is not; nor is a malformed list outside those bounds (no writer makes one; a reader shows it as no album).
 */
export function isAlbum(body: MessageBody): boolean {
  const b: unknown = body;
  if (typeof b !== "object" || b === null || Array.isArray(b) || (b as { attachments?: unknown }).attachments === undefined) return false;
  const n = attachmentsOf(body).length;
  return n >= ALBUM_MIN && n <= ATTACHMENTS_MAX;
}

/** Whether `files` may be stored as an album: `ALBUM_MIN` to `ATTACHMENTS_MAX` elements, every one a FILE (the rule above). */
export function isAlbumFiles(files: readonly unknown[]): files is AlbumFiles {
  return files.length >= ALBUM_MIN && files.length <= ATTACHMENTS_MAX && files.every(isFile);
}

/**
 * Why `body` may not be stored, or null when it may (`insertMessage` refuses it before the INSERT): the RUN-TIME half of
 * `MessageBody`'s two shapes, for a value the type did not hold (a cast, `unknown`, JSON). Both `attachment` and `attachments`; an
 * `attachments` that is not an album (`isAlbumFiles`: 2 to 10 files; a forward's may be up to `FORWARD_FILES_MAX`). Today's `attachment` is
 * stored as it was before albums, unchecked.
 */
export function storedFilesProblem(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { attachment, attachments, forwarded } = body as { attachment?: unknown; attachments?: unknown; forwarded?: unknown };
  if (attachments === undefined) return null;
  if (attachment !== undefined) return "a body holds attachment or attachments, never both";
  if (forwarded !== undefined && Array.isArray(attachments) && attachments.length >= ALBUM_MIN && attachments.length <= FORWARD_FILES_MAX && attachments.every(isFile)) return null;
  if (!Array.isArray(attachments) || !isAlbumFiles(attachments)) return `attachments must be ${ALBUM_MIN} to ${ATTACHMENTS_MAX} files`;
  return null;
}

/**
 * SQL: the files of message `m` (a `messages` alias, spliced in) as a jsonb array in the sender's order — exactly what
 * `attachmentsOf` returns, by the same rule (above), for queries; never null, never raises. Migration 081's
 * `message_file_names(m.body)` applies the same rule (for search and its index).
 */
export const attachmentsSql = (m: string): string =>
  `(select coalesce(jsonb_agg(_af_f order by _af_o), '[]'::jsonb) from jsonb_array_elements(case` +
  ` when jsonb_typeof(${m}.body) is distinct from 'object' then '[]'::jsonb` +
  ` when ${m}.body ? 'attachments' then (case when jsonb_typeof(${m}.body->'attachments') = 'array' then ${m}.body->'attachments' else '[]'::jsonb end)` +
  ` when jsonb_typeof(${m}.body->'attachment') = 'object' then jsonb_build_array(${m}.body->'attachment')` +
  ` else '[]'::jsonb end) with ordinality as _af (_af_f, _af_o)` +
  ` where jsonb_typeof(_af_f) = 'object' and jsonb_typeof(_af_f->'id') = 'string' and jsonb_typeof(_af_f->'name') = 'string'` +
  ` and jsonb_typeof(_af_f->'size') = 'number' and jsonb_typeof(_af_f->'inline') = 'boolean'` +
  ` and (not (_af_f ? 'mime') or jsonb_typeof(_af_f->'mime') = 'string'))`;

/**
 * What a reader that knows only `attachment` is shown after an album's caption (wire `text`, design §4.4): it says how many files
 * there are and what to do. Kept in `text` even once the compatibility `attachment` is retired.
 */
export const albumHint = (n: number): string => `（共 ${n} 个附件，刷新页面查看全部）`;
/** An album's wire `text`: the caption (maybe empty), then `albumHint`. Mentions lie inside the caption, so their ranges hold. */
export const albumText = (caption: string, n: number): string => caption + albumHint(n);

/** Why a run's model was not shown (all of) an album's file (design §6.3); the model's label suffix and the asker's line come from it. */
export const COVERAGE_REASONS = [
  "budget",
  "call_bytes",
  "images_max",
  "image_size",
  "image_format",
  "no_vision",
  "pdf_size",
  "no_pdf",
  "pdf_locked",
  // The vendor refused the request that carried it, and answered the one without it: never sent to that vendor again in this conversation
  // (agents/context.ts `refusedPdfs`).
  "pdf_refused",
  "no_audio",
  "audio_format",
  "audio_size",
  "audio_length",
  "text_budget",
  "not_text",
  // A file the Agent could open with its tool and did not (`read_file`: Word, Excel, PPT, text in an old encoding). The line counts it and
  // names no reason: none of the file's own is true (2026-12-22, 「内容不是文字，看不了」 was said of a workbook).
  "not_opened",
  "read_failed",
  // A call of the run from at or before its asker's line (a newcomer it hears from joined after it): shown as its text only, never its
  // files (agents/context.ts `callsSeen`) — still the sender's, so still counted (T4 part 3, item 5).
  "not_visible",
] as const;
export type CoverageReason = (typeof COVERAGE_REASONS)[number];
/** An album's size: an integer from `ALBUM_MIN` to `ATTACHMENTS_MAX`. */
const albumSize = () => z.number().int().min(ALBUM_MIN).max(ATTACHMENTS_MAX);
/**
 * A file message's size in the coverage record and on the wire: 1 to `ATTACHMENTS_MAX`. The quiet line is owed for an album AND for a
 * single file the model did not look at whole (the owner's ruling at the step-0 integration, T4; design §13 question 1).
 */
const coveredSize = () => z.number().int().min(1).max(FORWARD_FILES_MAX);
/**
 * One file of a file message (an album, or a single file) in the record. `i` is its ONE-BASED POSITION IN THE ALBUM (1 for the sender's first file) — NOT the run-wide
 * file label: `RunRefs.file` (agents/tools/refs.ts) allocates those across the whole run, so an album's first file can be `f2`, or
 * have no label at all. Never derive a label from `i`; reconcile a file with what the run did by its attachment `id`.
 * An `omitted` item always carries its `reason`; a `truncated` one may (a text cut for its budget, when one is known).
 */
export const coverageItemSchema = z.union([
  z.object({ i: z.number().int().min(1), id: z.string(), state: z.enum(["shown", "truncated"]), reason: z.enum(COVERAGE_REASONS).optional() }),
  z.object({ i: z.number().int().min(1), id: z.string(), state: z.literal("omitted"), reason: z.enum(COVERAGE_REASONS) }),
]);
export type CoverageItem = z.infer<typeof coverageItemSchema>;
/**
 * One current-turn file message of a run (an album, or a single file): its message `seq`, its sender, its number of files `n` (1 to
 * 10), and every file's item, one per file in the sender's order (`items[k].i === k + 1`). The name says "album" for history.
 */
export const albumCoverageSchema = z
  .object({ seq: z.number().int().min(1), senderId: z.string(), n: coveredSize(), items: z.array(coverageItemSchema) })
  .refine((a) => a.items.length === a.n && a.items.every((it, k) => it.i === k + 1), { message: "items: one per file, i = 1..n in order" });
/**
 * `agent_runs.attachment_coverage` (migration 081; design §6.4): one entry per current-turn album, written with the run's context
 * build and finalised when the final reply is posted. STORED ONLY, never sent as is: a reader is sent `WireCoverage`, the
 * projection (messages/read.ts `toWireForReaders`), to the album's sender alone; ids are never sent. Parse a stored value with
 * `attachmentCoverageSchema` before projecting it.
 */
export const attachmentCoverageSchema = z.array(albumCoverageSchema);
export type AttachmentCoverage = z.infer<typeof attachmentCoverageSchema>;

/**
 * What an Agent's owner alone is shown of a picture that was not made (stored in the reply's body as `pictureNote`, written by the
 * tool: agents/tools/image.ts, which re-exports this).
 */
export const pictureNoteSchema = z.union([
  z.object({ status: z.enum(["vault", "unavailable", "not_made"]) }),
  z.object({ status: z.literal("no_points"), quote: z.string(), freeLeft: z.string(), balance: z.string(), resetsAt: z.string() }),
  z.object({ status: z.literal("refused"), category: z.string().optional() }),
]);
export type PictureNote = z.infer<typeof pictureNoteSchema>;

/**
 * The notes of a picture the Agent set out to draw and that did not come — the drawing service refused it, failed, or gave no picture
 * (pictures in chat): its reply shows the failed card to every reader (`pictureFailed`: messages/read.ts). Not a description held back
 * (`vault`) nor a shortage of points (`no_points`): nothing was drawn at all, and why is the owner's alone.
 */
export const FAILED_PICTURE: ReadonlySet<PictureNote["status"]> = new Set(["refused", "unavailable", "not_made"]);

/** A count: an integer, 0 or more. */
const count = () => z.number().int().min(0);
/**
 * What one reader is sent of a reply's coverage (design §6.4): ONE summary of every file message of theirs the record names, when a
 * file of them was not `shown` (the owner's rule at the step-0 integration, T4 part 2: the line is quiet and there is one of it, never
 * one per file or per message): `n` files in all (1 or more: summed over messages, so no top), how many `shown` and `truncated`, and
 * how many omitted for each reason (only reasons above 0). They add up: `shown + truncated + Σ reasons = n`. Which messages it sums is
 * never said (no `seq`).
 */
export const coverageWireSchema = z
  .object({
    n: z.number().int().min(1),
    shown: count(),
    truncated: count(),
    reasons: z.partialRecord(z.enum(COVERAGE_REASONS), z.number().int().min(1)),
  })
  .refine((c) => c.shown + c.truncated + Object.values(c.reasons).reduce<number>((s, v) => s + (v ?? 0), 0) === c.n, {
    message: "shown + truncated + the omitted counts must equal n",
  });
export type WireCoverage = z.infer<typeof coverageWireSchema>;

/**
 * Body keys only the context of the same Agent's later replies may read (agents/context.ts `loadPage`; harness design
 * §3, attack R3-m1): never rendered (`toWire` picks its keys one by one), searched, summarised or reviewed, and any new
 * reader of raw bodies — an export, an admin view — must leave them out. `toolCalls` keeps the Agent's calls in its own
 * conversation and only its posted card call in a group (agents/replay.ts). `material` (errands): read by the opening's loader alone, never rendered, searched, summarised or
 * reviewed. The errands' `errand` and `report` keys are NOT here: they are sent to the conversation's owner (the errands lanes add
 * them to the wire) so that the page can draw the 转述 label.
 */
export const CONTEXT_ONLY_KEYS: readonly string[] = ["toolCalls", "material", "unkept"];

/**
 * One mention of a message (`messages.mentions`, migration 049; Task M): who it means — a member of the conversation when
 * the message was sent, or the conversation itself, which is everybody in it (@所有人) — and the range of the message's text that names it, `start` and `length` in UTF-16 code units of
 * the stored text. Decided once, when the message was sent (agents/mentions.ts `mentionsAtSend`); never read again from
 * the text.
 */
export interface Mention {
  id: string;
  start: number;
  length: number;
}

/**
 * What the reading at send decides of a message (agents/mentions.ts `mentionsAtSend`): its mentions, and whether a typed
 * `@…` asked an Agent it could not name (`messages.asks_agent`, fix round 1).
 */
export interface MentionsRead {
  mentions: Mention[] | null;
  asksAgent: boolean;
}

export interface StoredMessage {
  /** The target of a newly accepted tap. No fictional mention range is stored. */
  choiceAgent?: string;
  /** Already posted questions whose state changed in this commit. Only the realtime hub repeats them. */
  changedChoices?: string[];
  changedPolls?: string[];
  /** On the first words after creation only, for the run announcement after commit. Never part of the message on the wire. */
  cancelledOpening?: { id: string; ownerId: string };
  /** Only on the just-inserted message, for the after-commit phone notification. Never in the body or on the wire. */
  alertSeats?: string[];
  /** `messages.id`, a bigint, as a string. Never exposed on the wire. */
  id: string;
  conversationId: string;
  seq: number;
  /** The author; for system notices, the principal whose action produced it (shown as `null` on the wire). */
  senderId: string;
  kind: MessageKind;
  body: MessageBody;
  clientTxn: string | null;
  createdAt: Date;
  /** Who its mentions mean, in order of their ranges (`Mention`); null when it names nobody, and for every message from before. */
  mentions: Mention[] | null;
  /**
   * Whether, when it was sent, it asked an Agent it could not name (`messages.asks_agent`): for the proactive judgement
   * alone, never on the wire (messages/read.ts `toWire` does not read it).
   */
  asksAgent: boolean;
}

/** Columns of `messages m` in the shape `toStored` reads. */
export const MESSAGE_COLUMNS = "m.id, m.conversation_id, m.seq, m.sender_id, m.kind, m.body, m.client_txn, m.created_at, m.mentions, m.asks_agent";

/**
 * SQL: message `m` (a `messages` alias, spliced in) is not an Agent's acknowledgement (`body.ack`, "先应一声、再交付"). An
 * acknowledgement is the Agent's message for whom its run heard from and the late-joiner line, but it calls nobody, is
 * no Agent's turn in a chain, adds nothing to unread and is nothing to remember (the controller's rulings, Task 6 fix 1):
 * every reader of those leaves it out with this.
 */
export const notAcknowledgement = (m: string): string => `(${m}.body -> 'ack') is distinct from 'true'::jsonb`;

/**
 * SQL: message `m` (a `messages` alias, spliced in) is not an errand's report (`body.report`, 转述): a report is inert — never X's own
 * words to a later run, and in no memory review, summary or Agent search (errands design v2). Its readers leave it out with this.
 */
export const notReport = (m: string): string => `((${m}.body -> 'report') is distinct from 'true'::jsonb)`;

/**
 * SQL: message `m` (a `messages` alias, spliced in) was not said at the desk (`body.desk`: a turn of the owner's native DeepSeek Harness
 * session with the Agent, recorded in the Agent's own conversation by agents/external/chat.ts — the owner's words and the Agent's answer
 * alike; docs/design/2026-12-12-dsh-native-session.md, ruling 4). Such a message is part of the conversation like any other — shown, given
 * to later replies, summarised, searched by its owner — except where a reader leaves it out with this: unread (the owner was there when
 * it was said), and whatever hands text on to someone else (an errand's opening, `search_own_words`: ruling 2 — a desk line can hold a
 * quote or a file of that computer, rendered as text).
 */
export const notDesk = (m: string): string => `((${m}.body -> 'desk') is distinct from 'true'::jsonb)`;

/**
 * A run id as a message's `client_txn` names it: `postAsAgent` writes the run's id there for its reply, and `ack:` and the
 * run's id for its acknowledgement (`acknowledgementTxn`); a person's is any string.
 */
const RUN_TXN_TEXT = "^(ack:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/** The `client_txn` of run `runId`'s acknowledgement (agents/conversation.ts `postAsAgent`, "先应一声、再交付"). */
export const acknowledgementTxn = (runId: string): string => `ack:${runId}`;

/**
 * SQL: run `run` (an `agent_runs` alias) posted message `message` (a `messages` alias, spliced in: only aliases) — a
 * reply run of its sender in its conversation whose id the message's `client_txn` names (`postAsAgent`): its reply, or
 * its acknowledgement. A person's message names no run. Who is behind an Agent's message (agents/runs.ts `behindMessageSql`),
 * whom it heard from (`heardIn`), where it belongs in a later reply's context (agents/context.ts), the `via` of a reply
 * (messages/read.ts: its reply only), and the notes a reply was given (memory/used.ts, which read.ts imports: so it is here).
 */
export const postingRun = (message: string, run: string): string =>
  `${run}.id = case when ${message}.client_txn ~ '${RUN_TXN_TEXT}' then right(${message}.client_txn, 36)::uuid end
   and ${run}.agent_id = ${message}.sender_id and ${run}.conversation_id = ${message}.conversation_id and ${run}.purpose = 'reply'`;

/** A notice can mark a row but never rings as a message. Use one test both to take the seats at
 * insertion and to decide which committed events the notifier needs to look up phones for. */
export function countsForPush({ kind, body }: Pick<StoredMessage, "kind" | "body">): boolean {
  return kind !== "system" && body.removed !== true && body.ack !== true && body.desk !== true;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  seq: string;
  sender_id: string;
  kind: MessageKind;
  body: MessageBody;
  client_txn: string | null;
  created_at: Date;
  mentions?: Mention[] | null;
  asks_agent?: boolean;
}

export function toStored(r: MessageRow): StoredMessage {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    seq: Number(r.seq),
    senderId: r.sender_id,
    kind: r.kind,
    body: r.body,
    clientTxn: r.client_txn,
    createdAt: r.created_at,
    mentions: r.mentions ?? null,
    asksAgent: r.asks_agent ?? false,
  };
}

/**
 * Appends a message with the next sequence number (`conversations.seq + 1`, gapless and unique). The
 * caller must already hold the conversation row lock and have checked permission in the same transaction. Throws, storing nothing,
 * on a body `storedFilesProblem` refuses (both file fields, or an album outside 2 to 10 files). `read`: who
 * its mentions mean and whether it asked an Agent it could not name, decided by the caller now (agents/mentions.ts
 * `mentionsAtSend`; null: nobody, as for a notice).
 */
export async function insertMessage(
  t: Tx,
  conversationId: string,
  senderId: string,
  kind: MessageKind,
  body: MessageBody,
  clientTxn: string | null,
  read: MentionsRead | null = null,
  fingerprint: string | null = null,
): Promise<StoredMessage> {
  const problem = storedFilesProblem(body);
  if (problem !== null) throw new Error(`insertMessage: ${problem}`);
  const mentions = read?.mentions ?? null;
  // The conversation lock still protects the seats here. By the time an onMessages listener can read
  // anything, a person could already be watching instead of participating, on the very same stay.
  // Keep just the eligible membership ids on the event, in the insert's own statement. Phone ownership,
  // blocks, presence, the badge and what the alert may show are still read by the notifier.
  const columns = countsForPush({ kind, body }) ? `${MESSAGE_COLUMNS}, ${currentAlertSeatsSql} as alert_seats` : MESSAGE_COLUMNS;
  // The first words, whoever wrote them, cost the maker's waiting opening its place. Release it
  // under the same conversation lock, before even a mention can find the pair busy. The due time
  // distinguishes it from an ordinary volunteer, the lane from a retry. Leave a claimed run to
  // the worker. Only creation can have this wait, so there is at most one and no earlier surcharge
  // to restore. A later stamp, quiet answers and the notice's own replay protection all stand.
  const release = kind === "system" ? "" : `, cancelled as (
       update agent_runs r set status = 'cancelled', finished_at = now() from next
        where next.type = 'group' and r.conversation_id = $1 and r.status = 'queued'
          and r.lane = 'proactive' and r.not_before is not null and r.origin_seq < next.seq
        returning r.id, r.owner_id, r.agent_id, r.origin_seq
     ), unstamped as (
       update agent_group_state s set surcharge = 0, surcharge_at = null, surcharge_seq = null from cancelled c
        where s.conversation_id = $1 and s.agent_id = c.agent_id and s.surcharge_seq = c.origin_seq
     )`;
  const next = `with next as (update conversations set seq = seq + 1 where id = $1 returning seq${release ? ", type" : ""})${release}`;
  const returning = release ? `${columns}, (select jsonb_build_object('id', id, 'ownerId', owner_id) from cancelled) as cancelled_opening` : columns;
  const { rows } = await t.query<MessageRow & { alert_seats?: string[]; cancelled_opening?: StoredMessage["cancelledOpening"] }>(
    // A person's send stores its request's fingerprint in the same statement (design 2026-12-01 §4.3); every other caller's text is unchanged.
    fingerprint === null
      ? `${next}
     insert into messages as m (conversation_id, seq, sender_id, kind, body, client_txn, mentions, asks_agent)
     select $1, next.seq, $2, $3, $4::jsonb, $5, $6::jsonb, $7 from next
     returning ${returning}`
      : `${next}
     insert into messages as m (conversation_id, seq, sender_id, kind, body, client_txn, mentions, asks_agent, client_fingerprint)
     select $1, next.seq, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8 from next
     returning ${returning}`,
    [conversationId, senderId, kind, JSON.stringify(body), clientTxn, mentions === null || mentions.length === 0 ? null : JSON.stringify(mentions), read?.asksAgent ?? false, ...(fingerprint === null ? [] : [fingerprint])],
  );
  if (!rows[0]) throw new Error(`insertMessage: conversation ${conversationId} does not exist`);
  const message = toStored(rows[0]);
  if (rows[0].cancelled_opening) message.cancelledOpening = rows[0].cancelled_opening;
  if (rows[0].alert_seats) message.alertSeats = rows[0].alert_seats;
  return message;
}

/**
 * The acknowledgement run `runId` of Agent `senderId` posted, turned into its reply (agents/conversation.ts `postAsAgent`, `ahead`):
 * the same message at the same seq, named by the run now (`postingRun`) and with a reply's `body` — so from here on it counts as unread
 * and rings (`alertSeats`, as `insertMessage` keeps them), which an acknowledgement does not. The caller holds the conversation's lock.
 * Null when there is none, or it was taken down.
 */
export async function acknowledgementAsReply(t: Tx, conversationId: string, senderId: string, runId: string, body: MessageBody): Promise<StoredMessage | null> {
  const { rows } = await t.query<MessageRow & { alert_seats: string[] }>(
    `update messages m set client_txn = $3, body = $5::jsonb
      where m.conversation_id = $1 and m.sender_id = $2 and m.client_txn = $4 and m.removed_at is null
     returning ${MESSAGE_COLUMNS}, ${currentAlertSeatsSql} as alert_seats`,
    [conversationId, senderId, runId, acknowledgementTxn(runId), JSON.stringify(body)],
  );
  return rows[0] ? { ...toStored(rows[0]), alertSeats: rows[0].alert_seats } : null;
}

/**
 * A persona proposal's status as its owner sees it. `stale`: stored so once a confirmation ran into it, and shown so
 * already while it is `open` but the Agent's persona has moved past the version it was made against.
 */
export const PROPOSAL_STATUSES = ["open", "confirmed", "discarded", "superseded", "stale"] as const;

/** The chart of a table an Agent made (attachments/making/chart.ts `Chart`): names and numbers as text, as they are shown, and the numbers to draw. */
const wireChartSchema = z.object({
  kind: z.enum(["bar", "line", "pie"]),
  names: z.string(),
  labels: z.array(z.string()),
  at: z.array(z.string()).optional(),
  rest: z.literal(true).optional(),
  series: z.array(z.object({ title: z.string(), unit: z.string().optional(), values: z.array(z.string()), exact: z.array(z.number().nullable()), shares: z.array(z.string()).optional(), total: z.string().optional() })),
  note: z.string().optional(),
});

/** An `AttachmentRef` on the wire. */
const wireAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number(),
  inline: z.boolean(),
  mime: z.string().optional(),
  /** An Agent's reply picture whose original is kept (migration 094): its size and type; download `GET /api/pictures/:id/original`. */
  original: z.object({ size: z.number(), type: z.string() }).optional(),
  /** An Agent's reply picture made from pictures: those of them this reader can see, in order (small on the picture's card). */
  from: z.array(z.object({ id: z.string(), name: z.string(), seq: z.number().int().positive() })).optional(),
  /**
   * A workbook's first rows or a document's opening lines. Only files made here have counts.
   */
  preview: z
    .union([
      z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.string())), rowCount: z.number().optional(), columnCount: z.number().optional(), chart: wireChartSchema.optional() }),
      z.object({ title: z.string(), lines: z.array(z.string()), pages: z.number().optional() }),
    ])
    .optional(),
});

/** Two files are the same file: equal field by field (BY VALUE — the order their keys were written in does not matter). */
const sameFile = (a: AttachmentRef, b: AttachmentRef): boolean => a.id === b.id && a.name === b.name && a.size === b.size && a.inline === b.inline && a.mime === b.mime;

/**
 * The fields of a message as one reader receives it, in the order they are serialised (all variants of `wireMessageSchema` keep
 * this order: a one-file message's bytes are those from before albums).
 */
const wireShape = {
  conversationId: z.string(),
  seq: z.number(),
  /** `null` for system notices. */
  senderId: z.string().nullable(),
  /** `forward`: a record alone (`forwarded`). A single forward is a `text` or a `file` like the message it copies. */
  kind: z.enum(["text", "file", "system", "forward"]),
  card: z.object({
    question: z.string(), options: z.array(z.string()), askedId: z.string(), asked: z.string(), maker: z.string(),
    selected: z.number().nullable(), closesAt: z.string(), closed: z.enum(["answered", "time", "gone", "moved_on", "all_voted", "replaced"]).nullable(),
    mode: z.enum(["vote","signup"]).optional(), preview: z.string().optional(),
    eligible: z.number().optional(), version: z.number().optional(), participants: z.number().optional(),
    counts: z.array(z.number()).optional(), picks: z.array(z.number()).optional(),
    voters: z.array(z.object({ id: z.string(), name: z.string(), options: z.array(z.number()) })).optional(),
    /** Whom an errand is for (choices.ts `Choice.who`), to the one asked alone: who each option stands for as they may see them now; null, no more. */
    who: z.array(z.object({
      id: z.string(), name: z.string(), handle: z.string(), type: z.enum(["好友", "Agent"]), owner: z.string().optional(), remark: z.string().optional(),
    }).nullable()).optional(),
  }).optional(),
  tap: z.never().optional(),
  /**
   * Message text; for system notices the server-rendered sentence. For an album: `albumText` — the caption, then the hint for a
   * reader that knows only `attachment` (a reader that knows albums shows `caption`, never this).
   */
  text: z.string(),
  /**
   * A one-file message's file. (On an album: the compatibility first file, see `wireAlbumSchema`.) On an Agent's TEXT reply: the one
   * picture it carries, an inline still (`replyPictureOf`); a reader from before pictures in chat shows such a reply's words only.
   */
  attachment: wireAttachmentSchema.optional(),
  /** An album's files: see `wireAlbumSchema`. Never on any other message. */
  attachments: z.never().optional(),
  /** An album's caption: see `wireAlbumSchema`. Never on any other message. */
  caption: z.never().optional(),
  /** Present when quoting. Text and sender only when this reader can see the quoted message. */
  replyTo: z
    .union([
      z.object({
        seq: z.number(),
        visible: z.literal(true),
        senderId: z.string().nullable(),
        text: z.string(),
        /** What was quoted: a file message may have no caption, so `text` alone cannot say. */
        kind: z.enum(["text", "file"]),
        /** For a quoted file message: its file name (an album's first; `text` is then its caption). */
        attachmentName: z.string().optional(),
        /** Documents written by a quoted Agent. An inline picture has its own attachmentName. */
        fileNames: z.array(z.string()).optional(),
        /** For a quoted album: how many files it holds (2 to `ATTACHMENTS_MAX`). Absent for one file. */
        attachmentCount: albumSize().optional(),
        /** The quoted message's mentions (as `mentions` below), those still inside the preview `text` (cut at 200 characters); absent when none. */
        mentions: z.array(z.object({ id: z.string(), start: z.number(), length: z.number() })).optional(),
        /** A quote of a report, to the report's owner: marked (README "Errand fields elsewhere"). */ report: z.literal(true).optional(), errand: z.object({ id: z.string(), conversationId: z.string() }).optional(),
      }),
      z.object({ seq: z.number(), visible: z.literal(false), recalled: z.literal(true).optional() }),
    ])
    .optional(),
  /** For system notices: the `SystemEvent` (without `text`), so a client can re-render it. */
  system: z.looseObject({ event: z.string() }).optional(),
  /**
   * Passed on by its sender: other people's words (messages/forwarded.ts). A single one: whether an Agent wrote them and whether its links are
   * plain. A record (`kind` `forward`): whose words it holds (the first three at most, by the names they have now), how many lines, and the
   * first three of them; the rest is asked for (`GET …/messages/:seq/record`).
   */
  forwarded: z
    .union([
      z.object({ names: z.array(z.string()), count: z.number().int().positive(), preview: z.array(z.string()) }),
      z.object({ agent: z.literal(true).optional(), plainLinks: z.literal(true).optional() }),
    ])
    .optional(),
  /** The body and files are gone. Only a sender's own removal also carries recalled. */
  removed: z.literal(true).optional(),
  recalled: z.literal(true).optional(),
  /** The files an operator took out of it, by the place each had (`RemovedFile`): `attachment`, `attachments` and `files` hold those left. */
  removedFiles: z.array(z.object({ id: z.string(), index: z.number().int().positive(), inline: z.boolean() })).optional(),
  /**
   * Who its mentions mean, as stored when it was sent (`Mention`: ranges of `text`, UTF-16 code units): to every reader of
   * the message, ids of members only. Absent when it names nobody (and on every message from before mentions were stored).
   */
  mentions: z.array(z.object({ id: z.string(), start: z.number(), length: z.number() })).optional(),
  /**
   * An Agent's reply: the model's reasoning, when it gave any — in its own conversation; in a group only to the Agent's
   * owner, absent for everyone else (never in previews, quotes, search or a later model call).
   */
  reasoning: z.string().optional(),
  /** An Agent's reply its owner stopped: the text is what had been generated by then. */
  stopped: z.literal(true).optional(),
  /**
   * An Agent's acknowledgement: what its reply said before it looked something up, posted at once as a message of its
   * own; the answer comes later as another message of the same reply. Never the reply itself.
   */
  ack: z.literal(true).optional(),
  /** An Agent's reply that was cut: by the model's output limit, the reply time limit, or at 8 000 characters. */
  truncated: z.literal(true).optional(),
  /**
   * Said at the desk (`notDesk`): a message of the owner's or of the Agent's in the Agent's own conversation, recorded from the owner's
   * native DeepSeek Harness session with it — to every reader of it (only the owner reads that conversation), for the small mark the web
   * shows. Never counted unread, never pushed. Absent on every other message.
   */
  desk: z.literal(true).optional(),
  /** A sent owner line whose status can be read. Native transcript rows have no job and need no polling. */
  deskJob: z.literal(true).optional(),
  /**
   * An Agent's reply a timer made (agents/timers, design 2026-12-16 step 2): it came by itself at its time — the timer (`id`), the moment
   * that came (`at`), and `stop` when its answers had gone unread, so the timer stopped there. To every reader. Absent on every other.
   */
  timed: z.object({ id: z.string(), at: z.string(), stop: z.literal(true).optional() }).optional(),
  /** An Agent's reply that set or changed timers (`timer`): their ids, for the line under it (`GET /api/conversations/:id/timers`). */
  timers: z.array(z.string()).optional(),
  /**
   * A person's message, to its sender only: which Agents could not take the call and why, in the order recorded.
   * Private access decisions share the generic unavailable reason.
   */
  refused: z.array(z.object({ agentId: z.string(), reason: z.enum(["others_limit", "too_often", "owner_only", "paused", "unavailable"]) })).optional(),
  /**
   * External Agents (design 2026-12-01 §2.5, §8.3; S8): a message whose call(s) on an external Agent became a 留言, to the
   * person the receipt is for alone (S4 `receiptsFor`, messages/read.ts; absent for everyone else and for every message that never
   * had a 留言). Empty array `[]` once all such 留言 on this message have been answered (so a re-push clears the stale receipt).
   */
  receipts: z.array(z.object({ agentId: z.string(), state: z.enum(["waiting", "expired"]), text: z.string() })).optional(),
  /**
   * An Agent's final reply, to the sender of the file messages it answered only (absent for everyone else, on the `ack:` message, and
   * when every file was shown): ONE summary of how many of all those files the model looked at (`WireCoverage`, the projection of
   * `agent_runs.attachment_coverage`, design §6.4). Shown as one quiet line under the reply.
   */
  coverage: coverageWireSchema.optional(),
  remembered: z.literal(true).optional(),
  /**
   * An Agent's reply, to the Agent's owner only (absent for everyone else): a picture its run was asked for was NOT made, and why —
   * the fact alone, as the service recorded it with the reply (agents/tools/image.ts `PictureNote`; pictures in chat, design 2026-12-07
   * §3): `vault` (the description held a locked note and was not sent), `no_points` (with the quote, what was left of the day's free
   * allowance and the balance, in points, and when the allowance resets), `refused` (the vendor refused it; `category` when known),
   * `unavailable`, `not_made`.
   */
  pictureNote: pictureNoteSchema.optional(),
  /** What one drawing costs, beside the one invitation to a look in the Agent's own conversation (owner only). */
  lookOffer: z.string().optional(),
  /**
   * An Agent's reply, to every reader: the picture it set out to draw did not come (its note was `refused`, `unavailable` or `not_made`)
   * — the fact alone, for the reply's failed card (why stays in `pictureNote`, the owner's).
   */
  pictureFailed: z.literal(true).optional(),
  /**
   * An Agent's reply that drew (a picture, or a note of one not made), to every reader: the owner's message it drew for — the replies
   * that are attempts at the same picture (the owner's 重新生成, docs/design/2026-12-08-picture-retry.md).
   */
  pictureFor: z.number().optional(),
  /**
   * An Agent's TEXT reply, to every reader: the files it wrote and sent with it (`send_file`, design 2026-12-10; `replyFilesOf`), in
   * the order it wrote them — each a download, fetched as any attachment (`GET /api/attachments/:id`), never inline. Beside `attachment`
   * (its picture, when it drew one), never in it; absent when it wrote none. A reader from before it shows such a reply's words only.
   */
  files: z.array(wireAttachmentSchema).min(1).max(ATTACHMENTS_MAX).optional(),
  /** An Agent's reply that proposed a persona (agents/persona.ts): shown to the Agent's owner only. */
  proposal: z
    .object({
      id: z.string(),
      status: z.enum(PROPOSAL_STATUSES),
      persona: z.string(),
      intro: z.string().optional(),
      field: z.string().optional(),
      /** How the Agent is to call its owner (the 怎么称呼你 field), when the proposal names it. */
      appellation: z.string().optional(),
      /** Its 关于你 (1–5 items written to the owner's notes on 确认), while the Agent's memory is on. */
      about: z.array(z.string()).optional(),
      /** Confirmed (fix round, review #7): the 称呼 set in the profile after the card was made, kept in place of `appellation`. */
      keptAppellation: z.string().optional(),
      /** Confirmed (fix round, review #8): the 关于你 items not written — `rule`, what the memory writer refuses; `full`, no room left. */
      notKept: z.array(z.object({ text: z.string(), why: z.enum(["rule", "full"]) })).optional(),
    })
    .optional(),
  /**
   * An Agent's reply, to the Agent's owner only (absent for everyone else): for an in-site reply, what the run that posted it used —
   * the model (a site model's id and its label now, the id when it is no longer configured; a provider model's name), the reasoning
   * level it was sent — and what the owner was charged for it (points: free allowance plus balance, `"0"` on a provider). For an
   * external Agent's reply (S8, switch on): `{source: "external", product, label, billing, processor}` — no site model or charge.
   * Absent when the reply has no run (the greeting) or the run's records are not all there.
   */
  via: z
    .union([
      z.object({
        model: z.union([
          z.object({ source: z.literal("site"), id: z.string(), label: z.string() }),
          z.object({ source: z.literal("provider"), model: z.string() }),
        ]),
        reasoning: z.enum(REASONING_LEVELS),
        /** Present (true) only when the upstream refused that level and the reply was made without it, at the model's own default. */
        levelLeftOut: z.literal(true).optional(),
        points: z.string(),
        /** Present (true) only when the Agent spoke unasked (agents/origin.ts `unaskedSql`, the reading 最近做了什么 counts by). Never false. */
        proactive: z.literal(true).optional(),
        /** Present only when its run searched the web (agents/tools/web): how many searches its `points` include. */
        webSearches: z.number().optional(),
        /**
         * Present only on a reply that carries a picture the owner was charged for (pictures in chat): what the picture cost, in points —
         * its own amount, NOT in `points` (which is the reply's model and searches).
         */
        picture: z.object({ points: z.string() }).optional(),
      }),
      z.object({
        source: z.literal("external"),
        product: z.enum(PRODUCTS),
        label: z.string(),
        billing: z.enum(["subscription", "key", "vendor"]),
        processor: z.string(),
      }),
    ])
    .optional(),
  /**
   * An Agent's reply whose tools ran: how many calls of each kind (only kinds above 0), to whoever reads the reply. A
   * count of lookups, not of what they found. `web`: web searches that brought results back (a run offered the web tool).
   */
  lookups: z.object({ search: z.number().optional(), file: z.number().optional(), time: z.number().optional(), web: z.number().optional() }).optional(),
  /**
   * An Agent's reply whose run searched the web (agents/tools/web; lane websearch): every page its run was handed, cited
   * or not — its number, address (https) and title — to every reader of the reply alike (public pages). Absent otherwise.
   */
  webSources: z.array(z.object({ n: z.number(), url: z.string(), title: z.string() })).optional(),
  /**
   * Present (true) whenever its run had read something its owner did not write — web pages, a file, another member's lines
   * (agents/given.ts) —, decided from what is stored: a client shows its links and bare addresses as plain text, each with its whole
   * address, so that only its sources and `givenLinks` open anything.
   */
  plainLinks: z.literal(true).optional(),
  /** With `plainLinks`: the addresses of its text that its run was given word for word, as a link opens them. Those stay links. Absent when none. */
  givenLinks: z.array(z.string()).optional(),
  /** Where its text cites one of `webSources` (`at` as a cite's, ascending; `n` its number). Absent when none. */
  webCites: z.array(z.object({ at: z.number(), n: z.number() })).optional(),
  /** Of the messages its tools found, those this reader can see now (VISIBLE_JOIN), in order; absent when none is. */
  found: z.array(z.object({ conversationId: z.string(), seq: z.number() })).optional(),
  /** The words its searches were for: to the Agent's owner, in the Agent's own conversation only. */
  queries: z.array(z.string()).optional(),
  /** Errands (托办): an Agent's report of an errand, in its owner's own conversation, to that owner only. Never false. */
  report: z.literal(true).optional(),
  /**
   * Errands: of a report, the errand it is of and that errand's thread S (the 转述 link), to the report's owner only. Of an errand to a
   * person (P3): X's opening in S, `{ id }` alone — the card the web draws — to every reader of it (A and P).
   */
  errand: z.object({ id: z.string(), conversationId: z.string().optional() }).optional(),
  /**
   * An errand to a person (P3; `messages.errand_reply_of`): a message of a person errand's thread — X's opening and later posts, P's replies
   * sent with the card's chip, A's own messages while the card was open — and the errand's id, to every reader of it. Absent otherwise.
   */
  errandReplyOf: z.string().optional(),
  /**
   * An Agent's reply in a social conversation, to the Agent's owner only (absent for everyone else, and when it was shown no note): the
   * notes its run could refer to (`agent_runs.shown_notes`, ring 1b), in that order — each a note about the owner (`owner`) or one of the
   * Agent's own (`self`), its id, and its text as it is now when it is still exactly the version the run read (null when it was edited,
   * merged, vaulted or deleted since: an old message never shows a later text).
   */
  shownNotes: z.array(z.object({ kind: z.enum(["owner", "self"]), id: z.string(), text: z.string().nullable() })).optional(),
  /**
   * 用上了 (越用越懂你 T0.3): an Agent's reply in its OWN conversation with its owner, to that owner only, and only with
   * `MEMORY.learn.used` "on" — the newly learned notes this reply was the first to use (`note_uses`: a review said so and the program
   * proved the reply's run carried the note), each in the words the reply was given: a note changed since, or of an Agent whose memory
   * is off now, is left out. `updatedAt`: that version, which a change or a deletion from there carries (memory/routes.ts `note_changed`).
   * Absent for everyone else, everywhere else, and when there is none. The mark appears after a review, some minutes after the reply.
   */
  usedNotes: z.array(z.object({ kind: z.enum(["owner", "self"]), id: z.string(), text: z.string(), updatedAt: z.string() })).optional(),
  /**
   * An Agent's reply: its citations, kept beside its text (messages/lookups.ts `Cite`; the text holds none) — where each
   * stands in `text` (UTF-16 code units, ascending), whether it cites a message or a file, and the message it points to
   * (for a file, the message it was sent in, and the file's `attachmentId` when the citation stored it): of those, the ones whose
   * message this reader can see now (VISIBLE_JOIN); absent when none is.
   */
  cites: z
    .array(z.object({ at: z.number(), kind: z.enum(["m", "f"]), ref: z.object({ conversationId: z.string(), seq: z.number(), attachmentId: z.string().optional() }) }))
    .optional(),
  createdAt: z.string(),
};

/** A text, a notice or a one-file message. No `attachments`, no `caption`. */
const wireOneSchema = z.object(wireShape);
// Keep a tap out of the text channel on the wire as well as in storage.
const wireTapSchema = z.object({
  ...wireShape,
  kind: z.literal("tap"),
  text: z.never().optional(),
  tap: z.object({ card: z.number(), option: z.number(), label: z.string(), preview: z.string() }).optional(),
});

/**
 * An album as one reader receives it (design 2026-12-01 §4.4): a file message whose `attachments` (2 to `ATTACHMENTS_MAX`, the
 * sender's order), `caption` (alone, maybe empty) and compatibility `attachment` (the first file) are all REQUIRED, and whose
 * `text` is `albumText(caption, n)`.
 */
export const wireAlbumSchema = z
  .object({
    ...wireShape,
    kind: z.literal("file"),
    /**
     * The album's first file, for readers from before albums: its single-file meaning unchanged. DEPRECATED (marked in the
     * schema): sent until retired by a recorded decision (design §3), never read by a reader that knows `attachments`.
     */
    attachment: wireAttachmentSchema.meta({
      deprecated: true,
      description: "An album's first file, for readers from before albums. Deprecated: read `attachments`.",
    }),
    /** An album's files (2 to `ATTACHMENTS_MAX`), in the sender's order. */
    attachments: z.array(wireAttachmentSchema).min(ALBUM_MIN).max(ATTACHMENTS_MAX),
    /** An album's caption alone (maybe empty): what `text` says before the hint. A reader that knows albums shows this. */
    caption: z.string(),
  })
  .superRefine((m, ctx) => {
    const first = m.attachments[0];
    if (!first || !sameFile(m.attachment, first)) ctx.addIssue({ code: "custom", path: ["attachment"], message: "must be the album's first file" });
    if (m.text !== albumText(m.caption, m.attachments.length)) ctx.addIssue({ code: "custom", path: ["text"], message: "must be albumText(caption, n)" });
  });

/**
 * A message as one reader receives it: an album (`wireAlbumSchema`) or anything else (`attachments` and `caption` absent). Build
 * it with `toWireFor` (src/messages/read.ts).
 */
export const wireMessageSchema = z.union([wireOneSchema, wireAlbumSchema, wireTapSchema]);

/**
 * An album as built for one reader: `wireAlbumSchema`'s fields, `attachments` 2 to 10 BY TYPE (`AlbumFiles`; the schema's
 * `z.array().min().max()` alone would type it as any length). That the compatibility `attachment` is the first file and `text` is
 * `albumText(caption, n)` is checked at run time only, by the schema when the response is serialised.
 */
export type WireAlbum = Omit<z.infer<typeof wireAlbumSchema>, "attachments"> & { attachments: AlbumFiles };
/** A message as one reader receives it: one of `wireMessageSchema`'s three variants, an album typed as `WireAlbum`. */
export type WireMessage = z.infer<typeof wireOneSchema> | WireAlbum | z.infer<typeof wireTapSchema>;

/** One line of a forwarded record as it is opened: whose, by the public name they have now, and what they said. Nobody's id. */
export const recordLineSchema = z.object({
  name: z.string(),
  at: z.string(),
  text: z.string().optional(),
  files: z.array(wireAttachmentSchema).optional(),
  removedFiles: z.array(z.object({ id: z.string(), index: z.number().int().positive(), inline: z.boolean() })).optional(),
  agent: z.literal(true).optional(),
  plainLinks: z.literal(true).optional(),
  forwarded: z.literal(true).optional(),
});
export type RecordLine = z.infer<typeof recordLineSchema>;
