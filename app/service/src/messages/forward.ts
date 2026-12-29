import { createHash } from "node:crypto";
import { oneLine } from "../agents/runtime/prompt.ts";
import { linkAttachments, shareAttachments, type AttachmentQuotas } from "../attachments/store.ts";
import type { Config } from "../config.ts";
import { assertCanSend, lockForWrite, VISIBLE_JOIN, type WriteLock } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { AppError, clientTxnReused, notFound } from "../errors.ts";
import { characters } from "../schemas.ts";
import { isKeyed, keyed } from "../words/lock.ts";
import { forwardedLines, forwardedOf, type Forwarded, type ForwardedLine } from "./forwarded.ts";
import { FORWARD_FILES_MAX, insertMessage, MESSAGE_COLUMNS, toStored, type MessageBody, type MessageRow, type StoredMessage, type WireMessage } from "./model.ts";
import { toWireFor, type ReadConfig } from "./read.ts";
import { sendMessage, type SendGate } from "./send.ts";

/**
 * Forwarding (转发, docs/design/2026-12-29-forwarding.md): messages one sees in one chat, said again in another as messages of one's own.
 * What is copied is what the forwarder is SHOWN, built from the message as it is rendered for them; nothing else of it is read, so nothing
 * else of it can come along.
 */

/** The most messages one request forwards, and the most of them one by one. */
export const FORWARD_MAX = 100;
export const FORWARD_SINGLY_MAX = 20;
/** The most words one record holds, in characters; its files: `FORWARD_FILES_MAX`. */
export const RECORD_TEXT_MAX = 50_000;
/** Of lines: records taken into records would otherwise grow without an end where the lines are short. */
const RECORD_LINES_MAX = 1000;

export interface ForwardInput {
  /** The chat they are in, and their places in it. */
  from: string;
  seqs: readonly number[];
  /** 合并转发: one record of them all. */
  merged: boolean;
  /** 留句话: an ordinary message of the forwarder's, right after. */
  note?: string;
  clientTxn: string;
}

const notForwardable = (): AppError => new AppError(400, "not_forwardable");
const tooMuch = (): AppError => new AppError(413, "too_much_to_forward");

/** A line to be, with the ids of its files where they are now. */
interface Copied {
  line: ForwardedLine;
  files: string[];
}
const copied = (line: Omit<ForwardedLine, "files" | "text">, text: string, files: string[]): Copied[] =>
  text.trim() === "" && files.length === 0 ? [] : [{ line: { ...line, ...(text === "" ? {} : { text }), ...(files.length === 0 ? {} : { files: files.length }) }, files }];

/** What of a message goes along, or null where it cannot be forwarded: `wire` is the message as the forwarder is shown it. */
function linesFrom(m: StoredMessage, wire: WireMessage, byAgent: boolean): Copied[] | null {
  if (wire.removed || m.senderId === null || wire.kind === "system" || wire.kind === "tap") return null;
  if (wire.errand || wire.report || wire.proposal || wire.desk) return null;
  // A record: its lines, as they are.
  if (forwardedOf(m.body)?.record) {
    return forwardedLines(m.body).flatMap(({ attachments, removed: _removed, text = "", files: _files, ...line }) => copied(line, text, attachments.map((f) => f.id)));
  }
  // What is on it and is no part of its words: the question over its buttons, where the words do not say it themselves.
  const words = (wire.attachments ? wire.caption : wire.text) ?? "";
  const asked = wire.card?.question;
  const text = asked === undefined || oneLine(words).includes(oneLine(asked)) ? words : [words, asked].filter((s) => s !== "").join("\n");
  const files = wire.attachments ?? [...(wire.attachment ? [wire.attachment] : []), ...(wire.files ?? [])];
  // Of one that was forwarded itself nobody is told whose words they were: they go on as passed on by its sender.
  const mark = forwardedOf(m.body) ? (wire.forwarded as { agent?: true; plainLinks?: true }) : null;
  const plain = mark ? mark.plainLinks : wire.plainLinks;
  return copied({
    senderId: m.senderId, at: m.createdAt.toISOString(),
    ...((mark ? mark.agent : byAgent) ? { agent: true as const } : {}), ...(plain ? { plainLinks: true as const } : {}), ...(mark ? { forwarded: true as const } : {}),
  }, text, files.map((f) => f.id));
}

/** The messages to be, in order: what each forwards and the ids of the files it takes along. */
async function toForward(t: Tx, readerId: string, input: ForwardInput, config: ReadConfig): Promise<Array<{ forwarded: Forwarded; files: string[] }>> {
  const { rows } = await t.query<MessageRow & { by_agent: boolean }>(
    `select ${MESSAGE_COLUMNS}, coalesce(sp.kind = 'agent', false) as by_agent from messages m ${VISIBLE_JOIN} left join principals sp on sp.id = m.sender_id
      where m.conversation_id = $2 and m.seq = any($3::bigint[]) order by m.seq`,
    [readerId, input.from, input.seqs],
  );
  const wires = new Map((await toWireFor(t, readerId, rows.map(toStored), config)).map((w) => [w.seq, w]));
  if (wires.size !== input.seqs.length) throw notFound();
  const each = rows.map((r) => {
    const m = toStored(r);
    const lines = linesFrom(m, wires.get(m.seq)!, r.by_agent);
    if (lines === null || lines.length === 0) throw notForwardable();
    return { record: forwardedOf(m.body)?.record === true, lines };
  });
  const made = input.merged ? [{ record: true, lines: each.flatMap((e) => e.lines) }] : each;
  return made.map(({ record, lines }) => {
    const files = lines.flatMap((l) => l.files);
    if (record && (lines.length > RECORD_LINES_MAX || files.length > FORWARD_FILES_MAX || lines.reduce((n, l) => n + characters(l.line.text ?? ""), 0) > RECORD_TEXT_MAX)) throw tooMuch();
    return { forwarded: { ...(record ? { record: true as const } : {}), lines: lines.map((l) => l.line) }, files };
  });
}

/**
 * Forwards as `senderId`, inside the send's transaction (messages/routes.ts `deliver`), all of it or nothing: the messages stored, in order,
 * the note last. Into the target it writes by the send's own rule (`sendMessage`: its locks, its permission, a person errand's `gate`).
 * A repeat of `clientTxn` is looked for before the source is read, so one whose answer was lost finds what it stored though the source was
 * taken back since.
 */
export async function storeForwards(
  t: Tx,
  conversationId: string,
  senderId: string,
  given: ForwardInput,
  config: ReadConfig & Pick<Config, "social"> & AttachmentQuotas,
  gate?: SendGate,
): Promise<{ messages: StoredMessage[]; duplicate: boolean; lock: WriteLock }> {
  const input = { ...given, seqs: [...new Set(given.seqs)].sort((a, b) => a - b) };
  const lock = await lockForWrite(t, conversationId, senderId);
  const request = createHash("sha256").update(JSON.stringify(["forward", input.from, input.seqs, input.merged, input.note ?? null])).digest("hex");
  // (A client's own key holds no colon: none of these can meet a message it sent itself.)
  const txn = (n: number | "note"): string => `${input.clientTxn}:${n}`;
  const keys = [senderId, conversationId, [...input.seqs.map((_, i) => txn(i + 1)), txn("note")]];
  const prior = await t.query<MessageRow & { client_fingerprint: string | null }>(
    `select ${MESSAGE_COLUMNS}, m.client_fingerprint from messages m ${VISIBLE_JOIN}
      where m.conversation_id = $2 and m.sender_id = $1 and m.client_txn = any($3::text[]) order by m.seq`,
    keys,
  );
  const first = prior.rows.find((r) => r.client_txn === txn(1));
  // (Stored, and no longer theirs to read: they left and came back.)
  if (!first && (await t.query("select 1 from messages where sender_id = $1 and conversation_id = $2 and client_txn = any($3::text[]) limit 1", keys)).rowCount) throw clientTxnReused();
  if (first) {
    if (first.client_fingerprint === null || !isKeyed(first.client_fingerprint, senderId, request)) throw clientTxnReused();
    return { messages: prior.rows.map(toStored), duplicate: true, lock };
  }

  if (!gate || (await gate.admit(t, lock)) === null) await assertCanSend(t, lock, config);
  if (!input.merged && input.seqs.length > FORWARD_SINGLY_MAX) throw tooMuch();
  const made = await toForward(t, senderId, input, config);
  // Every file at once, so that their rows are taken in one order. One that is gone by now (the source taken back this moment): all of it is.
  const wanted = made.flatMap((m) => m.files);
  const shared = wanted.length === 0 ? [] : await shareAttachments(t, senderId, wanted, conversationId, config);
  if (shared === null) throw notFound();
  const messages: StoredMessage[] = [];
  let at = 0;
  for (const { forwarded, files } of made) {
    const own = shared.slice(at, (at += files.length));
    const body: MessageBody = own.length > 1 ? { forwarded, attachments: own } : own.length === 1 ? { forwarded, attachment: own[0]! } : { forwarded };
    const message = await insertMessage(t, conversationId, senderId, "forward", body, txn(messages.length + 1), null, keyed(senderId, request));
    if (own.length > 0 && (await linkAttachments(t, own.map((f) => f.id), message.id)) !== own.length) throw new Error("a shared file was linked already");
    messages.push(message);
  }
  if (input.note !== undefined) messages.push((await sendMessage(t, conversationId, senderId, { text: input.note, clientTxn: txn("note") }, config, gate)).message);
  return { messages, duplicate: false, lock };
}
