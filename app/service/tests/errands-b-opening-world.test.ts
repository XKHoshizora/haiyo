import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import { SEARCH_OWN_WORDS } from "../src/agents/tools/own-words.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { lateMessage, runEnded } from "../src/errands/engine.ts";
import { loadOpening } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { disclosedSet, queueTurn, readErrand } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage, type MessageBody } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand, pinMilestone1 } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands lane B, fix round 2 (controller rulings 2, 3, 4): THE OPENING'S WORLD ENDS AT THE INSTRUCTION — neither its history nor its
 * `search_own_words` reaches a message A wrote after the instruction; THE INSTRUCTION IS NEVER TRUNCATED, REORDERED OR MERGED — it is the
 * opening's one turn, whole, and when it does not fit whole no call is made and the errand ends; timestamps are compared inside
 * PostgreSQL (the `material_since` cutoff, the listening window of a done thread).
 */
const TINY = {
  id: "tiny",
  label: "Tiny",
  tier: "free",
  protocol: "openai_chat",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "UPSTREAM_TEST_KEY",
  model: "tiny-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 2,
  maxOutputTokens: 800,
  contextTokens: 3000,
  vision: false,
  pdf: false,
  reasoning: [],
};
const ENV = { ...SITE_ENV, SITE_MODELS: JSON.stringify([...(JSON.parse(SITE_ENV.SITE_MODELS) as unknown[]), TINY]) };
const { app, db } = useApp({ ...hermetic(ENV, { social: { enabled: true } }), agentWorker: false });

const config = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
  tools: { ...app.deps.config.tools, enabled: true },
});
let accepted: string[] = [];
const errands: ErrandsDeps = {
  ...errandsNotBuilt,
  runEnded,
  acceptOpening: async (_runId, text) => {
    accepted.push(text);
    return "held";
  },
};

function rig(gateway: ScriptedGateway = scriptedGateway()): { worker: AgentWorker; gateway: ScriptedGateway } {
  accepted = [];
  const c = config();
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config: c, log: app.log, errands });
  const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log: app.log, errands, toolbox });
  return { worker: createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools }), gateway };
}

async function say(conv: string, sender: string, body: MessageBody): Promise<number> {
  return db.tx(async (t) => {
    await lockConversation(t, conv);
    return (await insertMessage(t, conv, sender, "text", body, null)).seq;
  });
}

/** A drafting errand whose notes pass is done; X on site model `model`. */
async function drafting(name: string, model = "fast"): Promise<SeededErrand> {
  const e = await seedErrand(app, { a: await signUp(app, name) });
  await db.query("update agents set model_source = 'site', site_model_id = $2, provider_id = null, provider_model = null where principal_id = $1", [e.x, model]);
  await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
  return e;
}

/** A's instruction `text` sent now and recorded at revision 0 — the opening NOT queued yet; its seq. */
async function instruction(e: SeededErrand, text: string): Promise<number> {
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
  return seq;
}

/** The opening queued (its run covers the conversation as it is now). */
async function queueOpening(e: SeededErrand): Promise<void> {
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "opening"));
  if (q === "deferred") throw new Error("queueOpening: owed");
}

const sent = (call: ModelCall): string => `${call.system}\n${JSON.stringify(call.messages)}`;
const markSince = (at: string) => db.query("insert into errand_marks (key, at) values ('material_since', $1::timestamptz) on conflict (key) do update set at = excluded.at", [at]);

describe("the opening's world ends at the instruction (ruling 2)", () => {
  it("a message A wrote after the instruction, before the opening was queued, is in neither its history nor what search_own_words finds", async () => {
    const r = rig();
    const e = await drafting("Wl");
    await markSince("2000-01-01T00:00:00Z");
    await say(e.own, e.errand.ownerId, { text: "EARLIER_WORD 我们周六见" });
    await instruction(e, "去跟对方说一声，我们周六见。");
    await say(e.own, e.errand.ownerId, { text: "LATER_WORD 我住院了，别告诉别人" });
    await queueOpening(e);
    r.gateway.callTools([{ name: SEARCH_OWN_WORDS, input: { query: "LATER_WORD" } }, { name: SEARCH_OWN_WORDS, input: { query: "EARLIER_WORD" } }]).reply("你好，周六见。");
    expect(await r.worker.runOnce()).toBe(true);
    const [first, second] = r.gateway.calls;
    expect(first!.tools?.map((t) => t.name)).toEqual([SEARCH_OWN_WORDS]);
    expect(sent(first!)).not.toContain("我住院了");
    const results = JSON.stringify(second!.steps);
    // The search does run (an earlier word is found), and finds nothing after the instruction.
    expect([results.includes("EARLIER_WORD 我们周六见"), results.includes("我住院了")]).toEqual([true, false]);
  });
});

describe("the opening's history reads the owner's 备注名 as real names, as its instruction does (remarks H10)", () => {
  it("an earlier word of the owner's, and the Agent's answer to it, that call someone by the owner's private name reach the opening by that person's real name", async () => {
    const e = await drafting("Rmk");
    await markSince("2000-01-01T00:00:00Z");
    const wang = await signUp(app, "Rmkwang");
    await db.query("update principals set display_name = '王建国' where id = $1", [wang.id]);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '老李头')", [e.errand.ownerId, wang.id]);
    await say(e.own, e.errand.ownerId, { text: "老李头说周六有空" });
    await say(e.own, e.x, { text: "好的，老李头周六有空。" });
    await instruction(e, "去跟对方说一声，我们周六见。");
    const got = await loadOpening(db, { errandId: e.errand.id, revision: 0, attempt: 1, ownConversationId: e.own, ownerId: e.errand.ownerId, agentId: e.x, maxWeight: 4000 });
    expect(got.history.map((m) => m.text)).toEqual(["王建国说周六有空", "好的，王建国周六有空。"]);
  });

  it("what no rewriting can tell is left as typed: a 备注名 of one character (「妈」 in 「妈妈」), and one written twice running", async () => {
    const e = await drafting("Rmk1");
    await markSince("2000-01-01T00:00:00Z");
    const [mum, li] = [await signUp(app, "Rmkmum"), await signUp(app, "Rmkli")];
    await db.query("update principals set display_name = '张丽' where id = $1", [mum.id]);
    await db.query("update principals set display_name = '李明' where id = $1", [li.id]);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '妈'), ($1, $3, '小李')", [e.errand.ownerId, mum.id, li.id]);
    await say(e.own, e.errand.ownerId, { text: "我妈妈说周六有空" });
    await say(e.own, e.errand.ownerId, { text: "小李小李，叫你呢" });
    await say(e.own, e.errand.ownerId, { text: "小李也去" });
    await instruction(e, "去跟对方说一声，我们周六见。");
    const got = await loadOpening(db, { errandId: e.errand.id, revision: 0, attempt: 1, ownConversationId: e.own, ownerId: e.errand.ownerId, agentId: e.x, maxWeight: 4000 });
    expect(got.history.map((m) => m.text)).toEqual(["我妈妈说周六有空", "小李小李，叫你呢", "李明也去"]);
  });

  it("the notes the errand may use are read the same way", async () => {
    const e = await drafting("Rmkn");
    const wang = await signUp(app, "Rmknwang");
    await db.query("update principals set display_name = '王建国' where id = $1", [wang.id]);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '老李头')", [e.errand.ownerId, wang.id]);
    await db.query("update agents set memory = true, shared_notes = true where principal_id = $1", [e.x]);
    const note = (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault, updated_at) values ($1, '老李头周六有空', false, now() - interval '1 day') returning id", [e.errand.ownerId])).rows[0]!;
    await db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, 0, 'owner', o.id, ${exactTs("o.updated_at")}, false, 'use' from owner_notes o where o.id = $2`,
      [e.errand.id, note.id],
    );
    expect((await disclosedSet(db, e.errand.id, { revision: 0 })).notes.map((n) => n.text)).toEqual(["王建国周六有空"]);
  });
});

describe("an errand never carries what was said at the desk (docs/design/2026-12-12-dsh-native-session.md, ruling 2)", () => {
  it("the opening skips both desk speakers before spending its history budget and a search for the same word finds only the owner's web line", async () => {
    const r = rig();
    const e = await drafting("Dshare");
    await markSince("2000-01-01T00:00:00Z");
    const owner = await say(e.own, e.errand.ownerId, { text: "周六 约好" });
    const agent = await say(e.own, e.x, { text: "周六 记下" });
    // Both desk lines are newer, both match, and either would fill the whole window. Filtering only the rendered result can
    // appear to protect the desk, while silently losing the two earlier lines the opening was entitled to read.
    await say(e.own, e.errand.ownerId, { text: "周六 私事" + "甲".repeat(100), desk: true });
    await say(e.own, e.x, { text: "周六 私答" + "乙".repeat(100), desk: true });
    await instruction(e, "请帮我问问见面时间。");
    const o = { errandId: e.errand.id, revision: 0, ownConversationId: e.own, ownerId: e.errand.ownerId, agentId: e.x, maxWeight: 40 };
    const first = await loadOpening(db, { ...o, attempt: 1 });
    expect(first.history.map((m) => [m.role, m.seq])).toEqual([["user", owner], ["assistant", agent]]);
    expect(first.replies).toEqual({ read: 1, skipped: 0 });
    const retry = await loadOpening(db, { ...o, attempt: 2 });
    expect(retry.history.length).toBe(0);
    expect([first, retry].every((m) => m.instruction === "请帮我问问见面时间。")).toBe(true);
    await queueOpening(e);
    r.gateway.callTools([{ name: SEARCH_OWN_WORDS, input: { query: "周六" } }]).reply("几点见面？");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(2);
    const results = JSON.stringify(r.gateway.calls[1]!.steps);
    expect(["约好", "记下", "私事", "私答"].map((part) => results.includes(part))).toEqual([true, false, false, false]);
  });

  it("a desk row of EITHER sender — the owner's words, which may hold a quote or a file reference, and the Agent's answer, which may quote a local file — is in neither the opening's history nor what search_own_words finds; the ordinary rows around them are", async () => {
    const r = rig();
    const e = await drafting("Dk");
    await markSince("2000-01-01T00:00:00Z");
    await say(e.own, e.errand.ownerId, { text: "WEB_OWNER 周六的事" });
    await say(e.own, e.x, { text: "WEB_AGENT 好的" });
    await say(e.own, e.errand.ownerId, { text: "DESK_OWNER 看看 C:\\私人\\病历.txt 里写的", desk: true });
    await say(e.own, e.x, { text: "DESK_AGENT 病历里写着你住院了", desk: true });
    await instruction(e, "去跟对方说一声，我们周六见。");
    await queueOpening(e);
    r.gateway.callTools([{ name: SEARCH_OWN_WORDS, input: { query: "DESK_OWNER" } }, { name: SEARCH_OWN_WORDS, input: { query: "WEB_OWNER" } }]).reply("你好，周六见。");
    expect(await r.worker.runOnce()).toBe(true);
    const [first, second] = r.gateway.calls;
    const history = sent(first!);
    expect([history.includes("WEB_OWNER"), history.includes("WEB_AGENT"), history.includes("DESK_OWNER"), history.includes("DESK_AGENT")]).toEqual([true, true, false, false]);
    const results = JSON.stringify(second!.steps);
    expect([results.includes("WEB_OWNER 周六的事"), results.includes("病历")]).toEqual([true, false]);
  });
});

describe("the instruction is never truncated, reordered or merged (ruling 3)", () => {
  it("is the opening's one turn, whole and alone, even right after an earlier message of A's; the history is data in the system text", async () => {
    const r = rig();
    const e = await drafting("Al");
    await markSince("2000-01-01T00:00:00Z");
    await say(e.own, e.errand.ownerId, { text: "EARLIER_A 先说一句" });
    const text = "去跟对方说一声，我们周六见。别提我生病的事。";
    await instruction(e, text);
    await queueOpening(e);
    r.gateway.reply("你好，周六见。");
    expect(await r.worker.runOnce()).toBe(true);
    const call = r.gateway.calls.at(-1)!;
    expect(call.messages).toEqual([{ role: "user", parts: [{ type: "text", text }] }]);
    expect(call.system).toContain("EARLIER_A 先说一句");
  });

  it("an instruction that does not fit whole in the opening's budget: no model call, the errand ends unavailable (X's side)", async () => {
    const r = rig();
    const e = await drafting("Tl", "tiny");
    // The restriction at the END: a cut from the front would keep it, a cut from the end would lose it — neither may happen.
    await instruction(e, `${"去跟对方说一声周六见。".repeat(300)}别提我生病的事。`);
    await queueOpening(e);
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(0);
    expect(accepted).toEqual([]);
    const row = (await readErrand(db, e.errand.id))!;
    // (Integration part 2, seam 5: its own cause, `too_long`, and A's own line for it — no longer `model`.)
    expect([row.state, row.endReason, row.endCause, row.endSide]).toEqual(["ended", "unavailable", "too_long", "initiator"]);
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [e.errand.id])).rows).toEqual([{ code: "too_long" }]);
  });

  it("an instruction that fits only without the history: the call is made with the instruction whole and no history", async () => {
    const r = rig();
    const e = await drafting("Hl", "tiny");
    await markSince("2000-01-01T00:00:00Z");
    await say(e.own, e.errand.ownerId, { text: `${"长".repeat(3000)}HISTORY_TAIL` });
    const text = `${"去跟对方说一声周六见。".repeat(30)}别提我生病的事。`;
    await instruction(e, text);
    await queueOpening(e);
    r.gateway.reply("你好，周六见。");
    expect(await r.worker.runOnce()).toBe(true);
    const call = r.gateway.calls.at(-1)!;
    expect(call.messages).toEqual([{ role: "user", parts: [{ type: "text", text }] }]);
    expect(sent(call)).not.toContain("HISTORY_TAIL");
  });
});

describe("timestamps are compared inside PostgreSQL (ruling 4)", () => {
  it("a reply of X's earlier than material_since within the same millisecond is not read; one later in it is", async () => {
    const r = rig();
    const e = await drafting("Ts");
    await say(e.own, e.errand.ownerId, { text: "A_FIRST 周末的事" });
    const before = await say(e.own, e.x, { text: "X_BEFORE_MARK 好的" });
    const after = await say(e.own, e.x, { text: "X_AFTER_MARK 记下了" });
    await db.query("update messages set created_at = '2026-01-01T12:00:00.000200Z' where conversation_id = $1 and seq = $2", [e.own, before]);
    await db.query("update messages set created_at = '2026-01-01T12:00:00.000800Z' where conversation_id = $1 and seq = $2", [e.own, after]);
    await markSince("2026-01-01T12:00:00.000500Z");
    await instruction(e, "告诉对方周六见。");
    await queueOpening(e);
    r.gateway.reply("你好，周六见。");
    expect(await r.worker.runOnce()).toBe(true);
    const all = sent(r.gateway.calls.at(-1)!);
    expect([all.includes("X_BEFORE_MARK"), all.includes("X_AFTER_MARK"), all.includes("A_FIRST")]).toEqual([false, true, true]);
  });

  it("a done thread listening for one more microsecond still owes the late report (listening_until > now(), not milliseconds)", async () => {
    const a = await signUp(app, "Li");
    const b = await signUp(app, "Lb");
    const e = await seedErrand(app, { a, b, state: "done" });
    const out = await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await t.query("update errands set listening_until = now() + interval '1 microsecond' where id = $1", [e.errand.id]);
      return lateMessage(t, e.s!, b.id, { errands: { lateReports: 2 } });
    });
    expect(out?.queued).not.toBeNull();
  });
});
