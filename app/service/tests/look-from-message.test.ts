import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { drawingOnMessage } from "../src/images/records.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * 设为形象 (docs/design/2026-12-10-agent-look-made-in-chat.md, slice 1): the owner sets a picture their Agent drew in their own
 * conversation as its look — `POST /api/agents/:id/look/from-message` names the message, never bytes. The service checks the Agent is the
 * caller's, the message is in that Agent's own conversation and its picture is that Agent's recorded drawing, then feeds the stored
 * picture through exactly what an upload goes through (`setLook` in agents/routes.ts). On the real port, worker and database, with the
 * scripted chat model, a FAKE picture engine (no vendor is called) and the scripted look writer (`LOOK`, a site model that sees images).
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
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
const PER_OWNER_DAY = 3;
const ENV = {
  ...SITE_ENV,
  EYE_TEST_KEY: "not-a-real-key",
  SITE_MODELS: JSON.stringify([...JSON.parse(SITE_ENV.SITE_MODELS), EYE]),
  LOOK: JSON.stringify({ perOwnerDay: PER_OWNER_DAY, siteDay: 100 }),
  FREE_DAILY_POINTS: "100",
  SITE_TIMEZONE: "Asia/Shanghai",
  IMAGES: JSON.stringify(IMAGES),
};

/**
 * The fake engine draws a noisy picture: its lossy re-encode is told apart from one of the vendor's own bytes, so a look made from
 * anything but the stored picture would not match the upload of the stored picture.
 */
const engine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate() {
    const bytes = await sharp({ create: { width: 96, height: 64, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).png().toBuffer();
    return { kind: "made", bytes };
  },
};
const gateway = scriptedGateway();
const { app, db } = useApp({ env: ENV, models: gateway, agentWorker: false, tools: true, imageEngine: engine });

afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `lfm${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
async function owned(name: string, over: Record<string, unknown> = {}) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。", ...over });
  return { owner, agent, conv: agent.conversationId as string };
}
/** The Agent's messages in `conv` as `who` reads them, oldest first. */
const fromAgent = async (who: Actor, conv: string, agentId: string): Promise<any[]> =>
  (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: any) => m.senderId === agentId);
/** `who` asks `agentId` in `conv` to draw itself; it draws and says 好了: its reply that carries the picture, as `who` reads it. */
async function drawn(who: Actor, conv: string, agentId: string, ask = "画一张你自己，短发，穿风衣"): Promise<{ seq: number; attachment: { id: string } }> {
  await say(who, conv, ask);
  gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "短发，穿风衣的自己" } }]).reply("好了。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const reply = (await fromAgent(who, conv, agentId)).filter((m) => m.attachment?.inline).at(-1);
  if (!reply) throw new Error("drawn: no picture");
  return reply;
}
/** `who` says hello and the Agent answers in words alone: the seq of each. */
async function answered(who: Actor, conv: string, agentId: string): Promise<{ asked: number; seq: number }> {
  const asked = await say(who, conv, "你好");
  gateway.reply("你好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return { asked, seq: (await fromAgent(who, conv, agentId)).at(-1).seq };
}
const setFrom = (who: Actor, agentId: string, body: unknown) => api(app, who, "POST", `/api/agents/${agentId}/look/from-message`, body);
const upload = async (who: Actor, agentId: string, bytes: Buffer) => {
  const res = await app.inject({ method: "PUT", url: `/api/agents/${agentId}/look`, headers: { cookie: who.cookie, "content-type": "image/webp" }, payload: bytes });
  return { status: res.statusCode, json: res.json() };
};
const lookRow = async (agentId: string) =>
  (await db.query<{ revision: number; state: string; full_key: string | null; card_key: string | null; description: string; description_source: string | null; job: string; held: boolean }>(
    "select revision, state, full_key, card_key, description, description_source, job, held from agent_looks where agent_id = $1",
    [agentId],
  )).rows[0];
async function bytesOf(key: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of await app.deps.blobs.get(key)) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}
const pictureKey = async (attachmentId: string) => (await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [attachmentId])).rows[0]!.blob_key;
const today = () => siteDay(new Date(), app.deps.config.siteTimezone);

describe("设为形象: the Agent's own drawing becomes its look through the upload's own path", () => {
  it("makes the same revision, files, moderation state and writer job as uploading the stored picture; the drawing itself is left as it was", async () => {
    const w = await owned("lfm_same");
    const reply = await drawn(w.owner, w.conv, w.agent.id);
    const stored = await bytesOf(await pictureKey(reply.attachment.id));
    const so = await connect(app, w.owner);
    const from = so.events.length;

    const set = await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: reply.seq });
    expect(set.status).toBe(200);
    expect(set.json.look).toEqual({ revision: 1, state: "shown", description: "", source: null, job: "queued", held: false, writer: true });
    // The owner's tabs are told, as after an upload.
    expect(await so.next((e) => e.type === "agent" && (e as unknown as { id: string }).id === w.agent.id, { from })).toEqual({ type: "agent", id: w.agent.id });

    // The same bytes uploaded as another Agent's look: the same answer, the same row, byte for byte the same two files.
    const other = await mustCreateAgent(app, w.owner, { model: FAST });
    const put = await upload(w.owner, other.id, stored);
    expect(put.status).toBe(200);
    expect(set.json).toEqual(put.json);
    const a = (await lookRow(w.agent.id))!;
    const b = (await lookRow(other.id))!;
    const { full_key: aFull, card_key: aCard, ...aRest } = a;
    const { full_key: bFull, card_key: bCard, ...bRest } = b;
    expect(aRest).toEqual(bRest);
    expect((await bytesOf(aFull!)).equals(await bytesOf(bFull!))).toBe(true);
    expect((await bytesOf(aCard!)).equals(await bytesOf(bCard!))).toBe(true);
    // The look's files are its own: the reply's picture is untouched and still served.
    const drawnKey = await pictureKey(reply.attachment.id);
    expect([aFull, aCard]).not.toContain(drawnKey);
    expect((await bytesOf(drawnKey)).equals(stored)).toBe(true);
    expect((await app.inject({ method: "GET", url: `/api/attachments/${reply.attachment.id}`, headers: { cookie: w.owner.cookie } })).statusCode).toBe(200);
    // The look is served at its revision, as an uploaded one is.
    expect((await app.inject({ method: "GET", url: `/api/agents/${w.agent.id}/look/card?rev=1`, headers: { cookie: w.owner.cookie } })).statusCode).toBe(200);
  });

  it("an operator's hold keeps it private, as it keeps an upload private: the next revision, `private`, `held`", async () => {
    const w = await owned("lfm_held");
    const reply = await drawn(w.owner, w.conv, w.agent.id);
    const other = await mustCreateAgent(app, w.owner, { model: FAST });
    for (const id of [w.agent.id, other.id]) await db.query("insert into agent_looks (agent_id, revision, state, held) values ($1, 3, 'none', true)", [id]);
    const set = await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: reply.seq });
    const put = await upload(w.owner, other.id, await bytesOf(await pictureKey(reply.attachment.id)));
    expect(set).toMatchObject({ status: 200, json: { look: { revision: 4, state: "private", held: true, job: "queued" } } });
    expect(set.json).toEqual(put.json);
  });

  it("the writer then describes it as after an upload: one call, with the new look's card pixels", async () => {
    const w = await owned("lfm_writer");
    const reply = await drawn(w.owner, w.conv, w.agent.id);
    expect((await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: reply.seq })).status).toBe(200);
    const before = gateway.calls.length;
    gateway.reply("短发，深色风衣。");
    expect(await app.lookWriter.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(before + 1);
    const part = gateway.calls.at(-1)!.messages[0]!.parts[0] as { type: string; data: Uint8Array };
    const row = (await lookRow(w.agent.id))!;
    expect(part.type).toBe("image");
    expect(Buffer.from(part.data).equals(await bytesOf(row.card_key!))).toBe(true);
    expect([row.description, row.description_source, row.job]).toEqual(["短发，深色风衣。", "writer", "idle"]);
  });

  it("with the day's look budget spent the picture is still saved, and no model call is made: the description waits for the owner (`no_budget`)", async () => {
    const w = await owned("lfm_budget");
    const reply = await drawn(w.owner, w.conv, w.agent.id);
    await db.query("insert into look_days (scope, day, calls) values ($1, $2::date, $3)", [w.owner.id, today(), PER_OWNER_DAY]);
    const set = await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: reply.seq });
    expect(set).toMatchObject({ status: 200, json: { look: { revision: 1, state: "shown" } } });
    const before = gateway.calls.length;
    await app.lookWriter.runOnce();
    expect(gateway.calls.length).toBe(before);
    expect(await lookRow(w.agent.id)).toMatchObject({ revision: 1, state: "shown", job: "no_budget", description: "" });
    expect((await api(app, w.owner, "GET", `/api/agents/${w.agent.id}`)).json.look).toMatchObject({ revision: 1, state: "shown", job: "no_budget" });
  });
});

describe("设为形象 refused: nothing can become a look by this door that the menu would not offer", () => {
  it("another person's Agent: 404, as every look route; nothing changes", async () => {
    const w = await owned("lfm_theirs");
    const reply = await drawn(w.owner, w.conv, w.agent.id);
    const stranger = await signUp(app, "lfm_theirs_x");
    expect(await setFrom(stranger, w.agent.id, { conversationId: w.conv, seq: reply.seq })).toEqual({ status: 404, json: { error: "not_found" } });
    expect(await lookRow(w.agent.id)).toBeUndefined();
  });

  it("a message outside the Agent's own conversation — its own drawing in a group, another Agent's conversation — is 404", async () => {
    const owner = await signUp(app, "lfm_out");
    const member = await signUp(app, "lfm_out_m");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle: "painter" });
    const g = await group(app, owner, "画画", [member, await signUp(app, "lfm_out_n")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const inGroup = await drawn(owner, g, agent.id, "@painter 画一张你自己");
    // (A drawing of its, recorded as such: only the place is wrong.)
    expect(await drawingOnMessage(db, { readerId: owner.id, agentId: agent.id, conversationId: g, seq: inGroup.seq })).toMatchObject({ key: expect.any(String) });
    expect(await setFrom(owner, agent.id, { conversationId: g, seq: inGroup.seq })).toEqual({ status: 404, json: { error: "not_found" } });
    // The member, who reads the group's reply too, may not set someone else's Agent's look from it either.
    expect((await setFrom(member, agent.id, { conversationId: g, seq: inGroup.seq })).status).toBe(404);

    // Another Agent of the same owner: its drawing in its own conversation is not this one's.
    const second = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。" });
    const theirs = await drawn(owner, second.conversationId, second.id);
    expect(await setFrom(owner, agent.id, { conversationId: second.conversationId, seq: theirs.seq })).toEqual({ status: 404, json: { error: "not_found" } });
    // No message the owner reads there at that seq.
    expect(await setFrom(owner, agent.id, { conversationId: agent.conversationId, seq: 9999 })).toEqual({ status: 404, json: { error: "not_found" } });
    expect(await lookRow(agent.id)).toBeUndefined();
  });

  it("a picture someone sent, a drawing recorded as another Agent's, a message with no picture: 400 invalid_request", async () => {
    const w = await owned("lfm_bad");
    const words = await answered(w.owner, w.conv, w.agent.id);
    const reply = await drawn(w.owner, w.conv, w.agent.id);
    const second = await mustCreateAgent(app, w.owner, { model: FAST, persona: "简短。" });
    const refused = { status: 400, json: { error: "invalid_request" } };

    // A reply in words alone; the owner's own words.
    expect(await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: words.seq })).toEqual(refused);
    expect(await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: words.asked })).toEqual(refused);
    // The Agent's picture on a reply it sent, whose record says another Agent drew it.
    expect(await drawingOnMessage(db, { readerId: w.owner.id, agentId: second.id, conversationId: w.conv, seq: reply.seq })).toBe("not_drawn");
    await db.query("update image_generations set agent_id = $2 where attachment_id = $1", [reply.attachment.id, second.id]);
    expect(await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: reply.seq })).toEqual(refused);
    await db.query("update image_generations set agent_id = $2 where attachment_id = $1", [reply.attachment.id, w.agent.id]);

    // A picture the owner sent to the Agent (last: nothing runs after it).
    const up = await app.inject({ method: "POST", url: `/api/conversations/${w.conv}/attachments`, headers: { cookie: w.owner.cookie, "content-type": MULTIPART }, payload: multipart([{ name: "file", filename: "me.png", type: "image/png", data: await plainPng(80, 120) }]) });
    expect(up.statusCode).toBe(201);
    const sent = await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages`, { attachmentId: up.json().id, clientTxn: `lfm${++txn}` });
    expect(sent.status).toBe(201);
    expect(await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: sent.json.message.seq })).toEqual(refused);
    expect(await lookRow(w.agent.id)).toBeUndefined();

    // The drawing itself is still accepted (the refusals above were about the message, not the Agent).
    expect((await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: reply.seq })).status).toBe(200);
  });

  it("a deleted Agent is 409 agent_deleted; a malformed body is 400", async () => {
    const w = await owned("lfm_gone");
    const reply = await drawn(w.owner, w.conv, w.agent.id);
    for (const body of [{}, { conversationId: w.conv }, { conversationId: w.conv, seq: 0 }, { conversationId: "nope", seq: reply.seq }, { seq: reply.seq }]) {
      expect((await setFrom(w.owner, w.agent.id, body)).status).toBe(400);
    }
    expect((await api(app, w.owner, "DELETE", `/api/agents/${w.agent.id}`)).status).toBe(200);
    expect(await setFrom(w.owner, w.agent.id, { conversationId: w.conv, seq: reply.seq })).toEqual({ status: 409, json: { error: "agent_deleted" } });
  });
});
