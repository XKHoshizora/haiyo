import { afterEach, describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import * as looks from "../src/agents/set-look.ts";
import { LOOK_CLOSED_LINE } from "../src/agents/runtime/prompt.ts";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import { publishSiteNumbers } from "../src/site-numbers.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import type { ModelGateway } from "../src/models/gateway.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { providerBody } from "./helpers/providers.ts";

/**
 * The two doors to a first picture meet at the real post. Count the vendor calls and the ledger rows independently: a second
 * request that happened to end for free would be as wrong here as two charges. The model and picture engine are stand-ins.
 */
const images = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 25_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const models = JSON.parse(SITE_ENV.SITE_MODELS).map((m: { id: string }) => ({ ...m, tier: "free", tools: m.id === "fast", vision: true }));
// Both apps live for the file, but a script belongs to one test. If a run was never claimed, its picture and the words
// after it would otherwise answer the next test's greeting, even on the site without a judge. Check what was left over
// in the test that queued it and give the next one a fresh gateway (including its record of unanswered tool calls).
let gateway = scriptedGateway();
/** Done once, as the next model call starts (after its reply was admitted): what may change meanwhile. */
let beforeCall: (() => Promise<void>) | undefined;
const replies: ModelGateway = {
  stream: (call, opening) => {
    const before = beforeCall;
    beforeCall = undefined;
    if (!before) return gateway.stream(call, opening);
    return (async function* () {
      await before();
      yield* gateway.stream(call, opening);
    })();
  },
  listModels: (p) => gateway.listModels(p),
};
let draws = 0;
let refuse = false;
let vendorDown = false;
let beforeReturn: (() => Promise<void>) | undefined;
const engine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate() {
    draws++;
    await beforeReturn?.();
    if (vendorDown) return { kind: "failed", reason: "busy" };
    return refuse ? { kind: "refused", category: "safety" } : { kind: "made", bytes: await plainPng(96, 128) };
  },
};
/**
 * The site judge as a stand-in reads the texts it is given: a message asks when it offers a 自画像; the owner agrees when the
 * question it is shown offers one and the owner's words begin with a yes. What it was shown is kept, to check it was the real thing.
 */
const judge = scriptedJudge();
const YES = /^(好呀|好的|好|可以|画吧)/;
const judged = () => judge.answer((state, questions): Record<string, number> => {
  const shown = JSON.parse(state) as { Agent: string; 主人?: string };
  if (questions[0]!.key === "asks") return { asks: shown.Agent.includes("自画像") ? 0.95 : 0.05 };
  return { portrait: shown.Agent.includes("自画像") && YES.test(shown.主人 ?? "") && !(shown.主人 ?? "").includes("不") ? 0.95 : 0.05 };
});
judged();
const { app, db } = useApp({
  env: { ...SITE_ENV, SITE_MODELS: JSON.stringify(models), IMAGES: JSON.stringify(images), FREE_DAILY_POINTS: "100", AGENTS: JSON.stringify({ autoRetryDelaysMs: [20_000] }) },
  agentWorker: false,
  greeting: true,
  tools: true,
  models: replies,
  judge,
  imageEngine: engine,
});
afterEach(() => {
  vi.restoreAllMocks();
  const pending = gateway.pending();
  gateway = scriptedGateway();
  draws = 0;
  refuse = false;
  vendorDown = false;
  beforeReturn = undefined;
  beforeCall = undefined;
  judged();
  judge.calls.length = 0;
  expect(pending).toBe(0);
});
const fast = { source: "site", id: "fast" };
let n = 0;
async function created(over: Record<string, unknown> = {}) {
  const owner = await signUp(app, `first_${++n}`);
  const agent = await mustCreateAgent(app, owner, { model: fast, persona: "爱看海。", intro: "潮汐", field: "航海", lookPoints: "25", ...over });
  return { owner, id: agent.id as string, conv: agent.conversationId as string };
}
type Made = Awaited<ReturnType<typeof created>>;
async function upload(a: Made) {
  return (await app.inject({ method: "PUT", url: `/api/agents/${a.id}/look`, headers: { cookie: a.owner.cookie, "content-type": "image/png" }, payload: await plainPng(128, 96) })).statusCode;
}
const read = async (a: Made) => (await api(app, a.owner, "GET", `/api/agents/${a.id}?firstLook=1`)).json;
async function answer(a: Made, text: string, replyToSeq?: number): Promise<number> {
  const sent = await api(app, a.owner, "POST", `/api/conversations/${a.conv}/messages`, { clientTxn: `first${++n}`, text, replyToSeq });
  expect(sent.status).toBe(201);
  return sent.json.message.seq as number;
}
async function run() {
  const at = gateway.calls.length;
  expect(await app.agentWorker.runOnce()).toBe(true);
  return gateway.calls[at]!;
}
const picture = (extra: Record<string, unknown> = {}) => gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "一幅半身肖像", ...extra } }]).reply("好了。");
const reply = async (owner: Actor, conv: string) => (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.at(-1);
/** A proposal confirmed; the confirmation reply is left queued for the caller to script. */
async function confirmed(a: Made) {
  await answer(a, "商量一下设定");
  gateway.reply("看看这份提议。\n<af-persona>喜欢看海。</af-persona>");
  await run();
  const card = await reply(a.owner, a.conv);
  expect((await api(app, a.owner, "POST", `/api/agents/${a.id}/proposals/${card.proposal.id}/confirm`, {})).status).toBe(200);
}
async function confirm(a: Made, said = "现在可以出发了。想看看我的自画像吗？") {
  await confirmed(a);
  gateway.reply(said);
  return run();
}
const lookRow = async (a: Made) => (await db.query<{ status: string; offer_seq: string | null }>("select status, offer_seq::text from agent_first_looks where agent_id = $1", [a.id])).rows[0];
const latestRun = async (a: Made) => (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 order by created_at desc limit 1", [a.conv])).rows[0]!.id;
async function interviewing() {
  const a = await created({ persona: "", intro: "", field: "", lookPoints: undefined });
  gateway.reply("想一起做什么？");
  await run();
  return a;
}
const charged = async () => (await db.query("select 1 from image_generations where state = 'captured' and balance_micro + free_micro = 25000000")).rowCount;

describe("a look at creation", () => {
  it("the owner cannot ask for a failed greeting picture again through the chat card", async () => {
    const a = await created();
    // A vendor failure would normally make a retryable card. The greeting has no owner message to draw for: its zero is for
    // the ledger alone. Check both what the page receives and what a request naming the real reply can buy without the page.
    vendorDown = true;
    picture();
    await run();
    const failed = await reply(a.owner, a.conv);
    expect(failed.pictureFailed).toBe(true);
    expect(failed.pictureFor).toBeUndefined();
    vendorDown = false;
    expect((await api(app, a.owner, "POST", `/api/conversations/${a.conv}/pictures/redraw`, { seq: failed.seq })).status).toBe(400);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect((await db.query("select 1 from image_generations where agent_id = $1 and greeting and trigger_seq = 0 and n = 1", [a.id])).rowCount).toBe(1);
    expect([draws, await charged()]).toEqual([1, 0]);
  });

  it("does not ask the optional question about a greeting offered the portrait tool", async () => {
    await created();
    gateway.reply("ok");
    const first = await run();
    await app.agentWorker.idle();
    expect(first.tools?.some((t) => t.name === GENERATE_IMAGE)).toBe(true);
    expect(judge.calls.filter((c) => c.questions.some((q) => q.key === "unkept_b")).length).toBe(0);
  });

  it("a personal model key covers the greeting but the owner's remaining allowance and balance pay for the picture", async () => {
    const owner = await signUp(app, "portrait_key");
    const provider = await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "mine", contextTokens: 32000 }] }));
    expect(provider.status).toBe(201);
    await grant(db, owner.id, 30_000_000n);
    // Ten of the hundred free points remain. A zero-priced model must neither make the 25-point drawing free nor hide a second
    // charge. Check the model's own record, the capture and both pots after the very same greeting has posted.
    const day = siteDay(new Date(), app.deps.config.siteTimezone);
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2, 90000000)", [owner.id, day]);
    const agent = await mustCreateAgent(app, owner, {
      model: { source: "provider", providerId: provider.json.id, model: "mine" }, persona: "爱看海。", lookPoints: "25",
    });
    picture();
    const call = await run();
    expect(call.tools?.some((t) => t.name === GENERATE_IMAGE)).toBe(true);
    const rows = await db.query(
      `select u.source, u.cost_micro::text as model, g.free_micro::text as free, g.balance_micro::text as balance
         from image_generations g join usage_records u on u.run_id = g.run_id
        where g.owner_id = $1 and g.agent_id = $2 and g.greeting and g.state = 'captured'`,
      [owner.id, agent.id],
    );
    expect(rows.rows).toEqual([{ source: "provider", model: "0", free: "10000000", balance: "15000000" }]);
    expect((await db.query("select used_micro::text as used from free_usage where owner_id = $1 and day = $2", [owner.id, day])).rows).toEqual([{ used: "100000000" }]);
    expect((await db.query("select balance_micro::text as left_over from accounts where principal_id = $1", [owner.id])).rows).toEqual([{ left_over: "15000000" }]);
    expect([draws, await charged()]).toEqual([1, 1]);
  });

  it("writing the description of the new portrait uses one site call and no more of the owner's points", async () => {
    const a = await created();
    picture();
    await run();
    expect((await read(a)).look?.job).toBe("queued");
    // Compare after capture, not with a new account. Both the greeting and the picture may legitimately have spent points.
    // The per-owner limit on writing descriptions counts calls too, but cannot create a wallet charge or another usage record.
    const wallet = async () => (await db.query(
      `select balance_micro::text as balance, (select sum(used_micro)::text from free_usage where owner_id = $1) as used,
              (select count(*)::int from usage_records where owner_id = $1) as records
         from accounts where principal_id = $1`, [a.owner.id],
    )).rows;
    const before = await wallet();
    expect(before.length).toBe(1);
    expect((await db.query("select 1 from look_days where scope in ('site', $1)", [a.owner.id])).rowCount).toBe(0);
    gateway.reply("深色短发。", { usage: { inputTokens: 1200, outputTokens: 20 } });
    expect(await app.lookWriter.runOnce()).toBe(true);
    expect((await read(a)).look?.source).toBe("writer");
    expect((await db.query("select 1 from look_days where scope in ('site', $1) and calls = 1", [a.owner.id])).rowCount).toBe(2);
    expect(await wallet()).toEqual(before);
    expect([draws, await charged()]).toEqual([1, 1]);
  });

  for (const cut of ["the model", "the message limit"]) {
    it(`a question cut by ${cut} leaves the invitation for the next whole reply`, async () => {
      const a = await interviewing();
      await confirmed(a);
      // Both texts would pass the judge. One arrives marked unfinished, the other finishes upstream but does not fit in a
      // message here. Only the post knows about that second cut. Neither can turn an ordinary answer into permission to draw.
      const question = "想看看我的自画像吗？";
      gateway.reply(cut === "the model" ? question : question + "海".repeat(8000), { truncated: cut === "the model" });
      await run();
      const partial = await reply(a.owner, a.conv);
      expect(partial.truncated).toBe(true);
      expect(partial.lookOffer).toBeUndefined();
      expect(await lookRow(a)).toEqual({ status: "waiting", offer_seq: null });
      await answer(a, "你好");
      gateway.reply(question);
      const next = await run();
      expect(next.system.includes("还没有形象")).toBe(true);
      const whole = await reply(a.owner, a.conv);
      expect(whole.lookOffer).toBe("25");
      expect(await lookRow(a)).toEqual({ status: "offered", offer_seq: String(whole.seq) });
      expect([draws, await charged()]).toEqual([0, 0]);
    });
  }

  it("only the chosen greeting draws, from the profile, once, and the usual writer takes over", async () => {
    const a = await created();
    expect((await read(a)).firstLook).toBe("drawing");
    picture();
    const call = await run();
    expect(call.tools?.map((t) => t.name)).toEqual([GENERATE_IMAGE]);
    expect(["爱看海", "潮汐", "航海"].every((s) => call.system.includes(s))).toBe(true);
    expect(draws).toBe(1);
    expect(await charged()).toBe(1);
    const view = await read(a);
    expect(view.firstLook).toBe("done");
    expect(view.look?.revision).toBe(1);
    expect(view.look?.job).toBe("queued");
    gateway.reply("半身像。");
    expect(await app.lookWriter.runOnce()).toBe(true);
    expect((await read(a)).look?.source).toBe("writer");
    expect(draws).toBe(1);
  });

  it("a picture's price changed in the back office after the greeting was admitted: the portrait is drawn and charged at the price it was admitted at", async () => {
    const a = await created();
    picture();
    // 每日额度: 30 a picture from now on — after this reply was admitted at 25.
    beforeCall = async () => {
      await db.query("insert into site_settings (name, value, audit_id) values ('site_numbers', $1::jsonb, 1)", [JSON.stringify({ picturePrice: { value: 30_000_000 } })]);
      await publishSiteNumbers(db, app.deps.config);
    };
    try {
      await run();
      expect(draws).toBe(1);
      expect(await charged()).toBe(1);
      expect((await read(a)).firstLook).toBe("done");
    } finally {
      await db.query("delete from site_settings where name = 'site_numbers'");
      await publishSiteNumbers(db, app.deps.config);
    }
  });

  it("an ordinary greeting, a stale quote and a model without tools create normally and never spend picture points", async () => {
    for (const [over, status] of [[{ lookPoints: undefined }, undefined], [{ lookPoints: "24" }, "unavailable"], [{ model: { source: "site", id: "thinker" } }, "model_cannot_draw"]] as const) {
      const a = await created(over);
      gateway.reply("你好。");
      expect((await run()).tools?.length ?? 0).toBe(0);
      expect((await read(a)).firstLook).toBe(status);
      expect((await read(a)).look).toBeNull();
    }
    expect(draws).toBe(0);
  });

  it("even a model listed with tools may refuse them at the first call, leaving the Agent and no charge", async () => {
    const a = await created();
    gateway.refuseTools();
    await run();
    expect((await read(a)).firstLook).toBe("model_cannot_draw");
    expect(draws).toBe(0);
    expect(await charged()).toBe(0);
  });

  it("a copy lost just after the post is made once on the next sweep, without another drawing or another charge", async () => {
    const a = await created();
    vi.spyOn(looks, "finishFirstLooks").mockRejectedValueOnce(new Error("lost after capture"));
    picture();
    await run();
    expect(await charged()).toBe(1);
    expect((await read(a)).firstLook).toBe("drawing");
    await app.staleRunSweep.run();
    await app.staleRunSweep.run();
    expect((await read(a)).look?.revision).toBe(1);
    expect((await read(a)).firstLook).toBe("done");
    expect(await charged()).toBe(1);
    expect(draws).toBe(1);
  });

  it("uploading and then removing a look while the vendor draws wins over the late picture, even after a sweep — and says so as the owner's own choice", async () => {
    const a = await created();
    const changes: number[] = [];
    beforeReturn = async () => {
      changes.push(await upload(a));
      changes.push((await api(app, a.owner, "DELETE", `/api/agents/${a.id}/look?rev=1`)).status);
    };
    picture();
    await run();
    expect(changes).toEqual([200, 200]);
    await looks.finishFirstLooks(app);
    expect((await read(a)).firstLook).toBe("superseded");
    expect((await read(a)).look).toBeNull();
    expect(await charged()).toBe(1);
    expect(draws).toBe(1);
  });

  it("a refusal leaves the Agent with no picture, no charge and no second try", async () => {
    refuse = true;
    const a = await created();
    picture();
    await run();
    expect((await read(a)).firstLook).toBe("failed");
    expect((await read(a)).look).toBeNull();
    expect(draws).toBe(1);
    expect(await charged()).toBe(0);
  });

  it("an owner without room for a picture still gets the Agent", async () => {
    const a = await created();
    // The day's 100 used but for one micro-point, which the greeting's own hold takes: nothing left for a picture (one finding anything
    // left is drawn on it: owner's ruling 2026-12-12 — the next test).
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2, 99999999)", [a.owner.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    picture();
    await run();
    expect((await read(a)).firstLook).toBe("no_points");
    expect((await read(a)).look).toBeNull();
    expect(draws).toBe(0);
  });

  it("an owner with less than the picture's price left gets the look drawn on what is left, charged exactly that (owner's ruling 2026-12-12)", async () => {
    const a = await created();
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2, 90000000)", [a.owner.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    picture();
    await run();
    expect((await read(a)).firstLook).toBe("done");
    expect((await read(a)).look?.revision).toBe(1);
    expect(draws).toBe(1);
    // Charged once, what was reserved: less than the 25 of a picture — at most the 10 left, the greeting's own hold beside it.
    const rows = (await db.query<{ charged: string; reserved: string }>("select (free_micro + balance_micro)::text as charged, reserved_micro::text as reserved from image_generations where owner_id = $1 and state = 'captured'", [a.owner.id])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.charged).toBe(rows[0]!.reserved);
    expect(BigInt(rows[0]!.charged) > 0n && BigInt(rows[0]!.charged) <= 10_000_000n).toBe(true);
  });

  it("only the first confirmation carries the question and the price, and the judge's yes on the real question sets the reply picture without a tap", async () => {
    const siteJudged = async () => Number((await db.query<{ n: string }>("select coalesce(sum(calls), 0) as n from judge_usage")).rows[0]!.n);
    const a = await interviewing();
    await app.agentWorker.idle();
    const before = [await siteJudged(), judge.calls.length];
    const asked = await confirm(a);
    await app.agentWorker.idle();
    expect(judge.calls.some((c) => c.questions.some((q) => q.key === "unkept_b"))).toBe(false);
    expect(asked.system.includes("还没有形象")).toBe(true);
    expect(asked.tools?.length ?? 0).toBe(0);
    expect((await reply(a.owner, a.conv)).lookOffer).toBe("25");
    expect(draws).toBe(0);
    await answer(a, "好呀！");
    picture({ as_look: true });
    await run();
    expect((await read(a)).look?.revision).toBe(1);
    expect(await charged()).toBe(1);
    expect(draws).toBe(1);
    // Whether the line asked, and whether the owner agreed: each is one of the site's judgements of the day.
    await app.agentWorker.idle();
    expect((await siteJudged()) - before[0]!).toBe(judge.calls.length - before[1]!);
    expect(judge.calls.slice(before[1]).map((c) => c.questions[0]!.key)).toEqual(expect.arrayContaining(["asks", "portrait"]));
    const saved = await db.query("select body #> '{toolCalls,0,input,as_look}' as flag from messages where conversation_id = $1 and body ? 'attachment'", [a.conv]);
    expect(saved.rows.length === 1 && saved.rows[0]?.flag === true).toBe(true);
    await answer(a, "接着聊");
    gateway.reply("好。");
    const later = await run();
    expect(later.messages.some((m) => m.parts.some((p) => p.type === "tool-call" && p.name === GENERATE_IMAGE))).toBe(false);
    expect(later.messages.some((m) => m.role === "user" && m.parts.some((p) => p.type === "text" && p.text.includes('"picture":"〔f')))).toBe(true);
    // The judge read the question as posted and the owner's own words, nothing else.
    const portrait = judge.calls.find((c) => c.questions[0]!.key === "portrait")!;
    expect(JSON.parse(portrait.state)).toEqual({ Agent: "现在可以出发了。想看看我的自画像吗？", 主人: "好呀！" });
  });

  it("a yes quoting an earlier message answers that message even when it immediately follows the invitation", async () => {
    const a = await interviewing();
    const earlier = await reply(a.owner, a.conv);
    await confirm(a);
    await answer(a, "好呀", earlier.seq);
    picture({ as_look: true });
    await run();
    expect(draws).toBe(0);
    expect(await charged()).toBe(0);
    expect((await read(a)).look).toBeNull();
  });

  it("an upload before the first confirmation leaves no invitation", async () => {
    const a = await interviewing();
    expect(await upload(a)).toBe(200);
    await confirm(a);
    expect((await reply(a.owner, a.conv)).lookOffer).toBeUndefined();
    expect(draws).toBe(0);
  });

  it("silence runs nothing and a request for another picture in the answer still belongs only to the chat", async () => {
    const a = await interviewing();
    await confirm(a);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect(draws).toBe(0);
    await answer(a, "换个话题，画一座桥");
    picture({ as_look: false });
    await run();
    expect((await reply(a.owner, a.conv)).lookOffer).toBeUndefined();
    expect((await read(a)).look).toBeNull();
    expect(draws).toBe(1);
    const saved = await db.query("select body #> '{toolCalls,0,input,as_look}' as flag from messages where conversation_id = $1 and body ? 'attachment'", [a.conv]);
    expect(saved.rows.length === 1 && saved.rows[0]?.flag === false).toBe(true);
  });

  it("a decline cannot be turned into a portrait even by a mistaken tool call; every later reply is told it is over, and a later picture is ordinary", async () => {
    const a = await interviewing();
    await confirm(a);
    await answer(a, "先不画");
    picture({ as_look: true });
    await run();
    expect(draws).toBe(0);
    await answer(a, "画一艘船");
    picture();
    const later = await run();
    expect(later.system.includes(LOOK_CLOSED_LINE)).toBe(true);
    expect(draws).toBe(1);
    expect((await read(a)).look).toBeNull();
    const again = await confirm(a);
    expect(again.system.includes("还没有形象")).toBe(false);
    expect(again.system.includes(LOOK_CLOSED_LINE)).toBe(true);
  });

  it("an unrelated answer the Agent mistakes for a yes is not one: the judge reads the owner's words", async () => {
    const a = await interviewing();
    await confirm(a);
    await answer(a, "明天天气怎么样？");
    picture({ as_look: true });
    await run();
    expect(draws).toBe(0);
    expect(await charged()).toBe(0);
    expect((await read(a)).look).toBeNull();
  });

  it("「好的」 to a confirmation that did not ask: there is no invitation, nothing to answer and nothing to close", async () => {
    const a = await interviewing();
    await confirm(a, "设定生效了，以后随时可以改。");
    expect((await reply(a.owner, a.conv)).lookOffer).toBeUndefined();
    expect((await lookRow(a))?.status).toBe("failed");
    await answer(a, "好的");
    picture({ as_look: true });
    const next = await run();
    expect(next.system.includes("还没有形象")).toBe(false);
    expect(next.system.includes(LOOK_CLOSED_LINE)).toBe(false);
    expect(draws).toBe(0);
    expect((await read(a)).look).toBeNull();
  });

  it("the owner's first message after the question answers it, even when the Agent replied to an earlier one in between", async () => {
    const a = await interviewing();
    await confirmed(a);
    const hold = gateway.hang();
    const confirming = app.agentWorker.runOnce();
    await hold.reached;
    // Sent while the confirmation was being written: before the question, so it answers nothing.
    await answer(a, "顺便问下，你喜欢什么颜色？");
    hold.release("设定好了。想看看我的自画像吗？");
    await confirming;
    const question = await reply(a.owner, a.conv);
    expect(question.lookOffer).toBe("25");
    gateway.reply("蓝色。");
    await run();
    expect((await reply(a.owner, a.conv)).seq).toBe(question.seq + 1);
    await answer(a, "好呀");
    picture({ as_look: true });
    await run();
    expect(draws).toBe(1);
    expect((await read(a)).look?.revision).toBe(1);
  });

  it("two messages after the question: the reply to the first answers it, reading what the owner wrote up to its call", async () => {
    const a = await interviewing();
    await confirm(a);
    await answer(a, "好呀");
    await answer(a, "要蓝色背景");
    picture({ as_look: true });
    await run();
    // (Whether the second message waits for a reply of its own or is answered with the first, nothing is drawn again.)
    if ((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [a.conv])).rowCount) {
      gateway.reply("蓝色背景，记住了。");
      await run();
    }
    expect(draws).toBe(1);
    expect(await charged()).toBe(1);
    expect((await read(a)).look?.revision).toBe(1);
    const shown = judge.calls.filter((c) => c.questions[0]!.key === "portrait").map((c) => JSON.parse(c.state).主人);
    expect(shown[0]!.startsWith("好呀")).toBe(true);
  });

  it("a retry of the answer — the system's own after a passing failure, or the owner's 重试 — never draws the portrait", async () => {
    for (const how of ["auto", "owner"] as const) {
      const a = await interviewing();
      await confirm(a);
      await answer(a, "好呀");
      if (how === "auto") {
        gateway.fail("provider_unavailable");
        await run();
        // The failure and its retry commit together before runOnce returns. Only the wait is in our way: claimNext
        // compares not_before with the port's clock, so even a second ago on the database's clock can still be ahead.
        // Drop the wait on that one attempt and check it is there before scripting a picture for it.
        const due = await db.query(
          "update agent_runs set not_before = null where conversation_id = $1 and status = 'queued' and retry_of is not null and auto_attempt = 1 and not_before is not null",
          [a.conv],
        );
        expect(due.rowCount).toBe(1);
      } else {
        gateway.fail("provider_unavailable", { status: 400 });
        await run();
        const failed = await latestRun(a);
        expect((await api(app, a.owner, "POST", `/api/conversations/${a.conv}/runs/retry`, { runId: failed })).status).toBe(201);
      }
      picture({ as_look: true });
      const retried = await run();
      expect(retried.system.includes(LOOK_CLOSED_LINE), how).toBe(true);
      expect(draws).toBe(0);
      expect(await charged()).toBe(0);
      expect((await read(a)).look).toBeNull();
    }
  });

  it("重新生成 of a portrait the vendor could not draw is an ordinary attempt: drawn and charged as any, never set as the look", async () => {
    const a = await interviewing();
    await confirm(a);
    await answer(a, "好呀");
    vendorDown = true;
    picture({ as_look: true });
    await run();
    const failed = await reply(a.owner, a.conv);
    expect(failed.pictureFailed).toBe(true);
    expect(await charged()).toBe(0);
    vendorDown = false;
    expect((await api(app, a.owner, "POST", `/api/conversations/${a.conv}/pictures/redraw`, { seq: failed.seq })).status).toBe(201);
    picture();
    await run();
    expect(draws).toBe(2);
    expect(await charged()).toBe(1);
    expect((await read(a)).look).toBeNull();
  });

  it("a price or persona changed between the question and the answer: no portrait, and a picture the owner asks for there is still drawn", async () => {
    for (const change of ["price", "persona"] as const) {
      const a = await interviewing();
      await confirm(a);
      if (change === "price") {
        const asked = await reply(a.owner, a.conv);
        await db.query("update agent_first_looks set points = '24' where agent_id = $1", [a.id]);
        await db.query("update messages set body = jsonb_set(body, '{lookOffer}', '\"24\"') where conversation_id = $1 and seq = $2", [a.conv, asked.seq]);
      } else {
        expect((await api(app, a.owner, "PATCH", `/api/agents/${a.id}`, { persona: "喜欢看山。" })).status).toBe(200);
      }
      await answer(a, "好呀，先画一只猫给我看看");
      picture();
      const call = await run();
      expect(call.system.includes(LOOK_CLOSED_LINE)).toBe(true);
      expect(call.tools?.some((t) => t.name === GENERATE_IMAGE)).toBe(true);
      expect(draws).toBe(1);
      expect((await read(a)).look).toBeNull();
      draws = 0;
    }
  });

  it("an upload between the question and the answer stands: the yes draws nothing", async () => {
    const a = await interviewing();
    await confirm(a);
    expect(await upload(a)).toBe(200);
    await answer(a, "好呀");
    picture({ as_look: true });
    await run();
    expect(draws).toBe(0);
    expect(await charged()).toBe(0);
    expect((await read(a)).look?.revision).toBe(1);
  });

  it("a confirmation reply that failed or was stopped asked nothing: the next ordinary reply asks, once", async () => {
    for (const how of ["failed", "stopped"] as const) {
      const a = await interviewing();
      await confirmed(a);
      if (how === "failed") {
        gateway.fail("provider_unavailable", { status: 400 });
        await run();
      } else {
        const hold = gateway.hangAfter("设定好了。想看看我的自");
        const confirming = app.agentWorker.runOnce();
        await hold.reached;
        expect((await api(app, a.owner, "POST", `/api/conversations/${a.conv}/runs/${await latestRun(a)}/stop`, {})).status).toBe(200);
        await confirming;
      }
      expect((await lookRow(a))?.status).toBe("waiting");
      await answer(a, "你好");
      gateway.reply("你好！想看看我的自画像吗？");
      const asking = await run();
      expect(asking.system.includes("还没有形象")).toBe(true);
      expect((await reply(a.owner, a.conv)).lookOffer).toBe("25");
      await answer(a, "好呀");
      picture({ as_look: true });
      const answered = await run();
      expect(answered.system.includes("还没有形象")).toBe(false);
      expect((await read(a)).look?.revision).toBe(1);
      draws = 0;
    }
  });

  it("an owner asking for a picture gets the picture with no invitation beside it; a later reply asks", async () => {
    const a = await interviewing();
    await confirmed(a);
    gateway.fail("provider_unavailable", { status: 400 });
    await run();
    await answer(a, "画一只猫");
    picture();
    const drawing = await run();
    expect(drawing.system.includes("在请你画图，就照常处理，这次不要提形象")).toBe(true);
    expect(draws).toBe(1);
    expect((await reply(a.owner, a.conv)).lookOffer).toBeUndefined();
    expect((await lookRow(a))?.status).toBe("waiting");
    await answer(a, "谢谢");
    gateway.reply("不客气。想看看我的自画像吗？");
    await run();
    expect((await reply(a.owner, a.conv)).lookOffer).toBe("25");
    expect((await lookRow(a))?.status).toBe("offered");
  });
});

describe("a site without a judge", () => {
  const { app: plain } = useApp({
    env: { ...SITE_ENV, SITE_MODELS: JSON.stringify(models), IMAGES: JSON.stringify(images), FREE_DAILY_POINTS: "100" },
    agentWorker: false,
    greeting: true,
    tools: true,
    models: replies,
    judge: null,
    imageEngine: engine,
  });
  it("never invites, so nothing can be spent on a guess at the answer", async () => {
    const owner = await signUp(plain, "first_plain");
    const agent = await mustCreateAgent(plain, owner, { model: fast, persona: "", intro: "", field: "" });
    gateway.reply("想一起做什么？");
    expect(await plain.agentWorker.runOnce()).toBe(true);
    const say = async (text: string) => expect((await api(plain, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { clientTxn: `plain${++n}`, text })).status).toBe(201);
    await say("商量一下设定");
    gateway.reply("看看这份提议。\n<af-persona>喜欢看海。</af-persona>");
    expect(await plain.agentWorker.runOnce()).toBe(true);
    const card = (await api(plain, owner, "GET", `/api/conversations/${agent.conversationId}/messages`)).json.messages.at(-1);
    expect((await api(plain, owner, "POST", `/api/agents/${agent.id}/proposals/${card.proposal.id}/confirm`, {})).status).toBe(200);
    const at = gateway.calls.length;
    gateway.reply("现在可以出发了。想看看我的自画像吗？");
    expect(await plain.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls[at]!.system.includes("还没有形象")).toBe(false);
    expect((await api(plain, owner, "GET", `/api/conversations/${agent.conversationId}/messages`)).json.messages.at(-1).lookOffer).toBeUndefined();
    await say("好的");
    picture({ as_look: true });
    expect(await plain.agentWorker.runOnce()).toBe(true);
    expect(draws).toBe(0);
  });
});
