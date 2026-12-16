import { afterEach, describe, expect, it } from "vitest";
import type { WithExternal } from "../src/agents/external/authority.ts";
import { standingSql } from "../src/agents/external/kind.ts";
import { createWaitingSeam } from "../src/agents/external/waiting.ts";
import { GENERATE_IMAGE, IMAGE_MADE, IMAGE_NOT_MADE, IMAGE_UNAVAILABLE } from "../src/agents/tools/image.ts";
import type { ImageEngine, ImageOutcome } from "../src/images/engine.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";
import { wave } from "./helpers/audio.ts";
import { pick } from "./helpers/catalog.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Pictures in chat — the owner's 重新生成 on a failed picture card (docs/design/2026-12-08-picture-retry.md: a press is a new reply run
 * answering the same owner message again, `redraw_seq`; its tool makes the NEXT attempt in the ledger, reserved and charged as a first
 * one). On the real routes, port, worker and database, with the scripted chat model and a FAKE image engine (no vendor is called): a
 * vendor that does not answer is simulated by the engine's `unknown` outcome, one that fails by `failed`, one that refuses by `refused`.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
/** The site's models, and one whose entry says it cannot use tools (`plain`): no reply of it is offered any. */
const MODELS_ = JSON.parse(SITE_ENV.SITE_MODELS) as Array<Record<string, unknown>>;
const SITE_MODELS = JSON.stringify([
  ...MODELS_,
  { ...MODELS_.find((m) => m.id === "fast"), id: "plain", label: "Plain", model: "plain-1", tools: false },
  { ...MODELS_.find((m) => m.id === "fast"), id: "listens", label: "Listens", protocol: "gemini", model: pick("a model that listens", (e) => e.audioIn === true).id },
]);
const ENV = { ...SITE_ENV, SITE_MODELS, FREE_DAILY_POINTS: "40", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify(IMAGES) };

/** The fake engine: its next answers in order (then a picture), and every prompt it was sent. */
const vendor = { answers: [] as ImageOutcome[], prompts: [] as string[] };
const engine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate(prompt) {
    vendor.prompts.push(prompt);
    return vendor.answers.shift() ?? { kind: "made", bytes: await plainPng(64, 48) };
  },
};
const gateway = scriptedGateway();
const { app, db } = useApp({ env: ENV, models: gateway, agentWorker: false, tools: true, imageEngine: engine });

afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
  vendor.answers = [];
  vendor.prompts.length = 0;
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
const PROMPT = "一只在雨里的橘猫，水彩风格";
const NO_ANSWER: ImageOutcome = { kind: "unknown", reason: "timeout" };
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `rd${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
/** One reply that draws (no first words, so no acknowledgement) and then says `words`. */
const drawing = (words: string) => gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: PROMPT } }]).reply(words);
const resultOf = (call: ModelCall) => (call.steps ?? []).at(-1)!.results[0]!.output as Record<string, string>;
const fromAgent = async (who: Actor, conv: string, agentId: string): Promise<any[]> =>
  (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: any) => m.senderId === agentId && !m.ack);
const records = async (conv: string) =>
  (await db.query("select n, state, trigger_seq::int as seq, (free_micro + balance_micro)::text as charged from image_generations where conversation_id = $1 order by n", [conv])).rows;
const redraw = (who: Actor, conv: string, seq: number) => api(app, who, "POST", `/api/conversations/${conv}/pictures/redraw`, { seq });
const pictureCharges = async (ownerId: string) =>
  (await db.query<{ total: string }>("select coalesce(sum(free_micro + balance_micro), 0)::text as total from image_generations where owner_id = $1", [ownerId])).rows[0]!.total;

/** The owner's message, a first attempt that does not come (`first`), and the failed reply: its seq and `pictureFor`. */
async function failedOnce(name: string, first: ImageOutcome = NO_ANSWER) {
  const w = await owned(name);
  const asked = await say(w.owner, w.conv, "画一只淋雨的橘猫");
  vendor.answers = [first];
  drawing("这张图创作失败。");
  await app.agentWorker.runOnce();
  const [failed] = await fromAgent(w.owner, w.conv, w.agent.id);
  return { ...w, asked, failed };
}

describe("a press of 重新生成", () => {
  it("is a new reply answering the same message again: the next attempt is drawn, reserved and charged as the first; the first record stays as it ended", async () => {
    const { owner, agent, conv, asked, failed } = await failedOnce("rd_own");
    // What the failed reply carries: its note, its card (every reader), the message it drew for.
    expect(failed).toMatchObject({ text: "这张图创作失败。", pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: asked });
    expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: IMAGE_NOT_MADE });
    const before = await records(conv);
    expect(before).toEqual([{ n: 1, state: "unknown", seq: asked, charged: "0" }]);

    const pressed = await redraw(owner, conv, failed.seq);
    expect(pressed.status).toBe(201);
    expect(pressed.json.run).toMatchObject({ status: "queued", redraws: asked });
    drawing("画好了，一只在雨里的橘猫。");
    await app.agentWorker.runOnce();
    // The model was given the conversation up to the owner's message — not its failed reply — and its tool drew again.
    expect(JSON.stringify(gateway.calls.at(-2)!.messages)).not.toContain("这张图创作失败。");
    expect(resultOf(gateway.calls.at(-1)!)).toMatchObject({ note: IMAGE_MADE });
    expect(vendor.prompts).toEqual([PROMPT, PROMPT]);
    const replies = await fromAgent(owner, conv, agent.id);
    expect(replies).toHaveLength(2);
    expect(replies[1]).toMatchObject({ text: "画好了，一只在雨里的橘猫。", attachment: { inline: true }, pictureFor: asked });
    expect(replies[1].pictureFailed).toBeUndefined();
    // The ledger: the first attempt untouched, the second captured and charged once, exactly its reservation.
    expect(await records(conv)).toEqual([...before, { n: 2, state: "captured", seq: asked, charged: "6000000" }]);
    expect(await pictureCharges(owner.id)).toBe("6000000");
    // The old reply is no longer the latest attempt: pressing it again leaves nothing to do.
    expect((await redraw(owner, conv, failed.seq)).json.error).toBe("nothing_to_retry");
    // The run is the owner's own redraw, never tried again by the system on its own.
    const run = (await db.query("select lane, owner_retry, redraw_seq::int as redraw, call_seqs::text as calls from agent_runs where conversation_id = $1 order by created_at desc limit 1", [conv])).rows[0];
    expect(run).toEqual({ lane: "own", owner_retry: true, redraw: asked, calls: `{${asked}}` });
  });

  it("does not send again a recording the first attempt heard: the new attempt reads that it went with that reply", async () => {
    const owner = await signUp(app, "rdclip");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "listens" }, persona: "简短地回答。" });
    const conv = agent.conversationId as string;
    const uploaded = await app.inject({
      method: "POST", url: `/api/conversations/${conv}/attachments`,
      headers: { cookie: owner.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "a.wav", type: "audio/wav", data: wave(1) }]),
    });
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { attachmentId: uploaded.json().id, text: "画一只淋雨的橘猫", clientTxn: `rd${++txn}` })).status).toBe(201);
    vendor.answers = [NO_ANSWER];
    drawing("这张图创作失败。");
    await app.agentWorker.runOnce();
    const clips = (call: ModelCall) => call.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio")).length;
    expect(clips(gateway.calls[0]!)).toBe(1);
    const [failed] = await fromAgent(owner, conv, agent.id);
    expect((await redraw(owner, conv, failed.seq)).status).toBe(201);
    drawing("画好了。");
    await app.agentWorker.runOnce();
    const again = gateway.calls.slice(2);
    expect(again.length).toBeGreaterThan(0);
    expect(again.map(clips)).toEqual(again.map(() => 0));
    const texts = again[0]!.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
    expect(texts.some((s) => s.includes("a.wav") && s.endsWith("（这段录音当时已发给你，本轮不再附上）"))).toBe(true);
  });

  it("never two attempts in flight: a second press while the first is queued is refused; an attempt that stores nothing is never charged, and the latest failed reply may be pressed again", async () => {
    const { owner, agent, conv, asked, failed } = await failedOnce("rd_twice");
    expect((await redraw(owner, conv, failed.seq)).status).toBe(201);
    const second = await redraw(owner, conv, failed.seq);
    expect([second.status, second.json.error]).toEqual([409, "busy_run"]);
    vendor.answers = [NO_ANSWER];
    drawing("这次创作还是失败了。");
    await app.agentWorker.runOnce();
    const replies = await fromAgent(owner, conv, agent.id);
    expect(replies.map((r) => [r.pictureFailed, r.pictureFor])).toEqual([
      [true, asked],
      [true, asked],
    ]);
    expect((await records(conv)).map((r) => [r.n, r.state, r.charged])).toEqual([
      [1, "unknown", "0"],
      [2, "unknown", "0"],
    ]);
    expect(await pictureCharges(owner.id)).toBe("0");
    // The newer failed reply is the one to press; the older is not.
    expect((await redraw(owner, conv, failed.seq)).json.error).toBe("nothing_to_retry");
    expect((await redraw(owner, conv, replies[1].seq)).status).toBe(201);
    drawing("这次画好了。");
    await app.agentWorker.runOnce();
    expect((await records(conv)).map((r) => [r.n, r.state])).toEqual([
      [1, "unknown"],
      [2, "unknown"],
      [3, "captured"],
    ]);
  });

  it("after 画图暂时不可用 (the vendor failed) it may be pressed — and meets the same checks again; after a refusal it may not", async () => {
    const down = await failedOnce("rd_down", { kind: "failed", reason: "status", http: 500 });
    expect(down.failed).toMatchObject({ pictureNote: { status: "unavailable" }, pictureFailed: true });
    expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: IMAGE_UNAVAILABLE });
    expect((await redraw(down.owner, down.conv, down.failed.seq)).status).toBe(201);
    vendor.answers = [{ kind: "failed", reason: "status", http: 500 }];
    drawing("还是用不了。");
    await app.agentWorker.runOnce();
    expect((await records(down.conv)).map((r) => [r.n, r.state])).toEqual([
      [1, "failed"],
      [2, "failed"],
    ]);

    const refused = await failedOnce("rd_refused", { kind: "refused", category: "sexual" });
    expect(refused.failed).toMatchObject({ pictureNote: { status: "refused" }, pictureFailed: true });
    const res = await redraw(refused.owner, refused.conv, refused.failed.seq);
    expect([res.status, res.json.error]).toEqual([400, "invalid_request"]);
  });

  it("not after a held-back description or no points left (no card, nothing was drawn), nor on a reply that did not draw", async () => {
    const { owner, agent, conv } = await owned("rd_points");
    // The day's 40 used but for one micro-point, which the reply's own hold takes: nothing left for a picture (one finding anything left
    // is drawn on it: owner's ruling 2026-12-12).
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, 39999999)", [owner.id]);
    await say(owner, conv, "画一只猫");
    drawing("今天画不了。");
    await app.agentWorker.runOnce();
    const [short] = await fromAgent(owner, conv, agent.id);
    expect(short.pictureNote).toMatchObject({ status: "no_points" });
    expect(short.pictureFailed).toBeUndefined();
    expect((await redraw(owner, conv, short.seq)).json.error).toBe("invalid_request");
    // (The day's allowance back for the next reply: the one before took the last micro-point.)
    await db.query("update free_usage set used_micro = 0 where owner_id = $1", [owner.id]);
    await say(owner, conv, "那随便说点什么");
    gateway.reply("好的。");
    await app.agentWorker.runOnce();
    const plain = (await fromAgent(owner, conv, agent.id)).at(-1);
    expect((await redraw(owner, conv, plain.seq)).json.error).toBe("invalid_request");
  });

  it("a press whose reply drew nothing (no points left) leaves the card the latest: pressed again, it draws — reserved and charged as a first", async () => {
    const { owner, agent, conv, asked, failed } = await failedOnce("rd_short");
    const used = (micro: number) =>
      db.query(
        "insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, $2) on conflict (owner_id, day) do update set used_micro = excluded.used_micro",
        [owner.id, micro],
      );
    // No points left for a picture, though one micro-point for the reply itself to start on (its own hold takes it; a picture finding
    // anything left is drawn on it: owner's ruling 2026-12-12).
    await used(39_999_999);
    expect((await redraw(owner, conv, failed.seq)).status).toBe(201);
    drawing("今天画不了。");
    await app.agentWorker.runOnce();
    const short = (await fromAgent(owner, conv, agent.id)).at(-1);
    expect(short).toMatchObject({ pictureNote: { status: "no_points" }, pictureFor: asked });
    expect(short.pictureFailed).toBeUndefined();
    expect(await records(conv)).toEqual([{ n: 1, state: "unknown", seq: asked, charged: "0" }]);
    // That reply has no card to press; the failed card is still the latest attempt, and its press is taken.
    expect((await redraw(owner, conv, short.seq)).json.error).toBe("invalid_request");
    await used(0);
    expect((await redraw(owner, conv, failed.seq)).status).toBe(201);
    drawing("画好了。");
    await app.agentWorker.runOnce();
    expect((await records(conv)).map((r) => [r.n, r.state, r.charged])).toEqual([
      [1, "unknown", "0"],
      [2, "captured", "6000000"],
    ]);
    // Now a later reply has a card: the old one leaves nothing to do.
    expect((await redraw(owner, conv, failed.seq)).json.error).toBe("nothing_to_retry");
  });

  it("refused before any reply is queued when it could not draw: the Agent's model cannot use tools, the drawing service is off for a while", async () => {
    const { owner, agent, conv, failed } = await failedOnce("rd_cannot");
    const runsOf = async () => (await db.query("select count(*)::int as n from agent_runs where conversation_id = $1", [conv])).rows[0].n as number;
    const before = await runsOf();
    // A model that cannot use tools (its site entry says so): no reply of it is offered the tool.
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { model: { source: "site", id: "plain" } })).status).toBe(200);
    const plain = await redraw(owner, conv, failed.seq);
    expect([plain.status, plain.json.error]).toEqual([409, "model_cannot_draw"]);
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { model: FAST })).status).toBe(200);
    // The site breaker open (the vendor failing for everyone): what the pipeline asks before it reserves anything.
    const pictures = app.deps.pictures!;
    const breaker = pictures.breaker;
    pictures.breaker = { allows: () => false, record: () => false };
    try {
      const off = await redraw(owner, conv, failed.seq);
      expect([off.status, off.json.error]).toEqual([409, "pictures_unavailable"]);
    } finally {
      pictures.breaker = breaker;
    }
    expect(await runsOf()).toBe(before);
    expect((await records(conv)).map((r) => r.n)).toEqual([1]);
    // As it was, the press is taken.
    expect((await redraw(owner, conv, failed.seq)).status).toBe(201);
    drawing("画好了。");
    await app.agentWorker.runOnce();
  });

  it("an external Agent's reply is not found here, as for 重试 (its standing read with its row)", async () => {
    const { owner, agent, conv, failed } = await failedOnce("rd_external");
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agent.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    await db.query(
      "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form, processor) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full', null)",
      [agent.id, c.rows[0]!.id],
    );
    const config = app.deps.config as WithExternal;
    config.external = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: { warn: () => {} } as never, db });
    try {
      const res = await redraw(owner, conv, failed.seq);
      expect([res.status, res.json.error]).toEqual([404, "not_found"]);
    } finally {
      delete config.external;
    }
    expect((await records(conv)).map((r) => r.n)).toEqual([1]);
  });

  it("only the Agent's owner: anyone else is told it does not exist (a member of the group, a stranger)", async () => {
    const owner = await signUp(app, "rd_g_owner");
    const member = await signUp(app, "rd_g_member");
    const stranger = await signUp(app, "rd_g_stranger");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle: "redrawer" });
    const g = await group(app, owner, "画", [member, await signUp(app, "rd_g_third")]);
    await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
    const asked = await say(owner, g, "@redrawer 画一只猫");
    vendor.answers = [NO_ANSWER];
    drawing("这张图创作失败。");
    await app.agentWorker.runOnce();
    const mine = (await fromAgent(owner, g, agent.id)).at(-1);
    const theirs = (await fromAgent(member, g, agent.id)).at(-1);
    // Every member is told it did not come (its card) and which message it was for; only the owner why.
    expect([theirs.pictureFailed, theirs.pictureFor, theirs.pictureNote]).toEqual([true, asked, undefined]);
    expect(mine.pictureNote).toEqual({ status: "not_made" });
    for (const who of [member, stranger]) expect((await redraw(who, g, mine.seq)).status).toBe(404);
    expect((await records(g)).map((r) => r.n)).toEqual([1]);
    // The owner may: in the group, the same new reply.
    expect((await redraw(owner, g, mine.seq)).status).toBe(201);
    drawing("画好了。");
    await app.agentWorker.runOnce();
    expect((await records(g)).map((r) => [r.n, r.state])).toEqual([
      [1, "unknown"],
      [2, "captured"],
    ]);
  });

  it("refused while the Agent is paused (its retry checks: retryRun's), and nothing is drawn", async () => {
    const { owner, agent, conv, failed } = await failedOnce("rd_paused");
    await api(app, owner, "POST", `/api/agents/${agent.id}/pause`);
    const res = await redraw(owner, conv, failed.seq);
    expect([res.status, res.json.error]).toEqual([409, "agent_paused"]);
    expect((await records(conv)).map((r) => r.n)).toEqual([1]);
  });
});
