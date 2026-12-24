import { answerPoll } from "./polls.ts";
import { tapChoice, type TapInput } from "./choices.ts";
import { createHash } from "node:crypto";
import { addressRanges, checkPicked, mentionsAtSend } from "../agents/mentions.ts";
import { claimAttachment, claimAttachments, linkAttachment, linkAttachments, unclaimableStates } from "../attachments/store.ts";
import { groupsOn, isAgentGroup, assertCanSend, lockForWrite, VISIBLE_JOIN, type WriteLock } from "../conversations/store.ts";
import type { Config } from "../config.ts";
import type { Tx } from "../db.ts";
import { AppError, attachmentUnavailable, clientTxnReused } from "../errors.ts";
import { isKeyed, keyed } from "../words/lock.ts";
import { insertMessage, isAlbumFiles, MESSAGE_COLUMNS, toStored, type Mention, type MessageBody, type MessageRow, type StoredMessage } from "./model.ts";

/** The longest text a message holds, in characters: the send schema's limit (people's messages are refused above it; an
 * Agent's reply is cut there). */
export const MESSAGE_TEXT_MAX = 8000;

export interface SendInput {
  /** Set only by the card route after parsing an authenticated session request. */
  tap?: TapInput;
  /** Already trimmed and validated: 0–`MESSAGE_TEXT_MAX` characters, and not empty unless a file is given. */
  text?: string;
  /** The sender's own unsent upload in this conversation; makes a `file` message with `text` as caption (today's route, §4.1). */
  attachmentId?: string;
  /**
   * An album (design 2026-12-01 §4.2; the album route only, never beside `attachmentId`): 2–10 of the sender's own unsent uploads
   * here, lower-cased and without repeats (the route's schema), in the picker's order — the order of the stored body.
   */
  attachmentIds?: readonly string[];
  replyToSeq?: number;
  /** The client's retry key: one message per (conversation, sender, clientTxn). */
  clientTxn: string;
  /**
   * The mentions picked from the @ list (Task M): who each means and the range of `text` (as stored) that names them;
   * checked here (agents/mentions.ts `checkPicked`: 400 `bad_mentions`).
   */
  mentions?: readonly Mention[];
  /**
   * An errand to a person (P3; errands/person-thread.ts): the card this message answers — P's chip 「回复 {A} 的问题」. Decided by the send's
   * `SendGate`; part of the request's fingerprint when given.
   */
  errandReplyOf?: string;
}

/**
 * What decides, under the send's locks, whether a message is a person errand's tagged message (errands/person-thread.ts `personSend`):
 * after the duplicate check, in place of the write rule — the errand's id (stored with no write rule asked; the caller tags it), null for
 * today's rule, or a throw (`errand_closed`), nothing stored.
 */
export interface SendGate {
  admit(t: Tx, lock: WriteLock): Promise<string | null>;
}

const invalid = () => new AppError(400, "invalid_request");

/**
 * The request a `clientTxn` was first used for (design 2026-12-01 §4.3), stored with its message (`messages.client_fingerprint`):
 * sha-256 (hex) of the canonical JSON `[text ?? "", ids, replyToSeq ?? null, [[id, start, length]…]]` — the text as parsed, the
 * ordered ids (none, `[attachmentId]` or `attachmentIds`), the quote, and the PICKED mentions as the request gave them (not the
 * stored list, which adds what was read as typed). Stored with the service's key (words/lock.ts `keyed`): plain, the text could be guessed
 * from it. The same on both send routes. A reply to a person errand's card (`errandReplyOf`, P3)
 * appends the card's id as a fifth element; every other request's fingerprint is what it was.
 */
export function sendFingerprint(input: Pick<SendInput, "text" | "attachmentId" | "attachmentIds" | "replyToSeq" | "mentions" | "errandReplyOf">): string {
  const ids = input.attachmentIds ?? (input.attachmentId === undefined ? [] : [input.attachmentId]);
  const mentions = (input.mentions ?? []).map((m) => [m.id, m.start, m.length]);
  const fields: unknown[] = [input.text ?? "", ids, input.replyToSeq ?? null, mentions];
  if (input.errandReplyOf !== undefined) fields.push(input.errandReplyOf);
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/**
 * Sends as `senderId` (always the session principal). Lock order: pair lock (direct), conversation row;
 * then, all in this transaction: membership, idempotency, permission, quote visibility, the attachment(s)
 * (claimed with their row locks, an album's in id order), seq assignment, and linking them to the new message.
 *
 * A repeated `clientTxn` returns the stored message with `duplicate: true` and writes nothing — even if
 * sending is no longer allowed or its attachment is linked by now — provided the sender can still read
 * it and the request is the one it was stored for (`sendFingerprint`, stored with every message, held to at any switch;
 * a message stored without one, by older code, is returned whatever the repeat carries); otherwise 409
 * `client_txn_reused`. `lock` is what the transaction holds (for the reply trigger).
 *
 * An album (`attachmentIds`): every file is claimed or the send fails with nothing stored — 400 `attachment_unavailable`
 * `{ids:[{id, state}]}` for the ids that could not be (`unclaimableStates`), and 400 if any link fails.
 *
 * Who its mentions mean is decided here, once, under the conversation's lock (Task M): the picked ones are checked
 * against the text and the current members (`checkPicked`, 400 `bad_mentions`, nothing stored), and what is typed and
 * not picked is read (`mentionsAtSend`); both are stored with the message (`messages.mentions`), with whether it asked
 * an Agent it could not name (`messages.asks_agent`). Nothing reads its text again to decide who was meant.
 */
export async function sendMessage(
  t: Tx,
  conversationId: string,
  senderId: string,
  input: SendInput,
  config: Pick<Config, "social">,
  gate?: SendGate,
): Promise<{ message: StoredMessage; duplicate: boolean; lock: WriteLock; poll?: true }> {
  const lock = await lockForWrite(t, conversationId, senderId);
  const request = input.tap
    ? createHash("sha256").update(JSON.stringify(input.tap.chosen === undefined
        ? ["tap", input.tap.card, input.tap.option]
        : ["poll", input.tap.card, input.tap.option, input.tap.chosen])).digest("hex")
    : sendFingerprint(input);
  const fingerprint = keyed(senderId, request);

  const prior = await t.query<MessageRow & { client_fingerprint: string | null }>(
    `select ${MESSAGE_COLUMNS}, m.client_fingerprint from messages m where m.conversation_id = $1 and m.sender_id = $2 and m.client_txn = $3`,
    [conversationId, senderId, input.clientTxn],
  );
  if (prior.rows[0]) {
    const readable = await t.query(`select 1 from messages m ${VISIBLE_JOIN} where m.id = $2`, [senderId, prior.rows[0].id]);
    if (readable.rowCount === 0) throw clientTxnReused();
    // §4.3: a repeat is held to its request at any switch; a row without a fingerprint (older code) keeps today's answer.
    const stored = prior.rows[0].client_fingerprint;
    if (stored === null ? input.tap !== undefined : !isKeyed(stored, senderId, request)) throw clientTxnReused();
    return { message: toStored(prior.rows[0]), duplicate: true, lock };
  }

  if (input.tap) {
    await assertCanSend(t, lock, config);
    // Only polls take a desired state. A tap from an older tab cannot cast a vote.
    if (input.tap.chosen !== undefined) {
      if (lock.conversation.type !== "group") throw new AppError(409, "closed");
      const answer = await answerPoll(t, conversationId, senderId, input.tap, input.clientTxn);
      if (!answer) throw new AppError(409, "closed");
      return { ...answer, lock, poll: true };
    }
    return { message: await tapChoice(t, conversationId, senderId, input.tap, input.clientTxn, fingerprint), duplicate: false, lock };
  }
  const album = input.attachmentIds;
  if ((album || input.attachmentId) && lock.conversation.type === "agent_social" && groupsOn(config) && await isAgentGroup(t, conversationId)) throw invalid();
  if (input.attachmentId === undefined && album === undefined && !input.text) throw invalid();
  if (album !== undefined && input.attachmentId !== undefined) throw invalid();
  // A person errand's tagged message (P3): admitted by its gate in place of the write rule; otherwise (no gate, or null) today's rule.
  const tagged = gate === undefined ? null : await gate.admit(t, lock);
  if (tagged === null) await assertCanSend(t, lock, config);

  if (input.replyToSeq !== undefined) {
    const quoted = await t.query(`select 1 from messages m ${VISIBLE_JOIN} where m.conversation_id = $2 and m.seq = $3`, [
      senderId,
      conversationId,
      input.replyToSeq,
    ]);
    if (quoted.rowCount === 0) throw invalid();
  }

  const fields: { text?: string; replyToSeq?: number } = {};
  if (input.text) fields.text = input.text;
  if (input.replyToSeq !== undefined) fields.replyToSeq = input.replyToSeq;
  let body: MessageBody = fields;
  if (input.attachmentId !== undefined) {
    // Unknown, someone else's, another conversation's and already sent all look the same.
    const attachment = await claimAttachment(t, input.attachmentId, conversationId, senderId);
    if (!attachment) throw invalid();
    body = { ...fields, attachment };
  }
  if (album !== undefined) {
    const claimed = await claimAttachments(t, album, conversationId, senderId);
    if (claimed.length !== album.length) {
      const got = new Set(claimed.map((a) => a.id));
      throw attachmentUnavailable(await unclaimableStates(t, album.filter((id) => !got.has(id)), conversationId, senderId));
    }
    if (!isAlbumFiles(claimed)) throw invalid(); // 2–10 files, by the route's schema
    body = { ...fields, attachments: claimed };
  }

  const text = input.text ?? "";
  const picked = input.mentions ?? [];
  // The text's addresses, found once for both (fix round 2) — the picked tags' own text never one (tidy round, m-6);
  // none to find in a text without an `@`, where nothing is picked or read (m-8).
  const addresses = text.includes("@") ? addressRanges(text, picked.map((m) => [m.start, m.start + m.length] as const)) : [];
  await checkPicked(t, conversationId, text, picked, addresses);
  const read = await mentionsAtSend(t, { id: conversationId, type: lock.conversation.type }, text, picked, addresses);
  const isFile = body.attachment !== undefined || album !== undefined;
  const message = await insertMessage(t, conversationId, senderId, isFile ? "file" : "text", body, input.clientTxn, read, fingerprint);
  if (body.attachment && !(await linkAttachment(t, body.attachment.id, message.id))) throw invalid();
  if (album !== undefined && (await linkAttachments(t, album, message.id)) !== album.length) throw invalid();
  return { message, duplicate: false, lock };
}
