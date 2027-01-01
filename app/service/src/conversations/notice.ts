import { EVERYBODY } from "../../../shared/everybody.mjs";
import type { Tx } from "../db.ts";
import type { Change } from "./events.ts";
import { lockAsCreator } from "./groups.ts";
import { currentMemberIds } from "./store.ts";

/** A group's notice (群公告) as the service reads it: the message it was published in. */
export interface NoticeRow {
  seq: number;
  at: string;
  text: string | null;
}

/**
 * The notice of the conversation at hand, as one JSON value (`NoticeRow`); null when it has none. Recalled or removed since, its message has no
 * text any more, and there is no notice (`noticeWords`). Read by key, and only from columns messages always had, so that a sync survives 193
 * and older migrations taken back.
 */
export const noticeSql = (c: string): string =>
  `(select jsonb_build_object('seq', said.seq, 'at', said.created_at, 'text', said.body ->> 'text') from messages said
     where said.conversation_id = ${c}.id and said.seq = (to_jsonb(${c}) ->> 'notice_seq')::bigint)`;

export const noticeSeenSql = (seat: "me"): string => `coalesce((to_jsonb(${seat}) ->> 'notice_seen_seq')::bigint, 0)`;

/** What a notice's message says, and the notice in it. */
export const asMessage = (notice: string): string => `${EVERYBODY} ${notice}`;
export const noticeWords = (row: Pick<NoticeRow, "text"> | null | undefined): string | null =>
  row?.text?.startsWith(EVERYBODY) ? row.text.slice(EVERYBODY.length).trim() || null : null;

/** A notice as an Agent is told it: 「周五」 in it is the Friday after the day it was published. */
export interface ToldNotice { text: string; at: Date }
export const toldNotice = (row: NoticeRow | null | undefined): ToldNotice | null => {
  const text = noticeWords(row);
  return row && text !== null ? { text, at: new Date(row.at) } : null;
};

/** 撤下群公告: the group has no notice any more. The message it was published in stays, and nothing is said in the group. */
export async function clearNotice(t: Tx, conversationId: string, actorId: string, agentGroups: boolean): Promise<Change> {
  await lockAsCreator(t, conversationId, actorId, agentGroups);
  await t.query("update conversations set notice_seq = null where id = $1", [conversationId]);
  return { messages: [], conversations: [{ conversationId, principalIds: await currentMemberIds(t, conversationId) }] };
}
