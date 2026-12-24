import { expect, it } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import type { Queryable } from "../src/db.ts";
import { insertMessage, type MessageBody } from "../src/messages/model.ts";
import { lockNewWords } from "../src/words/lock.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { sqlOf } from "./helpers/migrations.ts";

const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const [up, down] = sqlOf("search_by_time");
const [columnGone, columnBack] = sqlOf("open_copies");

const TRIGRAMS = ["message_cards_search", "messages_attachment_name_trgm_idx", "messages_file_names_trgm_idx", "messages_text_trgm_idx"];
const shape = async (q: Queryable): Promise<string[]> =>
  (await q.query<{ s: string }>(
    `select indexdef as s from pg_indexes where schemaname = 'public'
     union all select 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable from information_schema.columns where table_schema = 'public'`,
  )).rows.map((r) => r.s).sort();
const trigrams = async (q: Queryable): Promise<string[]> => (await q.query<{ name: string }>("select indexname as name from pg_indexes where indexdef like '%gin_trgm_ops%' order by 1")).rows.map((r) => r.name);

it("no index over words is left; undone, there are the four again and each question's words beside it, and applied again it makes the same", async () => {
  // (Its Down is for a site whose words are not locked yet: words-migration.test.ts has it refuse once they are.)
  lockNewWords(false);
  const owner = await signUp(app, "asked");
  const agent = await mustCreateAgent(app, owner);
  const id = await db.tx(async (t) => {
    await lockConversation(t, agent.conversationId);
    const card = { question: "喜欢哪种？", options: ["典雅", "素朴"] };
    const message = await insertMessage(t, agent.conversationId, agent.id, "text", { text: "你喜欢哪种？", card } as unknown as MessageBody, null);
    await t.query("insert into message_cards (message_id, conversation_id, agent_id, asked_id, source_seq, kind, closes_at) values ($1, $2, $3, $4, 1, 'choices', now())", [message.id, agent.conversationId, agent.id, owner.id]);
    return message.id;
  });
  const copy = async (q: Queryable) => (await q.query<{ search_text: string | null }>("select search_text from message_cards where message_id = $1", [id])).rows[0]!.search_text;
  await db.tx(async (t) => {
    // (A later migration drops the column; its Down puts it back, empty, for this test alone.)
    await t.query(columnBack);
    const before = await shape(t);
    expect([await trigrams(t), await copy(t)]).toEqual([[], null]);
    await t.query(down);
    expect([await trigrams(t), await copy(t)]).toEqual([TRIGRAMS, "喜欢哪种？ 典雅 素朴"]);
    expect((await shape(t)).filter((s) => s.includes("messages_by_time") || s === "column message_cards.search_text text YES")).toEqual([]);
    // What the version before this one writes meanwhile, once more emptied.
    await t.query(up);
    expect([await shape(t), await copy(t)]).toEqual([before, null]);
    await t.query(columnGone);
  });
});
