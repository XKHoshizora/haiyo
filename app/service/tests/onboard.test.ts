import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { ABOUT_MAX, mayPropose } from "../src/agents/persona.ts";
import { CONFIRMED_LINE, CONFIRMED_TURN, OWN_WORDS_TURN, OWNER_NO_PRONOUN } from "../src/agents/runtime/prompt.ts";
import { listAgentNotes, listOwnerNotes } from "../src/memory/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * The set-up conversation (user test of 2026-12-04, lane fix-onboard): the Agent asks one thing a message, the most useful first, the
 * 称呼 among the rest while the owner has none; it never guesses the owner's gender; its proposal keeps what it learned about the owner
 * out of the persona, in a 关于你 list that 确认 writes to 关于我 through the ordinary memory write, as the Agent's switches say; the
 * card never comes bare; after 确认 the Agent says, in its own words, that the settings are in effect and where they are changed. Every
 * model and judge here is scripted; every text is made up.
 */

const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: false }) },
  config: { ...SOCIAL_ON, judge: JUDGE },
  models: gateway,
  judge,
  agentWorker: false,
});
const FAST = { source: "site", id: "fast" } as const;

let first = 0;
beforeEach(() => {
  first = gateway.calls.length;
  judge.calls.splice(0);
  judge.answer(() => ({ persona_fact: 0.05 }));
});
afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});
const callsHere = () => gateway.calls.slice(first);

let n = 0;
async function owned(over: Record<string, unknown> = {}) {
  const tag = `${++n}${Math.random().toString(36).slice(2, 5)}`;
  const owner = await signUp(app, `onb${tag}`);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "", name: "书虫", ...over });
  return { owner, agent, conv: agent.conversationId as string };
}
let txn = 0;
const say = (owner: Actor, conv: string, text: string) => api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `o${++txn}` });
/** The owner writes, the Agent answers `modelText` (one run); `then` scripts what it says when asked once more. */
async function answered(owner: Actor, conv: string, modelText: string, then?: () => void) {
  gateway.reply(modelText);
  then?.();
  expect((await say(owner, conv, "好的")).status).toBe(201);
  expect(await app.agentWorker.runOnce()).toBe(true);
}
const fromAgent = async (owner: Actor, conv: string, agentId: string): Promise<any[]> =>
  (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: any) => m.senderId === agentId);
const lastFromAgent = async (owner: Actor, conv: string, agentId: string) => (await fromAgent(owner, conv, agentId)).at(-1);
const confirm = (who: Actor, agentId: string, proposalId: string, body?: unknown) => api(app, who, "POST", `/api/agents/${agentId}/proposals/${proposalId}/confirm`, body);
const discard = (who: Actor, agentId: string, proposalId: string) => api(app, who, "POST", `/api/agents/${agentId}/proposals/${proposalId}/discard`);
const texts = (notes: Array<{ text: string }>) => notes.map((x) => x.text);
const changes = async (agentId: string) =>
  (await db.query<{ status: string }>("select status from memory_changes where agent_id = $1 order by created_at, id", [agentId])).rows.map((r) => r.status);
const noticesIn = async (conv: string) =>
  (await db.query("select seq from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'memory_changed'", [conv])).rowCount;
/** The confirmations queued so far, set aside (cancelled) so the next `runOnce` makes the reply a test scripts. */
const setAside = () => db.query("update agent_runs set status = 'cancelled', finished_at = now() where confirms and status = 'queued'");
const runsOf = async (conv: string) =>
  (await db.query<{ status: string; error: string | null; confirms: boolean }>("select status, error, confirms from agent_runs where conversation_id = $1 order by created_at, id", [conv])).rows;

// Made-up words: the Agent's persona (who it is, what it does, how it speaks) and what it learned about its owner.
const PERSONA = "你叫书虫，是一个帮忙整理读书笔记的助手。你说话简短、温和。";
const ITEMS = ["在一家书店工作", "喜欢喝乌龙茶"];
const SAID = "我把刚才聊的整理成了一张设定卡片，你点确认之前什么都不会变。";
const proposal = (over: { call?: string; about?: readonly string[]; persona?: string; said?: string } = {}) =>
  [
    over.said ?? SAID,
    "<af-intro>帮你整理读书笔记</af-intro>",
    ...(over.call === undefined ? ["<af-call>阿青</af-call>"] : over.call === "" ? [] : [`<af-call>${over.call}</af-call>`]),
    `<af-about>\n${(over.about ?? ITEMS).map((i) => `- ${i}`).join("\n")}\n</af-about>`,
    `<af-persona>${over.persona ?? PERSONA}</af-persona>`,
  ].join("\n");
/** An Agent with no persona that has proposed `text`, and the proposal's id. */
async function proposed(over: Record<string, unknown> = {}, text = proposal()) {
  const made = await owned(over);
  await answered(made.owner, made.conv, text);
  const reply = await lastFromAgent(made.owner, made.conv, made.agent.id);
  return { ...made, reply, id: reply.proposal?.id as string };
}

describe("the set-up instruction (what the scripted model is told)", () => {
  it("the one question (what it should mainly help with) belongs to the greeting and is let go, once more only when the owner comes to it; then one question a message at most, a stop as soon as it has enough; the 称呼 asked while none is set; never 他 or 她 for the owner", async () => {
    const { owner, conv, agent } = await owned();
    await answered(owner, conv, "你好！你主要想让我帮你做什么？");
    const [call] = callsHere();
    const system = call!.system;
    for (const piece of [
      "打招呼时只问主人一个问题：主要想让你帮忙做什么。",
      "主人说别的、问别的，就好好回答那件事，答完就停，不要在后面再加上这个问题，换个说法也不要；哪怕你前面每次都在末尾这样问，这次也不要。",
      "只有主人自己聊到想让你做什么、你该是什么样时，才可以再问一次。",
      "还不清楚的地方每条消息最多问一个",
      "其中要问一次主人希望你怎么称呼。",
      "了解得够写设定了就停下来，不要再问",
      OWNER_NO_PRONOUN,
      "<af-call>",
    ]) {
      expect([piece, system.includes(piece)]).toEqual([piece, true]);
    }
    // No canned sentence is said for the Agent: the instruction is all there is, and the reply is the model's.
    expect((await lastFromAgent(owner, conv, agent.id)).text).toBe("你好！你主要想让我帮你做什么？");
    // The text itself never speaks of the owner as 他 or 她 (其他 is "other"), beyond the rule that forbids it.
    expect(system.replace(OWNER_NO_PRONOUN, "")).not.toMatch(/(?<!其)[他她]/u);
  });

  it("the persona is about the Agent alone and what it learned of the owner goes in 关于你 (memory on); the card comes with a sentence of its own saying nothing changes until confirmed", async () => {
    const { owner, conv } = await owned();
    await answered(owner, conv, "你好！");
    const system = callsHere()[0]!.system;
    expect(system).toContain("人格设定只写你自己：你是谁、做什么、怎么说话。关于主人的事（主人的名字、称呼、职业、身份、经历、喜好等）一律不要写进人格设定。");
    expect(system).toContain("<af-about>");
    expect(system).toContain("写进「关于你」那一段；主人确认后，它们会记进主人的「关于我」。");
    expect(system).toContain("标记前面一定要先用你自己的话说一两句：下面是一张设定卡片，主人点了确认才会生效，在那之前什么都不会变。");
  });

  it("with the 称呼 set it is used and not asked, nor proposed; with memory off there is no 关于你 and owner facts stay out of the proposal altogether", async () => {
    const { owner, conv, agent } = await owned({ ownerAppellation: "阿青", memory: false });
    await answered(owner, conv, proposal());
    const system = callsHere()[0]!.system;
    expect(system).toContain("称呼你的主人为「阿青」。");
    expect(system).toContain("主人已经说过希望你怎么称呼（见上面），直接这样称呼，不要再问。");
    expect(system).not.toContain("其中要问一次主人希望你怎么称呼");
    expect(system).not.toContain("<af-call>");
    expect(system).not.toContain("<af-about>");
    expect(system).toContain("关于主人的事不要写进设定提议的任何一段。");
    expect(system).toContain(OWNER_NO_PRONOUN);
    // A proposal that names them anyway: the block is taken out, neither is offered.
    const reply = await lastFromAgent(owner, conv, agent.id);
    expect(reply.text).toBe(SAID);
    expect(reply.proposal).toEqual({ id: expect.any(String), status: "open", persona: PERSONA, intro: "帮你整理读书笔记" });
    const row = (await db.query("select appellation, about from persona_proposals where id = $1", [reply.proposal.id])).rows[0];
    expect(row).toEqual({ appellation: null, about: null });
  });

  it("once it has a persona, every reply in its own conversation is still told never to guess the owner's gender, and to keep the owner out of a persona it proposes", async () => {
    const { owner, conv } = await owned({ persona: PERSONA });
    await answered(owner, conv, "好的。");
    const system = callsHere()[0]!.system;
    expect(system).toContain(OWNER_NO_PRONOUN);
    expect(system).toContain("人格设定只写你自己");
  });
});

describe("关于你 and the 称呼 on 确认", () => {
  it("the card carries both; 确认 sets 怎么称呼你 and writes each item to the shared 关于我 (in the vault) through the memory write, with its notice; the persona keeps only the Agent", async () => {
    const { owner, agent, conv, reply, id } = await proposed();
    expect(reply.text).toBe(SAID);
    expect(reply.proposal).toEqual({ id: expect.any(String), status: "open", persona: PERSONA, intro: "帮你整理读书笔记", appellation: "阿青", about: ITEMS });
    const res = await confirm(owner, agent.id, id);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ persona: PERSONA, ownerAppellation: "阿青", personaVersion: 1 });
    const notes = await listOwnerNotes(db, owner.id);
    expect(texts(notes)).toEqual(ITEMS);
    expect(notes.every((x) => x.vault)).toBe(true);
    expect(await listAgentNotes(db, agent.id)).toEqual([]);
    expect(await changes(agent.id)).toEqual(["applied"]);
    expect(await noticesIn(conv)).toBe(1);
    for (const item of ITEMS) expect(res.json.persona).not.toContain(item);
  });

  it("with the shared 关于我 off, the items go to the Agent's own notes, where a review keeps what it learns about the owner then", async () => {
    const { owner, agent, id } = await proposed({ sharedNotes: false });
    expect((await confirm(owner, agent.id, id)).status).toBe(200);
    expect(texts(await listAgentNotes(db, agent.id))).toEqual(ITEMS);
    expect(await listOwnerNotes(db, owner.id)).toEqual([]);
  });

  it("先问我再记 on: the confirmation is the asking — written at once (applied), no second card", async () => {
    const { owner, agent, id } = await proposed({ memoryAsk: true });
    expect((await confirm(owner, agent.id, id)).status).toBe(200);
    expect(texts(await listOwnerNotes(db, owner.id))).toEqual(ITEMS);
    expect(await changes(agent.id)).toEqual(["applied"]);
  });

  it("记忆 off: the list is not offered (also when memory was turned off after the proposal), and 确认 writes nothing", async () => {
    const { owner, agent, conv, id } = await proposed();
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { memory: false })).status).toBe(200);
    const reply = await lastFromAgent(owner, conv, agent.id);
    expect(reply.proposal).not.toHaveProperty("about");
    expect(reply.proposal.appellation).toBe("阿青");
    expect((await confirm(owner, agent.id, id, { about: ["在一家书店工作"] })).status).toBe(200);
    expect(await listOwnerNotes(db, owner.id)).toEqual([]);
    expect(await listAgentNotes(db, agent.id)).toEqual([]);
    expect(await changes(agent.id)).toEqual([]);
  });

  it("a 称呼 that is the Agent's own name is not the owner's: the card names none, and none is set", async () => {
    const { owner, conv, agent } = await owned();
    await answered(owner, conv, proposal({ call: agent.name }));
    const reply = await lastFromAgent(owner, conv, agent.id);
    expect(reply.proposal).toMatchObject({ status: "open", persona: PERSONA });
    expect(reply.proposal.appellation ?? null).toBeNull();
    const res = await confirm(owner, agent.id, reply.proposal.id);
    expect(res.status).toBe(200);
    expect(res.json.ownerAppellation ?? null).toBeNull();
  });

  it("nor when the Agent got that name after the card was made: 确认 as it is sets none; the same name written by the owner is theirs", async () => {
    const { owner, agent, conv, id } = await proposed();
    const other = await proposed();
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { name: "阿青" })).status).toBe(200);
    const res = await confirm(owner, agent.id, id);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ name: "阿青", persona: PERSONA, ownerAppellation: null });
    expect((await lastFromAgent(owner, conv, agent.id)).proposal ?? {}).not.toHaveProperty("appellation");

    expect((await api(app, other.owner, "PATCH", `/api/agents/${other.agent.id}`, { name: "阿青" })).status).toBe(200);
    expect((await confirm(other.owner, other.agent.id, other.id, { appellation: "阿青" })).json.ownerAppellation).toBe("阿青");
  });

  it("修改后确认: the owner edits or removes items and the 称呼; what breaks the rules is 400 and changes nothing", async () => {
    const { owner, agent, id } = await proposed();
    for (const bad of [
      { about: Array.from({ length: ABOUT_MAX + 1 }, (_, i) => `第${i}条`) },
      { about: ["两行\n的一条"] },
      { about: [""] },
      { about: ["长".repeat(101)] },
      { appellation: "称".repeat(21) },
      { appellation: "一\n二" },
    ]) {
      expect([bad, (await confirm(owner, agent.id, id, bad)).status]).toEqual([bad, 400]);
    }
    expect(await listOwnerNotes(db, owner.id)).toEqual([]);
    const res = await confirm(owner, agent.id, id, { about: ["在一家旧书店工作"], appellation: null });
    expect(res.json).toMatchObject({ ownerAppellation: null });
    expect(texts(await listOwnerNotes(db, owner.id))).toEqual(["在一家旧书店工作"]);
  });

  it("an emptied list writes nothing; an edited 称呼 is the one set; an item already in 关于我 word for word is not added again", async () => {
    const a = await proposed();
    expect((await confirm(a.owner, a.agent.id, a.id, { about: [], appellation: "青青" })).json).toMatchObject({ ownerAppellation: "青青" });
    expect(await listOwnerNotes(db, a.owner.id)).toEqual([]);
    expect(await changes(a.agent.id)).toEqual([]);
    await setAside();

    const b = await proposed();
    expect((await confirm(b.owner, b.agent.id, b.id, { about: [ITEMS[0]!] })).status).toBe(200);
    await setAside();
    // A second Agent of the same owner proposes the same item and one more: only the new one is written.
    const second = await mustCreateAgent(app, b.owner, { model: FAST, persona: "", name: "书虫二号" });
    await answered(b.owner, second.conversationId, proposal());
    const again = (await lastFromAgent(b.owner, second.conversationId, second.id)).proposal.id;
    expect((await confirm(b.owner, second.id, again)).status).toBe(200);
    expect(texts(await listOwnerNotes(db, b.owner.id))).toEqual(ITEMS);
  });

  it("放弃 writes nothing: no note, no 称呼, no change", async () => {
    const { owner, agent, id } = await proposed();
    expect((await discard(owner, agent.id, id)).status).toBe(200);
    expect(await listOwnerNotes(db, owner.id)).toEqual([]);
    expect(await changes(agent.id)).toEqual([]);
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json).toMatchObject({ persona: "", ownerAppellation: null });
  });
});

describe("the card never comes bare", () => {
  const BARE = proposal({ said: "" }).trim();

  it("a reply that is only the block is asked once more, with no tools, for a sentence of its own: the conversation, its reply, then the system's request; the words go before the card", async () => {
    const { owner, agent, conv } = await owned();
    const words = "这是我给自己写的设定卡片，你确认之前什么都不会变。";
    await answered(owner, conv, BARE, () => gateway.reply(words));
    const [made, asked] = callsHere();
    expect(callsHere()).toHaveLength(2);
    expect(asked!.tools ?? []).toEqual([]);
    expect(asked!.messages.slice(0, -2)).toEqual(made!.messages);
    expect(asked!.messages.at(-2)).toEqual({ role: "assistant", parts: [{ type: "text", text: BARE }] });
    expect(asked!.messages.at(-1)).toEqual({ role: "user", parts: [{ type: "text", text: OWN_WORDS_TURN }] });
    const reply = await lastFromAgent(owner, conv, agent.id);
    expect(reply.text).toBe(words);
    expect(reply.proposal).toMatchObject({ status: "open", persona: PERSONA, about: ITEMS });
    // Settled once, on both calls.
    expect((await runsOf(conv)).map((r) => r.status)).toEqual(["done"]);
  });

  it("asked once more, a whole proposal of its own with words takes the place of the bare one; any block after words alone is dropped", async () => {
    const a = await owned();
    await answered(a.owner, a.conv, BARE, () => gateway.reply(proposal({ said: "重新整理了一下，确认前不会生效。", persona: "你叫书虫，说话简短。" })));
    const reply = await lastFromAgent(a.owner, a.conv, a.agent.id);
    expect(reply.text).toBe("重新整理了一下，确认前不会生效。");
    expect(reply.proposal.persona).toBe("你叫书虫，说话简短。");

    const b = await owned();
    await answered(b.owner, b.conv, BARE, () => gateway.reply("确认之前什么都不会变。<af-persona>半截"));
    const kept = await lastFromAgent(b.owner, b.conv, b.agent.id);
    expect(kept.text).toBe("确认之前什么都不会变。");
    expect(kept.proposal.persona).toBe(PERSONA);
  });

  it("with nothing left of its owner's points after the reply itself, the extra sentence is not asked for: the card is posted as it is, and the balance owes what the reply cost, no more", async () => {
    const PAID = { source: "site", id: "thinker" } as const;
    const { owner, agent, conv } = await owned({ model: PAID });
    const balance = async () => Number((await db.query<{ b: string }>("select balance_micro::text as b from accounts where principal_id = $1", [owner.id])).rows[0]!.b);
    // 100 × 3 + 100 × 6 = 900 micro-points of the 900 there are: the last of them.
    await grant(db, owner.id, 900n);
    gateway.reply(BARE, { usage: { inputTokens: 100, outputTokens: 100 } });
    expect((await say(owner, conv, "好的")).status).toBe(201);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(callsHere()).toHaveLength(1);
    expect((await lastFromAgent(owner, conv, agent.id)).proposal).toMatchObject({ status: "open", persona: PERSONA });
    expect(await balance()).toBe(0);
    // One micro-point more than it costs: something is left, and whatever is left admits one more.
    const other = await owned({ model: PAID });
    await grant(db, other.owner.id, 901n);
    gateway.reply(BARE, { usage: { inputTokens: 100, outputTokens: 100 } }).reply("这是我整理的设定卡片。", { usage: { inputTokens: 100, outputTokens: 10 } });
    expect((await say(other.owner, other.conv, "好的")).status).toBe(201);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(callsHere()).toHaveLength(3);
    expect((await lastFromAgent(other.owner, other.conv, other.agent.id)).text).toBe("这是我整理的设定卡片。");
  });

  it("with what is left after the reply AND the picture it drew already spoken for, the extra sentence is not asked for: a finished picture is part of what the reply spent", async () => {
    const PAID = { source: "site", id: "thinker" } as const;
    const { owner, agent, conv } = await owned({ model: PAID });
    // Nothing left of today's free amount; the reply costs 900 of the 1 500 micro-points of the balance, and its finished picture, not yet
    // charged, holds the other 600.
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, $3)", [owner.id, siteDay(new Date(), app.deps.config.siteTimezone), app.deps.config.freeDailyMicro.toString()]);
    await grant(db, owner.id, 1500n);
    const hold = gateway.hangAfter(BARE);
    const seq = (await say(owner, conv, "好的")).json.message.seq as number;
    const working = app.agentWorker.runOnce();
    await hold.reached;
    const runId = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and status = 'running'", [agent.id])).rows[0]!.id;
    await db.query(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, run_id, state, model, price_version, reserved_micro, dispatched_at, stored_at)
       values ($1, $2, $3, $4, $1, $5, 'stored', 'm', '1', 600, now(), now())`,
      [owner.id, agent.id, conv, seq, runId],
    );
    hold.release("", { usage: { inputTokens: 100, outputTokens: 100 } });
    expect(await working).toBe(true);
    expect(callsHere()).toHaveLength(1);
    expect((await lastFromAgent(owner, conv, agent.id)).proposal).toMatchObject({ status: "open", persona: PERSONA });
  });

  it("a proposal that came with its words is posted as it is, after one call", async () => {
    const { owner, agent, conv } = await owned();
    await answered(owner, conv, proposal());
    expect(callsHere()).toHaveLength(1);
    expect((await lastFromAgent(owner, conv, agent.id)).text).toBe(SAID);
  });
});

describe("after 确认", () => {
  it("its reply is queued and told to say in its own words that the settings are in effect, naming no button (the confirmed card says where to change them); no tools; what it says is the model's", async () => {
    const { owner, agent, conv, id } = await proposed();
    expect(CONFIRMED_LINE).toContain("设定已经生效");
    expect(CONFIRMED_LINE).not.toMatch(/「资料」|「编辑」/);
    expect((await confirm(owner, agent.id, id)).status).toBe(200);
    expect((await runsOf(conv)).at(-1)).toEqual({ status: "queued", error: null, confirms: true });
    const before = callsHere().length;
    const words = "好了，新设定已经生效。以后想改，到我的「资料」里点「编辑」就行。";
    gateway.reply(words);
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = callsHere()[before]!;
    expect(call.system.endsWith(`\n\n${CONFIRMED_LINE}`)).toBe(true);
    expect(call.system).toContain(PERSONA);
    expect(call.tools ?? []).toEqual([]);
    expect(call.messages.at(-1)).toEqual({ role: "user", parts: [{ type: "text", text: CONFIRMED_TURN }] });
    expect((await lastFromAgent(owner, conv, agent.id)).text).toBe(words);
    expect((await runsOf(conv)).at(-1)).toMatchObject({ status: "done", confirms: true });
  });

  it.each(["owner first", "failed", "paused", "no model", "minute", "older card", "delivered", "superseded"])("only the next owner reply carries a missed confirmation (%s)", async (when) => {
    const { owner, agent, id, conv } = await proposed();
    if (when === "older card") await answered(owner, conv, SAID);
    if (when === "paused") await db.query("update agents set paused = true where principal_id = $1", [agent.id]);
    if (when === "no model") await db.query("update agents set model_source = null, site_model_id = null where principal_id = $1", [agent.id]);
    const limit = app.deps.config.agentRunsPerMinute;
    try {
      if (when === "minute") app.deps.config.agentRunsPerMinute = 1;
      expect((await confirm(owner, agent.id, id)).status).toBe(200);
    } finally {
      app.deps.config.agentRunsPerMinute = limit;
    }
    if (when === "no model") await db.query("update agents set model_source = 'site', site_model_id = $2 where principal_id = $1", [agent.id, FAST.id]);
    if (when === "superseded") await db.query("update agents set persona_version = persona_version + 1 where principal_id = $1", [agent.id]);
    if (when === "paused") await db.query("update agents set paused = false where principal_id = $1", [agent.id]);
    if (when === "failed" || when === "delivered") {
      if (when === "failed") gateway.fail("provider_rejected", { status: 401 });
      else gateway.reply(SAID);
      expect(await app.agentWorker.runOnce()).toBe(true);
    }
    const reminds = () => callsHere().at(-1)!.system.includes("设定已经生效");
    await answered(owner, conv, SAID);
    expect(reminds()).toBe(when !== "delivered" && when !== "superseded");
    expect(callsHere().at(-1)!.system.includes(CONFIRMED_LINE)).toBe(false);
    await answered(owner, conv, SAID);
    expect(reminds()).toBe(false);
  });

  it("a confirmation between posting the proposal and finishing its run gets one reply", async () => {
    const { owner, agent, conv } = await owned();
    expect((await say(owner, conv, SAID)).status).toBe(201);
    const ticket = (await app.agentPort.claimNext())!;
    const plan = await app.agentPort.begin(ticket);
    if (!("inputChars" in plan)) throw new Error("Expected a reply plan");
    const text = proposal();
    await app.agentPort.post(ticket, { text, reasoning: "", stopped: false, truncated: false });
    const id = (await lastFromAgent(owner, conv, agent.id)).proposal.id;
    expect((await confirm(owner, agent.id, id)).status).toBe(200);
    await app.agentPort.finish(ticket, { status: "done" }, null, { inputChars: plan.inputChars, outputChars: text.length });
    expect((await runsOf(conv)).at(-1)).toMatchObject({ status: "queued", confirms: true });
    gateway.reply(SAID);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(callsHere().at(-1)!.system.includes(CONFIRMED_LINE)).toBe(true);
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it("the owner writing first: the confirmation gives way (cancelled) and the message gets an ordinary reply; a failure ends quietly", async () => {
    const a = await proposed();
    expect((await confirm(a.owner, a.agent.id, a.id)).status).toBe(200);
    gateway.reply("好的。");
    expect((await say(a.owner, a.conv, "谢谢")).status).toBe(201);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await runsOf(a.conv)).slice(-2)).toEqual([
      { status: "cancelled", error: null, confirms: true },
      { status: "done", error: null, confirms: false },
    ]);

    const b = await proposed();
    expect((await confirm(b.owner, b.agent.id, b.id)).status).toBe(200);
    gateway.fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await runsOf(b.conv)).at(-1)).toEqual({ status: "cancelled", error: null, confirms: true });
  });
});

// Fix round, review #7: what the owner confirmed is what the card and the model show afterwards.
describe("修改后确认 is what stays", () => {
  it("the edited persona, intro, field, 称呼 and 关于你 (an item removed) are kept on the proposal: the reloaded card and the model's later context show them", async () => {
    const { owner, agent, conv, id } = await proposed();
    const edit = { persona: "你叫书虫，说话很短。", intro: "读书笔记小帮手", field: "读书", appellation: "青青", about: [ITEMS[1]!] };
    expect((await confirm(owner, agent.id, id, edit)).status).toBe(200);
    await setAside();
    const card = (await fromAgent(owner, conv, agent.id)).find((m) => m.proposal?.id === id).proposal;
    expect(card).toEqual({ id, status: "confirmed", persona: edit.persona, intro: edit.intro, field: edit.field, appellation: "青青", about: [ITEMS[1]] });
    gateway.reply("好的。");
    expect((await say(owner, conv, "我们继续吧")).status).toBe(201);
    expect(await app.agentWorker.runOnce()).toBe(true);
    const shown = callsHere().at(-1)!.messages.flatMap((m) => m.parts.map((p) => (p.type === "text" ? p.text : ""))).join("\n");
    expect(shown).toContain(`<af-persona>${edit.persona}</af-persona>`);
    expect(shown).toContain("<af-intro>读书笔记小帮手</af-intro>");
    expect(shown).toContain("<af-call>青青</af-call>");
    expect(shown).toContain(ITEMS[1]);
    expect(shown).not.toContain(ITEMS[0]);
    expect(shown).not.toContain(PERSONA);
  });

  it("an untouched 称呼 suggestion never overwrites the 称呼 its owner set in the profile after the card was made: the profile's is kept, and the answer and the card say so", async () => {
    const { owner, agent, conv, id } = await proposed();
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { ownerAppellation: "老师" })).status).toBe(200);
    const res = await confirm(owner, agent.id, id);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ownerAppellation: "老师", keptAppellation: "老师" });
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.ownerAppellation).toBe("老师");
    const card = (await fromAgent(owner, conv, agent.id)).find((m) => m.proposal?.id === id).proposal;
    expect(card).toMatchObject({ status: "confirmed", appellation: "阿青", keptAppellation: "老师" });
    await setAside();

    // Edited on the card, the owner's latest word is the card's: it is set.
    const b = await proposed();
    expect((await api(app, b.owner, "PATCH", `/api/agents/${b.agent.id}`, { ownerAppellation: "老师" })).status).toBe(200);
    const edited = await confirm(b.owner, b.agent.id, b.id, { appellation: "青青" });
    expect(edited.json.ownerAppellation).toBe("青青");
    expect(edited.json).not.toHaveProperty("keptAppellation");
  });
});

// Fix round, review #8: an item that will not be written is said so, never dropped unsaid.
describe("关于你 by the memory writer's own rules", () => {
  it("an item the writer refuses (a link) is not written; the confirm's answer and the card name it; the others are written", async () => {
    const { owner, agent, conv, id } = await proposed();
    const res = await confirm(owner, agent.id, id, { about: ["我在 example.org 发文章", ITEMS[1]!] });
    expect(res.status).toBe(200);
    expect(res.json.notKept).toEqual([{ text: "我在 example.org 发文章", why: "rule" }]);
    expect(texts(await listOwnerNotes(db, owner.id))).toEqual([ITEMS[1]]);
    const card = (await fromAgent(owner, conv, agent.id)).find((m) => m.proposal?.id === id).proposal;
    expect(card.notKept).toEqual([{ text: "我在 example.org 发文章", why: "rule" }]);
  });

  it("what the room's limits leave out is named too (why: full)", async () => {
    const memory = app.deps.config.memory as { roomNotes?: number };
    const before = memory.roomNotes;
    memory.roomNotes = 1;
    try {
      const { owner, agent, id } = await proposed();
      const res = await confirm(owner, agent.id, id);
      expect(res.status).toBe(200);
      expect(res.json.notKept).toEqual([{ text: ITEMS[1], why: "full" }]);
      expect(texts(await listOwnerNotes(db, owner.id))).toEqual([ITEMS[0]]);
    } finally {
      memory.roomNotes = before;
    }
  });

  it("an item already there word for word is no loss: not written again, not named", async () => {
    const a = await proposed();
    expect((await confirm(a.owner, a.agent.id, a.id, { about: [ITEMS[0]!] })).json).not.toHaveProperty("notKept");
    await setAside();
    const second = await mustCreateAgent(app, a.owner, { model: FAST, persona: "", name: "书虫三号" });
    await answered(a.owner, second.conversationId, proposal());
    const again = (await lastFromAgent(a.owner, second.conversationId, second.id)).proposal.id;
    expect((await confirm(a.owner, second.id, again)).json).not.toHaveProperty("notKept");
    expect(texts(await listOwnerNotes(db, a.owner.id))).toEqual(ITEMS);
  });

  it("the instruction says where the items go as 使用共用的“关于我” says: the shared 关于我, or the Agent's own memory", async () => {
    const off = await owned({ sharedNotes: false });
    await answered(off.owner, off.conv, "你好！");
    const system = callsHere().at(-1)!.system;
    expect(system).toContain("主人确认后，它们会记进你自己的记忆。");
    expect(system).not.toContain("「关于我」");
  });
});

// Fix round, review #3: one check for "may carry a card", shared by prompting, the re-ask and posting.
describe("which replies may carry a card", () => {
  // (Security review S2, finding 1: the block it wrote streamed to its owner — charged as a reply; only a run nothing of which reached its
  // owner is forgiven.)
  it("a confirmation's reply is told no proposal rules; a bare block it writes is no card, is not asked again, and posts nothing (charged: it streamed)", async () => {
    const { owner, agent, conv, id } = await proposed();
    expect((await confirm(owner, agent.id, id)).status).toBe(200);
    const before = callsHere().length;
    gateway.reply(proposal({ said: "" }).trim(), { usage: { inputTokens: 300, outputTokens: 200 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(callsHere().length - before).toBe(1);
    const call = callsHere()[before]!;
    expect(call.system).not.toContain("设定提议的写法");
    expect(call.system).not.toContain("<af-");
    expect(call.system).not.toContain("主人让你根据对话更新或修改人格设定时");
    expect(call.system.endsWith(`\n\n${CONFIRMED_LINE}`)).toBe(true);
    // Nothing new: the card it answered is the last message, and no proposal was made.
    expect((await lastFromAgent(owner, conv, agent.id)).proposal).toMatchObject({ id, status: "confirmed" });
    expect((await db.query("select count(*)::int as n from persona_proposals where agent_id = $1", [agent.id])).rows[0].n).toBe(1);
    expect((await runsOf(conv)).at(-1)).toEqual({ status: "cancelled", error: null, confirms: true });
    const u = (await db.query("select u.cost_micro::text as cost, u.forgiven_micro::text as forgiven from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1 and r.confirms", [conv])).rows[0];
    expect(u).toEqual({ cost: "700", forgiven: "0" });
  });

  it("a confirmation's words with a block after them: the words are posted, the block dropped (no card)", async () => {
    const { owner, agent, conv, id } = await proposed();
    expect((await confirm(owner, agent.id, id)).status).toBe(200);
    gateway.reply(`好了，新设定已经生效。\n${proposal({ said: "" }).trim()}`);
    expect(await app.agentWorker.runOnce()).toBe(true);
    const reply = await lastFromAgent(owner, conv, agent.id);
    expect([reply.text, reply.proposal ?? null]).toEqual(["好了，新设定已经生效。", null]);
  });

  it("the rule itself: only an ordinary reply of the owner's own lane in the Agent's own conversation", () => {
    const ordinary = { greets: false, confirms: false, errand_id: null, lane: "own", told: false };
    expect(mayPropose(ordinary, true)).toBe(true);
    expect(mayPropose(ordinary, false)).toBe(false);
    for (const not of [{ greets: true }, { confirms: true }, { errand_id: "e1" }, { lane: "others" }, { lane: "proactive" }, { told: true }]) {
      expect([not, mayPropose({ ...ordinary, ...not }, true)]).toEqual([not, false]);
    }
  });
});

describe("the persona aid after the new set-up (scripted judge)", () => {
  // The judge scores a sentence about the owner's life high and one that only says who the Agent is low, as the calibrated question does.
  const OWNER_FACT = "主人在一家书店工作。";
  const score = (state: string) => ({ persona_fact: state.includes(OWNER_FACT) || state.includes("书店") ? 0.87 : 0.05 });
  const aid = () => app.noteJudge.runOnce();
  const cards = async (conv: string) =>
    (await db.query("select seq from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'persona_fact'", [conv])).rowCount;

  it("a persona confirmed from a proposal whose owner facts went to 关于你 says only who the Agent is: no card; one that held an owner fact gets one", async () => {
    await db.query("update agents set persona_checked_version = persona_version");
    judge.answer(score);
    const now = await proposed();
    expect((await confirm(now.owner, now.agent.id, now.id)).status).toBe(200);
    expect(await aid()).toBe(2);
    expect(judge.calls.map((c) => c.state.split("\n")[0])).toEqual(["句子：你叫书虫，是一个帮忙整理读书笔记的助手。", "句子：你说话简短、温和。"]);
    expect(await cards(now.conv)).toBe(0);
    // What it learned of the owner is in 关于我, not in the persona.
    expect(texts(await listOwnerNotes(db, now.owner.id))).toEqual(ITEMS);
    await setAside();

    // The old shape: the same fact written into the persona is carded.
    judge.calls.splice(0);
    const old = await proposed({}, proposal({ about: [], persona: `${PERSONA}${OWNER_FACT}` }).replace(/<af-about>\n\n<\/af-about>\n/u, ""));
    expect((await confirm(old.owner, old.agent.id, old.id)).status).toBe(200);
    expect(await aid()).toBe(3);
    expect(await cards(old.conv)).toBe(1);
  });
});
