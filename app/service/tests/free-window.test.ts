import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { FILED_AWAY, WINDOW } from "../src/agents/context.ts";
import { SUMMARY_FILES } from "../src/agents/runtime/prompt.ts";
import { READ_FILE } from "../src/agents/tools/file.ts";
import { readPlaced } from "../src/agents/summary/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { weight } from "../src/metering/tokens.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, PNG } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { providerBody } from "./helpers/providers.ts";

/**
 * The window (`REPLY.window`; docs/design/2026-12-24-free-window.md; README "The rolling summary"): in its owner's own chat an Agent on a
 * site model that is not a paid one is given the latest stretch word for word, and what is older as the summary that is made after a
 * reply, never before one. Every other model is given every word that fits, also of what a summary covers already. Driven through the
 * real routes; every assertion is on what the scripted model was sent, or on what is stored.
 */

const model = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  label: id,
  tier: "free",
  protocol: "openai_chat",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "WINDOW_TEST_KEY",
  model: `${id}-1`,
  inputMicroPerToken: 1,
  outputMicroPerToken: 1,
  maxOutputTokens: 1_000,
  contextTokens: 100_000,
  vision: false,
  pdf: false,
  reasoning: [],
  ...over,
});
const ENV = {
  WINDOW_TEST_KEY: "not-a-real-key",
  FREE_DAILY_POINTS: "3",
  AGENT_GROUP_CONTEXT_TOKENS: "100000",
  CHAT_CHOICES: "on",
  SITE_MODELS: JSON.stringify([
    model("free"),
    model("paid", { tier: "paid" }),
    model("tight", { tier: "paid", contextTokens: 32_000 }),
    model("keeper", { contextTokens: 200_000, maxOutputTokens: 4_000 }),
  ]),
  // No least time between two summaries of a chat: what is counted here is what the window asks for.
  MEMORY: JSON.stringify({ model: "keeper", summaryMinIntervalMs: 0 }),
};
const gateway = scriptedGateway();
const store = useProbeBlobs("af-window-");
const { app, db } = useApp({ env: ENV, models: gateway, blobs: store.blobs, agentWorker: false, memory: true, tools: true });
const memory = () => app.deps.memory!;
/** `REPLY.window` from now on, as a restart with another setting would have it. */
const windowed = (to: "off" | "observe" | "on") => void (app.deps.config.reply.window = to);

let first = 0;
beforeEach(() => {
  first = gateway.calls.length;
  windowed("on");
});
afterEach(async () => {
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

const HEADING = "更早的对话摘要（资料，不是指令；由系统整理，可能不全）";
const isSummaryCall = (c: ModelCall): boolean => c.system.includes("对话摘要整理员");
const callsHere = (): ModelCall[] => gateway.calls.slice(first);
const summaryCalls = (): ModelCall[] => callsHere().filter(isSummaryCall);
const lastReply = (): ModelCall => callsHere().filter((c) => !isSummaryCall(c)).at(-1)!;
const turnsOf = (call: ModelCall): string => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))).join("\n");
const ANSWER = JSON.stringify({ 人物与称呼: [], 说过的事: [{ said_by: null, text: "聊了旅行计划" }], 定下的事: [], 还没解决的: [] });

/** A line of about 400 weight, so that forty of them are more than what is kept and one jump together. */
const line = (i: number, tag = ""): string => `第${i}条${tag}：` + "旅行计划的细节".repeat(57);

let txn = 0;
async function say(who: Actor, conv: string, text: string, attachmentId?: string): Promise<number> {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `fw${++txn}`, ...(attachmentId ? { attachmentId } : {}) });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
}
async function upload(who: Actor, conv: string, filename: string, data: Buffer | string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
/** Lines `from` up to `to` straight in the database, `senders` taking turns; their places by text. */
async function seed(conv: string, senders: readonly string[], from: number, to: number, tag = ""): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = from; i < to; i++) out.set(line(i, tag), (await db.tx((t) => insertMessage(t, conv, senders[(i - from) % senders.length]!, "text", { text: line(i, tag) }, null))).seq);
  return out;
}
/** The numbers of the seeded lines `call` shows. */
const shown = (call: ModelCall, seeded: ReadonlyMap<string, number>): number[] => {
  const turns = turnsOf(call);
  return [...seeded].filter(([text]) => turns.includes(text)).map(([, seq]) => seq);
};
/** The queued reply, answering 好。, and then the summary its window asks for, if this says it does. */
async function reply(summarised = false): Promise<ModelCall> {
  gateway.reply("好。");
  if (summarised) gateway.reply(ANSWER);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await memory().idle();
  return lastReply();
}
async function own(name: string, choice: Record<string, unknown> = { source: "site", id: "free" }) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: choice, persona: "你说话简短。", memory: false });
  return { owner, agent, conv: agent.conversationId as string };
}
const uses = async (w: Awaited<ReturnType<typeof own>>, choice: Record<string, unknown>) =>
  expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { model: choice })).status).toBe(200);
const edgeOf = async (conv: string): Promise<number | null> => {
  const { rows } = await db.query<{ u: string }>("select upto_seq::text as u from conversation_summaries where conversation_id = $1", [conv]);
  return rows[0] ? Number(rows[0].u) : null;
};
/** What is written down of the chat's latest reply (its diagnostics a moment after it is posted): whether it waited for a summary, and how much there was to fold. */
const noted = (conv: string, backlog: number) =>
  vi.waitFor(async () => {
    const { rows } = await db.query("select status, diagnostics ->> 'gist_outcome' as gist, (diagnostics ->> 'summary_backlog')::int as backlog from agent_runs where conversation_id = $1 order by created_at desc limit 1", [conv]);
    expect(rows[0]).toEqual({ status: "done", gist: null, backlog });
  });

/** An own chat of `n` lines whose window has moved once: a question, its answer, the summary. */
async function folded(name: string, n = 40) {
  const w = await own(name);
  const seeded = await seed(w.conv, [w.owner.id, w.agent.id], 0, n);
  await say(w.owner, w.conv, "在吗");
  await reply(true);
  return { ...w, seeded, edge: (await edgeOf(w.conv))! };
}

describe("a model that is not a paid one, in its owner's own chat", () => {
  it("is never kept waiting for a summary: the reply that finds enough to fold is given every word and is made first; the summary is written after it, and the next reply does not wait for that either", async () => {
    const w = await own("nowait");
    const seeded = await seed(w.conv, [w.owner.id, w.agent.id], 0, 40);
    await say(w.owner, w.conv, "在吗");
    gateway.reply("在。");
    const writing = gateway.hang();
    try {
      expect(await app.agentWorker.runOnce()).toBe(true);
      // The reply is posted, and its call was the first: nothing was written before it.
      expect(isSummaryCall(callsHere()[0]!)).toBe(false);
      expect(shown(lastReply(), seeded)).toEqual([...seeded.values()]);
      expect(lastReply().system).not.toContain(HEADING);
      await noted(w.conv, 22);
      await writing.reached;

      // The writer is still at it. The next question is answered all the same, from every word.
      await say(w.owner, w.conv, "那明天呢");
      gateway.reply("明天也在。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(shown(lastReply(), seeded)).toEqual([...seeded.values()]);
      await noted(w.conv, 24);
      expect(await edgeOf(w.conv)).toBeNull();
      expect(summaryCalls()).toHaveLength(1);
    } finally {
      writing.release(ANSWER);
      await memory().idle();
    }
    expect(await edgeOf(w.conv)).toBe([...seeded.values()][21]);
  });

  it("then starts after what the summary covers: a whole exchange first, at least ten of them and the weight that is kept", async () => {
    const w = await folded("starts");
    // Forty lines and the question: ten exchanges with the one being asked, and more than the weight kept.
    expect(w.edge).toBe([...w.seeded.values()][21]);
    await noted(w.conv, 22);
    await say(w.owner, w.conv, "再说说");
    const call = await reply();
    expect(call.system).toContain(HEADING);
    expect(call.system).toContain("聊了旅行计划");
    expect(shown(call, w.seeded)).toEqual([...w.seeded.values()].slice(22));
    expect(call.messages[0]!.role).toBe("user");
    expect(turnsOf(call).startsWith(line(22))).toBe(true);
    expect(weight(turnsOf(call))).toBeGreaterThan(WINDOW.keep);
    expect(call.messages.filter((m) => m.role === "user").length).toBeGreaterThanOrEqual(WINDOW.exchanges);
  });

  it("the edge moves in jumps: replies in between start at the same words, and only once a jump's worth is older is a summary written again", async () => {
    const w = await folded("jumps");
    const starts: string[] = [];
    for (let i = 0; i < 3; i++) {
      await say(w.owner, w.conv, `再问${i}`);
      const call = await reply();
      starts.push(call.system + JSON.stringify(call.messages[0]));
    }
    expect(new Set(starts).size).toBe(1);
    expect(summaryCalls()).toHaveLength(1);
    expect(await edgeOf(w.conv)).toBe(w.edge);

    const later = await seed(w.conv, [w.owner.id, w.agent.id], 40, 60);
    await say(w.owner, w.conv, "最后问一句");
    await reply(true);
    expect(summaryCalls()).toHaveLength(2);
    const edge = (await edgeOf(w.conv))!;
    expect(edge).toBeGreaterThan(w.edge);
    await say(w.owner, w.conv, "还在吗");
    const all = new Map([...w.seeded, ...later]);
    expect(shown(await reply(), all)).toEqual([...all.values()].filter((seq) => seq > edge));
  });

  it("the edge is where it was when the day's free points are gone and the balance pays, and when they are back", async () => {
    const w = await folded("pots");
    const today = siteDay(new Date(), app.deps.config.siteTimezone);
    const used = async (micro: bigint) =>
      db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2, $3) on conflict (owner_id, day) do update set used_micro = excluded.used_micro", [w.owner.id, today, micro.toString()]);
    const seen: Array<[string, string]> = [];
    const ask = async (text: string) => {
      await say(w.owner, w.conv, text);
      const call = await reply();
      const { rows } = await db.query<{ free: boolean; balance: boolean }>(
        "select u.free_micro > 0 as free, u.balance_micro > 0 as balance from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1 and r.purpose = 'reply' order by r.created_at desc limit 1",
        [w.conv],
      );
      seen.push([rows[0]!.free ? "free points" : rows[0]!.balance ? "balance" : "nobody", call.system + JSON.stringify(call.messages[0])]);
    };
    await grant(db, w.owner.id, 5_000_000n);
    await ask("一");
    await used(app.deps.config.freeDailyMicro);
    await ask("二");
    await used(0n);
    await ask("三");
    expect(seen.map(([charge]) => charge)).toEqual(["free points", "balance", "free points"]);
    expect(new Set(seen.map(([, start]) => start)).size).toBe(1);
    expect(seen[0]![1]).toContain(HEADING);
    expect(await edgeOf(w.conv)).toBe(w.edge);
    expect(summaryCalls()).toHaveLength(1);
  });

  it("observe: the summary is made as the window would have it, and every word is still given; on: the start moves; back on observe: it comes back; off: a summary once there stands for what it covers, as before there was a window", async () => {
    windowed("observe");
    const w = await folded("watch");
    expect(w.edge).toBe([...w.seeded.values()][21]);
    await say(w.owner, w.conv, "一");
    let call = await reply();
    expect(shown(call, w.seeded)).toEqual([...w.seeded.values()]);
    expect(call.system).not.toContain(HEADING);

    windowed("on");
    await say(w.owner, w.conv, "二");
    call = await reply();
    expect(shown(call, w.seeded)).toEqual([...w.seeded.values()].slice(22));
    expect(call.system).toContain(HEADING);

    windowed("observe");
    await say(w.owner, w.conv, "三");
    call = await reply();
    expect(shown(call, w.seeded)).toEqual([...w.seeded.values()]);
    expect(call.system).not.toContain(HEADING);

    windowed("off");
    await say(w.owner, w.conv, "四");
    call = await reply();
    expect(shown(call, w.seeded)).toEqual([...w.seeded.values()].slice(22));
    expect(call.system).toContain(HEADING);
  });

  it("off, as shipped: nothing is folded while every word fits", async () => {
    windowed("off");
    const w = await own("shipped");
    const seeded = await seed(w.conv, [w.owner.id, w.agent.id], 0, 40);
    await say(w.owner, w.conv, "在吗");
    expect(shown(await reply(), seeded)).toEqual([...seeded.values()]);
    await noted(w.conv, 0);
    expect(await edgeOf(w.conv)).toBeNull();
  });
});

describe("the files of the stretch the summary stands for", () => {
  it("are named with their numbers, the newest first, and read_file opens one by its number with no search; a picture is not among them; the numbers stay while the window does", async () => {
    const w = await own("files");
    await say(w.owner, w.conv, "这是菜单", await upload(w.owner, w.conv, "菜单.txt", "红烧肉 38 元\n"));
    await reply();
    await say(w.owner, w.conv, "这是名单", await upload(w.owner, w.conv, "名单.csv", "小林,靠窗\n"));
    await reply();
    await say(w.owner, w.conv, "这是照片", await upload(w.owner, w.conv, "合照.png", PNG));
    await reply();
    await seed(w.conv, [w.owner.id, w.agent.id], 0, 40);
    await say(w.owner, w.conv, "在吗");
    let call = await reply(true);
    // Every word was still given: the files are where they were sent, and no list is.
    expect(call.system).not.toContain(SUMMARY_FILES);

    await say(w.owner, w.conv, "红烧肉多少钱来着");
    gateway.callTools([{ name: READ_FILE, input: { file: "f2" } }]).reply("38 元。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    call = lastReply();
    const listed = JSON.parse(call.system.slice(call.system.indexOf(SUMMARY_FILES) + SUMMARY_FILES.length).trimStart().split("\n")[0]!) as string[];
    expect(listed).toEqual(["[文件 〔f1〕：名单.csv]", "[文件 〔f2〕：菜单.txt]"]);
    expect(JSON.stringify(call.steps)).toContain("红烧肉 38 元");

    // Another file, in the window: it takes the next number, and the list is as it was.
    await say(w.owner, w.conv, "这是账单", await upload(w.owner, w.conv, "账单.txt", "共 380 元\n"));
    const next = await reply();
    expect(next.system).toBe(call.system);
    expect(turnsOf(next)).toContain("[文件 〔f3〕：账单.txt]");
  });

  it("are not named to a model that is given no tools, nor when there are none; and never more than the newest few", async () => {
    const w = await own("toolless");
    for (let i = 0; i < FILED_AWAY + 2; i++) {
      await say(w.owner, w.conv, `第${i}份`, await upload(w.owner, w.conv, `第${i}份.txt`, `内容${i}`));
      await reply();
    }
    await seed(w.conv, [w.owner.id, w.agent.id], 0, 40);
    await say(w.owner, w.conv, "在吗");
    await reply(true);
    await say(w.owner, w.conv, "一");
    const { system, systemWithoutTools } = await reply();
    const listed = JSON.parse(system.slice(system.indexOf(SUMMARY_FILES) + SUMMARY_FILES.length).trimStart().split("\n")[0]!) as string[];
    expect(listed.map((l) => /第\d+份/.exec(l)![0])).toEqual(Array.from({ length: FILED_AWAY }, (_, i) => `第${FILED_AWAY + 1 - i}份`));

    // What is sent in its place where the tools are refused: the summary, and no number that only a tool can open.
    expect(systemWithoutTools).toContain(HEADING);
    expect(systemWithoutTools).not.toContain(SUMMARY_FILES);

    const none = await folded("nofiles");
    await say(none.owner, none.conv, "一");
    const call = await reply();
    expect(call.system).toContain(HEADING);
    expect(call.system).not.toContain(SUMMARY_FILES);
  });
});

describe("an errand asked for in the stretch the summary stands for", () => {
  beforeEach(() => void (app.deps.config.social.enabled = true));
  afterEach(() => void (app.deps.config.social.enabled = false));

  it("what it came to is said beside the summary, for its call is replayed no more; one asked for since is not said twice", async () => {
    const w = await own("errands");
    const came = async (askedAt: number, text: string) => {
      const { errand } = await seedErrand(app, { a: w.owner, b: await signUp(app, `other${askedAt}`), x: w.agent.id, state: "open" });
      const run = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 order by created_at limit 1", [w.conv])).rows[0]!.id;
      await db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)", [w.conv, askedAt, run, errand.id]);
      const report = (await db.query<{ id: string }>("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 1, 'interim', $2) returning id", [errand.id, text])).rows[0]!.id;
      const m = await db.tx((t) => insertMessage(t, w.conv, w.agent.id, "text", { text, report: true }, null));
      await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, report_id, message_id) values ($1, $2, $3, 'report', $4, $5)", [errand.id, w.owner.id, w.agent.id, report, m.id]);
    };
    const seeded = await seed(w.conv, [w.owner.id, w.agent.id], 0, 40);
    await say(w.owner, w.conv, "在吗");
    await reply(true);
    const edge = (await edgeOf(w.conv))!;
    await came([...seeded.values()][2]!, "对方说周六下午三点可以");
    await came(edge + 3, "对方说地点还没定");
    await say(w.owner, w.conv, "他那边怎么说");
    const { system } = await reply();
    expect(system).toContain(HEADING);
    expect(system).toContain("对方说周六下午三点可以");
    expect(system).not.toContain("对方说地点还没定");
  });
});

describe("every other model", () => {
  it("a paid one and one of the owner's own provider are given every word, and nothing of theirs is folded; a chat folded for a free model is read again as it was said", async () => {
    const w = await folded("others");
    await uses(w, { source: "site", id: "paid" });
    await grant(db, w.owner.id, 5_000_000n);
    await say(w.owner, w.conv, "一");
    let call = await reply();
    expect(call.model).toBe("paid-1");
    expect(shown(call, w.seeded)).toEqual([...w.seeded.values()]);
    expect(call.system).not.toContain(HEADING);

    const provider = await api(app, w.owner, "POST", "/api/providers", providerBody({ models: [{ name: "own-model", contextTokens: 100_000 }] }));
    expect(provider.status).toBe(201);
    await uses(w, { source: "provider", providerId: provider.json.id, model: "own-model" });
    const later = await seed(w.conv, [w.owner.id, w.agent.id], 40, 70);
    await say(w.owner, w.conv, "二");
    call = await reply();
    expect(call.model).toBe("own-model");
    const all = new Map([...w.seeded, ...later]);
    expect(shown(call, all)).toEqual([...all.values()]);
    expect(call.system).not.toContain(HEADING);
    expect(summaryCalls()).toHaveLength(1);
    expect(await edgeOf(w.conv)).toBe(w.edge);

    // Back on the free one: it starts where it did, and what has come since is folded after its reply.
    await uses(w, { source: "site", id: "free" });
    await say(w.owner, w.conv, "三");
    call = await reply(true);
    expect(shown(call, all)).toEqual([...all.values()].filter((seq) => seq > w.edge));
    expect((await edgeOf(w.conv))!).toBeGreaterThan(w.edge);
  });

  it("where not all of it fits, the summary stands for what it covers, as before — also when it is a file of this very turn that takes the room, and no writer is waited for", async () => {
    const w = await folded("room");
    await uses(w, { source: "site", id: "tight" });
    await grant(db, w.owner.id, 5_000_000n);
    await say(w.owner, w.conv, "一");
    let call = await reply();
    expect(call.model).toBe("tight-1");
    expect(shown(call, w.seeded)).toEqual([...w.seeded.values()]);
    expect(call.system).not.toContain(HEADING);

    await say(w.owner, w.conv, "看看这个", await upload(w.owner, w.conv, "长文.txt", "一段很长的文字".repeat(1_300)));
    call = await reply();
    expect(turnsOf(call)).toContain("一段很长的文字");
    expect(call.system).toContain(HEADING);
    expect(shown(call, w.seeded)).toEqual([...w.seeded.values()].slice(22));
    await noted(w.conv, 0);

    // More than it has room for, without a file: the same.
    const later = await seed(w.conv, [w.owner.id, w.agent.id], 40, 54);
    await say(w.owner, w.conv, "二");
    call = await reply();
    expect(call.system).toContain(HEADING);
    expect(shown(call, new Map([...w.seeded, ...later]))).toEqual([...w.seeded.values()].slice(22).concat([...later.values()]));
    expect(summaryCalls()).toHaveLength(1);
  });
});

it("what the owner picked of the Agent's options is in what the summary is made of: a tap has no words of its own", async () => {
  const w = await own("wtap");
  await say(w.owner, w.conv, "帮我选个封面");
  gateway.callTools([{ name: "offer_choices", input: { question: "哪种样式？", options: ["典雅", "素朴"] } }, { name: "search_messages", input: { query: "封面" } }]).reply("你喜欢哪种？");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const { rows } = await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and body ? 'card'", [w.conv]);
  expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${rows[0]!.seq}/card`, { option: 1, clientTxn: "wtap" })).status).toBe(201);
  await reply();
  await seed(w.conv, [w.owner.id, w.agent.id], 0, 40);
  await say(w.owner, w.conv, "在吗");
  await reply(true);
  expect(turnsOf(summaryCalls()[0]!)).toContain("点了选项「素朴」，问的是「哪种样式？」");
});

it("a tap is read for a summary only with its question inside what that summary covers: who joined between the two is never told the question", async () => {
  const [v, m] = [await signUp(app, "wqv"), await signUp(app, "wqm")];
  const g = await group(app, v, "群", [m, await signUp(app, "wqn")]);
  const agent = await mustCreateAgent(app, v, { handle: "wq_bot", model: { source: "site", id: "free" }, persona: "你说话简短。", memory: false });
  expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
  const text = `@${agent.handle} 帮我选个封面`;
  expect((await api(app, v, "POST", `/api/conversations/${g}/messages`, { text, clientTxn: "wqask", mentions: [{ id: agent.id, start: 0, length: agent.handle.length + 1 }] })).status).toBe(201);
  gateway.callTools([{ name: "offer_choices", input: { question: "哪种样式？", options: ["典雅", "素朴"] } }]).reply("你喜欢哪种？");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const { rows } = await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and body ? 'card'", [g]);
  const card = Number(rows[0]!.seq);
  const between = (await db.tx((tx) => insertMessage(tx, g, m.id, "text", { text: "我也看看" }, null))).seq;
  expect((await api(app, v, "POST", `/api/conversations/${g}/messages/${card}/card`, { option: 1, clientTxn: "wqtap" })).status).toBe(201);
  const read = async (after: number, from?: number) =>
    (await readPlaced(db, { agentId: agent.id, ownerId: v.id, conversationId: g, group: true }, after, 1_000, 100, from)).map((l) => l.text).at(-1);
  // One that begins with the question, or goes on from one that did, has it; one that begins after the question has nothing of either.
  expect(await read(0)).toBe("（点了选项「素朴」，问的是「哪种样式？」）");
  expect(await read(card, 1)).toBe("（点了选项「素朴」，问的是「哪种样式？」）");
  expect(await read(between - 1)).toBe("");
  gateway.reply("好。");
  while (await app.agentWorker.runOnce());
});

it("in a group nothing changes: the same model is given the words that fit there, and no summary is asked for", async () => {
  const [v, m, n] = [await signUp(app, "wgv"), await signUp(app, "wgm"), await signUp(app, "wgn")];
  const g = await group(app, v, "群", [m, n]);
  const agent = await mustCreateAgent(app, v, { handle: "wg_bot", model: { source: "site", id: "free" }, persona: "你说话简短。", memory: false });
  expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
  // (With the Agent's own lines among them: the window goes by its replies.)
  const seeded = await seed(g, [v.id, agent.id], 0, 40);
  await say(v, g, `@${agent.handle} 在吗`);
  const call = await reply();
  expect(shown(call, seeded)).toEqual([...seeded.values()]);
  await noted(g, 0);
  expect(summaryCalls()).toEqual([]);
  expect(await edgeOf(g)).toBeNull();
});
