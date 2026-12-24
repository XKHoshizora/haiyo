import type { FastifyBaseLogger } from "fastify";
import type { ConversationEvents } from "../conversations/events.ts";
import type { Db } from "../db.ts";

/**
 * A person is gone, or there again: they asked to delete their account (deletion.ts), a sign-in took that back (withdraw.ts), an operator
 * disabled or restored them (admin/commands/people.ts). Whoever has a chat with them or with one of their Agents is told that chat changed
 * (`{type: "conversation", id}`), as an unfriend or a block tells them, so an open page asks again whether it can write there: the line that
 * they are gone comes, and goes, without a reload. Only which chat changed; what it says is what any read of it says. Groups are left out:
 * nobody's writing there depends on another member. Call after the commit. Never throws: the change itself is done.
 */
export async function announcePresence(
  deps: { db: Pick<Db, "query">; conversations: Pick<ConversationEvents, "publish"> },
  log: Pick<FastifyBaseLogger, "error">,
  personId: string,
): Promise<void> {
  try {
    const { rows } = await deps.db.query<{ id: string; people: string[] }>(
      `select m.conversation_id as id, array_agg(m.principal_id) as people
         from memberships m join principals p on p.id = m.principal_id and p.kind = 'human'
        where m.left_seq is null and m.principal_id <> $1
          and m.conversation_id in (
            select x.conversation_id from memberships x join principals xp on xp.id = x.principal_id
              join conversations c on c.id = x.conversation_id and c.type in ('direct', 'agent_social')
             where x.left_seq is null and (xp.id = $1 or xp.owner_id = $1)
               and not exists (select 1 from agent_groups g where g.conversation_id = c.id))
        group by m.conversation_id`,
      [personId],
    );
    deps.conversations.publish({ messages: [], conversations: rows.map((r) => ({ conversationId: r.id, principalIds: r.people })) }, log);
  } catch (err) {
    log.error({ err, code: "announce_presence" }, "a person's coming or going could not be told to those who have a chat with them");
  }
}
