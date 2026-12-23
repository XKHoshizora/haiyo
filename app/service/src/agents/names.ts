import type { Queryable } from "../db.ts";
import { handleOf } from "../principals/store.ts";
import { sameNamed, type Namesakes } from "./runtime/prompt.ts";

/** Everybody a text about a conversation may name, as `everybodyHereSql` gives them; null when there is nobody. */
export type Everybody = Array<{ id: string; name: string; handle: string }> | null;

/**
 * SQL: everybody whose name a text about conversation `conversation` may hold (`Everybody`), as one value for a statement that is made
 * anyway (a reply's scene, context.ts): everybody in it now, taking part or watching, and everybody who has left but whose words are
 * still in it. An erased account is nobody to tell apart: its name says only that it is gone (accounts/erase.ts).
 */
export const everybodyHereSql = (conversation: string): string =>
  `(select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name, 'handle', ${handleOf("p")})) from principals p
     where p.erased_at is null and p.id in (select m.principal_id from memberships m
       where m.conversation_id = ${conversation} and (m.left_seq is null
         or exists (select 1 from messages s where s.conversation_id = m.conversation_id and s.sender_id = m.principal_id))))`;

/**
 * Who in conversation `conversationId` shares a name with somebody else there (`callName`). Of the whole conversation, never only of the
 * lines one text shows: the judgements about it, the replies in it and the turns they are made of all call one Agent the same, and a
 * name does not change its form as older lines fall out of the window.
 */
export async function namesakesHere(q: Queryable, conversationId: string): Promise<Namesakes> {
  const { rows } = await q.query<{ here: Everybody }>(`select ${everybodyHereSql("$1")} as here`, [conversationId]);
  return sameNamed(rows[0]?.here ?? []);
}
