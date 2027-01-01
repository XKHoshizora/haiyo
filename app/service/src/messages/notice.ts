import { EVERYBODY } from "../../../shared/everybody.mjs";
import type { Config } from "../config.ts";
import { lockAsCreator } from "../conversations/groups.ts";
import { asMessage } from "../conversations/notice.ts";
import { groupsOn } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { sendMessage } from "./send.ts";

/** The longest notice. It stands in the prompt of every reply an Agent writes in the group, so it is far shorter than a message may be. */
export const NOTICE_MAX = 500;

/**
 * 发布群公告: the creator says 「@所有人 」 and the notice in the group, a message like any other — it rings, is counted, quoted, forwarded and recalled
 * as one — and the group points at it. Another notice takes its place. The creator has seen their own. A repeat of the same send
 * (`clientTxn`) finds the message again and points at nothing: the notice may have been changed or taken down since.
 */
export async function publishNotice(
  t: Tx,
  conversationId: string,
  actorId: string,
  notice: { text: string; clientTxn: string },
  config: Pick<Config, "social" | "friends">,
): ReturnType<typeof sendMessage> {
  await lockAsCreator(t, conversationId, actorId, groupsOn(config));
  const mentions = [{ id: conversationId, start: 0, length: EVERYBODY.length }];
  const sent = await sendMessage(t, conversationId, actorId, { text: asMessage(notice.text), clientTxn: notice.clientTxn, mentions }, config);
  if (!sent.duplicate) {
    await t.query("update conversations set notice_seq = $2 where id = $1", [conversationId, sent.message.seq]);
    await t.query("update memberships set notice_seen_seq = $3 where conversation_id = $1 and principal_id = $2 and left_seq is null", [conversationId, actorId, sent.message.seq]);
  }
  return sent;
}
