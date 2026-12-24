import type { Queryable } from "../db.ts";
import type { Mention } from "../messages/model.ts";
import { handleOf } from "../principals/store.ts";
import { labelled } from "./mentions.ts";
import { NO_NAMESAKES, sameNamed, type Named, type Namesakes } from "./runtime/prompt.ts";

/** Everybody a text about a conversation may name, as `everybodyHereSql` gives them; null when there is nobody. */
export type Everybody = Array<Named & { deleted: boolean; left: boolean }> | null;

/**
 * SQL: everybody whose name a text about conversation `conversation` may hold (`Everybody`), as one value for a statement that is made
 * anyway (a reply's scene, context.ts): everybody in it now, taking part or watching, and everybody who has left but whose words are
 * still in it — one whose every message was recalled or removed has none there. An erased account is nobody to tell apart: its name says
 * only that it is gone (accounts/erase.ts).
 */
export const everybodyHereSql = (conversation: string): string =>
  `(select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name, 'handle', ${handleOf("p")},
             'deleted', exists (select 1 from agents a where a.principal_id = p.id and a.deleted_at is not null),
             'left', not exists (select 1 from memberships m where m.conversation_id = ${conversation} and m.principal_id = p.id and m.left_seq is null))) from principals p
     where p.erased_at is null and p.id in (select m.principal_id from memberships m
       where m.conversation_id = ${conversation} and (m.left_seq is null
         or exists (select 1 from messages s where s.conversation_id = m.conversation_id and s.sender_id = m.principal_id and s.removed_at is null))))`;

/**
 * Who in each of `conversationIds` shares a name with somebody else there (`callName`), in one query; none for no conversation. Of the whole
 * conversation, never only of the lines one text shows: the judgements about it, the replies in it and the turns they are made of all call
 * one Agent the same, and a name does not change its form as older lines fall out of the window.
 */
export async function namesakesIn(q: Queryable, conversationIds: readonly string[]): Promise<Map<string, Namesakes>> {
  if (conversationIds.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; here: Everybody }>(`select c.id, ${everybodyHereSql("c.id")} as here from unnest($1::uuid[]) as c(id)`, [conversationIds]);
  return new Map(rows.map((r) => [r.id, sameNamed(r.here ?? [])]));
}

/** `namesakesIn` one conversation. */
export async function namesakesHere(q: Queryable, conversationId: string): Promise<Namesakes> {
  return (await namesakesIn(q, [conversationId])).get(conversationId) ?? NO_NAMESAKES;
}

/**
 * A line's text as a model is shown it: after each mention of one of `shared` (`namesakesHere`), its handle. 「@小明」 says to a reader of the
 * words alone that either 小明 was meant, and the other one answered beside the one picked (0.95 to 0.97, 2026-12-23): who was meant is
 * stored with the message, so the words say it. `mentions`: the stored ones, in the order of the text; never read from the words, where a
 * name may be the beginning of another or stand in a quote. One whose words say it already stays as it is.
 */
export function sayWhich(text: string, mentions: readonly Mention[] | null, shared: Namesakes): string {
  let said = "", at = 0;
  for (const { id, start, length } of mentions ?? []) {
    const one = shared.get(id), end = start + length;
    if (one === undefined || text.slice(start + 1, end).toLowerCase() === one.handle.toLowerCase()) continue; // (typed as its handle)
    if (labelled(text.slice(start, end + one.handle.length + 4), [{ name: text.slice(start + 1, end), handle: one.handle }]).some((l) => l.start === 0)) continue; // (typed beside it)
    said += text.slice(at, end) + one.beside;
    at = end;
  }
  return said + text.slice(at);
}
