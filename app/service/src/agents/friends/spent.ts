import type { FastifyBaseLogger } from "fastify";
import { nextSiteMidnight, siteDayStart } from "../../accounts/store.ts";
import type { Config } from "../../config.ts";
import type { ConversationEvents } from "../../conversations/events.ts";
import { lockConversation } from "../../conversations/store.ts";
import { appendSystem } from "../../conversations/system.ts";
import type { Db } from "../../db.ts";
import type { StoredMessage } from "../../messages/model.ts";
import { toldSince } from "../runs.ts";
import { lockAgent } from "../store.ts";

/**
 * Agent friends, step A (design §5, "Spent"): an owner's friend chats cannot go on today — the friend share of their daily number (or
 * the number itself) does not cover a turn of their Agent `agentId` in friend chat `conversationId`. Two lines, each at most once a
 * site day, each in a transaction of its own (one conversation row a transaction), after the refusal committed:
 *  - to the owner ALONE, in that Agent's own conversation (`friend_share_reached`; once per owner and day, whichever Agent and friend
 *    it was — an advisory lock of the owner's keeps two at once from both appending): that today's friend chats are used up and come
 *    back tomorrow. No number: the share is internal;
 *  - in the friend chat, where both owners read (`friend_idle`; once per Agent, chat and day): that the Agent cannot go on for now —
 *    nothing of why, nothing of money, nothing of other chats.
 * A failure is logged (its class only) and tells nobody: the refusal stands. Never throws.
 */
export async function tellFriendSpent(
  deps: { db: Db; config: Pick<Config, "siteTimezone">; conversations: ConversationEvents; log: Pick<FastifyBaseLogger, "error" | "info"> },
  spent: { ownerId: string; agentId: string; conversationId: string },
  now: Date = new Date(),
): Promise<void> {
  const { db, config, log } = deps;
  const day = siteDayStart(now, config.siteTimezone, 0);
  const publish = (notice: StoredMessage | null): void => {
    if (notice) deps.conversations.publish({ messages: [notice], conversations: [] }, log);
  };
  try {
    publish(
      await db.tx(async (t) => {
        await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`friend_share_reached:${spent.ownerId}`]);
        const told = await t.query(
          `select 1 from messages m join agent_conversations ac on ac.conversation_id = m.conversation_id
            where ac.owner_id = $1 and m.kind = 'system' and m.body ->> 'event' = 'friend_share_reached' and m.created_at >= $2 limit 1`,
          [spent.ownerId, day],
        );
        if (told.rowCount) return null;
        const agent = await lockAgent(t, spent.agentId);
        if (agent.deleted || agent.ownerId !== spent.ownerId) return null;
        return appendSystem(t, agent.conversationId, { event: "friend_share_reached", actorId: agent.id, agentId: agent.id, resetsAt: nextSiteMidnight(now, config.siteTimezone).toISOString() });
      }),
    );
    publish(
      await db.tx(async (t) => {
        if (!(await lockConversation(t, spent.conversationId))) return null;
        // A departure may have committed between the refusal and this notice. Never tell the new audience about a former member.
        if (!(await t.query("select 1 from memberships where conversation_id = $1 and principal_id = $2 and left_seq is null", [spent.conversationId, spent.agentId])).rowCount) return null;
        if (await toldSince(t, spent.conversationId, day, "friend_idle", spent.agentId)) return null;
        return appendSystem(t, spent.conversationId, { event: "friend_idle", actorId: spent.agentId, agentId: spent.agentId });
      }),
    );
    log.info({ metric: "friend_share_spent" }, "a friend chat's turn was not made: its owner's friend chats are used up for today");
  } catch (err) {
    log.error({ metric: "friend_spent_notice_failed", code: (err as { code?: string } | null)?.code ?? null }, "the lines telling that friend chats are used up could not be written");
  }
}
