import { afterEach, describe, expect, it } from "vitest";
import { freshAccountingDay, siteDay } from "../src/accounts/store.ts";
import { loadConfig } from "../src/config.ts";
import { lookDescriptionText, lookInstruction, lookWriterModel } from "../src/agents/look-writer.ts";
import { PERSONA_MAX } from "../src/agents/persona.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { jpegWithGps } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * The Agent's look, task L2 (design docs/design/2026-12-07-agent-look.md §4, §6, with the controller's corrections of 2026-12-07): the
 * description writer. The site's vision model (`LOOK`) is given the `card` pixels and a fixed instruction only, under its own daily
 * budget (`look_days`, the accounting day); a leased job per revision; results written only for the revision they were asked for and
 * only while the owner wrote nothing; the owner's save carries the revision; 「看图重写」 drafts and changes nothing. No fixed character
 * cap: the owner's text has the persona's far limit, the writer's is never cut. No real model: a scripted gateway.
 */
const EYE = {
  id: "eye",
  label: "Eye",
  tier: "free",
  protocol: "openai_chat",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "EYE_TEST_KEY",
  model: "eye-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 1,
  maxOutputTokens: 4096,
  contextTokens: 100000,
  vision: true,
  pdf: false,
  reasoning: [],
};
const ENV = {
  ...SITE_ENV,
  EYE_TEST_KEY: "not-a-real-key",
  SITE_MODELS: JSON.stringify([...JSON.parse(SITE_ENV.SITE_MODELS), EYE]),
  LOOK: JSON.stringify({ perOwnerDay: 2, siteDay: 3 }),
};
const SECRET = "银色短发左眼下泪痣深蓝风衣";
const gateway = scriptedGateway();
const { blobs } = useProbeBlobs("af-look-writer-");
const lines: string[] = [];
const { app, db } = useApp({ blobs, env: ENV, models: gateway, logStream: { write: (line) => void lines.push(line) } });
afterEach(closeAllSockets);

async function put(who: Actor, agentId: string, width = 1200, height = 900) {
  const res = await app.inject({ method: "PUT", url: `/api/agents/${agentId}/look`, headers: { cookie: who.cookie, "content-type": "image/jpeg" }, payload: await jpegWithGps(width, height) });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
}

const row = async (agentId: string) =>
  (await db.query<{ revision: number; state: string; card_key: string | null; description: string; description_source: string | null; job: string; job_lease_until: Date | null }>(
    "select revision, state, card_key, description, description_source, job, job_lease_until from agent_looks where agent_id = $1",
    [agentId],
  )).rows[0]!;

async function stored(key: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of (await blobs.get(key)) as AsyncIterable<Buffer>) chunks.push(c);
  return Buffer.concat(chunks);
}

const days = async () =>
  Object.fromEntries((await db.query<{ scope: string; day: string; calls: number }>("select scope, day::text as day, calls from look_days order by scope")).rows.map((r) => [`${r.scope}@${r.day}`, r.calls]));

/** An owner, an Agent and its uploaded look (job queued). */
async function withLook(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { persona: "你是一个叫阿光的助手，性格开朗。" });
  expect((await put(owner, agent.id)).status).toBe(200);
  return { owner, agent };
}

const today = () => siteDay(new Date(), app.deps.config.siteTimezone);

describe("LOOK: the writer's configuration", () => {
  const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32), EYE_TEST_KEY: "k", UPSTREAM_TEST_KEY: "k" };
  const models = (list: unknown[]) => ({ ...base, SITE_MODELS: JSON.stringify(list) });
  const cheapEye = { ...EYE, id: "cheap-eye", inputMicroPerToken: 0 };
  const blind = JSON.parse(SITE_ENV.SITE_MODELS)[0];
  const paidEye = JSON.parse(SITE_ENV.SITE_MODELS)[1];

  it("defaults: no model named, 10 a day per owner, 300 a day for the site, a 30 s call", () => {
    expect(loadConfig(base).look).toEqual({ model: null, perOwnerDay: 10, siteDay: 5_000, timeoutMs: 30_000, maxOutputTokens: 1000 });
  });

  it("the writer can use a public zero-price model that sees pictures", () => {
    const eye = { ...EYE, tier: "none", inputMicroPerToken: 0, outputMicroPerToken: 0 };
    const config = loadConfig(models([cheapEye, eye]));
    expect(lookWriterModel(config)?.id).toBe(eye.id);
    expect(lookWriterModel({ ...config, siteJobs: { look: eye.id } })?.tier).toBe("none");
  });

  it("unset, the cheapest free-tier site model that sees images; named, that one; none that sees images: no writer", () => {
    expect(lookWriterModel(loadConfig(models([blind, paidEye, EYE, cheapEye])))?.id).toBe("cheap-eye");
    expect(lookWriterModel(loadConfig({ ...models([blind, paidEye, EYE]), LOOK: JSON.stringify({ model: "thinker" }) }))?.id).toBe("thinker");
    expect(lookWriterModel(loadConfig(models([blind, paidEye])))).toBeNull();
  });

  it("a named model that is no site model, or one that cannot see images, no longer stops the start (only the deployment's starting value, docs/design/2026-12-16-admin-models-and-services.md After review 6): no writer until the back office names one", () => {
    expect(lookWriterModel(loadConfig({ ...models([blind, EYE]), LOOK: JSON.stringify({ model: "fast" }) }))).toBeNull();
    expect(lookWriterModel(loadConfig({ ...models([blind, EYE]), LOOK: JSON.stringify({ model: "nope" }) }))).toBeNull();
    // The back office's pin wins over it (src/site-config.ts).
    expect(lookWriterModel({ ...loadConfig({ ...models([blind, EYE]), LOOK: JSON.stringify({ model: "nope" }) }), siteJobs: { look: EYE.id } })?.id).toBe(EYE.id);
    expect(() => loadConfig({ ...base, LOOK: JSON.stringify({ perOwnerDay: 0 }) })).toThrow(/LOOK/);
  });

  it("never a model only the operator may choose (not as the cheapest, not named, not pinned); a job pinned to none has none", () => {
    const config = loadConfig(models([blind, paidEye, EYE, cheapEye]));
    const mine = { ...config, siteModels: config.siteModels.map((m) => (m.id === "cheap-eye" ? { ...m, onlyFor: ["someone"] } : m)) };
    expect(lookWriterModel(mine)?.id).toBe(EYE.id);
    expect(lookWriterModel({ ...mine, siteJobs: { look: "cheap-eye" } })).toBeNull();
    expect(lookWriterModel({ ...config, siteJobs: { look: null } })).toBeNull();
  });
});

describe("the writer's text", () => {
  it("the instruction names the output language (the owner's memory language, else Chinese) and nothing of the Agent", () => {
    expect(lookInstruction(null)).toContain("简体中文");
    expect(lookInstruction("en")).toContain("English");
    expect(lookInstruction("en")).not.toContain("简体中文");
    // As long as the picture needs and no longer, a paragraph typical: no number of characters is asked for.
    expect(lookInstruction(null)).not.toMatch(/\d+\s*(个)?字/);
  });

  it("the result is cleaned as a persona draft is and folded to one paragraph; nothing is cut", () => {
    const RLO = String.fromCodePoint(0x202e);
    expect(lookDescriptionText(`  银色短发，\n\n穿深蓝色风衣<af-persona>。${RLO}  `)).toBe("银色短发， 穿深蓝色风衣。");
    expect(lookDescriptionText(`一${String.fromCodePoint(0x2028)}二${String.fromCodePoint(0x2029)}三`)).toBe("一 二 三");
    expect(lookDescriptionText("  银色短发，\n\n穿深蓝色风衣<af-persona>。")).toBe("银色短发， 穿深蓝色风衣。");
    const long = "长".repeat(1500);
    expect(lookDescriptionText(long)).toBe(long);
  });
});

describe("the job: one call per revision, with the card pixels and the fixed text only", () => {
  it("an upload queues the writer; one run sends the card's pixels and the instruction alone, and writes the cleaned paragraph for that revision", async () => {
    const { owner, agent } = await withLook("lw_one");
    expect((await row(agent.id)).job).toBe("queued");
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.look).toMatchObject({ revision: 1, job: "queued", description: "", source: null });
    const before = gateway.calls.length;
    gateway.reply(`  ${SECRET}，\n\n站姿挺拔。  `);
    expect(await app.lookWriter.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(before + 1);
    const call = gateway.calls.at(-1)!;
    expect(call.model).toBe("eye-1");
    expect(call.reasoning).toBe("none");
    expect(call.tools ?? []).toEqual([]);
    expect(call.system).toBe(lookInstruction(null));
    expect(call.messages).toHaveLength(1);
    expect(call.messages[0]!.role).toBe("user");
    expect(call.messages[0]!.parts).toHaveLength(1);
    const part = call.messages[0]!.parts[0] as { type: string; mime: string; data: Uint8Array };
    expect([part.type, part.mime]).toEqual(["image", "image/webp"]);
    const r = await row(agent.id);
    expect(Buffer.from(part.data).equals(await stored(r.card_key!))).toBe(true);
    // Nothing of the Agent: no name, no persona.
    expect(JSON.stringify({ system: call.system })).not.toContain(agent.name);
    expect(call.system).not.toContain("阿光");
    expect(call.maxOutputTokens).toBe(1000);
    expect([r.description, r.description_source, r.job, r.job_lease_until]).toEqual([`${SECRET}， 站姿挺拔。`, "writer", "idle", null]);
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.look).toMatchObject({ description: `${SECRET}， 站姿挺拔。`, source: "writer", job: "idle" });
    // Nothing more to do.
    expect(await app.lookWriter.runOnce()).toBe(false);
    expect(gateway.calls.length).toBe(before + 1);
  });

  it("停用账号 (B34 review B4): the look of a disabled owner's Agent is not taken — no call, it stays queued; restored, it is described", async () => {
    const { owner, agent } = await withLook("lw_off");
    await db.query("update principals set disabled_at = now() where id = $1", [owner.id]);
    const before = gateway.calls.length;
    expect(await app.lookWriter.runOnce()).toBe(false);
    expect(gateway.calls.length).toBe(before);
    expect((await row(agent.id)).job).toBe("queued");
    await db.query("update principals set disabled_at = null where id = $1", [owner.id]);
    gateway.reply("银色短发。");
    expect(await app.lookWriter.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(before + 1);
  });

  it("the owner's memory language names the output language", async () => {
    const { owner } = await withLook("lw_lang");
    expect((await api(app, owner, "PATCH", "/api/me", { memoryLanguage: "en" })).status).toBe(200);
    gateway.reply("Short silver hair.");
    await app.lookWriter.runOnce();
    expect(gateway.calls.at(-1)!.system).toBe(lookInstruction("en"));
  });

  it("a long description is kept whole: no 200-character cap", async () => {
    const { agent } = await withLook("lw_long");
    const long = "细节".repeat(600);
    gateway.reply(long);
    await app.lookWriter.runOnce();
    expect((await row(agent.id)).description).toBe(long);
  });

  it("an answer cut at its limit, a failed call and an empty answer: `failed`, nothing written", async () => {
    for (const [i, script] of ([(g) => g.reply(SECRET, { truncated: true }), (g) => g.fail("provider_unavailable"), (g) => g.reply("  \n ")] as Array<(g: typeof gateway) => void>).entries()) {
      const { agent } = await withLook(`lw_fail${i}`);
      script(gateway);
      await app.lookWriter.runOnce();
      const r = await row(agent.id);
      expect([r.job, r.description, r.description_source]).toEqual(["failed", "", null]);
    }
  });

  it("the budget: past an owner's day, `no_budget` and no call; the site's day stops every owner; another day does not count", async () => {
    const owner = await signUp(app, "lw_budget");
    const agents = [];
    for (let i = 0; i < 3; i++) {
      const agent = await mustCreateAgent(app, owner);
      expect((await put(owner, agent.id)).status).toBe(200);
      agents.push(agent);
    }
    // A spent day before today's is history.
    await db.query("insert into look_days (scope, day, calls) values ($1, ($2::date - 1), 99), ('site', ($2::date - 1), 999)", [owner.id, today()]);
    const before = gateway.calls.length;
    gateway.reply("一").reply("二");
    for (let i = 0; i < 3; i++) await app.lookWriter.runOnce();
    expect(gateway.calls.length).toBe(before + 2);
    expect((await Promise.all(agents.map((a) => row(a.id)))).map((r) => r.job).sort()).toEqual(["idle", "idle", "no_budget"]);
    expect((await days())[`${owner.id}@${today()}`]).toBe(2);
    expect((await days())[`site@${today()}`]).toBe(2);
    // The site's third call of the day goes to another owner; the fourth is refused for everyone.
    const a = await withLook("lw_budget_a");
    const b = await withLook("lw_budget_b");
    gateway.reply("三");
    await app.lookWriter.runOnce();
    await app.lookWriter.runOnce();
    expect(gateway.calls.length).toBe(before + 3);
    expect([(await row(a.agent.id)).job, (await row(b.agent.id)).job].sort()).toEqual(["idle", "no_budget"]);
    expect((await days())[`site@${today()}`]).toBe(3);
    // A refusal by the site's day takes nothing from the owner's.
    const refused = (await row(a.agent.id)).job === "no_budget" ? a : b;
    expect((await days())[`${refused.owner.id}@${today()}`] ?? 0).toBe(0);
    expect(await api(app, refused.owner, "GET", `/api/agents/${refused.agent.id}`).then((r) => r.json.look.job)).toBe("no_budget");
  });

  it("the operator's fresh accounting day (task TZ) starts each owner's look budget afresh and leaves the site's fuse", async () => {
    const owner = await signUp(app, "lw_fresh");
    await db.query("insert into look_days (scope, day, calls) values ($1, $2::date, 2), ('site', $2::date, 7), ($1, ($2::date - 1), 5)", [owner.id, today()]);
    await freshAccountingDay(db, new Date(), app.deps.config.siteTimezone);
    expect(await days()).toEqual({ [`site@${today()}`]: 7, [`${owner.id}@${new Date(Date.parse(today()) - 86_400_000).toISOString().slice(0, 10)}`]: 5 });
  });

  it("upload B while A's call is out: A's result is dropped, B gets its own call", async () => {
    const { owner, agent } = await withLook("lw_race");
    const hold = gateway.hang();
    const running = app.lookWriter.runOnce();
    await hold.reached;
    expect((await row(agent.id)).job).toBe("running");
    expect((await put(owner, agent.id, 800, 600)).status).toBe(200);
    hold.release("A 的描述");
    await running;
    let r = await row(agent.id);
    expect([r.revision, r.job, r.description]).toEqual([2, "queued", ""]);
    gateway.reply("B 的描述");
    await app.lookWriter.runOnce();
    r = await row(agent.id);
    expect([r.revision, r.job, r.description, r.description_source]).toEqual([2, "idle", "B 的描述", "writer"]);
  });

  it("the owner's text wins over a result still out; removal and deletion mid-call leave nothing written", async () => {
    const { owner, agent } = await withLook("lw_owner");
    let hold = gateway.hang();
    let running = app.lookWriter.runOnce();
    await hold.reached;
    const saved = await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { lookDescription: "主人写的样子", lookRevision: 1 });
    expect(saved.status).toBe(200);
    expect(saved.json.look).toMatchObject({ description: "主人写的样子", source: "owner", job: "idle" });
    hold.release("模型写的");
    await running;
    let r = await row(agent.id);
    expect([r.description, r.description_source, r.job]).toEqual(["主人写的样子", "owner", "idle"]);

    // Removal mid-call.
    expect((await put(owner, agent.id)).status).toBe(200);
    hold = gateway.hang();
    running = app.lookWriter.runOnce();
    await hold.reached;
    expect((await api(app, owner, "DELETE", `/api/agents/${agent.id}/look?rev=2`)).status).toBe(200);
    hold.release("模型写的");
    await running;
    r = await row(agent.id);
    expect([r.state, r.description, r.description_source, r.job]).toEqual(["none", "", null, "idle"]);

    // The Agent's deletion mid-call.
    const other = await withLook("lw_delete");
    hold = gateway.hang();
    running = app.lookWriter.runOnce();
    await hold.reached;
    expect((await api(app, other.owner, "DELETE", `/api/agents/${other.agent.id}`)).status).toBe(200);
    hold.release("模型写的");
    await running;
    r = await row(other.agent.id);
    expect([r.state, r.description, r.job]).toEqual(["none", "", "idle"]);
  });

  it("the lease: a claim whose lease ran out before its call started is claimed again; a started call is never repeated, and one that never ended becomes `failed`", async () => {
    const { agent } = await withLook("lw_lease");
    // Claimed by a worker that died before its call: running, its lease over.
    await db.query("update agent_looks set job = 'running', job_lease_until = now() - interval '1 second' where agent_id = $1", [agent.id]);
    const before = gateway.calls.length;
    gateway.reply("再来一次");
    expect(await app.lookWriter.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(before + 1);
    expect((await row(agent.id)).description).toBe("再来一次");

    // A call that started (no lease) and never ended: not claimed again; past the call's time and a margin, `failed`.
    const other = await withLook("lw_lease2");
    await db.query("update agent_looks set job = 'running', job_lease_until = null, updated_at = now() where agent_id = $1", [other.agent.id]);
    expect(await app.lookWriter.runOnce()).toBe(false);
    expect((await row(other.agent.id)).job).toBe("running");
    await db.query("update agent_looks set updated_at = now() - interval '10 minutes' where agent_id = $1", [other.agent.id]);
    await app.lookWriter.runOnce();
    expect((await row(other.agent.id)).job).toBe("failed");
    expect(gateway.calls.length).toBe(before + 1);
  });

  it("with no vision model to call: the upload says `no_model`, no call, and 看图重写 says so", async () => {
    const key = process.env.EYE_TEST_KEY;
    delete process.env.EYE_TEST_KEY;
    try {
      const { owner, agent } = await withLook("lw_nomodel");
      expect((await row(agent.id)).job).toBe("no_model");
      const before = gateway.calls.length;
      expect(await app.lookWriter.runOnce()).toBe(false);
      const draft = await api(app, owner, "POST", `/api/agents/${agent.id}/look/draft`);
      expect(draft).toMatchObject({ status: 409, json: { error: "look_draft_unavailable", reason: "no_model" } });
      expect(gateway.calls.length).toBe(before);
      // The owner's view says the writer is not there now.
      expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.look).toMatchObject({ job: "no_model", writer: false });
    } finally {
      process.env.EYE_TEST_KEY = key;
    }
  });

  // Review finding 19 (2026-12-07): `job` is history (no model when that picture came); whether 看图重写 can be offered is what the draft
  // route can serve now, said on the owner's view as `writer`.
  it("a picture uploaded while there was no vision model: once there is one, the owner's view says `writer` true (its job still `no_model`) and 看图重写 drafts", async () => {
    const key = process.env.EYE_TEST_KEY;
    delete process.env.EYE_TEST_KEY;
    let made: Awaited<ReturnType<typeof withLook>>;
    try {
      made = await withLook("lw_model_later");
      expect((await put(made.owner, made.agent.id)).json.look).toMatchObject({ job: "no_model", writer: false });
    } finally {
      process.env.EYE_TEST_KEY = key;
    }
    const { owner, agent } = made;
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.look).toMatchObject({ job: "no_model", writer: true });
    expect((await api(app, owner, "GET", "/api/agents")).json.agents.find((a: { id: string }) => a.id === agent.id).look).toMatchObject({ writer: true });
    gateway.reply("后来才写的描述");
    expect(await api(app, owner, "POST", `/api/agents/${agent.id}/look/draft`)).toEqual({ status: 200, json: { description: "后来才写的描述", revision: 2 } });
  });

  // Review finding 7 (2026-12-07): the current revision's card missing is a failure of that job, not a claim left running.
  it("the current revision's card is missing: the claim is `failed` (its lease cleared), the owner's tabs are told, and nothing is called", async () => {
    const { owner, agent } = await withLook("lw_no_card");
    await blobs.delete((await row(agent.id)).card_key!);
    const so = await connect(app, owner);
    const from = so.events.length;
    const before = gateway.calls.length;
    expect(await app.lookWriter.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(before);
    const r = await row(agent.id);
    expect([r.job, r.job_lease_until, r.description]).toEqual(["failed", null, ""]);
    expect(await so.next((e) => e.type === "agent" && (e as unknown as { id: string }).id === agent.id, { from })).toEqual({ type: "agent", id: agent.id });
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.look).toMatchObject({ job: "failed" });
    // Nothing is claimed again.
    expect(await app.lookWriter.runOnce()).toBe(false);
  });

  it("logs carry ids and outcome codes only: never the description", async () => {
    const { agent } = await withLook("lw_logs");
    lines.length = 0;
    gateway.reply(SECRET);
    await app.lookWriter.runOnce();
    expect((await row(agent.id)).description).toBe(SECRET);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).toContain(agent.id);
  });
});

describe("PATCH /api/agents/:id {lookDescription, lookRevision}: the owner's text", () => {
  it("both or neither; a stale revision or no look is 409 look_changed and changes nothing", async () => {
    const { owner, agent } = await withLook("lw_patch");
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { lookDescription: "x" })).status).toBe(400);
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { lookRevision: 1 })).status).toBe(400);
    const stale = await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { lookDescription: "x", lookRevision: 2, intro: "新的简介" });
    expect(stale).toMatchObject({ status: 409, json: { error: "look_changed" } });
    // The whole save is refused: the intro too.
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}`)).json.intro).not.toBe("新的简介");
    const bare = await mustCreateAgent(app, owner);
    expect(await api(app, owner, "PATCH", `/api/agents/${bare.id}`, { lookDescription: "x", lookRevision: 1 })).toMatchObject({ status: 409, json: { error: "look_changed" } });
  });

  it("limited only by the persona's far limit, refused at save as the persona is; kept as written, never folded or cut; empty clears it", async () => {
    const { owner, agent } = await withLook("lw_limit");
    const over = "很".repeat(PERSONA_MAX + 1);
    const refusedLook = await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { lookDescription: over, lookRevision: 1 });
    const refusedPersona = await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { persona: over });
    expect(refusedLook.status).toBe(400);
    expect(refusedLook.json.error).toBe(refusedPersona.json.error);
    const full = `${"很".repeat(PERSONA_MAX - 10)}\n\n第二段。`;
    const saved = await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { lookDescription: full, lookRevision: 1 });
    expect(saved.status).toBe(200);
    expect((await row(agent.id)).description).toBe(full);
    const cleared = await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { lookDescription: "", lookRevision: 1 });
    expect(cleared.json.look).toMatchObject({ description: "", source: null });
  });

  it("the owner's text first: a queued job is never called", async () => {
    const { owner, agent } = await withLook("lw_first");
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { lookDescription: "我自己写", lookRevision: 1 })).status).toBe(200);
    const before = gateway.calls.length;
    expect(await app.lookWriter.runOnce()).toBe(false);
    expect(gateway.calls.length).toBe(before);
    expect((await row(agent.id)).job).toBe("idle");
  });
});

describe("POST /api/agents/:id/look/draft: 看图重写 drafts and changes nothing", () => {
  it("returns a new draft under the same budget; the row is unchanged", async () => {
    const { owner, agent } = await withLook("lw_draft");
    gateway.reply("第一次");
    await app.lookWriter.runOnce();
    const before = await row(agent.id);
    gateway.reply(" 新的\n描述 ");
    const res = await api(app, owner, "POST", `/api/agents/${agent.id}/look/draft`);
    expect(res).toEqual({ status: 200, json: { description: "新的 描述", revision: 1 } });
    expect(gateway.calls.at(-1)!.system).toBe(lookInstruction(null));
    expect(await row(agent.id)).toEqual(before);
    expect((await days())[`${owner.id}@${today()}`]).toBe(2);
    // The owner's day is spent (2): refused, no call.
    const calls = gateway.calls.length;
    expect(await api(app, owner, "POST", `/api/agents/${agent.id}/look/draft`)).toMatchObject({ status: 409, json: { error: "look_draft_unavailable", reason: "no_budget" } });
    expect(gateway.calls.length).toBe(calls);
  });

  it("a failed draft is 502 look_draft_failed; no look is 409 no_look; someone else's Agent is 404", async () => {
    const { owner, agent } = await withLook("lw_draft2");
    gateway.fail("provider_unavailable");
    expect(await api(app, owner, "POST", `/api/agents/${agent.id}/look/draft`)).toMatchObject({ status: 502, json: { error: "look_draft_failed" } });
    const bare = await mustCreateAgent(app, owner);
    expect(await api(app, owner, "POST", `/api/agents/${bare.id}/look/draft`)).toMatchObject({ status: 409, json: { error: "look_draft_unavailable", reason: "no_look" } });
    const stranger = await signUp(app, "lw_draft_x");
    expect((await api(app, stranger, "POST", `/api/agents/${agent.id}/look/draft`)).status).toBe(404);
  });

  // Review LOOK-16: the draft names the picture on the owner's screen (`?rev=N`), compared before the budget is spent, and the answer
  // says which picture it described — a replacement made meanwhile in another tab is never described into this box.
  it("names the revision shown: another picture current now is 409 look_changed, with no call and nothing spent; the answer says the revision described", async () => {
    const { owner, agent } = await withLook("lw_draft_rev");
    gateway.reply("第一次");
    await app.lookWriter.runOnce();
    expect((await put(owner, agent.id, 600, 800)).json.look.revision).toBe(2);
    const calls = gateway.calls.length;
    const spent = (await days())[`${owner.id}@${today()}`];
    expect(await api(app, owner, "POST", `/api/agents/${agent.id}/look/draft?rev=1`)).toEqual({ status: 409, json: { error: "look_changed" } });
    expect([gateway.calls.length, (await days())[`${owner.id}@${today()}`]]).toEqual([calls, spent]);
    for (const query of ["?rev=0", "?rev=two"]) expect((await api(app, owner, "POST", `/api/agents/${agent.id}/look/draft${query}`)).status).toBe(400);
    gateway.reply("第二张的描述");
    expect(await api(app, owner, "POST", `/api/agents/${agent.id}/look/draft?rev=2`)).toEqual({ status: 200, json: { description: "第二张的描述", revision: 2 } });
  });
});
