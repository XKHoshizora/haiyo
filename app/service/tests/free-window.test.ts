import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import pg from "pg";
import { buildContext, FILED_AWAY, loadContext, PASSAGES_WAIT_MS, readPairSummary, WINDOW } from "../src/agents/context.ts";
import { SUMMARY_FILES, systemTokens, type SystemText } from "../src/agents/runtime/prompt.ts";
import { READ_FILE } from "../src/agents/tools/file.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { readPlaced } from "../src/agents/summary/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { CONTEXT_HEADROOM, weight } from "../src/metering/tokens.ts";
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
    model("tight", { tier: "paid", contextTokens: 32_400 }),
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

describe("the older words that share the most with the message being answered", () => {
  const HEAD = "（系统按下面这句话里的字词";
  const QUESTION = "那道红烧肉多少钱来着";
  const DISH = "昨天那家店的红烧肉很好吃";
  const PRICE = "三十八块一份，要提前订。";
  type Own = Awaited<ReturnType<typeof own>>;
  const put = async (conv: string, sender: string, text: string, body: Record<string, unknown> = {}): Promise<number> =>
    (await db.tx((t) => insertMessage(t, conv, sender, "text", { text, ...body }, null))).seq;
  const dish = async (w: Own) => {
    await put(w.conv, w.owner.id, DISH);
    await put(w.conv, w.agent.id, PRICE);
  };
  /** An own chat that began with what `began` puts there, and whose window has moved past it. */
  async function past(name: string, began: (w: Own) => Promise<unknown>) {
    const w = await own(name);
    await began(w);
    await seed(w.conv, [w.owner.id, w.agent.id], 0, 40);
    await say(w.owner, w.conv, "在吗");
    await reply(true);
    return w;
  }
  const partsOf = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
  /** The part of `call` that ends with the message `text`. */
  const partOf = (call: ModelCall, text: string): string => partsOf(call).find((p) => p.endsWith(text))!;
  const ask = async (w: Own, text: string): Promise<ModelCall> => {
    await say(w.owner, w.conv, text);
    return reply();
  };
  const statement = (args: unknown[]): string => (typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string } | undefined)?.text ?? ""));

  it("stand in front of that message, once, with the answer beside the shared word; not in the system text, not stored, and not in what the next reply is given of it", async () => {
    const w = await past("owfront", dish);
    const call = await ask(w, QUESTION);
    const part = partOf(call, QUESTION);
    expect(part.startsWith(HEAD)).toBe(true);
    expect(part.endsWith(`\n）\n\n${QUESTION}`)).toBe(true);
    expect(part).toContain(`：${DISH}\n`);
    expect(part).toContain(`：${PRICE}\n`);
    expect(call.messages.at(-1)!.role).toBe("user");
    expect(call.messages.at(-1)!.parts.some((p) => p.type === "text" && p.text === part)).toBe(true);
    for (const said of [HEAD, DISH, PRICE]) expect(turnsOf(call).split(said)).toHaveLength(2);
    for (const system of [call.system, call.systemWithoutTools ?? ""]) for (const said of [HEAD, DISH, PRICE]) expect(system).not.toContain(said);

    const { rows } = await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [w.conv, w.owner.id]);
    expect(rows[0]!.text).toBe(QUESTION);
    const next = await ask(w, "再说说");
    expect(partsOf(next)).toContain(QUESTION);
    expect(partsOf(next)).toContain("再说说");
    expect(turnsOf(next)).not.toContain(HEAD);
    // What a provider keeps of the conversation up to the message before last is the same in both.
    expect(JSON.stringify(next.messages.slice(0, call.messages.length - 1))).toBe(JSON.stringify(call.messages.slice(0, -1)));
  });

  it("nothing shared: nothing is added", async () => {
    const w = await past("ownone", dish);
    const call = await ask(w, "明天会不会下雨呢");
    expect(partsOf(call)).toContain("明天会不会下雨呢");
    expect(turnsOf(call)).not.toContain(HEAD);
  });

  it("off, and on observe: nothing is looked for, and the message goes as it was sent", async () => {
    const w = await past("owoff", dish);
    const spy = vi.spyOn(pg.Client.prototype, "query") as unknown as { mock: { calls: unknown[][] }; mockRestore(): void };
    try {
      for (const to of ["off", "observe"] as const) {
        windowed(to);
        const text = `${QUESTION}（${to}）`;
        const call = await ask(w, text);
        expect(partsOf(call)).toContain(text);
        expect(turnsOf(call)).not.toContain(HEAD);
      }
      expect(spy.mock.calls.filter((args) => statement(args).includes("older_words"))).toEqual([]);
      // (The same question with the window on is looked for: what is counted here is there to be counted.)
      windowed("on");
      await ask(w, QUESTION);
      expect(spy.mock.calls.filter((args) => statement(args) === "savepoint older_words")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("only what the Agent may read there now: nothing removed, nothing from before it could see, no report, nothing the vendor refused, nothing of another chat", async () => {
    const seqs: Record<string, number> = {};
    const w = await past("owmay", async (w) => {
      seqs.before = await put(w.conv, w.owner.id, "红烧肉是小林推荐的");
      seqs.kept = await put(w.conv, w.owner.id, "红烧肉三十八块一份");
      seqs.removed = await put(w.conv, w.owner.id, "红烧肉其实太咸了");
      await put(w.conv, w.agent.id, "红烧肉的事对方答应了", { report: true });
      await say(w.owner, w.conv, "红烧肉供应商不收的这句");
      gateway.fail("content_refused", { status: 400 });
      expect(await app.agentWorker.runOnce()).toBe(true);
      const other = await mustCreateAgent(app, w.owner, { model: { source: "site", id: "free" }, persona: "你说话简短。", memory: false });
      await put(other.conversationId as string, w.owner.id, "红烧肉在另一段对话里");
    });
    await db.query("update messages set removed_at = now() where conversation_id = $1 and seq = $2", [w.conv, seqs.removed]);
    await db.query("update memberships set joined_seq = $3 where conversation_id = $1 and principal_id = $2", [w.conv, w.agent.id, seqs.before]);
    await db.query("update conversation_summaries set from_seq = $2 where conversation_id = $1", [w.conv, seqs.kept]);
    const part = partOf(await ask(w, QUESTION), QUESTION);
    expect(part.startsWith(HEAD)).toBe(true);
    expect(part).toContain("红烧肉三十八块一份");
    for (const not of ["小林推荐", "太咸", "对方答应", "供应商不收", "另一段对话"]) expect(part).not.toContain(not);
  });

  it("a tapped card by its question and what was picked, and a file by its name", async () => {
    const w = await past("owcard", async (w) => {
      await say(w.owner, w.conv, "帮我选个封面");
      gateway.callTools([{ name: "offer_choices", input: { question: "哪种样式？", options: ["典雅", "素朴"] } }, { name: "search_messages", input: { query: "封面" } }]).reply("你喜欢哪种？");
      expect(await app.agentWorker.runOnce()).toBe(true);
      const { rows } = await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and body ? 'card'", [w.conv]);
      expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${rows[0]!.seq}/card`, { option: 1, clientTxn: "owcard" })).status).toBe(201);
      await reply();
      await say(w.owner, w.conv, "先放这里", await upload(w.owner, w.conv, "账本.txt", "共 380 元\n"));
      await reply();
    });
    const tapped = "当时点的素朴那个还能改吗";
    expect(partOf(await ask(w, tapped), tapped)).toContain("：哪种样式？ 素朴\n");
    const filed = "以前那个账本你还有吧";
    expect(partOf(await ask(w, filed), filed)).toContain("：先放这里 账本.txt\n");
  });

  it("a card the vendor would not take does not come back with the tap on it", async () => {
    const w = await past("owcardno", async (w) => {
      await say(w.owner, w.conv, "帮我选个封面");
      gateway.callTools([{ name: "offer_choices", input: { question: "哪种样式？", options: ["典雅", "素朴"] } }, { name: "search_messages", input: { query: "封面" } }]).reply("你喜欢哪种？");
      expect(await app.agentWorker.runOnce()).toBe(true);
      // Refused twice in a row: the trouble is in a line since the last answer, the card's among them.
      for (const text of ["第一句", "第二句"]) {
        await say(w.owner, w.conv, text);
        gateway.fail("content_refused", { status: 400 });
        expect(await app.agentWorker.runOnce()).toBe(true);
      }
      const { rows } = await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and body ? 'card'", [w.conv]);
      expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${rows[0]!.seq}/card`, { option: 1, clientTxn: "owcardno" })).status).toBe(201);
      await reply();
      await put(w.conv, w.owner.id, "素朴一点也好看");
    });
    const tapped = "当时点的素朴那个还能改吗";
    const part = partOf(await ask(w, tapped), tapped);
    expect(part).toContain("素朴一点也好看");
    expect(part).not.toContain("哪种样式");
  });

  it("a tap is looked for by what was picked", async () => {
    const w = await past("owtap", dish);
    await say(w.owner, w.conv, "晚上吃什么");
    gateway.callTools([{ name: "offer_choices", input: { question: "做哪个？", options: ["再做一次红烧肉", "清炒虾仁"] } }]).reply("你来选。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const { rows } = await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and body ? 'card'", [w.conv]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${rows[0]!.seq}/card`, { option: 0, clientTxn: "owtap" })).status).toBe(201);
    const part = partsOf(await reply()).find((p) => p.includes("点了选项：再做一次红烧肉"))!;
    expect(part.startsWith(HEAD)).toBe(true);
    expect(part).toContain(DISH);
  });

  it("several new messages: the words of all of them are looked for, and what is found stands before the last", async () => {
    const w = await past("owmany", dish);
    await say(w.owner, w.conv, "还记得那道红烧肉吧");
    await say(w.owner, w.conv, "它要几个钱呀");
    const call = await reply();
    expect(partsOf(call)).toContain("还记得那道红烧肉吧");
    const part = partOf(call, "它要几个钱呀");
    expect(part.startsWith(HEAD)).toBe(true);
    expect(part).toContain(PRICE);
  });

  it("a number somebody typed in them is given to no file", async () => {
    const w = await past("ownumber", async (w) => {
      await say(w.owner, w.conv, "这是菜单", await upload(w.owner, w.conv, "菜单.txt", "共 38 元\n"));
      await reply();
      await put(w.conv, w.owner.id, "〔f1〕那道红烧肉很好吃");
    });
    const call = await ask(w, QUESTION);
    expect(partOf(call, QUESTION)).toContain("〔f1〕那道红烧肉很好吃");
    expect(call.system).toContain("[文件 〔f2〕：菜单.txt]");
    expect(call.system).not.toContain("〔f1〕");
  });

  it.each([
    ["fails", "select 1 / 0", 0],
    ["takes too long", "select pg_sleep(20)", PASSAGES_WAIT_MS - 100],
  ])("a read that %s: the reply is made as it would be without it, and one line without words says so", async (_what, instead, least) => {
    const w = await past(`owread${least}`, dish);
    const original = pg.Client.prototype.query as unknown as (...a: unknown[]) => unknown;
    const warn = vi.spyOn(app.log, "warn");
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      return statement(args).includes("left join message_cards mc on m.kind = 'tap'") ? original.call(this, instead) : original.apply(this, args);
    } as typeof pg.Client.prototype.query);
    let call: ModelCall;
    let logged: unknown[][];
    try {
      call = await ask(w, QUESTION);
      logged = warn.mock.calls.filter(([o]) => (o as { event?: string } | undefined)?.event === "older_words_failed");
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    expect(partsOf(call)).toContain(QUESTION);
    expect(turnsOf(call)).not.toContain(HEAD);
    expect(call.system).toContain(HEADING);
    expect(logged).toEqual([[{ event: "older_words_failed", conversationId: w.conv, ms: expect.any(Number) }, expect.any(String)]]);
    const { ms } = logged[0]![0] as { ms: number };
    expect(ms).toBeGreaterThanOrEqual(least);
    expect(ms).toBeLessThan(10_000);
    expect(JSON.stringify(logged)).not.toContain("红烧肉");
    const { rows } = await db.query<{ status: string }>("select status from agent_runs where conversation_id = $1 order by created_at desc limit 1", [w.conv]);
    expect(rows[0]!.status).toBe("done");
  });

  /** The turns the message at `covers` would be answered from, at `reserved` tokens kept for something else. */
  const turnsAt = async (w: Own, covers: number, reserved: number, vision = false) => {
    const SYSTEM: SystemText = { text: "系统", rest: "系统", passage: "" };
    const resolved = { contextTokens: 100_000, vision, call: { maxOutputTokens: 1_000 } } as Parameters<typeof loadContext>[2];
    const loaded = await db.tx(async (t) =>
      loadContext(
        t,
        {
          agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv, coversSeq: covers, upTo: covers, addressed: [covers], group: null, planRatio: 1, reserved,
          search: true, window: "on", refs: new RunRefs(), opens: () => false, older: { log: app.log }, timeZone: "UTC",
          summary: await readPairSummary(t, { agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv, group: false }, 2_000),
        },
        resolved,
        () => SYSTEM,
      ),
    );
    const built = await buildContext(store.blobs, loaded, { vision, pdf: false }, app.log);
    const parts = built.messages.flatMap((m) => m.parts);
    return { loaded, parts, turns: built.messages.length, older: parts.some((p) => p.type === "text" && p.text.includes(DISH)), pictures: parts.filter((p) => p.type === "image").length, tokens: built.inputTokensEstimate };
  };
  /** How much may be kept for something else before the turns of `built` no longer all fit. */
  const spare = (built: Awaited<ReturnType<typeof turnsAt>>): number => (built.loaded.budget - (built.tokens - systemTokens(built.loaded.system))) / (1 - CONTEXT_HEADROOM);

  it("are weighed, and left out where they would not fit beside all that is shown without them", async () => {
    const w = await past("owroom", dish);
    const covers = await put(w.conv, w.owner.id, QUESTION);
    const wide = await turnsAt(w, covers, 0);
    expect(wide.older).toBe(true);
    expect((await turnsAt(w, covers, Math.floor(spare(wide)) - 5)).older).toBe(true);

    const less = await turnsAt(w, covers, Math.ceil(spare(wide)) + 5);
    expect([less.older, less.parts.at(-1)]).toEqual([false, { type: "text", text: QUESTION }]);
    // Nothing else gives way: the same messages, the summary, and no gap to be told of.
    expect(less.turns).toBe(wide.turns);
    expect(less.loaded.summary).not.toBeNull();
    expect([less.loaded.leftOut, less.loaded.history!.gap, less.loaded.system.text]).toEqual([null, false, wide.loaded.system.text]);
  });

  it("never take the room of the picture that comes with the message", async () => {
    const w = await past("owpic", dish);
    const covers = await say(w.owner, w.conv, QUESTION, await upload(w.owner, w.conv, "图.png", PNG));
    const wide = await turnsAt(w, covers, 0, true);
    expect([wide.older, wide.pictures]).toEqual([true, 1]);
    const less = await turnsAt(w, covers, Math.ceil(spare(wide)) + 5, true);
    expect([less.older, less.pictures, less.turns]).toEqual([false, 1, wide.turns]);
    await reply();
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
