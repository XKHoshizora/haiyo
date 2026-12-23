import type { Queryable } from "../db.ts";
import type { Mention } from "../messages/model.ts";
import { handleOf } from "../principals/store.ts";
import { sameNamed, withHandle, type Namesakes } from "./runtime/prompt.ts";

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

/**
 * A line's text as a model is shown it: after each mention of one of `shared` (`namesakesHere`), its handle. 「@小明」 says to a reader of the
 * words alone that either 小明 was meant, and the other one answered beside the one picked (0.95 to 0.97, 2026-12-23): who was meant is
 * stored with the message, so the words say it. `mentions`: the stored ones, in the order of the text; never read from the words, where a
 * name may be the beginning of another or stand in a quote.
 */
export function sayWhich(text: string, mentions: readonly Mention[] | null, shared: Namesakes): string {
  let said = "", at = 0;
  for (const { id, start, length } of mentions ?? []) {
    const handle = shared.get(id)?.handle;
    if (handle === undefined || text.slice(start + 1, start + length).toLowerCase() === handle.toLowerCase()) continue; // (typed as its handle: said already)
    said += withHandle(text.slice(at, start + length), handle);
    at = start + length;
  }
  return said + text.slice(at);
}
