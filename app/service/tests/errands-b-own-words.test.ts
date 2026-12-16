import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { OVER_CAP } from "../src/agents/runtime/loop.ts";
import { createToolbox, type RunScope } from "../src/agents/tools/index.ts";
import { SEARCH_OWN_WORDS } from "../src/agents/tools/own-words.ts";
import { NOT_FOUND } from "../src/agents/tools/search.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn } from "../src/errands/store.ts";
import { insertMessage, type MessageBody } from "../src/messages/model.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands lane B, B4b (T3): `search_own_words`, the opening's one tool — the owner's own words in this conversation, any age, without
 * what they quoted; never what the Agent said or a file held; at most `ownWordSearches` a run; not offered on attempt 2.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });

const config = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
  tools: { ...app.deps.config.tools, enabled: true },
});
const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, acceptOpening: async () => "held" };
const toolbox = () => createToolbox({ db: app.deps.db, blobs: app.deps.blobs, searches: app.deps.searches, config: config(), log: app.log, errands });

function rig(gateway: ScriptedGateway = scriptedGateway()): { worker: AgentWorker; gateway: ScriptedGateway } {
  const c = config();
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log: app.log, errands, toolbox: toolbox() });
  return { worker: createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools }), gateway };
}

async function say(conv: string, sender: string, body: MessageBody, kind: "text" | "file" = "text"): Promise<number> {
  return db.tx(async (t) => {
    await lockConversation(t, conv);
    return (await insertMessage(t, conv, sender, kind, body, null)).seq;
  });
}

/** A drafting errand whose notes pass is done; X on a site model. */
async function drafting(name: string): Promise<SeededErrand> {
  const e = await seedErrand(app, { a: await signUp(app, name) });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [e.x]);
  await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
  return e;
}

/** A's instruction recorded at revision 0 and the opening queued. */
async function instruct(e: SeededErrand, text: string): Promise<void> {
  const seq = await say(e.own, e.errand.ownerId, { text });
  const asked = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, finished_at)
     values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [e.own, e.x, e.errand.ownerId, seq],
  );
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)",
    [e.own, seq, asked.rows[0]!.id, e.errand.id],
  );
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "opening"));
  if (q === "deferred") throw new Error("instruct: owed");
}

/** One call of the tool for an opening run of `e`'s, straight through the toolbox; its results' texts, or its note. */
async function search(e: SeededErrand, query: string): Promise<{ texts: string[]; note?: string; more?: boolean }> {
  const scope: RunScope = { id: "00000000-0000-4000-8000-0000000000aa", agentId: e.x, ownerId: e.errand.ownerId, conversationId: e.own, place: "own", refs: new RunRefs({}, false), heardTo: 1_000_000, mark: null };
  const out = (await toolbox().run(scope, { id: "c1", name: SEARCH_OWN_WORDS, input: { query } }, AbortSignal.timeout(10_000))).output as { results: Array<{ text: string }>; note?: string; more?: boolean };
  return { texts: out.results.map((r) => r.text), ...(out.note ? { note: out.note } : {}), ...(out.more !== undefined ? { more: out.more } : {}) };
}

describe("search_own_words", () => {
  it("a word X said, a word a file held, a word inside A's quotation → no result; a word A typed a month ago → found", async () => {
    const e = await drafting("Ow");
    await say(e.own, e.x, { text: "XWORD 是我说的" });
    await say(e.own, e.errand.ownerId, { text: "FILEWORD", attachment: { id: "00000000-0000-4000-8000-000000000001", name: "FILEWORD.txt" } } as MessageBody, "file");
    await say(e.own, e.errand.ownerId, { text: "他说「QUOTEWORD 别外传」我知道了" });
    const old = await say(e.own, e.errand.ownerId, { text: "上个月我说过 OLDWORD 的事" });
    await db.query("update messages set created_at = now() - interval '31 days' where conversation_id = $1 and seq = $2", [e.own, old]);
    for (const word of ["XWORD", "FILEWORD", "QUOTEWORD"]) expect([word, (await search(e, word)).texts]).toEqual([word, []]);
    expect((await search(e, "OLDWORD")).texts).toEqual(["上个月我说过 OLDWORD 的事"]);
    // Of a hit, what A quoted is gone.
    expect((await search(e, "我知道了")).texts).toEqual(["他说我知道了"]);
  });

  it("a 备注名 of the owner's comes back as the real name, and a search for the 备注名 itself finds nothing", async () => {
    const e = await drafting("Rw");
    const third = await signUp(app, "Rwc");
    await db.query("update principals set display_name = '王建国' where id = $1", [third.id]);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '小胖')", [e.errand.ownerId, third.id]);
    await say(e.own, e.errand.ownerId, { text: "上次小胖说想吃 HOTPOT 火锅" });
    expect((await search(e, "HOTPOT")).texts).toEqual(["上次王建国说想吃 HOTPOT 火锅"]);
    expect((await search(e, "小胖")).texts).toEqual([]);
  });

  it("a search for the real name finds what the owner wrote with the 备注名, given with the real name", async () => {
    const e = await drafting("Rv");
    const third = await signUp(app, "Rvc");
    await db.query("update principals set display_name = '王建国' where id = $1", [third.id]);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '小胖')", [e.errand.ownerId, third.id]);
    await say(e.own, e.errand.ownerId, { text: "小胖说想吃 HOTPOT2 火锅" });
    expect((await search(e, "王建国")).texts).toEqual(["王建国说想吃 HOTPOT2 火锅"]);
  });

  it("an old real hit behind 60 newer quoted ones is found (it pages back until the real hits are filled)", async () => {
    const e = await drafting("Pg");
    await say(e.own, e.errand.ownerId, { text: "REALWORD 是我自己的话" });
    for (let i = 0; i < 60; i++) await say(e.own, e.errand.ownerId, { text: `第${i}次：「REALWORD」` });
    expect((await search(e, "REALWORD")).texts).toEqual(["REALWORD 是我自己的话"]);
  });

  // Fix round 2, review finding 8: the pages come newest first by when a message was sent; the cursor was by position. A real hit whose
  // position is after 50 newer-sent quoted ones (two sends committed out of order) was passed over.
  it("a real hit sent before 50 quoted ones but numbered after them is found (the cursor follows the pages' order)", async () => {
    const e = await drafting("Cu");
    for (let i = 0; i < 50; i++) await say(e.own, e.errand.ownerId, { text: `第${i}次：「CURWORD」` });
    const real = await say(e.own, e.errand.ownerId, { text: "CURWORD 是我自己的话" });
    await db.query("update messages set created_at = now() - interval '1 day' where conversation_id = $1 and seq = $2", [e.own, real]);
    expect((await search(e, "CURWORD")).texts).toEqual(["CURWORD 是我自己的话"]);
  });

  it("past the pages it may read with no real hit, it says there is more — never that there is nothing", async () => {
    const e = await drafting("Cx");
    await say(e.own, e.errand.ownerId, { text: "CAPWORD 是我自己的话" });
    await db.query(
      `with next as (update conversations set seq = seq + 2600 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body, created_at)
       select $1, next.seq - 2600 + s, $2, 'text', jsonb_build_object('text', '「CAPWORD」 第' || s || '次'), now() + s * interval '1 millisecond'
         from next, generate_series(1, 2600) as s`,
      [e.own, e.errand.ownerId],
    );
    const out = await search(e, "CAPWORD");
    expect(out.texts).toEqual([]);
    expect(out.more).toBe(true);
  });

  // Several attachments in one message, step 0 (design 2026-12-01 §3, S7): the caption of a file message — an album's or a one-file
  // message's, well formed or not — is never the owner's own words, whatever its body holds.
  it("an album's caption, a captionless album's file names and a well-formed file's caption are never found", async () => {
    const e = await drafting("Al");
    const file = (n: number) => ({ id: `00000000-0000-4000-8000-00000000010${n}`, name: `ALBNAME${n}.txt`, size: 3, inline: false, mime: "text/plain" });
    await say(e.own, e.errand.ownerId, { text: "ALBWORD 这些是什么", attachments: [file(1), file(2), file(3)] }, "file");
    await say(e.own, e.errand.ownerId, { attachments: [file(4), file(5)] }, "file");
    await say(e.own, e.errand.ownerId, { text: "ONEWORD 看看", attachment: file(6) }, "file");
    for (const word of ["ALBWORD", "ALBNAME2", "ALBNAME5", "ONEWORD"]) expect([word, await search(e, word)]).toEqual([word, { texts: [], note: NOT_FOUND }]);
  });

  // The intended change of step 0 (design §3, §10): file rows are left out in the statement, before the pages, so they no longer fill
  // them. 2 600 matching captions of the owner's legacy file messages, newer than one text hit: the hit is found (it used to say `more`).
  it("one text hit behind 2 600 newer matching file captions is found", async () => {
    const e = await drafting("Fc");
    await say(e.own, e.errand.ownerId, { text: "FCWORD 是我自己的话" });
    await db.query(
      `with next as (update conversations set seq = seq + 2600 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body, created_at)
       select $1, next.seq - 2600 + s, $2, 'file',
              jsonb_build_object('text', 'FCWORD 的文件 第' || s || '个',
                                 'attachment', jsonb_build_object('id', gen_random_uuid()::text, 'name', 'f' || s || '.txt', 'size', 1, 'inline', false)),
              now() + s * interval '1 millisecond'
         from next, generate_series(1, 2600) as s`,
      [e.own, e.errand.ownerId],
    );
    expect(await search(e, "FCWORD")).toEqual({ texts: ["FCWORD 是我自己的话"], more: false });
  });

  it("offered alone on attempt 1; the 4th call is answered with the cap's sentence; not offered on attempt 2", async () => {
    const r = rig();
    const e = await drafting("Cp");
    await say(e.own, e.errand.ownerId, { text: "我们说好周六 SATWORD 见" });
    await instruct(e, "告诉对方周六见。");
    r.gateway
      .callTools([1, 2, 3, 4].map((i) => ({ name: SEARCH_OWN_WORDS, input: { query: `SATWORD${i === 1 ? "" : ` ${i}`}` } })))
      .reply("你好，周六见。");
    expect(await r.worker.runOnce()).toBe(true);
    const [first, second] = r.gateway.calls;
    expect(first!.tools?.map((t) => t.name)).toEqual([SEARCH_OWN_WORDS]);
    const results = JSON.stringify(second!.steps);
    expect(results).toContain("我们说好周六 SATWORD 见");
    expect(results.split(OVER_CAP).length - 1).toBe(1);
    // Attempt 2: the instruction and the notes only, no tool.
    const e2 = await drafting("Cp2");
    await db.query("update errands set opening_attempt = 2 where id = $1", [e2.errand.id]);
    await instruct(e2, "告诉对方周日见。");
    r.gateway.reply("你好，周日见。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.at(-1)!.tools ?? []).toEqual([]);
  });

  // Fix round 2, review finding 6: what the opening writes before a search is never part of what goes out — only its answer's text,
  // bounded by one call's output, reaches `acceptOpening`.
  it("what the opening writes before its searches is not in the text handed to acceptOpening", async () => {
    const texts: string[] = [];
    const c = config();
    const { db: pool, blobs, conversations, reads } = app.deps;
    const holding: ErrandsDeps = { ...errands, acceptOpening: async (_runId, text) => (texts.push(text), "held") };
    const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log: app.log, errands: holding, toolbox: toolbox() });
    const gateway = scriptedGateway();
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
    const e = await drafting("Nr");
    await say(e.own, e.errand.ownerId, { text: "我们说好周六 NARWORD 见" });
    await instruct(e, "告诉对方周六见。");
    gateway
      .callTools([{ name: SEARCH_OWN_WORDS, input: { query: "NARWORD" } }], { text: "NARRATION_ONE 我先查一下主人说过什么。" })
      .callTools([{ name: SEARCH_OWN_WORDS, input: { query: "周六" } }], { text: "NARRATION_TWO 再确认一下。" })
      .reply("你好，主人让我跟你说周六见。");
    expect(await worker.runOnce()).toBe(true);
    expect(texts).toEqual(["你好，主人让我跟你说周六见。"]);
  });
});
