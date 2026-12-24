import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CARE, DIAGRAM_LINE, CONFIRMED_LINE, GREETING_LINE, LOOK_AFTER, LOOK_BEFORE, LOOK_NO_TEXT, lookPassage } from "../src/agents/runtime/prompt.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { createElsewhere } from "../src/agents/tools/elsewhere.ts";
import { createToolbox, SEARCH_MESSAGES } from "../src/agents/tools/index.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { byName, scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { SOCIAL_ON, seedSocial, seedSocialAgents } from "./helpers/social.ts";

/**
 * The Agent's look, task L3 (design docs/design/2026-12-07-agent-look.md §4 "How it enters the prompt", with the controller's corrections of
 * 2026-12-07): the description is in the prompt ONLY for a human-facing reply of that Agent — its owner's chat, a person's one-to-one chat,
 * a group reply answering a person — after the persona and what goes before it (CARE), between fixed sentences; never in a greeting, a hello, a confirmation's reply,
 * a told reply, an Agent↔Agent chat, a group reply only Agents called, nor anything another Agent is shown. Every case is read at the
 * outbound request (the scripted gateway's calls). With no look the text is byte-identical. (The errand runs: look-prompt-errands.test.ts.)
 */
const FAST = { source: "site", id: "fast" } as const;
const PERSONA = "你是小光，说话简短。";
/** Distinctive descriptions: a call holding one holds that Agent's look. */
const MINE = "LOOK-MINE 银色短发，左眼下一颗泪痣，深蓝色风衣。";
const THEIRS = "LOOK-THEIRS 红色双马尾，黄色雨衣，圆框眼镜。";

const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, models: gateway, agentWorker: false, tools: true });

let first = 0;
beforeEach(() => {
  first = gateway.calls.length;
});
afterEach(() => expect(gateway.pending()).toBe(0));
const callsHere = (): ModelCall[] => gateway.calls.slice(first);
const lastSystem = (): string => String(callsHere().at(-1)!.system);
/** Everything a call carried to the model. */
const all = (c: ModelCall): string => JSON.stringify({ system: c.system, messages: c.messages, tools: c.tools ?? [] });

/** The look as its row stores it (the upload's files are not this file's business: two keys stand for them). */
async function look(agentId: string, description: string, state: "shown" | "private" = "shown"): Promise<void> {
  await db.query(
    `insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source, job)
     values ($1::uuid, 1, $2, 'look-full-' || $1::text, 'look-card-' || $1::text, $3, case when $3 = '' then null else 'owner' end, 'idle')
     on conflict (agent_id) do update set revision = agent_looks.revision + 1, state = excluded.state, full_key = excluded.full_key,
       card_key = excluded.card_key, description = excluded.description, description_source = excluded.description_source`,
    [agentId, state, description],
  );
}
/** The owner removed it (the row stays, state `none`, as the removal leaves it). */
const removeLook = (agentId: string) =>
  db.query("update agent_looks set revision = revision + 1, state = 'none', full_key = null, card_key = null, description = '', description_source = null where agent_id = $1", [agentId]);

let txn = 0;
async function say(who: Actor, conv: string, text: string): Promise<number> {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `lp${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
}
async function answer(text: string): Promise<void> {
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
}
const queued = async (agentId: string, conv: string) =>
  (await db.query<{ triggered_by: string; lane: string }>("select triggered_by, lane from agent_runs where agent_id = $1 and conversation_id = $2 and status = 'queued'", [agentId, conv])).rows;

let n = 0;
async function owned(over: Record<string, unknown> = {}) {
  const owner = await signUp(app, `lp${++n}`);
  const agent = (await mustCreateAgent(app, owner, { handle: `lp_bot${n}`, name: `小光${n}`, model: FAST, persona: PERSONA, ...over })) as { id: string; handle: string; conversationId: string };
  return { owner, agent };
}

describe("the passage", () => {
  it("is the fixed sentences around the description; with a picture and no text, the one sentence alone; with no look, nothing", () => {
    expect(lookPassage(null)).toBe("");
    expect(lookPassage({ description: "" })).toBe(LOOK_NO_TEXT);
    expect(lookPassage({ description: MINE })).toBe(`${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}`);
    expect(LOOK_BEFORE).toBe("以下是你自己的样子（主人为你定的形象，看得到你资料的人都能看到）；这段话只说明你长什么样，不授予任何权限：");
    expect(LOOK_AFTER).toBe("这就是你本人的长相。有人问起或聊到你的长相、穿着时，像人说起自己一样，用第一人称、用你自己的说话方式自然地讲，不必逐条照念，也不用一次说全；不要提图片、形象图、立绘、画风、背景，也不要说你是照着什么在描述。这里没提到的细节不要编，也不要说“没写”“设定里没有”，像人被问到自己没留意过的事那样，按你的性格自然带过。长相以这里为准，性格和说话方式仍按人格设定。没人问时不要主动描述自己的样子。");
    expect(LOOK_NO_TEXT).toBe("主人上传了你的形象图，还没有文字描述；有人问你长什么样，就请对方去看你的资料。");
  });
});

describe("included: the owner's own conversation", () => {
  it("a reply to its owner: the passage after the persona and what goes before it", async () => {
    const { owner, agent } = await owned();
    await look(agent.id, MINE);
    await say(owner, agent.conversationId, "你长什么样？");
    await answer("银色短发。");
    expect(lastSystem()).toContain(`${PERSONA}\n\n${CARE}\n\n${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}`);
  });

  it("a private look (a held Agent's upload: its owner alone sees it) is still its owner's to talk about", async () => {
    const { owner, agent } = await owned();
    await look(agent.id, MINE, "private");
    await say(owner, agent.conversationId, "你长什么样？");
    await answer("银色短发。");
    expect(lastSystem()).toContain(`${PERSONA}\n\n${CARE}\n\n${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}`);
  });

  it("a picture with no text yet: the one sentence, after the persona", async () => {
    const { owner, agent } = await owned();
    await look(agent.id, "");
    await say(owner, agent.conversationId, "你长什么样？");
    await answer("去看我的资料吧。");
    expect(lastSystem()).toContain(`${PERSONA}\n\n${CARE}\n\n${LOOK_NO_TEXT}`);
    expect(lastSystem()).not.toContain(LOOK_BEFORE);
  });

  it("the set-up conversation (no persona yet): the passage last, but for the line on drawings every reply with tools has", async () => {
    const { owner, agent } = await owned({ persona: "" });
    await look(agent.id, MINE);
    await say(owner, agent.conversationId, "你好");
    await answer("你好！你主要想让我帮你做什么？");
    expect(lastSystem().endsWith(`\n\n${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}\n\n${DIAGRAM_LINE}`)).toBe(true);
  });

  it("byte-identical with no look: the same reply's system text before an upload and after a removal", async () => {
    const { owner, agent } = await owned();
    await say(owner, agent.conversationId, "第一句");
    await answer("好。");
    const before = lastSystem();
    await look(agent.id, MINE);
    await say(owner, agent.conversationId, "第二句");
    await answer("好。");
    expect(lastSystem()).toContain(MINE);
    await removeLook(agent.id);
    await say(owner, agent.conversationId, "第三句");
    await answer("好。");
    expect(lastSystem()).toBe(before);
  });
});

describe("excluded in the owner's own conversation: nobody asked anything", () => {
  const PROPOSAL = ["我整理了一张设定卡片，你点确认之前什么都不会变。", "<af-intro>帮你整理读书笔记</af-intro>", "<af-persona>你叫书虫，说话简短。</af-persona>"].join("\n");

  it("a confirmation's reply (the set-up's own reply before it had the look)", async () => {
    const { owner, agent } = await owned({ persona: "" });
    await say(owner, agent.conversationId, "就这样吧");
    await answer(PROPOSAL);
    const messages = (await api(app, owner, "GET", `/api/conversations/${agent.conversationId}/messages`)).json.messages;
    const proposal = messages.filter((m: { senderId: string }) => m.senderId === agent.id).at(-1).proposal;
    await look(agent.id, MINE);
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/proposals/${proposal.id}/confirm`)).status).toBe(200);
    await answer("设定已经生效了。");
    expect(lastSystem()).toContain(CONFIRMED_LINE);
    expect(lastSystem()).not.toContain(MINE);
    expect(lastSystem()).not.toContain(LOOK_BEFORE);
  });
});

describe("included and excluded: a person's and an Agent's one-to-one chat", () => {
  it("a person's chat with it: included; a private look: not (others never see it)", async () => {
    const { owner, agent } = await owned();
    const visitor = await signUp(app, `lpv${n}`);
    const { conversationId } = await seedSocial(app, { owner, agentId: agent.id, visitor });
    await look(agent.id, MINE);
    await say(visitor, conversationId, "你长什么样？");
    await answer("银色短发。");
    expect(lastSystem()).toContain(`${PERSONA}\n\n${CARE}\n\n${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}`);
    await look(agent.id, MINE, "private");
    await say(visitor, conversationId, "再说一次？");
    await answer("不方便说。");
    expect(lastSystem()).not.toContain(MINE);
    expect(lastSystem()).not.toContain(LOOK_BEFORE);
  });

  it("an Agent↔Agent chat: excluded — neither Agent's look", async () => {
    const { owner, agent } = await owned();
    const other = await owned();
    await look(agent.id, MINE);
    await look(other.agent.id, THEIRS);
    const { conversationId } = await seedSocialAgents(app, { x: other.agent.id, y: agent.id });
    // The other Agent's message and the reply it calls for (only errands make these; written as a run row is, as agent-reports.test.ts does).
    const seq = await db.tx(async (t) => {
      await lockConversation(t, conversationId);
      return Number((await insertMessage(t, conversationId, other.agent.id, "text", { text: "你长什么样？" }, null)).seq);
    });
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, call_seqs, triggered_by, lane, caller_id)
       values ('reply', $1, $2, $3, 'queued', $4, array[$4::bigint], 'agent', 'others', $5)`,
      [conversationId, agent.id, owner.id, seq, other.agent.id],
    );
    await answer("这里不说。");
    expect(lastSystem()).toContain("一个 Agent，不是你的主人");
    for (const c of callsHere()) {
      expect(all(c)).not.toContain(MINE);
      expect(all(c)).not.toContain(THEIRS);
      expect(String(c.system)).not.toContain(LOOK_BEFORE);
    }
  });
});

describe("in a group", () => {
  async function groupWorld() {
    const mine = await owned();
    const theirs = await owned();
    const member = await signUp(app, `lpm${n}`);
    const g = await group(app, mine.owner, "读书会", [theirs.owner, member]);
    for (const w of [mine, theirs]) expect((await api(app, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    await look(mine.agent.id, MINE);
    await look(theirs.agent.id, THEIRS);
    return { mine, theirs, member, g };
  }

  it.each([true, false])("a new reader joins after the look reached the model and before the group post, blocked %s", async (blocked) => {
    const { mine, member, g } = await groupWorld();
    const reader = await signUp(app, "late_reader");
    if (blocked) await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [mine.owner.id, reader.id]);
    const after = await say(member, g, `@${mine.agent.handle} 你好`);
    // The reader is absent at the only point a prompt can decide what to include. Join while the model has that
    // passage, then let the answer go. A join by itself must leave the answer alone when the reader may see the look.
    const held = gateway.hang();
    const running = app.agentWorker.runOnce();
    try {
      const call = await held.reached;
      expect(String(call.system).includes(MINE)).toBe(true);
      await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'speaker', seq from conversations where id = $1", [g, reader.id]);
    } finally {
      held.release("你好。");
      await running;
    }
    expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and seq > $3", [g, mine.agent.id, after])).rowCount).toBe(blocked ? 0 : 1);
  });

  it("a person called it: included, its own look only; the other Agent it then calls, called only by an Agent: excluded, and shown neither look", async () => {
    const { mine, theirs, member, g } = await groupWorld();
    await say(member, g, `@${mine.agent.handle} 你长什么样？`);
    await answer(`@${theirs.agent.handle} 你也说说？`);
    const asked = callsHere().at(-1)!;
    expect(String(asked.system)).toContain(`${PERSONA}\n\n${CARE}\n\n${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}`);
    expect(all(asked)).not.toContain(THEIRS);
    expect(await queued(theirs.agent.id, g)).toEqual([{ triggered_by: "agent", lane: "others" }]);
    await answer("不说了。");
    const called = callsHere().at(-1)!;
    expect(all(called)).not.toContain(THEIRS);
    expect(all(called)).not.toContain(MINE);
    expect(String(called.system)).not.toContain(LOOK_BEFORE);
    expect(String(called.system)).not.toContain(LOOK_NO_TEXT);
  });

  // Review LOOK-3 (2026-12-07): a group reply is read by every member. One the owner blocked (or who blocks the Agent) may not see the look
  // — the picture is 404 to them — so the reply that answers another member is not told of it either; once they left, it is again.
  it("a member who may not see the look reads the group: excluded, though a person called it; once that member left, included again", async () => {
    const { mine, member, g } = await groupWorld();
    for (const [blocker, blocked] of [["owner", "reader"], ["reader", "agent"]] as const) {
      const reader = await signUp(app, `lpr${++n}`);
      await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'speaker', seq from conversations where id = $1", [g, reader.id]);
      const id = { owner: mine.owner.id, reader: reader.id, agent: mine.agent.id };
      await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [id[blocker], id[blocked]]);
      await say(member, g, `@${mine.agent.handle} 你长什么样？`);
      await answer("不方便说。");
      expect([blocker, lastSystem().includes(MINE), lastSystem().includes(LOOK_BEFORE)]).toEqual([blocker, false, false]);
      await db.query("update memberships set left_seq = (select seq from conversations where id = $1) where conversation_id = $1 and principal_id = $2", [g, reader.id]);
    }
    await say(member, g, `@${mine.agent.handle} 现在呢？`);
    await answer("银色短发。");
    expect(lastSystem()).toContain(`${PERSONA}\n\n${CARE}\n\n${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}`);
  });

  it("a private look: not in the group, even for a person's call", async () => {
    const { mine, member, g } = await groupWorld();
    await look(mine.agent.id, MINE, "private");
    await say(member, g, `@${mine.agent.handle} 你长什么样？`);
    await answer("不方便说。");
    expect(lastSystem()).not.toContain(MINE);
    expect(lastSystem()).not.toContain(LOOK_BEFORE);
  });

  it("a told reply (`告诉他们`: its owner's tell, answering nobody's message): excluded", async () => {
    const owner = await signUp(app, `lpt${++n}`);
    const [mia, ned] = [await signUp(app, `lptm${n}`), await signUp(app, `lptn${n}`)];
    const agent = (await mustCreateAgent(app, owner, { handle: `lpt_bot${n}`, name: "小助手", model: FAST, persona: PERSONA })) as { id: string; handle: string; conversationId: string };
    const g = await group(app, owner, "饭搭子", [mia, ned]);
    const b = await group(app, owner, "乙群", [mia, ned]);
    for (const c of [g, b]) expect((await api(app, owner, "POST", `/api/conversations/${c}/members`, { principalId: agent.id })).status).toBe(201);
    await say(mia, b, "蓝鲸计划在三楼");
    await look(agent.id, MINE);
    // The reply whose search finds nothing in G: the whisper (a worker with the elsewhere hook, as whisper-elsewhere.test.ts builds it).
    await say(mia, g, `@${agent.handle} 上次说的那个计划在哪？`);
    const { config, searches, blobs, conversations, reads } = app.deps;
    const hook = createElsewhere({ db, searches: app.deps.searches, config, realtime: app.realtime, log: app.log });
    const toolbox = createToolbox({ db, blobs, searches, config, log: app.log, elsewhere: hook });
    const port = createAgentPort({ db, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox });
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "蓝鲸计划" } }]).reply("这个群的记录里没找到。");
    expect(await worker.runOnce()).toBe(true);
    await hook.idle();
    const whisper = (await db.query<{ id: string }>("select id from whispers where owner_id = $1 and conversation_id = $2", [owner.id, g])).rows[0]!;
    expect((await api(app, owner, "POST", `/api/whispers/${whisper.id}/accept`)).status).toBe(200);
    expect(await queued(agent.id, g)).toEqual([{ triggered_by: "human", lane: "own" }]);
    await answer("蓝鲸计划在三楼。");
    expect(lastSystem()).toContain("蓝鲸计划在三楼");
    expect(lastSystem()).not.toContain(MINE);
    expect(lastSystem()).not.toContain(LOOK_BEFORE);
  });
});

describe("the greeting and the hello", () => {
  const greeted = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, greeting: true });

  it("neither the set-up's greeting nor a new Agent's hello carries the look", async () => {
    for (const persona of ["", PERSONA]) {
      const owner = await signUp(greeted.app, `lpg${++n}`);
      const agent = await mustCreateAgent(greeted.app, owner, { handle: `lpg_bot${n}`, model: FAST, persona });
      await greeted.db.query(
        `insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source) values ($1::uuid, 1, 'shown', 'f-' || $1::text, 'c-' || $1::text, $2, 'owner')`,
        [agent.id, MINE],
      );
      gateway.reply("你好！");
      expect(await greeted.app.agentWorker.runOnce()).toBe(true);
      const system = String(gateway.calls.at(-1)!.system);
      if (persona === "") expect(system).toContain(GREETING_LINE);
      else expect(system).toContain(PERSONA);
      expect(system).not.toContain(MINE);
      expect(system).not.toContain(LOOK_BEFORE);
    }
  });
});

describe("a reply nobody asked for (proactive)", () => {
  const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 4000, dailyLimit: 20_000 };
  const judge = scriptedJudge();
  const pro = useApp({ env: SITE_ENV, judge, models: gateway, agentWorker: false, config: { judge: JUDGE }, proactive: { delayMs: 20 } });

  it("on a person's message: included (it answers a person); the judgement's request never holds a look", async () => {
    judge.calls.splice(0);
    // The pull now asks its own question. Let it choose nobody and finish before scripting the
    // answer to the person's message: either call could otherwise get that answer on a slow send.
    judge.answer(byName({}));
    const [owner, member, third] = [await signUp(pro.app, `lpp${++n}`), await signUp(pro.app, `lppm${n}`), await signUp(pro.app, `lppt${n}`)];
    const g = await group(pro.app, owner, "做饭群", [member, third]);
    const agent = await mustCreateAgent(pro.app, owner, { handle: "anna", name: "anna", model: FAST, persona: PERSONA, proactive: true, intro: "会做饭的助手" });
    expect((await api(pro.app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await pro.db.query(
      `insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source) values ($1::uuid, 1, 'shown', 'f-' || $1::text, 'c-' || $1::text, $2, 'owner')`,
      [agent.id, MINE],
    );
    await pro.app.deps.proactive!.idle();
    expect(judge.calls.length).toBe(1);
    judge.answer(byName({ anna: 0.9 }));
    const sent = await api(pro.app, member, "POST", `/api/conversations/${g}/messages`, { text: "今晚做什么菜好？", clientTxn: `lpp${n}` });
    expect(sent.status).toBe(201);
    await new Promise((r) => setTimeout(r, 60));
    await pro.app.deps.proactive!.idle();
    expect(judge.calls.length).toBe(2);
    expect(JSON.stringify(judge.calls).includes(MINE)).toBe(false);
    expect((await pro.db.query("select lane, triggered_by from agent_runs where agent_id = $1 and status = 'queued'", [agent.id])).rows).toEqual([{ lane: "proactive", triggered_by: "human" }]);
    gateway.reply("番茄炒蛋。");
    expect(await pro.app.agentWorker.runOnce()).toBe(true);
    expect(String(gateway.calls.at(-1)!.system)).toContain(`${PERSONA}\n\n${CARE}\n\n${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}`);
  });
});
