import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { GENERATE_IMAGE, generateImageTool, IMAGE_AGAIN_GONE, IMAGE_AGAIN_NO_EDIT, IMAGE_AGAIN_WORDS, IMAGE_MADE, imageAgainList, imageUnreadable, imageNoPoints, imageEditSpec, imageGone, imageNotPicture, imageSpec } from "../src/agents/tools/image.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import type { ImageEngine, ImageOutcome } from "../src/images/engine.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * The picture engine sees the pictures (docs/design/2026-12-09-pictures-see-pictures.md), task 1 — `images` on `generate_image`, on the
 * real port, toolbox, worker and database, with the scripted chat model and FAKE engines (no vendor is called). Every picture is made
 * here, a plain colour, and told from the others by its bytes.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1, edit: { engine: "gemini", inputPointsMicro: 1_000_000, inputCostMicroUsd: 1000 } };
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "40", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify(IMAGES) };

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
/** What each fake engine was sent: the prompt and its pictures' fingerprints, in order. */
const words = { prompts: [] as string[], answer: null as ImageOutcome | null };
const edits = { calls: [] as Array<{ prompt: string; inputs: Array<{ sha: string; mime: string }> }>, answer: null as ImageOutcome | null };
const engine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate(prompt, o) {
    expect(o.inputs).toBeUndefined();
    words.prompts.push(prompt);
    const answer = words.answer;
    words.answer = null;
    return answer ?? { kind: "made", bytes: await plainPng(64, 48) };
  },
};
const editEngine: ImageEngine = {
  model: "gemini-nano-banana-3",
  async generate(prompt, o) {
    edits.calls.push({ prompt, inputs: (o.inputs ?? []).map((i) => ({ sha: sha(i.bytes), mime: i.mime })) });
    return edits.answer ?? { kind: "made", bytes: await plainPng(64, 48, "#112233") };
  },
};
const gateway = scriptedGateway();
const lines: string[] = [];
const { app, db } = useApp({ env: ENV, models: gateway, agentWorker: false, tools: true, imageEngine: engine, imageEditEngine: editEngine, logStream: { write: (line) => void lines.push(line) } });

afterEach(() => {
  expect(gateway.pending()).toBe(0);
  words.prompts.length = 0;
  words.answer = null;
  edits.calls.length = 0;
  edits.answer = null;
  lines.length = 0;
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ii${++txn}`, ...extra });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
/** Uploads `data` and sends it to `conv`: the attachment's id and the fingerprint of what the service stored of it. */
async function sendFile(who: Actor, conv: string, filename: string, data: Buffer | string, type = "image/png") {
  const uploaded = await app.inject({ method: "POST", url: `/api/conversations/${conv}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART }, payload: multipart([{ name: "file", filename, type, data }]) });
  expect(uploaded.statusCode).toBe(201);
  const id = uploaded.json().id as string;
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: `ii${++txn}` });
  expect(sent.status).toBe(201);
  const key = (await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [id])).rows[0]!.blob_key;
  const chunks: Buffer[] = [];
  for await (const c of await app.deps.blobs.get(key)) chunks.push(c as Buffer);
  return { id, key, sha: sha(Buffer.concat(chunks)) };
}
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
const textsOf = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
/** The number the reply's context gave the file called `name` (`f2`). */
const numberOf = (call: ModelCall, name: string): string => {
  const label = textsOf(call).find((t) => t.includes(`：${name}]`));
  const n = label === undefined ? null : /〔(f\d+)〕：/.exec(label.slice(0, label.indexOf(`：${name}]`) + 1));
  if (!n) throw new Error(`no number for ${name}`);
  return n[1]!;
};
const resultOf = (call: ModelCall, n = 0) => (call.steps ?? []).at(-1)!.results[n]!.output as Record<string, string>;
const records = async (conv: string) => (await db.query("select state, model, (free_micro + balance_micro)::text as charged from image_generations where conversation_id = $1 order by created_at", [conv])).rows;
const toolOf = (call: ModelCall) => (call.tools ?? []).find((t) => t.name === GENERATE_IMAGE)!;

/**
 * One reply to the owner's `ask` whose model calls the tool with `input` and then says 好了。 `numbers`: the number the reply's context
 * must have given each file named (a run's numbers are its own, in the order its context shows the files) — checked, so `input` names
 * what the test says it names.
 */
async function reply(w: { owner: Actor; conv: string }, ask: string, numbers: Record<string, string>, input: Record<string, unknown>) {
  await say(w.owner, w.conv, ask);
  gateway.callTools([{ name: GENERATE_IMAGE, input }]).reply("好了。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const first = gateway.calls.at(-2)!;
  for (const [name, n] of Object.entries(numbers)) expect([name, numberOf(first, name)]).toEqual([name, n]);
}
/** An owner with an Agent called `@handle`, a member, and a group of the three. */
async function grouped(name: string, handle: string) {
  const owner = await signUp(app, name);
  const member = await signUp(app, `${name}_m`);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle });
  const g = await group(app, owner, "看图", [member, await signUp(app, `${name}_n`)]);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
  return { owner, member, agent, conv: g };
}

describe("the tool as it is offered", () => {
  it("with an engine that takes pictures: `images`, a list of file numbers, beside `prompt`; the words-only spec is what it was", async () => {
    const w = await owned("ii_spec");
    await say(w.owner, w.conv, "你好");
    gateway.reply("你好。");
    await app.agentWorker.runOnce();
    const spec = toolOf(gateway.calls[0]!);
    expect(spec).toEqual(imageEditSpec);
    expect((spec.parameters as any).properties.images).toMatchObject({ type: "array", items: { type: "string" } });
    expect((spec.parameters as any).required).toEqual(["prompt"]);
    expect((imageSpec.parameters as any).properties.images).toBeUndefined();
  });

  it("psm B5: /api/models says, from IMAGES.edit, who a drawing made from pictures sends its description and pictures to, and what each picture sent adds", async () => {
    const models = (await api(app, await signUp(app, "ii_models"), "GET", "/api/models")).json;
    expect([models.pictureVendor, models.picturePoints, models.pictureEditVendor, models.pictureInputPoints]).toEqual(["OpenAI", "6", "Google", "1"]);
    const p = app.deps.pictures!;
    const kept = { edit: p.edit, inputQuote: p.inputQuote };
    try {
      p.edit = null;
      p.inputQuote = null;
      const off = (await api(app, await signUp(app, "ii_models_off"), "GET", "/api/models")).json;
      expect([off.pictureEditVendor, off.pictureInputPoints]).toEqual([undefined, undefined]);
    } finally {
      Object.assign(p, kept);
    }
  });
});

describe("the Agent passes the pictures it means, the engine gets them", () => {
  it("two pictures, in the order the Agent listed them, with its prompt untouched — and a picture it did not list is not sent", async () => {
    const w = await owned("ii_two");
    const person = await sendFile(w.owner, w.conv, "person.png", await plainPng(40, 60, "#808080"));
    const rack = await sendFile(w.owner, w.conv, "rack.png", await plainPng(60, 40, "#cc9933"));
    await sendFile(w.owner, w.conv, "other.png", await plainPng(30, 30, "#00ff00"));
    const prompt = "第一张里的人穿上第二张里圈出来的那件";
    await reply(w, "把这件衣服换到她身上", { "person.png": "f1", "rack.png": "f2", "other.png": "f3" }, { prompt, images: ["f1", "f2"] });
    expect(edits.calls).toEqual([{ prompt, inputs: [{ sha: person.sha, mime: "image/png" }, { sha: rack.sha, mime: "image/png" }] }]);
    expect(words.prompts).toEqual([]);
    expect(resultOf(gateway.calls[1]!)).toMatchObject({ note: IMAGE_MADE });
    expect(await records(w.conv)).toMatchObject([{ state: "captured", model: "gemini-nano-banana-3" }]);
    // Nothing of the prompt or a picture's name is logged.
    expect(lines.join("\n")).not.toMatch(/圈出来|person|rack/);
  });

  it("the other order is the other order; a number written as a token (〔f2〕) is the same number", async () => {
    const w = await owned("ii_order");
    const a = await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    const b = await sendFile(w.owner, w.conv, "b.png", await plainPng(60, 40, "#f0f0f0"));
    await reply(w, "把第二张的颜色用到第一张上", { "a.png": "f1", "b.png": "f2" }, { prompt: "用第一张的颜色给第二张上色", images: ["〔f2〕", "f1"] });
    expect(edits.calls[0]!.inputs.map((i) => i.sha)).toEqual([b.sha, a.sha]);
  });

  it("the Agent's own last picture can be picked in a later reply", async () => {
    const w = await owned("ii_own");
    await say(w.owner, w.conv, "画一只猫");
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "一只猫" } }]).reply("画好了。");
    await app.agentWorker.runOnce();
    expect(words.prompts).toEqual(["一只猫"]);
    await reply(w, "把刚才那张的背景换成海边", {}, { prompt: "把这张的背景换成海边", images: ["f1"] });
    // (f1: the one file its context shows — the picture it drew, labelled by what its owner asked for.)
    expect(textsOf(gateway.calls.at(-2)!).some((t) => t.includes("[图片 〔f1〕：按主人的话「画一只猫」画的]"))).toBe(true);
    expect(edits.calls).toHaveLength(1);
    expect(edits.calls[0]!.inputs).toMatchObject([{ mime: "image/webp" }]);
    expect((await records(w.conv)).map((r) => r.state)).toEqual(["captured", "captured"]);
  });

  it("in a group, a picture another member posted can be picked by the owner's Agent", async () => {
    const w = await grouped("ii_group", "iipainter");
    const theirs = await sendFile(w.member, w.conv, "theirs.png", await plainPng(50, 50, "#aa3377"));
    await reply(w, "@iipainter 这张改成黑白", { "theirs.png": "f1" }, { prompt: "把这张改成黑白", images: ["f1"] });
    expect(edits.calls[0]!.inputs.map((i) => i.sha)).toEqual([theirs.sha]);
  });

  it("without `images`, or with an empty list, everything is as before: the words go to the engine of words", async () => {
    const w = await owned("ii_none");
    await sendFile(w.owner, w.conv, "seen.png", await plainPng(30, 30));
    await reply(w, "画一只狗", {}, { prompt: "一只狗", images: [] });
    expect(words.prompts).toEqual(["一只狗"]);
    expect(edits.calls).toEqual([]);
    expect(await records(w.conv)).toMatchObject([{ state: "captured", model: "gpt-image-2.6-sunburst", charged: "6000000" }]);
  });
});

describe("the price: one picture's, as before, plus an amount per picture sent — on the paths that were there", () => {
  const spent = async () => (await db.query<{ spent: string }>("select coalesce(sum(spent_micro_usd), 0)::text as spent from image_days")).rows[0]!.spent;

  it("two pictures sent: 6 + 2 × 1 points reserved and charged once, and the site's fuse counts the request at its cost with them; from words, 6 as before", async () => {
    const w = await owned("ii_price");
    await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    await sendFile(w.owner, w.conv, "b.png", await plainPng(60, 40, "#f0f0f0"));
    const fuse = BigInt(await spent());
    await reply(w, "合成一张", { "a.png": "f1", "b.png": "f2" }, { prompt: "把两张合成一张", images: ["f1", "f2"] });
    expect(await records(w.conv)).toMatchObject([{ state: "captured", charged: "8000000" }]);
    expect(BigInt(await spent()) - fuse).toBe(8000n);
    const last = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.at(-1);
    expect(last.via).toMatchObject({ picture: { points: "8" } });
    await reply(w, "再画一只猫", {}, { prompt: "一只猫" });
    expect((await records(w.conv)).map((r) => r.charged)).toEqual(["8000000", "6000000"]);
    expect(BigInt(await spent()) - fuse).toBe(14000n);
  });

  it("points that cover one picture but not the pictures sent with it: the quote said is the whole one, nothing is reserved or sent; a failed attempt is not charged", async () => {
    const w = await owned("ii_short");
    await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    await sendFile(w.owner, w.conv, "b.png", await plainPng(60, 40, "#f0f0f0"));
    // Of the day's 40 points, 32.2 are used: what is left (under 8, the replies' own holds aside) covers one picture and one sent, not two sent.
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, 32200000)", [w.owner.id]);
    await reply(w, "合成一张", { "a.png": "f1", "b.png": "f2" }, { prompt: "把两张合成一张", images: ["f1", "f2"] });
    expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: imageNoPoints("8") });
    expect(edits.calls).toEqual([]);
    expect(await records(w.conv)).toEqual([]);
    const note = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.at(-1).pictureNote;
    expect(note).toMatchObject({ status: "no_points", quote: "8" });
    // One picture fits; the vendor fails: nothing is charged.
    edits.answer = { kind: "failed", reason: "status", http: 500 };
    await reply(w, "那只用第一张，改成黑白", {}, { prompt: "改成黑白", images: ["f1"] });
    expect(await records(w.conv)).toMatchObject([{ state: "failed", charged: "0" }]);
  });
});

describe("which pictures a drawing was made from is kept with its record, and a 重新生成 sends the same ones", () => {
  const inputsOfConv = async (conv: string) =>
    (
      await db.query<{ n: number; position: number; attachment_id: string | null }>(
        "select g.n, i.position, i.attachment_id from image_generation_inputs i join image_generations g on g.id = i.generation_id where g.conversation_id = $1 order by g.n, i.position",
        [conv],
      )
    ).rows;
  const redraw = (who: Actor, conv: string, seq: number) => api(app, who, "POST", `/api/conversations/${conv}/pictures/redraw`, { seq });
  /** Two pictures, a request about both, and a first attempt the vendor never answered: the failed reply. */
  async function failedOnce(name: string) {
    const w = await owned(name);
    const a = await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    const b = await sendFile(w.owner, w.conv, "b.png", await plainPng(60, 40, "#f0f0f0"));
    edits.answer = { kind: "unknown", reason: "timeout" };
    await reply(w, "把第二张的衣服换到第一张的人身上", { "a.png": "f1", "b.png": "f2" }, { prompt: "第一张的衣服换给第二张的人", images: ["f2", "f1"] });
    edits.answer = null;
    const failed = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.filter((m: any) => m.senderId === w.agent.id && !m.ack).at(-1);
    expect(failed).toMatchObject({ pictureFailed: true });
    return { ...w, a, b, failed };
  }

  it("the rows: one per picture, in the order listed; none for a drawing from words", async () => {
    const w = await owned("ii_rows");
    const a = await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    const b = await sendFile(w.owner, w.conv, "b.png", await plainPng(60, 40, "#f0f0f0"));
    await reply(w, "合成一张", { "a.png": "f1", "b.png": "f2" }, { prompt: "把两张合成一张", images: ["f2", "f1", "f2"] });
    expect(await inputsOfConv(w.conv)).toEqual([{ n: 1, position: 1, attachment_id: b.id }, { n: 1, position: 2, attachment_id: a.id }, { n: 1, position: 3, attachment_id: b.id }]);
    await reply(w, "再画一只猫", {}, { prompt: "一只猫" });
    expect(await inputsOfConv(w.conv)).toHaveLength(3);
  });

  it("psm B4: a redraw whose call lists pictures sends ITS pictures with ITS prompt, together — never the recorded order beside a new prompt — and keeps them with the new attempt", async () => {
    const w = await failedOnce("ii_again");
    expect((await redraw(w.owner, w.conv, w.failed.seq)).status).toBe(201);
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "第一张的人穿上第二张的衣服", images: ["f1", "f2"] } }]).reply("这次画好了。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls.at(-1)!)).toMatchObject({ note: IMAGE_MADE });
    expect(edits.calls.slice(1)).toEqual([{ prompt: "第一张的人穿上第二张的衣服", inputs: [{ sha: w.a.sha, mime: "image/png" }, { sha: w.b.sha, mime: "image/png" }] }]);
    expect(await inputsOfConv(w.conv)).toEqual([
      { n: 1, position: 1, attachment_id: w.b.id },
      { n: 1, position: 2, attachment_id: w.a.id },
      { n: 2, position: 1, attachment_id: w.a.id },
      { n: 2, position: 2, attachment_id: w.b.id },
    ]);
    expect((await records(w.conv)).map((r) => [r.state, r.charged])).toEqual([["unknown", "0"], ["captured", "8000000"]]);
  });

  it("psm B4: a redraw whose call lists none is told the recorded pictures' numbers in their order — nothing drawn, nothing reserved; its next call, listing them, is drawn", async () => {
    const w = await failedOnce("ii_again_none");
    expect((await redraw(w.owner, w.conv, w.failed.seq)).status).toBe(201);
    gateway
      .callTools([{ name: GENERATE_IMAGE, input: { prompt: "换衣服" } }])
      .callTools([{ name: GENERATE_IMAGE, input: { prompt: "第一张的衣服换给第二张的人", images: ["f2", "f1"] } }])
      .reply("这次画好了。");
    await app.agentWorker.runOnce();
    const calls = gateway.calls.slice(-3);
    expect(resultOf(calls[1]!)).toEqual({ error: imageAgainList(["f2", "f1"]) });
    expect(resultOf(calls[2]!)).toMatchObject({ note: IMAGE_MADE });
    // Nothing went with the words-only prompt; the drawing that went is the call's own pictures with its own prompt.
    expect(words.prompts).toEqual([]);
    expect(edits.calls.slice(1)).toEqual([{ prompt: "第一张的衣服换给第二张的人", inputs: [{ sha: w.b.sha, mime: "image/png" }, { sha: w.a.sha, mime: "image/png" }] }]);
    expect((await records(w.conv)).map((r) => r.state)).toEqual(["unknown", "captured"]);
  });

  it("a redraw after one of them is gone, its call listing none: the owner's Agent is told they are gone; nothing is sent, nothing reserved, and the card can be pressed again", async () => {
    const w = await failedOnce("ii_again_gone");
    await app.deps.blobs.delete(w.a.key);
    expect((await redraw(w.owner, w.conv, w.failed.seq)).status).toBe(201);
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "第一张的衣服换给第二张的人" } }]).reply("有一张图读不到了，请再发一次。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: IMAGE_AGAIN_GONE });
    expect(edits.calls).toHaveLength(1);
    expect(words.prompts).toEqual([]);
    expect((await records(w.conv)).map((r) => r.state)).toEqual(["unknown"]);
  });

  it("psm B3: a redraw of a drawing made from pictures while no engine takes pictures: told so — nothing drawn from words alone, nothing reserved or charged", async () => {
    const w = await failedOnce("ii_again_noedit");
    const p = app.deps.pictures!;
    const kept = { edit: p.edit, inputQuote: p.inputQuote };
    try {
      p.edit = null;
      p.inputQuote = null;
      expect((await redraw(w.owner, w.conv, w.failed.seq)).status).toBe(201);
      gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "第一张的衣服换给第二张的人" } }]).reply("现在没法照原样重画。");
      await app.agentWorker.runOnce();
      expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: IMAGE_AGAIN_NO_EDIT });
    } finally {
      Object.assign(p, kept);
    }
    expect(words.prompts).toEqual([]);
    expect(edits.calls).toHaveLength(1);
    expect((await records(w.conv)).map((r) => [r.state, r.charged])).toEqual([["unknown", "0"]]);
  });

  it("psm B3: a redraw of a drawing made from words never gains pictures or their price — a call listing some is told so; from words it is drawn at one picture's price", async () => {
    const w = await owned("ii_again_words");
    await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    words.answer ={ kind: "unknown", reason: "timeout" };
    await reply(w, "画一只猫", { "a.png": "f1" }, { prompt: "一只猫" });
    const failed = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.filter((m: any) => m.senderId === w.agent.id && !m.ack).at(-1);
    expect(failed).toMatchObject({ pictureFailed: true });
    expect((await redraw(w.owner, w.conv, failed.seq)).status).toBe(201);
    gateway
      .callTools([{ name: GENERATE_IMAGE, input: { prompt: "照这张画一只猫", images: ["f1"] } }])
      .callTools([{ name: GENERATE_IMAGE, input: { prompt: "一只猫" } }])
      .reply("画好了。");
    await app.agentWorker.runOnce();
    expect(resultOf(gateway.calls.at(-2)!)).toEqual({ error: IMAGE_AGAIN_WORDS });
    expect(edits.calls).toEqual([]);
    expect(words.prompts).toEqual(["一只猫", "一只猫"]);
    expect((await records(w.conv)).map((r) => [r.state, r.charged])).toEqual([["unknown", "0"], ["captured", "6000000"]]);
    expect(await inputsOfConv(w.conv)).toEqual([]);
  });

  it("psm B3: a failure before any record (the breaker open) redraws as a first attempt — with the call's own pictures", async () => {
    const w = await owned("ii_again_first");
    const a = await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    const p = app.deps.pictures!;
    const breaker = p.breaker;
    p.breaker = { allows: () => false, record: () => false };
    try {
      await reply(w, "这张改成黑白", { "a.png": "f1" }, { prompt: "改成黑白", images: ["f1"] });
    } finally {
      p.breaker = breaker;
    }
    expect(await records(w.conv)).toEqual([]);
    const failed = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.filter((m: any) => m.senderId === w.agent.id && !m.ack).at(-1);
    expect(failed).toMatchObject({ pictureFailed: true });
    expect((await redraw(w.owner, w.conv, failed.seq)).status).toBe(201);
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "改成黑白", images: ["f1"] } }]).reply("画好了。");
    await app.agentWorker.runOnce();
    expect(edits.calls.map((c) => c.inputs.map((i) => i.sha))).toEqual([[a.sha]]);
    expect(await inputsOfConv(w.conv)).toEqual([{ n: 1, position: 1, attachment_id: a.id }]);
    expect((await records(w.conv)).map((r) => [r.state, r.charged])).toEqual([["captured", "7000000"]]);
  });
});

describe("the picture's card is told which pictures it was made from — to whoever can see those pictures", () => {
  const lastOf = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.at(-1);

  it("the owner reads them on the reply's picture, in the order listed; a drawing from words has none", async () => {
    const w = await owned("ii_from");
    const a = await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    const b = await sendFile(w.owner, w.conv, "b.png", await plainPng(60, 40, "#f0f0f0"));
    await reply(w, "合成一张", { "a.png": "f1", "b.png": "f2" }, { prompt: "把两张合成一张", images: ["f2", "f1"] });
    expect((await lastOf(w.owner, w.conv)).attachment).toMatchObject({ inline: true, from: [{ id: b.id, name: "b.png" }, { id: a.id, name: "a.png" }] });
    await reply(w, "再画一只猫", {}, { prompt: "一只猫" });
    expect((await lastOf(w.owner, w.conv)).attachment.from).toBeUndefined();
  });

  it("in a group: the members who can see the picture used read it; one who joined after it was posted reads the reply's picture without it", async () => {
    const w = await grouped("ii_from_g", "iifrom");
    const theirs = await sendFile(w.member, w.conv, "theirs.png", await plainPng(50, 50, "#aa3377"));
    const late = await signUp(app, "ii_from_late");
    await befriend(app, w.owner, late);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/members`, { principalId: late.id })).status).toBe(201);
    await reply(w, "@iifrom 这张改成黑白", { "theirs.png": "f1" }, { prompt: "把这张改成黑白", images: ["f1"] });
    for (const who of [w.owner, w.member]) expect((await lastOf(who, w.conv)).attachment.from).toEqual([{ id: theirs.id, name: "theirs.png" }]);
    const seen = await lastOf(late, w.conv);
    expect(seen.attachment).toMatchObject({ inline: true });
    expect(seen.attachment.from).toBeUndefined();
    // (And the picture itself is not theirs to fetch.)
    expect((await app.inject({ method: "GET", url: `/api/attachments/${theirs.id}`, headers: { cookie: late.cookie } })).statusCode).toBe(404);
  });
});

describe("a number that cannot be used: the model is told which and why; nothing is sent, nothing charged, nothing remembered", () => {
  it("a file that is not a picture, a number the reply was never given — then the same message draws with the right one", async () => {
    const w = await owned("ii_bad");
    const pic = await sendFile(w.owner, w.conv, "pic.png", await plainPng(40, 40, "#445566"));
    await sendFile(w.owner, w.conv, "notes.txt", "几行笔记", "text/plain");
    await say(w.owner, w.conv, "把这张改成黑白");
    gateway
      .callTools([{ name: GENERATE_IMAGE, input: { prompt: "改成黑白", images: ["f1", "f2"] } }])
      .callTools([{ name: GENERATE_IMAGE, input: { prompt: "改成黑白", images: ["f999"] } }])
      .callTools([{ name: GENERATE_IMAGE, input: { prompt: "改成黑白", images: ["f1"] } }])
      .reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect([numberOf(gateway.calls[0]!, "pic.png"), numberOf(gateway.calls[0]!, "notes.txt")]).toEqual(["f1", "f2"]);
    expect(resultOf(gateway.calls[1]!)).toEqual({ error: imageNotPicture("f2") });
    expect(resultOf(gateway.calls[2]!)).toEqual({ error: imageNotPicture("f999") });
    expect(resultOf(gateway.calls[3]!)).toMatchObject({ note: IMAGE_MADE });
    // Only the third call reached an engine, and only it left a record.
    expect(edits.calls.map((c) => c.inputs.map((i) => i.sha))).toEqual([[pic.sha]]);
    expect(await records(w.conv)).toMatchObject([{ state: "captured" }]);
    // The owner is shown no note of the refusals: the reply carries its picture.
    const last = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.at(-1);
    expect(last.pictureNote).toBeUndefined();
    expect(last.attachment).toMatchObject({ inline: true });
  });

  it("a picture whose file can no longer be read: told which, no record, no request", async () => {
    const w = await owned("ii_gone");
    const pic = await sendFile(w.owner, w.conv, "lost.png", await plainPng(40, 40, "#654321"));
    await app.deps.blobs.delete(pic.key);
    await reply(w, "把这张改成黑白", { "lost.png": "f1" }, { prompt: "改成黑白", images: ["f1"] });
    expect(resultOf(gateway.calls[1]!)).toEqual({ error: imageGone("f1") });
    expect(edits.calls).toEqual([]);
    expect(await records(w.conv)).toEqual([]);
  });

  it("psm B1: a picture whose stored file sharp cannot decode: told which, before anything is reserved — no record, no request, the site's fuse untouched", async () => {
    const w = await owned("ii_broken");
    const pic = await sendFile(w.owner, w.conv, "broken.png", await plainPng(40, 40, "#654321"));
    // (What a damaged upload stored verbatim would be: the same length, bytes no decoder reads.)
    const size = (await db.query<{ size: string }>("select size::text as size from attachments where id = $1", [pic.id])).rows[0]!.size;
    await app.deps.blobs.put(pic.key, Buffer.alloc(Number(size), 7));
    const fuse = (await db.query("select coalesce(sum(spent_micro_usd), 0)::text as spent from image_days")).rows[0]!.spent;
    await reply(w, "把这张改成黑白", { "broken.png": "f1" }, { prompt: "改成黑白", images: ["f1"] });
    expect(resultOf(gateway.calls[1]!)).toEqual({ error: imageUnreadable("f1") });
    expect(edits.calls).toEqual([]);
    expect(await records(w.conv)).toEqual([]);
    expect((await db.query("select coalesce(sum(spent_micro_usd), 0)::text as spent from image_days")).rows[0]!.spent).toBe(fuse);
  });

  it("a number that names a picture the Agent cannot see (read_file's own check, nothing wider): told so, nothing sent", async () => {
    const w = await owned("ii_unseen");
    // Two strangers' group, no Agent in it.
    const stranger = { owner: await signUp(app, "ii_stranger"), conv: "" };
    stranger.conv = await group(app, stranger.owner, "别处", [await signUp(app, "ii_stranger2"), await signUp(app, "ii_stranger3")]);
    const theirs = await sendFile(stranger.owner, stranger.conv, "theirs.png", await plainPng(50, 50, "#123456"));
    const seq = await say(w.owner, w.conv, "把那张改成黑白");
    // A run's numbers name only what the run was shown; were one ever to name a stranger's picture, the tool's own check still refuses it.
    const refs = new RunRefs();
    expect(refs.file(theirs.id, { conversationId: stranger.conv, seq: 1 })).toBe("〔f1〕");
    const noted: unknown[] = [];
    const draw = { triggerSeq: seq, ownerText: "把那张改成黑白", until: null, locked: () => Promise.reject(new Error("nothing is reserved")), stored: () => void noted.push("stored"), note: (n: unknown) => void noted.push(n) };
    const scope = { id: "00000000-0000-4000-8000-000000000000", agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv, place: "own" as const, refs, heardTo: seq, mark: null, draw };
    const out = await generateImageTool({ pictures: app.deps.pictures, db }, scope, { prompt: "改成黑白", images: ["f1"] }, new AbortController().signal);
    expect(out.output).toEqual({ error: imageGone("f1") });
    expect(noted).toEqual([]);
    expect(edits.calls).toEqual([]);
    expect(await records(w.conv)).toEqual([]);
    // (The owner's message has its reply queued: answered plainly, so the next test starts with none.)
    gateway.reply("好。");
    await app.agentWorker.runOnce();
  });
});
