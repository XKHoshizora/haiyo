import { afterEach, describe, expect, it } from "vitest";
import { formatPoints, nextSiteMidnight } from "../src/accounts/store.ts";
import { dateWords } from "../src/accounts/zone.ts";
import { DRAW_OWNER_ONLY, DRAW_RULES } from "../src/agents/runtime/prompt.ts";
import {
  GENERATE_IMAGE,
  generateImageTool,
  IMAGE_ALREADY,
  IMAGE_MADE,
  IMAGE_NOT_MADE,
  IMAGE_NOT_MADE_ASK,
  IMAGE_NO_POINTS_GROUP,
  IMAGE_PROMPT_LONG,
  IMAGE_STILL_DRAWING,
  IMAGE_UNAVAILABLE,
  IMAGE_VAULT,
  imageNoPoints,
  imageRefused,
  vaultHit,
} from "../src/agents/tools/image.ts";
import { SEARCH_MESSAGES } from "../src/agents/tools/index.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import type { ImageEngine, ImageOutcome } from "../src/images/engine.ts";
import { PROGRESS_EVERY_MS } from "../src/images/pipeline.ts";
import { notReady } from "../src/images/settings.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * Pictures in chat, T4 — the tool (design 2026-12-07 §3, §4, §5, §7), on the real port, toolbox, worker and database, with the scripted
 * chat model and a FAKE image engine (no vendor is ever called): who is offered `generate_image`, the vault guard, one picture per
 * owner message, what the model is told and what the owner alone is shown, and a picture that is a reply by itself — posted and
 * charged once however the reply ends.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const sites = JSON.parse(SITE_ENV.SITE_MODELS);
const SITE_MODELS = JSON.stringify([...sites, { ...sites[1], id: "drawing", model: "deepseek-v4-pro", reasoning: ["max"] }]);
const ENV = { ...SITE_ENV, SITE_MODELS, FREE_DAILY_POINTS: "20", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify(IMAGES) };

/** The fake engine: what it answers next (default: a picture), every prompt it was sent, and the progress it reports (default none, as today's). */
const vendor = { answer: null as ImageOutcome | null, prompts: [] as string[], progress: [] as number[], during: null as (() => Promise<void>) | null };
const engine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate(prompt, o) {
    vendor.prompts.push(prompt);
    await vendor.during?.();
    // (Its reports as a vendor would send them: apart by more than the pause between two that are said, images/pipeline.ts.)
    for (const [i, p] of vendor.progress.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, PROGRESS_EVERY_MS + 20));
      o.onProgress?.(p);
    }
    return vendor.answer ?? { kind: "made", bytes: await plainPng(64, 48) };
  },
};
const gateway = scriptedGateway();
const lines: string[] = [];
/**
 * A judgement model for a picture's questions only (no `JUDGE` settings: nothing else asks it): in a group it says a description
 * carries none of the other members' words — the check fails closed, so without an answer nothing would be drawn there —, and it
 * answers nothing else (no portrait agreed or offered, which of several pictures unjudged), as with no judgement model at all.
 */
const judge = scriptedJudge();
judge.answer(() => ({ foreign: 0.02 }));
const { app, db } = useApp({ env: ENV, models: gateway, judge, agentWorker: false, tools: true, imageEngine: engine, logStream: { write: (line) => void lines.push(line) } });

afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
  vendor.answer = null;
  vendor.prompts.length = 0;
  vendor.progress = [];
  vendor.during = null;
  lines.length = 0;
  // (The gateway keeps every call of the file: each test reads its own from 0.)
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
const PROMPT = "一只在雨里的橘猫，水彩风格";
let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `it${++txn}`, ...extra });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
const draw = (prompt = PROMPT, text = "好的，我来画。") => gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt } }], { text });
const toolNames = (call: ModelCall) => (call.tools ?? []).map((t) => t.name);
/** The output of the `n`th tool result the call `call` was handed (its last step's by default). */
const resultOf = (call: ModelCall, n = 0, step = (call.steps ?? []).length - 1) => (call.steps ?? [])[step]!.results[n]!.output as Record<string, string>;
const fromAgent = async (owner: Actor, conv: string, agentId: string): Promise<any[]> =>
  (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: any) => m.senderId === agentId);
const records = async (conv: string) => (await db.query("select state, trigger_seq::int as seq, refusal_class, (free_micro + balance_micro)::text as charged, subject from image_generations where conversation_id = $1 order by created_at", [conv])).rows;
const freeUsed = async (ownerId: string) => (await db.query<{ used: string }>("select coalesce(sum(used_micro), 0)::text as used from free_usage where owner_id = $1", [ownerId])).rows[0]!.used;
const runOf = async (conv: string) => (await db.query("select status, error from agent_runs where conversation_id = $1 order by created_at desc limit 1", [conv])).rows[0];
/**
 * Nothing left of the owner's points for a picture (FREE_DAILY_POINTS 20, no balance): the day's allowance used up but for one
 * micro-point, which the reply's own hold takes when it starts — so its picture finds nothing (owner's ruling 2026-12-12: a picture
 * finding anything left is drawn on it).
 */
const pointsGone = (ownerId: string) =>
  db.query(
    "insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, 19999999) on conflict (owner_id, day) do update set used_micro = excluded.used_micro",
    [ownerId],
  );

describe("a draft that typed the old attachment label", () => {
  const imitation = "[图片：按主人的话「再来一张」画的]";

  it("gets one chance to draw with the same history and tools and posts only the drawing and the new answer", async () => {
    const owner = await signUp(app, "it_redraft");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "thinker" } });
    const conv = agent.conversationId as string;
    await grant(db, owner.id, 100_000_000n);
    await say(owner, conv, "画一张");
    draw(PROMPT, "").reply("第一张");
    await app.agentWorker.runOnce();
    await say(owner, conv, "再来一张");
    gateway.reply(`${imitation}\n草稿`, { chunkSize: 1 });
    draw(PROMPT, "").reply("第二张");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const calls = gateway.calls.slice(2);
    expect(calls.length).toBe(3);
    const [first, again, last] = calls;
    expect(toolNames(again!).includes(GENERATE_IMAGE) && JSON.stringify(again!.tools) === JSON.stringify(first!.tools)).toBe(true);
    expect(again!.messages === first!.messages && !again!.steps && !again!.toolChoice).toBe(true);
    expect(again!.system.startsWith(first!.system) && again!.system.slice(first!.system.length).includes(GENERATE_IMAGE)).toBe(true);
    expect(JSON.stringify(again).includes(imitation)).toBe(false);
    expect(last!.system === first!.system && last!.steps?.length === 1).toBe(true);
    const posted = await fromAgent(owner, conv, agent.id);
    expect(posted.length === 2 && posted[1].text === "第二张" && posted[1].attachment?.inline === true).toBe(true);
    expect((await records(conv)).filter((r) => r.state === "captured").length).toBe(2);
    expect((await runOf(conv)).status).toBe("done");
  });

  it("reports that no picture was made after two labels alone and accepts the owner's ordinary retry", async () => {
    const { owner, agent, conv } = await owned("it_label_only");
    await say(owner, conv, PROMPT);
    gateway.reply(imitation).reply(imitation);
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(2);
    expect((await fromAgent(owner, conv, agent.id)).length).toBe(0);
    expect((await records(conv)).length).toBe(0);
    expect(await runOf(conv)).toEqual({ status: "failed", error: "picture_not_made" });
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: await latestRunId(db, conv) })).status).toBe(201);
  });

  it("keeps the second draft's words alone when it insists, even across kinds of attachment", async () => {
    const { owner, agent, conv } = await owned("it_insists");
    await say(owner, conv, "再来一张");
    gateway.reply(imitation).reply("开头\n[图片 〔f12〕：你画的一张图]\n[你发的文件：表.csv]\n结尾");
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(2);
    const posted = await fromAgent(owner, conv, agent.id);
    expect(posted.length === 1 && posted[0].text === "开头\n结尾" && !posted[0].attachment && !posted[0].attachments).toBe(true);
    expect((await records(conv)).length).toBe(0);
    expect((await runOf(conv)).status).toBe("done");
  });
});

describe("the owner asks for a picture", () => {
  it("in their own conversation: the tool is offered, its first words go out at once, the picture lands on the reply and is charged once; the model is told it cannot see it", async () => {
    const { owner, agent, conv } = await owned("it_own");
    const seq = await say(owner, conv, "画一只淋雨的橘猫");
    draw();
    gateway.reply("画好了，一只在雨里的橘猫。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // Offered, with its rules; nothing says "owner only".
    expect(toolNames(gateway.calls[0]!)).toContain(GENERATE_IMAGE);
    for (const rule of DRAW_RULES) expect(gateway.calls[0]!.system).toContain(rule);
    expect(gateway.calls[0]!.system).not.toContain(DRAW_OWNER_ONLY);
    // The vendor was asked once, with the model's description and nothing else.
    expect(vendor.prompts).toEqual([PROMPT]);
    // What the model was told: the picture's number in the run and that it cannot see it.
    expect(resultOf(gateway.calls[1]!)).toEqual({ picture: expect.stringMatching(/^〔f\d+〕$/), note: IMAGE_MADE });
    const [ack, reply] = await fromAgent(owner, conv, agent.id);
    expect(ack).toMatchObject({ text: "好的，我来画。", ack: true });
    expect(ack.attachment).toBeUndefined();
    expect(reply).toMatchObject({ kind: "text", text: "画好了，一只在雨里的橘猫。", attachment: { name: "图片.webp", inline: true, mime: "image/webp" } });
    expect(reply.via).toMatchObject({ picture: { points: "6" } });
    expect(reply.cites).toBeUndefined();
    expect(reply.pictureNote).toBeUndefined();
    expect(await records(conv)).toEqual([{ state: "captured", seq, refusal_class: null, charged: "6000000", subject: "画一只淋雨的橘猫" }]);
    expect(await runOf(conv)).toEqual({ status: "done", error: null });
    // The picture's 6 points, and the reply's own tokens: the picture is not in the reply's usage record.
    const usage = (await db.query("select (free_micro + balance_micro)::text as charged from usage_records where owner_id = $1", [owner.id])).rows[0];
    expect(BigInt(await freeUsed(owner.id))).toBe(6_000_000n + BigInt(usage.charged));
    // The bytes are served to the owner.
    expect((await app.inject({ method: "GET", url: `/api/attachments/${reply.attachment.id}`, headers: { cookie: owner.cookie } })).statusCode).toBe(200);
    // Nothing of the description, the owner's words or the model's is logged.
    expect(lines.join("\n")).not.toMatch(/橘猫|水彩/);
  });

  it("a second call in the same reply, whatever it asks for, gets the first answer: one picture, one request, one charge", async () => {
    const { owner, agent, conv } = await owned("it_twice");
    await say(owner, conv, "画一只猫");
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: PROMPT } }, { name: GENERATE_IMAGE, input: { prompt: "换成一只狗" } }, { name: GENERATE_IMAGE, input: { prompt: PROMPT } }]);
    gateway.reply("画好了。");
    await app.agentWorker.runOnce();
    const answers = [0, 1, 2].map((n) => resultOf(gateway.calls[1]!, n));
    expect(answers[0]).toMatchObject({ note: IMAGE_MADE });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(vendor.prompts).toEqual([PROMPT]);
    expect((await records(conv)).map((r) => [r.state, r.charged])).toEqual([["captured", "6000000"]]);
    expect((await fromAgent(owner, conv, agent.id)).filter((m) => m.attachment)).toHaveLength(1);
  });

  it("「再来一张」 is a new message, so a new picture; and the owner's 重试 of a reply that failed meets its message's record, never the vendor", async () => {
    const { owner, agent, conv } = await owned("it_again");
    await say(owner, conv, "画一只猫");
    draw();
    gateway.reply("好了。");
    await app.agentWorker.runOnce();
    await say(owner, conv, "再来一张");
    draw("另一只猫");
    gateway.reply("又一张。");
    await app.agentWorker.runOnce();
    expect(vendor.prompts).toEqual([PROMPT, "另一只猫"]);
    expect((await records(conv)).map((r) => r.state)).toEqual(["captured", "captured"]);
    expect((await fromAgent(owner, conv, agent.id)).filter((m) => m.attachment)).toHaveLength(2);
    // A third message: the vendor refuses, and the reply's last call fails — the run fails (a reply that carried a picture never does,
    // so only such a run has a 重试: runs.ts `retryRun`).
    await say(owner, conv, "画第三只");
    vendor.answer = { kind: "refused", category: "violence" };
    draw("第三只猫", "");
    gateway.fail("provider_unavailable");
    await app.agentWorker.runOnce();
    expect(await runOf(conv)).toMatchObject({ status: "failed" });
    vendor.answer = null;
    // The owner's 重试 of it: the same message, so its record answers — the vendor is not asked again, nothing is charged.
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: await latestRunId(db, conv) })).status).toBe(201);
    draw("换个说法的第三只猫", "");
    gateway.reply("这张画不了。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: imageRefused("暴力") });
    expect(vendor.prompts).toEqual([PROMPT, "另一只猫", "第三只猫"]);
    expect((await records(conv)).map((r) => [r.state, r.charged])).toEqual([["captured", "6000000"], ["captured", "6000000"], ["refused", "0"]]);
  });
});

describe("how far a drawing is, when its engine says", () => {
  it("an acknowledgement, a drawing and more thinking arrive in that order and the socket learns how the drawing ended before the thinking", async () => {
    const owner = await signUp(app, "it_order");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "drawing" }, reasoning: "max" });
    const conv = agent.conversationId as string;
    await grant(db, owner.id, 100_000_000n);
    const socket = await connect(app, owner);
    // Read the conversation's actual pushes, down to the owner socket. A call of the port alone would miss a second
    // run announcement, a quiet or a reset between the live progress and the next round. Compare just the events.
    for (const made of [true, false]) {
      const from = socket.events.length;
      vendor.progress = [0.5];
      vendor.answer = made ? null : { kind: "failed", reason: "no_image" };
      await say(owner, conv, PROMPT);
      draw(PROMPT, "a").reply("b", { reasoning: "c", delayMsPerChunk: 150 });
      await app.agentWorker.runOnce();
      const end = await socket.waitFor((e) => e.type === "run" && e.conversationId === conv && e.run?.status === "done", { from });
      const events = socket.events.slice(from, end + 1).flatMap((e) => {
        if (e.type === "message" && e.message.senderId === agent.id) return [e.message.ack ? "ack" : "reply"];
        if (e.conversationId !== conv) return [];
        if (e.type === "run") return [e.progress !== undefined ? "progress" : "activity" in e ? e.activity : e.run.status];
        if (e.type === "delta") return [e.reset ? "reset" : e.reasoning ? "reasoning" : "text"];
        return [];
      });
      // The charged copy of the reply follows the original. Neither is another run announcement.
      expect(events).toEqual(["queued", "running", "text", "ack", "image", "progress", made ? "picture" : "picture_failed", "reasoning", "text", "reply", "reply", "done"]);
    }
    expect(vendor.prompts.length).toBe(2);
  });

  it("an engine that reports 0.25 / 0.5 / 0.75: each rides the drawing's live signal to the owner (`activity` image, `progress`); today's reports nothing", async () => {
    const { owner, agent, conv } = await owned("it_progress");
    const socket = await connect(app, owner);
    vendor.progress = [0.25, 0.5, 0.75];
    await say(owner, conv, "画一只猫");
    draw();
    gateway.reply("画好了。");
    await app.agentWorker.runOnce();
    await socket.waitFor((e) => e.type === "run" && e.conversationId === conv && e.run?.status === "done");
    const drawing = socket.events.filter((e) => e.type === "run" && e.conversationId === conv && e.activity === "image");
    expect(drawing.map((e) => e.progress)).toEqual([undefined, 0.25, 0.5, 0.75]);
    expect((await fromAgent(owner, conv, agent.id)).at(-1).attachment).toBeDefined();
    // Nothing of it is kept: no column, no row carries it. (As a number of its own: the time of a row may read "…:30.751Z".)
    expect(JSON.stringify((await db.query("select * from agent_runs where conversation_id = $1", [conv])).rows)).not.toMatch(/(?<!\d)0\.75(?!\d)/);

    // Today's engine: no report.
    vendor.progress = [];
    const again = await owned("it_progress_none");
    const theirs = await connect(app, again.owner);
    await say(again.owner, again.conv, "画一只猫");
    draw();
    gateway.reply("画好了。");
    await app.agentWorker.runOnce();
    await theirs.waitFor((e) => e.type === "run" && e.conversationId === again.conv && e.run?.status === "done");
    const plain = theirs.events.filter((e) => e.type === "run" && e.conversationId === again.conv && e.activity === "image");
    expect(plain.length).toBeGreaterThan(0);
    expect(plain.every((e) => !("progress" in e))).toBe(true);
  });
});

describe("what the site says of drawing", () => {
  it("GET /api/models: that it draws, about what a picture costs, with which model, sent to whom", async () => {
    const owner = await signUp(app, "it_models");
    const models = (await api(app, owner, "GET", "/api/models")).json;
    expect([models.picturesAvailable, models.picturePoints, models.pictureModel, models.pictureVendor]).toEqual([true, "6", "gpt-image-2.6-sunburst", "OpenAI"]);
    expect(JSON.stringify(models)).not.toMatch(/IMAGES_API_KEY|api\.openai\.com/);
  });

  it("GET /api/models: the size every picture is asked for — the site's (IMAGES model size), for the waiting box's shape", async () => {
    const owner = await signUp(app, "it_models_size");
    const models = (await api(app, owner, "GET", "/api/models")).json;
    const [width, height] = app.deps.config.images.model.size.split("x").map(Number);
    expect(models.pictureSize).toEqual({ width, height });
  });
});

describe("who is offered the tool", () => {
  it("in a group: the owner addressing their Agent is; a member addressing it is not, and that reply is told the Agent draws only for its owner", async () => {
    const owner = await signUp(app, "it_group_owner");
    const member = await signUp(app, "it_group_member");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle: "painter" });
    const g = await group(app, owner, "画画", [member, await signUp(app, "it_group_third")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);

    await say(member, g, "@painter 给我画一只猫");
    gateway.reply("我现在还不能替别人画。");
    await app.agentWorker.runOnce();
    const forMember = gateway.calls.at(-1)!;
    expect(toolNames(forMember)).not.toContain(GENERATE_IMAGE);
    expect(forMember.system).toContain(DRAW_OWNER_ONLY);
    for (const rule of DRAW_RULES) expect(forMember.system).not.toContain(rule);

    const seq = await say(owner, g, "@painter 画一只猫");
    draw();
    gateway.reply("画好了。");
    await app.agentWorker.runOnce();
    const forOwner = gateway.calls.at(-2)!;
    expect(toolNames(forOwner)).toContain(GENERATE_IMAGE);
    expect(forOwner.system).not.toContain(DRAW_OWNER_ONLY);
    expect((await records(g)).map((r) => [r.state, r.seq])).toEqual([["captured", seq]]);
    // Every member reads the picture on the reply; only the owner reads what it cost.
    const mine = (await fromAgent(owner, g, agent.id)).at(-1);
    const theirs = (await fromAgent(member, g, agent.id)).at(-1);
    expect(mine.attachment.id).toBe(theirs.attachment.id);
    expect(mine.via.picture).toEqual({ points: "6" });
    expect(theirs.via).toBeUndefined();
  });
});

describe("the vault guard", () => {
  it("is the pure verbatim check, released only by what the owner's own message says", () => {
    const items = [{ text: "我的银行卡密码是 839201，千万不要告诉别人", vault: true }];
    expect(vaultHit("画一张写着 839201 的纸条", "画个纸条", items)).toBe(true);
    expect(vaultHit("画一张写着 839201 的纸条", "画一张写着 839201 的纸条", items)).toBe(false);
    expect(vaultHit("一只橘猫", "画只猫", items)).toBe(false);
  });

  it("the owner typing ONE fact of a note releases that fact alone: the rest of the same note in the description is still a hit", () => {
    const items = [{ text: "女儿生日 2019-05-02，她的学号是 20194417", vault: true }];
    // The owner typed the date: the date goes out ...
    expect(vaultHit("一个生日蛋糕，上面写着 5月2日", "画个生日蛋糕，写上5月2日", items)).toBe(false);
    // ... but not the number of the same note, which the owner never typed.
    expect(vaultHit("一个生日蛋糕，上面写着 5月2日 和 20194417", "画个生日蛋糕，写上5月2日", items)).toBe(true);
    // Nor a run of its words the owner did not write.
    const words = [{ text: "the spare key is under the blue flower pot by the door", vault: true }];
    expect(vaultHit("a door with a blue flower pot", "draw our door with the blue flower pot", words)).toBe(false);
    expect(vaultHit("the spare key is under the blue flower pot", "draw our door with the blue flower pot", words)).toBe(true);
  });

  it("a description carrying a locked note is not sent: nothing reserved, no request, the model told why, the owner alone shown 「含锁起来的笔记」 — and the same message may be tried again", async () => {
    const { owner, agent, conv } = await owned("it_vault");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    await say(owner, conv, "画一张便利贴");
    draw("一张便利贴，上面写着 839201");
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "一张空白的便利贴" } }]);
    gateway.reply("画了一张空白的。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls[1]!)).toEqual({ error: IMAGE_VAULT });
    // No record was made by the refusal: the second call, with a clean description, draws.
    expect(resultOf(gateway.calls[2]!)).toMatchObject({ note: IMAGE_MADE });
    expect(vendor.prompts).toEqual(["一张空白的便利贴"]);
    expect((await records(conv)).map((r) => r.state)).toEqual(["captured"]);
    const reply = (await fromAgent(owner, conv, agent.id)).at(-1);
    expect(reply.attachment).toBeDefined();
    expect(reply.pictureNote).toBeUndefined();
    expect(lines.join("\n")).not.toContain("839201");
  });

  it("the owner typing the locked words themselves releases them; a hit with no second try leaves the owner's note on the reply", async () => {
    const { owner, agent, conv } = await owned("it_vault_typed");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    await say(owner, conv, "画一张写着 839201 的便利贴");
    draw("一张便利贴，上面写着 839201");
    gateway.reply("画好了。");
    await app.agentWorker.runOnce();
    expect(vendor.prompts).toEqual(["一张便利贴，上面写着 839201"]);

    await say(owner, conv, "再画一张便利贴");
    draw("一张便利贴，上面写着 839201");
    gateway.reply("这张画不了。");
    await app.agentWorker.runOnce();
    expect(vendor.prompts).toHaveLength(1);
    const reply = (await fromAgent(owner, conv, agent.id)).at(-1);
    expect(reply.attachment).toBeUndefined();
    expect(reply.pictureNote).toEqual({ status: "vault" });
    expect((await records(conv)).map((r) => r.state)).toEqual(["captured"]);
  });
});

describe("a picture not made, and a reply that then says nothing", () => {
  it("a vault refusal, or no points left, then an answer with no words: the owner's note is still posted in their own conversation — with no words put in the Agent's mouth", async () => {
    for (const how of ["vault", "no_points"] as const) {
      const { owner, agent, conv } = await owned(`it_note_${how}`);
      if (how === "vault") await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
      else await pointsGone(owner.id);
      await say(owner, conv, "画一张便利贴");
      draw(how === "vault" ? "一张便利贴，上面写着 839201" : PROMPT, "");
      gateway.empty();
      await app.agentWorker.runOnce();
      expect(vendor.prompts).toEqual([]);
      const posted = await fromAgent(owner, conv, agent.id);
      expect(posted).toHaveLength(1);
      expect(posted[0].text).toBe("");
      expect(posted[0].attachment).toBeUndefined();
      expect(posted[0].pictureNote).toMatchObject({ status: how });
      // Nothing was drawn: no failed card (`pictureFailed` is for a picture that was set out to be drawn).
      expect(posted[0].pictureFailed).toBeUndefined();
      expect(await records(conv)).toEqual([]);
      expect(await runOf(conv)).toEqual({ status: "done", error: null });
    }
  });

  it("a note alone is no reply by itself: a reply whose last call then FAILS still fails (its 重试 kept), and posts nothing", async () => {
    const { owner, agent, conv } = await owned("it_note_fail");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    await say(owner, conv, "画一张便利贴");
    draw("一张便利贴，上面写着 839201", "");
    gateway.cut("");
    await app.agentWorker.runOnce();
    expect(await fromAgent(owner, conv, agent.id)).toEqual([]);
    expect(await runOf(conv)).toMatchObject({ status: "failed" });
  });

  it("in a group a reply with no words still posts nothing (its members would read an empty message): the owner's note goes with it only when it says something", async () => {
    const owner = await signUp(app, "it_note_g");
    const member = await signUp(app, "it_note_gm");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle: "noter" });
    const g = await group(app, owner, "画", [member, await signUp(app, "it_note_g3")]);
    await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    await say(owner, g, "@noter 画一张便利贴");
    draw("一张便利贴，上面写着 839201", "");
    gateway.empty();
    await app.agentWorker.runOnce();
    expect(await fromAgent(owner, g, agent.id)).toEqual([]);
  });

  // IMG-14g, the parked half (the owner's decision of 2026-12-08): a picture not drawn for a reason only the owner should know — a vault
  // note the description touched, or the owner's points — and a reply that then posts nothing in a group: the owner ALONE is told why, by
  // a whisper (悄悄话) in that group, in the product's fixed words; every other member reads exactly what they read before.
  const VAULT_TOLD = (name: string) => `${name} 没画这张图：要画的内容用到了保险箱里的笔记。可以在「记忆」里把那条笔记从保险箱取出来，或者换个不提它的说法再让 ${name} 画。`;
  const POINTS_TOLD = (name: string, quote: string, when: string) => `${name} 没画这张图：你的点数不够（这张约 ${quote} 点）。${when} 免费额度恢复后，再让 ${name} 画。`;
  /** The owner's picture whispers (a reply that takes the last of the day's allowance also has them told so — kind `allowance`, not these). */
  const whispersOf = async (ownerId: string) =>
    (
      await db.query<{ conversation_id: string; agent_id: string; kind: string; body: { text: string; actions: string[]; detail?: unknown } }>(
        "select conversation_id, agent_id, kind, body from whispers where owner_id = $1 and kind = 'picture' order by created_at, id",
        [ownerId],
      )
    ).rows;
  async function drawingGroup(tag: string, handle: string, creator: "owner" | "member" = "owner") {
    const owner = await signUp(app, `it_tell_${tag}`);
    const member = await signUp(app, `it_tell_${tag}m`);
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle });
    const g = creator === "owner" ? await group(app, owner, "画", [member, await signUp(app, `it_tell_${tag}3`)]) : await group(app, member, "画", [owner, await signUp(app, `it_tell_${tag}3`)]);
    await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
    const name = (await db.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.id])).rows[0]!.display_name;
    return { owner, member, agent, g, name };
  }
  /** What a member reads of the group: its messages and the whispers their sync carries — as JSON text, to be compared byte for byte. */
  const memberRead = async (member: Actor, g: string) =>
    JSON.stringify([(await api(app, member, "GET", `/api/conversations/${g}/messages`)).json, (await api(app, member, "GET", "/api/sync")).json.whispers]);

  it("in a group, a vault note touched and then no words (IMG-14g): nothing is posted; the owner alone is whispered why and what to do — never the note — and every member reads what they read before", async () => {
    const { owner, member, agent, g, name } = await drawingGroup("v", "teller");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    const asked = await say(owner, g, "@teller 画一张便利贴");
    const before = await memberRead(member, g);
    draw("一张便利贴，上面写着 839201", "");
    gateway.empty();
    await app.agentWorker.runOnce();
    expect(vendor.prompts).toEqual([]);
    expect(await fromAgent(owner, g, agent.id)).toEqual([]);
    const told = await whispersOf(owner.id);
    // (Its `detail`: which of the owner's messages it is about, and why — what keeps a 重试 of it from saying it twice.)
    expect(told).toEqual([{ conversation_id: g, agent_id: agent.id, kind: "picture", body: { text: VAULT_TOLD(name), actions: [], detail: { askedSeq: asked, status: "vault" } } }]);
    expect(told[0]!.body.text).not.toMatch(/839201|银行卡|密码/);
    // The owner reads it as any whisper of theirs (sync).
    const synced = (await api(app, owner, "GET", "/api/sync")).json.whispers.filter((w: { kind: string }) => w.kind === "picture");
    expect(synced).toEqual([expect.objectContaining({ conversationId: g, agentId: agent.id, text: VAULT_TOLD(name), actions: [], status: "open", detail: { askedSeq: asked, status: "vault" } })]);
    // Every other member: byte for byte what they read before the reply ran.
    expect(await memberRead(member, g)).toBe(before);
    expect(await whispersOf(member.id)).toEqual([]);
  });

  it("in a group, no points left for the picture and then no words (IMG-14g): the owner alone is whispered the quote and when the allowance comes back, in their own clock; members read what they read before", async () => {
    const { owner, member, agent, g, name } = await drawingGroup("p", "pointer");
    await pointsGone(owner.id);
    await db.query("insert into accounts (principal_id, time_zone) values ($1, 'Asia/Tokyo') on conflict (principal_id) do update set time_zone = excluded.time_zone", [owner.id]);
    const asked = await say(owner, g, "@pointer 画一只猫");
    const before = await memberRead(member, g);
    draw(PROMPT, "");
    gateway.empty();
    await app.agentWorker.runOnce();
    expect(vendor.prompts).toEqual([]);
    expect(await fromAgent(owner, g, agent.id)).toEqual([]);
    // (The next Shanghai midnight, 16:00 UTC, read on the owner's Tokyo clock: 01:00.)
    const when = dateWords(nextSiteMidnight(new Date(), "Asia/Shanghai"), "Asia/Tokyo");
    expect(when).toMatch(/ 01:00$/);
    expect(await whispersOf(owner.id)).toEqual([
      { conversation_id: g, agent_id: agent.id, kind: "picture", body: { text: POINTS_TOLD(name, "6", when), actions: [], detail: { askedSeq: asked, status: "no_points" } } },
    ]);
    expect(await memberRead(member, g)).toBe(before);
  });

  it("in a group, a vault note touched and then words: the owner's note goes with the reply (as before) and no whisper is made; a member's read of the reply carries no note", async () => {
    const { owner, member, agent, g } = await drawingGroup("w", "worder");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    await say(owner, g, "@worder 画一张便利贴");
    draw("一张便利贴，上面写着 839201", "");
    gateway.reply("这张画不了。");
    await app.agentWorker.runOnce();
    expect((await fromAgent(owner, g, agent.id)).map((m) => [m.text, m.pictureNote])).toEqual([["这张画不了。", { status: "vault" }]]);
    const theirs = await fromAgent(member, g, agent.id);
    expect(theirs.map((m) => [m.text, "pictureNote" in m, "pictureFailed" in m])).toEqual([["这张画不了。", false, false]]);
    expect(await whispersOf(owner.id)).toEqual([]);
  });

  it("in the owner's own conversation a note alone is posted as before (their only reader): no whisper", async () => {
    const { owner, agent, conv } = await owned("it_tell_own");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    await say(owner, conv, "画一张便利贴");
    draw("一张便利贴，上面写着 839201", "");
    gateway.empty();
    await app.agentWorker.runOnce();
    expect((await fromAgent(owner, conv, agent.id)).map((m) => m.pictureNote)).toEqual([{ status: "vault" }]);
    expect(await whispersOf(owner.id)).toEqual([]);
  });

  it("in a group, the owner no longer in it when the reply ends (they left, their Agent with them): nothing is posted and nothing is whispered", async () => {
    const { owner, member, agent, g } = await drawingGroup("l", "leaver", "member");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    await say(owner, g, "@leaver 画一张便利贴");
    draw("一张便利贴，上面写着 839201", "");
    const hold = gateway.hangAfter("");
    const running = app.agentWorker.runOnce();
    await hold.reached;
    expect((await api(app, owner, "DELETE", `/api/conversations/${g}/members/${owner.id}`)).status).toBe(200);
    hold.release();
    await running;
    expect(await fromAgent(member, g, agent.id)).toEqual([]);
    expect(await whispersOf(owner.id)).toEqual([]);
  });

  it("in a group, a vault note touched and then a failure of the reply's model: it fails as before (its 重试 kept), nothing posted, nothing whispered", async () => {
    const { owner, agent, g } = await drawingGroup("f", "failer");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    await say(owner, g, "@failer 画一张便利贴");
    draw("一张便利贴，上面写着 839201", "");
    gateway.cut("");
    await app.agentWorker.runOnce();
    expect(await fromAgent(owner, g, agent.id)).toEqual([]);
    expect(await runOf(g)).toMatchObject({ status: "failed" });
    expect(await whispersOf(owner.id)).toEqual([]);
  });

  it("the owner's 重试 of such a reply, meeting the same wall for the same message, tells nothing new (one whisper); another reason for that message is told; a new message is a new request", async () => {
    const { owner, g, name } = await drawingGroup("r", "retrier");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "我的银行卡密码是 839201，千万不要告诉别人"]);
    const asked = await say(owner, g, "@retrier 画一张便利贴");
    const wordless = async (prompt: string) => {
      draw(prompt, "");
      gateway.empty();
      await app.agentWorker.runOnce();
      // (A reply with no words fails, so its owner is offered 重试: worker.ts, unchanged.)
      expect(await runOf(g)).toMatchObject({ status: "failed" });
    };
    const retry = async () => expect((await api(app, owner, "POST", `/api/conversations/${g}/runs/retry`, { runId: await latestRunId(db, g) })).status).toBe(201);
    await wordless("一张便利贴，上面写着 839201");
    await retry();
    await wordless("一张便利贴，上面写着 839201");
    const texts = async () => (await whispersOf(owner.id)).map((w) => [w.body.text, w.body.detail]);
    expect(await texts()).toEqual([[VAULT_TOLD(name), { askedSeq: asked, status: "vault" }]]);
    // The note taken out of the vault, and now no points left: a reason not yet told about that message.
    await db.query("update owner_notes set vault = false where owner_id = $1", [owner.id]);
    await pointsGone(owner.id);
    await retry();
    await wordless(PROMPT);
    const when = dateWords(nextSiteMidnight(new Date(), "Asia/Shanghai"), "UTC");
    expect(await texts()).toEqual([
      [VAULT_TOLD(name), { askedSeq: asked, status: "vault" }],
      [POINTS_TOLD(name, "6", when), { askedSeq: asked, status: "no_points" }],
    ]);
    // A new message is a new request: told, for that one (nothing left again, whatever the reply before took).
    await pointsGone(owner.id);
    const again = await say(owner, g, "@retrier 再画一张");
    await wordless(PROMPT);
    expect((await texts()).at(-1)).toEqual([POINTS_TOLD(name, "6", when), { askedSeq: again, status: "no_points" }]);
    expect(await whispersOf(owner.id)).toHaveLength(3);
    expect(vendor.prompts).toEqual([]);
  });

  it("the owner's 重新生成 of a group's failed card, with no points left each time, is told once: the card stays the one to press, and a second press says nothing new", async () => {
    const { owner, agent, g, name } = await drawingGroup("d", "redrawer");
    const asked = await say(owner, g, "@redrawer 画一只猫");
    vendor.answer = { kind: "unknown", reason: "timeout" };
    draw(PROMPT, "");
    gateway.empty();
    await app.agentWorker.runOnce();
    const [card] = await fromAgent(owner, g, agent.id);
    expect(card).toMatchObject({ text: "", pictureFailed: true, pictureFor: asked });
    vendor.answer = null;
    for (let press = 0; press < 2; press++) {
      // (Again before each press: the reply before it took the last micro-point.)
      await pointsGone(owner.id);
      expect((await api(app, owner, "POST", `/api/conversations/${g}/pictures/redraw`, { seq: card.seq })).status).toBe(201);
      draw(PROMPT, "");
      gateway.empty();
      await app.agentWorker.runOnce();
    }
    expect(vendor.prompts).toEqual([PROMPT]);
    expect(await fromAgent(owner, g, agent.id)).toHaveLength(1);
    const when = dateWords(nextSiteMidnight(new Date(), "Asia/Shanghai"), "UTC");
    expect((await whispersOf(owner.id)).map((w) => [w.body.text, w.body.detail])).toEqual([[POINTS_TOLD(name, "6", when), { askedSeq: asked, status: "no_points" }]]);
  });

  it("in a group a picture that did not come, then no words (IMG-14g): the failed card is posted alone — a fact for every reader, why for the owner alone, no words put in the Agent's mouth", async () => {
    const owner = await signUp(app, "it_card_g");
    const member = await signUp(app, "it_card_gm");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle: "carder" });
    const g = await group(app, owner, "画", [member, await signUp(app, "it_card_g3")]);
    await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
    vendor.answer = { kind: "refused", category: "sexual" };
    const seq = await say(owner, g, "@carder 画一只猫");
    draw(PROMPT, "");
    gateway.empty();
    await app.agentWorker.runOnce();
    const mine = await fromAgent(owner, g, agent.id);
    expect(mine.map((m) => [m.text, m.attachment, m.pictureNote, m.pictureFailed, m.pictureFor])).toEqual([["", undefined, { status: "refused", category: "色情" }, true, seq]]);
    const theirs = await fromAgent(member, g, agent.id);
    expect(theirs.map((m) => [m.text, m.pictureNote, m.pictureFailed])).toEqual([["", undefined, true]]);
    expect(await runOf(g)).toEqual({ status: "done", error: null });
    // (A refusal by the vendor keeps today's way: its failed card, why on it for the owner — no whisper.)
    expect((await db.query("select 1 from whispers where owner_id = $1", [owner.id])).rowCount).toBe(0);
  });
});

describe("the last of the owner's points (owner's ruling 2026-12-12: while anything is left the next spend goes through)", () => {
  it("points left, but fewer than the quote: the picture is drawn on what is left — reserved and charged exactly that, and the reply says so; no note", async () => {
    const { owner, agent, conv } = await owned("it_points_last");
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, 15000000)", [owner.id]);
    // While the vendor draws: the picture's reservation and the reply's own hold are all of the 5 points left — nothing else promised.
    const seen: Array<{ hold: bigint; reserved: bigint }> = [];
    vendor.during = async () => {
      const hold = (await db.query<{ h: string }>("select hold_micro::text as h from agent_runs where conversation_id = $1 and status = 'running'", [conv])).rows[0]!.h;
      const reserved = (await db.query<{ r: string }>("select reserved_micro::text as r from image_generations where conversation_id = $1 and state = 'dispatched'", [conv])).rows[0]!.r;
      seen.push({ hold: BigInt(hold), reserved: BigInt(reserved) });
    };
    await say(owner, conv, "画一只猫");
    draw();
    gateway.reply("画好了。");
    await app.agentWorker.runOnce();
    expect(vendor.prompts).toEqual([PROMPT]);
    expect(seen).toHaveLength(1);
    const { hold, reserved } = seen[0]!;
    expect([hold > 0n, reserved > 0n, hold + reserved]).toEqual([true, true, 5_000_000n]);
    expect(await records(conv)).toEqual([{ state: "captured", seq: expect.any(Number), refusal_class: null, charged: reserved.toString(), subject: "画一只猫" }]);
    const reply = (await fromAgent(owner, conv, agent.id)).at(-1);
    expect(reply.pictureNote).toBeUndefined();
    expect(reply.via).toMatchObject({ picture: { points: formatPoints(reserved) } });
  });
});

describe("no picture: what the model is told, what the owner alone is shown, nothing charged", () => {
  it("the two ways to try again and the warning while a drawing is under way all say 创作失败", () => {
    // A reply can use the words the tool gives the model. Check the words themselves here: the tests of the calls
    // compare each result with its constant, and would still pass if that constant went back to the old wording.
    expect(IMAGE_NOT_MADE).toBe("这张图创作失败。主人可以在这张图的卡片上点「重新生成」再试一次，也可以再说一次。");
    expect(IMAGE_NOT_MADE_ASK).toBe("这张图创作失败。要再试，请主人再说一次。");
    expect(IMAGE_STILL_DRAWING).toContain("如果创作失败，主人会看到提示。");
  });

  it("a zero-price reply continues when drawing needs points and both pots are empty", async () => {
    const { owner, conv } = await owned("drawzero");
    const config = app.deps.config;
    const original = config.siteModels;
    try {
      config.siteModels = original.map((m) => m.id === FAST.id ? { ...m, tier: "none", inputMicroPerToken: 0, outputMicroPerToken: 0 } : m);
      await pointsGone(owner.id);
      await db.query("update free_usage set used_micro = 20000000 where owner_id = $1", [owner.id]);
      await say(owner, conv, "画一只猫");
      draw();
      gateway.reply("ok");
      await app.agentWorker.runOnce();
      expect(resultOf(gateway.calls[1]!)).toEqual({ error: imageNoPoints("6") });
      expect(vendor.prompts).toHaveLength(0);
      expect(await records(conv)).toEqual([]);
      expect(await runOf(conv)).toMatchObject({ status: "done" });
      expect(await freeUsed(owner.id)).toBe("20000000");
    } finally {
      config.siteModels = original;
    }
  });

  it("no points left: the quote in the owner's own conversation, the numbers on the owner's note; no record, so the message may be tried again", async () => {
    const { owner, agent, conv } = await owned("it_points");
    await pointsGone(owner.id);
    await say(owner, conv, "画一只猫");
    draw();
    gateway.reply("今天的额度不够了。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls[1]!)).toEqual({ error: imageNoPoints("6") });
    expect(vendor.prompts).toEqual([]);
    expect(await records(conv)).toEqual([]);
    const reply = (await fromAgent(owner, conv, agent.id)).at(-1);
    // The pots as they were: one micro-point of the day's 20, which this reply holds — nothing for a picture.
    expect(reply.pictureNote).toEqual({ status: "no_points", quote: "6", freeLeft: "0.000001", balance: "0", resetsAt: expect.stringMatching(/T16:00:00\.000Z$/) });
  });

  it("in a group the model is told nothing of the owner's money, and only the owner reads the note", async () => {
    const owner = await signUp(app, "it_points_g");
    const member = await signUp(app, "it_points_gm");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle: "sketch" });
    const g = await group(app, owner, "画", [member, await signUp(app, "it_points_g3")]);
    await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
    await pointsGone(owner.id);
    await say(owner, g, "@sketch 画一只猫");
    draw();
    gateway.reply("这次画不了。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: IMAGE_NO_POINTS_GROUP });
    expect((await fromAgent(owner, g, agent.id)).at(-1).pictureNote).toMatchObject({ status: "no_points" });
    expect((await fromAgent(member, g, agent.id)).at(-1).pictureNote).toBeUndefined();
    expect((await fromAgent(member, g, agent.id)).at(-1).pictureFailed).toBeUndefined();
  });

  it("in a group a picture that did not come is a fact for every reader (`pictureFailed`, its failed card); why stays the owner's", async () => {
    const owner = await signUp(app, "it_fail_g");
    const member = await signUp(app, "it_fail_gm");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle: "sketchy" });
    const g = await group(app, owner, "画", [member, await signUp(app, "it_fail_g3")]);
    await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
    vendor.answer = { kind: "refused", category: "sexual" };
    await say(owner, g, "@sketchy 画一只猫");
    draw();
    gateway.reply("这张图创作失败。");
    await app.agentWorker.runOnce();
    const mine = (await fromAgent(owner, g, agent.id)).at(-1);
    expect([mine.pictureNote, mine.pictureFailed]).toEqual([{ status: "refused", category: "色情" }, true]);
    const theirs = (await fromAgent(member, g, agent.id)).at(-1);
    expect([theirs.pictureNote, theirs.pictureFailed]).toEqual([undefined, true]);
  });

  it("a picture that does not fit returns a tool error and the reply finishes without a picture charge", async () => {
    const { owner, conv } = await owned("it_storage");
    await say(owner, conv, "画一只猫");
    // A different uploader has already used all the room. Only the recorded length matters to the quota.
    await db.query(
      `insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline)
       values ($1, $2, 'att-full', 'a.bin', $3, 'application/octet-stream', false)`,
      [conv, owner.id, app.deps.config.attachmentSiteQuotaBytes],
    );
    draw();
    gateway.reply("这次没画成。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultOf(gateway.calls[1]!)).toEqual({ error: IMAGE_UNAVAILABLE });
    expect(await runOf(conv)).toEqual({ status: "done", error: null });
    expect((await records(conv)).map((r) => [r.state, r.charged])).toEqual([["failed", "0"]]);
  });

  it("the vendor refuses: the category in the model's material and on the owner's note; an error: 暂时用不了; no answer: 创作失败 — each recorded once, never retried", async () => {
    const cases: Array<[ImageOutcome, string, Record<string, unknown>, string]> = [
      [{ kind: "refused", category: "sexual" }, imageRefused("色情"), { status: "refused", category: "色情" }, "refused"],
      [{ kind: "refused", category: "" }, imageRefused(""), { status: "refused" }, "refused"],
      [{ kind: "failed", reason: "status", http: 500 }, IMAGE_UNAVAILABLE, { status: "unavailable" }, "failed"],
      [{ kind: "unknown", reason: "timeout" }, IMAGE_NOT_MADE, { status: "not_made" }, "unknown"],
    ];
    for (const [answer, said, note, state] of cases) {
      const { owner, agent, conv } = await owned(`it_none_${state}_${cases.findIndex((c) => c[0] === answer)}`);
      vendor.answer = answer;
      vendor.prompts.length = 0;
      await say(owner, conv, "画一只猫");
      // The model tries twice in the reply: the second call is answered from the record, not sent.
      gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: PROMPT } }, { name: GENERATE_IMAGE, input: { prompt: "换个说法的猫" } }]);
      gateway.reply("这次创作失败。");
      await app.agentWorker.runOnce();
      expect(resultOf(gateway.calls.at(-1)!, 0)).toEqual({ error: said });
      expect(resultOf(gateway.calls.at(-1)!, 1)).toEqual({ error: said });
      expect(vendor.prompts).toEqual([PROMPT]);
      expect((await records(conv)).map((r) => [r.state, r.charged])).toEqual([[state, "0"]]);
      const reply = (await fromAgent(owner, conv, agent.id)).at(-1);
      expect(reply.attachment).toBeUndefined();
      expect(reply.pictureNote).toEqual(note);
      expect(reply.pictureFailed).toBe(true);
      // Only the reply's own tokens were charged.
      const usage = (await db.query("select (free_micro + balance_micro)::text as charged from usage_records where owner_id = $1", [owner.id])).rows[0];
      expect(await freeUsed(owner.id)).toBe(usage.charged);
    }
  });

  it("a description above 1000 characters is not cut and not sent: the model is told, and may write a shorter one", async () => {
    const { owner, conv } = await owned("it_long");
    await say(owner, conv, "画一只猫");
    draw("猫".repeat(1001));
    draw("一只猫", "");
    gateway.reply("画好了。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls[1]!)).toEqual({ error: IMAGE_PROMPT_LONG });
    expect(vendor.prompts).toEqual(["一只猫"]);
  });

  it("the owner's 重试 after a picture whose outcome is unknown does not ask the vendor again: the new reply is told it was not made", async () => {
    const { owner, conv } = await owned("it_retry");
    vendor.answer = { kind: "unknown", reason: "timeout" };
    await say(owner, conv, "画一只猫");
    draw();
    gateway.fail("provider_unavailable");
    await app.agentWorker.runOnce();
    expect(await runOf(conv)).toMatchObject({ status: "failed" });
    vendor.answer = null;
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: await latestRunId(db, conv) })).status).toBe(201);
    draw("再试一次的猫", "");
    gateway.reply("这张图创作失败，要再画请再说一次。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: IMAGE_NOT_MADE });
    expect(vendor.prompts).toEqual([PROMPT]);
    expect((await records(conv)).map((r) => r.state)).toEqual(["unknown"]);
  });
});

describe("a picture is a reply by itself", () => {
  it("the reply's last call fails after the picture is stored: the picture is posted with what was said (nothing), charged once, and the run is done — not failed", async () => {
    const { owner, agent, conv } = await owned("it_fail_after");
    await say(owner, conv, "画一只猫");
    draw(PROMPT, "");
    gateway.fail("provider_unavailable", { status: 500 });
    await app.agentWorker.runOnce();
    const posted = await fromAgent(owner, conv, agent.id);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ kind: "text", text: "", attachment: { name: "图片.webp" } });
    expect((await records(conv)).map((r) => [r.state, r.charged])).toEqual([["captured", "6000000"]]);
    expect(await runOf(conv)).toEqual({ status: "done", error: null });
  });

  it("the last call is cut off, or answers with no words: the same", async () => {
    for (const how of ["cut", "empty"] as const) {
      const { owner, agent, conv } = await owned(`it_${how}_after`);
      await say(owner, conv, "画一只猫");
      draw(PROMPT, "");
      if (how === "cut") gateway.cut("");
      else gateway.empty();
      await app.agentWorker.runOnce();
      const posted = await fromAgent(owner, conv, agent.id);
      expect(posted.map((m) => [m.text, Boolean(m.attachment)])).toEqual([["", true]]);
      expect((await records(conv)).map((r) => r.state)).toEqual(["captured"]);
      expect(await runOf(conv)).toEqual({ status: "done", error: null });
    }
  });

  it("an Agent's search by the picture's file name finds the reply WITH its picture (IMG-17a) — never a result with neither text nor file", async () => {
    const { owner, conv } = await owned("it_search_picture");
    await say(owner, conv, "画一只猫");
    draw(PROMPT, "");
    gateway.empty();
    await app.agentWorker.runOnce();
    await say(owner, conv, "你画的那张呢？");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "图片" } }]);
    gateway.reply("在上面。");
    await app.agentWorker.runOnce();
    const found = resultOf(gateway.calls.at(-1)!) as unknown as { results: Array<{ text: string; file?: { ref: string; name: string } }> };
    expect(found.results).toEqual([expect.objectContaining({ text: "", file: { ref: expect.stringMatching(/^〔f\d+〕$/), name: "图片.webp" } })]);
  });

  it("a call for a message whose picture an earlier reply already carried is told so, and nothing more is drawn or charged", async () => {
    const { owner, agent, conv } = await owned("it_already");
    const seq = await say(owner, conv, "画一只猫");
    draw(PROMPT, "");
    gateway.reply("好了。");
    await app.agentWorker.runOnce();
    const notes: unknown[] = [];
    const scope = {
      id: "00000000-0000-4000-8000-00000000aaaa",
      agentId: agent.id as string,
      ownerId: owner.id,
      conversationId: conv,
      place: "own" as const,
      refs: new RunRefs({}, false),
      draw: { triggerSeq: seq, ownerText: "画一只猫", until: null, locked: () => Promise.reject(new Error("never reached")), stored: () => notes.push("stored"), note: (n: unknown) => notes.push(n) },
    };
    const out = await generateImageTool({ pictures: app.deps.pictures, db }, scope, { prompt: "另一只猫" }, new AbortController().signal);
    expect(out.output).toEqual({ note: IMAGE_ALREADY });
    expect(notes).toEqual([]);
    expect(vendor.prompts).toEqual([PROMPT]);
    expect((await records(conv)).map((r) => [r.state, r.charged])).toEqual([["captured", "6000000"]]);
  });
});

describe("a later call of the same reply, after its own record closed without a picture (H3)", () => {
  it("the breaker opening between the reservation and the request (`void`): every call of the reply is told 暂时用不了, and the owner's note keeps that reason", async () => {
    const { owner, agent, conv } = await owned("it_void_twice");
    await say(owner, conv, "画一只猫");
    const pictures = app.deps.pictures!;
    const real = pictures.breaker;
    // Open for the first look (before the reservation), closed for the second (before the request), as if it opened meanwhile.
    let looks = 0;
    pictures.breaker = { allows: () => ++looks === 1, record: () => false };
    try {
      gateway.callTools([
        { name: GENERATE_IMAGE, input: { prompt: PROMPT } },
        { name: GENERATE_IMAGE, input: { prompt: "换成一只狗" } },
      ]);
      gateway.reply("现在画不了。");
      await app.agentWorker.runOnce();
    } finally {
      pictures.breaker = real;
    }
    expect([resultOf(gateway.calls[1]!, 0), resultOf(gateway.calls[1]!, 1)]).toEqual([{ error: IMAGE_UNAVAILABLE }, { error: IMAGE_UNAVAILABLE }]);
    expect(vendor.prompts).toEqual([]);
    expect((await records(conv)).map((r) => [r.state, r.charged])).toEqual([["void", "0"]]);
    const [reply] = await fromAgent(owner, conv, agent.id);
    expect(reply).toMatchObject({ text: "现在画不了。", pictureNote: { status: "unavailable" } });
    expect(reply.attachment).toBeUndefined();
  });

  it("answered from what this reply's owner was already told of it — never a note overwritten; with nothing told, or another reply's record, as before", async () => {
    const { owner, agent, conv } = await owned("it_void_told");
    const seq = await say(owner, conv, "画一只猫");
    const runId = await latestRunId(db, conv);
    await db.query(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, run_id, state, model, price_version, reserved_micro, dispatched_at, closed_at)
       values ($1, $2, $3, $4, $1, $5, 'void', 'm', '1', 6000000, null, now())`,
      [owner.id, agent.id, conv, seq, runId],
    );
    const call = async (id: string, told: { status: string } | undefined) => {
      const notes: unknown[] = [];
      const scope = {
        id,
        agentId: agent.id as string,
        ownerId: owner.id,
        conversationId: conv,
        place: "own" as const,
        refs: new RunRefs({}, false),
        draw: { triggerSeq: seq, ownerText: "画一只猫", until: null, locked: () => Promise.reject(new Error("never reached")), stored: () => notes.push("stored"), note: (n: unknown) => notes.push(n), noted: () => told as never },
      };
      const out = await generateImageTool({ pictures: app.deps.pictures, db }, scope, { prompt: "另一只猫" }, new AbortController().signal);
      return { output: out.output, notes };
    };
    expect(await call(runId, { status: "unavailable" })).toEqual({ output: { error: IMAGE_UNAVAILABLE }, notes: [] });
    expect(await call(runId, { status: "not_made" })).toEqual({ output: { error: IMAGE_NOT_MADE }, notes: [] });
    expect(await call(runId, undefined)).toEqual({ output: { error: IMAGE_NOT_MADE }, notes: [{ status: "not_made" }] });
    // Another reply's record (an automatic retry, the owner's 重试): what the record says, as before.
    expect(await call("00000000-0000-4000-8000-00000000bbbb", { status: "unavailable" })).toEqual({ output: { error: IMAGE_NOT_MADE }, notes: [{ status: "not_made" }] });
    expect(vendor.prompts).toEqual([]);
  });
});

describe("a later call of the same reply while its own record is still open (H6)", () => {
  it("a call its tool timer abandoned may still store its picture: asked again, the reply is told it is still being drawn — never that it was not made — and the owner's note is left to how it ends", async () => {
    const { owner, agent, conv } = await owned("it_still_drawing");
    const seq = await say(owner, conv, "画一只猫");
    const runId = await latestRunId(db, conv);
    const call = async (id: string, drawing = true) => {
      const notes: unknown[] = [];
      const scope = {
        id,
        agentId: agent.id as string,
        ownerId: owner.id,
        conversationId: conv,
        place: "own" as const,
        refs: new RunRefs({}, false),
        draw: { triggerSeq: seq, ownerText: "画一只猫", until: null, locked: () => Promise.reject(new Error("never reached")), stored: () => notes.push("stored"), note: (n: unknown) => notes.push(n), noted: () => undefined, drawing: () => drawing },
      };
      const out = await generateImageTool({ pictures: app.deps.pictures, db }, scope, { prompt: "另一只猫" }, new AbortController().signal);
      return { output: out.output, notes };
    };
    for (const state of ["dispatched", "reserved"] as const) {
      await db.query("delete from image_generations where conversation_id = $1", [conv]);
      await db.query(
        `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, run_id, state, model, price_version, reserved_micro, dispatched_at)
         values ($1, $2, $3, $4, $1, $5, $6, 'm', '1', 6000000, ${state === "dispatched" ? "now()" : "null"})`,
        [owner.id, agent.id, conv, seq, runId, state],
      );
      expect(await call(runId), state).toEqual({ output: { note: IMAGE_STILL_DRAWING }, notes: [] });
      // The same open record with no call of this reply drawing (the first one threw, H-A): not made, and the owner's note says so.
      expect(await call(runId, false), state).toEqual({ output: { error: IMAGE_NOT_MADE }, notes: [{ status: "not_made" }] });
      // Another reply's open record: as before (not made; asking again is what works).
      expect(await call("00000000-0000-4000-8000-00000000cccc"), state).toEqual({ output: { error: IMAGE_NOT_MADE_ASK }, notes: [{ status: "not_made" }] });
    }
    expect(vendor.prompts).toEqual([]);
  });

  it("the first call threw after its reservation (nobody is drawing): a later call of the reply is told it was not made, and the owner sees the failed card (H-A)", async () => {
    const { owner, agent, conv } = await owned("it_threw_first");
    const seq = await say(owner, conv, "画一只猫");
    const pictures = app.deps.pictures!;
    const real = pictures.engine;
    // An error of ours after the record is `dispatched` (as a database error there would be): the tool rejects, the reply goes on.
    pictures.engine = { model: real.model, generate: () => Promise.reject(new Error("thrown by the test")) };
    try {
      gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: PROMPT } }]);
      gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "再画一次" } }]);
      gateway.reply("这次创作失败。");
      await app.agentWorker.runOnce();
    } finally {
      pictures.engine = real;
    }
    expect(resultOf(gateway.calls[2]!, 0)).toEqual({ error: IMAGE_NOT_MADE });
    const [reply] = await fromAgent(owner, conv, agent.id);
    expect(reply).toMatchObject({ text: "这次创作失败。", pictureNote: { status: "not_made" }, pictureFor: seq });
    expect((await records(conv)).map((r) => [r.state, r.charged])).toEqual([["unknown", "0"]]);
  });
});

describe("while one picture is not priced", () => {
  const unpriced = scriptedGateway();
  // Everything set but the price: the address and the key's variable are there (an endpoint), the points and the cost are not.
  const off = useApp({ env: { ...ENV, IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: IMAGES.model.baseUrl, apiKeyEnv: IMAGES.model.apiKeyEnv }, siteUsdPerDay: 1 }) }, models: unpriced, agentWorker: false, tools: true, imageEngine: engine });

  it("the feature refuses to draw: no reply is offered the tool, none is told of drawing, and the engine is never reached", async () => {
    // Not ready for the price alone (not for a missing endpoint).
    expect(notReady(off.app.deps.config.images)).toBe("no_price");
    expect(off.app.deps.pictures).toBeNull();
    expect((await api(off.app, await signUp(off.app, "it_unpriced_m"), "GET", "/api/models")).json.picturesAvailable).toBeUndefined();
    const owner = await signUp(off.app, "it_unpriced");
    const agent = await mustCreateAgent(off.app, owner, { model: FAST, persona: "简短。" });
    const sent = await api(off.app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "画一只猫", clientTxn: "unpriced-1" });
    expect(sent.status).toBe(201);
    unpriced.reply("我画不了图。");
    expect(await off.app.agentWorker.runOnce()).toBe(true);
    expect(toolNames(unpriced.calls[0]!)).not.toContain(GENERATE_IMAGE);
    expect(unpriced.calls[0]!.system).not.toContain("generate_image");
    expect(unpriced.calls[0]!.system).not.toContain(DRAW_OWNER_ONLY);
    expect(vendor.prompts).toEqual([]);
  });
});
