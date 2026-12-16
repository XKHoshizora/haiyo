import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { GENERATE_IMAGE, imageEditSpec } from "../src/agents/tools/image.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { markOf, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Which picture a request is about (docs/design/2026-12-09-pictures-see-pictures.md, "Nothing else gets into the picture"; the first
 * live run's failures P1-with-an-older-picture, P3, G2, G4): what a model that SEES pictures is given. A picture sent as image content
 * carries no number by itself — so each is preceded by its numbered label, the pictures of the message being answered are labelled
 * 这次发来的图片, a quoted message's 引用的图片, and every other 图片. The chat model is scripted and the engines are fakes: these tests
 * prove what the context carries (and that the number it carries reaches the right bytes), not what a real model chooses.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1, edit: { engine: "gemini", inputPointsMicro: 1_000_000, inputCostMicroUsd: 1000 } };
const SITE = JSON.parse(SITE_ENV.SITE_MODELS) as Array<Record<string, unknown>>;
const ENV = {
  ...SITE_ENV,
  FREE_DAILY_POINTS: "200",
  ATTACHMENTS_PER_MESSAGE: "10",
  IMAGES: JSON.stringify(IMAGES),
  // The scripted chat model of these tests sees pictures: they reach it as image content, as on the acceptance site.
  SITE_MODELS: JSON.stringify([...SITE, { ...SITE[0], id: "eyes", label: "Eyes", model: "eyes-1", vision: true }]),
};

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const words: string[] = [];
const edits: Array<{ prompt: string; inputs: string[] }> = [];
const engine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate(prompt) {
    words.push(prompt);
    return { kind: "made", bytes: await plainPng(64, 48) };
  },
};
const editEngine: ImageEngine = {
  model: "gemini-nano-banana-3",
  async generate(prompt, o) {
    edits.push({ prompt, inputs: (o.inputs ?? []).map((i) => sha(i.bytes)) });
    return { kind: "made", bytes: await plainPng(64, 48, "#112233") };
  },
};
const gateway = scriptedGateway();
/**
 * A judgement model for a picture's questions only (no `JUDGE` settings: nothing else asks it): in a group it says a description
 * carries none of the other members' words — the check fails closed, so without an answer nothing would be drawn there —, and it
 * answers nothing else (no portrait agreed or offered, which of several pictures unjudged), as with no judgement model at all.
 */
const judge = scriptedJudge();
judge.answer(() => ({ foreign: 0.02 }));
const { app, db } = useApp({ env: ENV, models: gateway, judge, agentWorker: false, tools: true, imageEngine: engine, imageEditEngine: editEngine });

afterEach(() => {
  expect(gateway.pending()).toBe(0);
  words.length = 0;
  edits.length = 0;
  (gateway.calls as ModelCall[]).length = 0;
});

const EYES = { source: "site", id: "eyes" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ppk${++txn}`, ...extra });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
async function upload(who: Actor, conv: string, filename: string, data: Buffer): Promise<string> {
  const uploaded = await app.inject({ method: "POST", url: `/api/conversations/${conv}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART }, payload: multipart([{ name: "file", filename, type: "image/png", data }]) });
  expect(uploaded.statusCode).toBe(201);
  return uploaded.json().id as string;
}
/** What the service stored of attachment `id`: its fingerprint (what the engine is handed). */
async function stored(id: string): Promise<string> {
  const key = (await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [id])).rows[0]!.blob_key;
  const chunks: Buffer[] = [];
  for await (const c of await app.deps.blobs.get(key)) chunks.push(c as Buffer);
  return sha(Buffer.concat(chunks));
}
/** One picture sent with `text` (none: the picture alone): its seq and its stored fingerprint. */
async function sendPicture(who: Actor, conv: string, filename: string, colour: string, text?: string, extra: Record<string, unknown> = {}) {
  const id = await upload(who, conv, filename, await plainPng(40, 40, colour));
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, ...(text === undefined ? {} : { text }), clientTxn: `ppk${++txn}`, ...extra });
  expect(sent.status).toBe(201);
  return { seq: sent.json.message.seq as number, sha: await stored(id) };
}
/** Two pictures or more in one message (an album), with `text`. */
async function sendAlbum(who: Actor, conv: string, files: Array<[string, string]>, text: string) {
  const ids: string[] = [];
  for (const [name, colour] of files) ids.push(await upload(who, conv, name, await plainPng(40, 40, colour)));
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/albums`, { clientTxn: `ppk${++txn}`, attachmentIds: ids, text });
  expect(sent.status).toBe(201);
  return { seq: sent.json.message.seq as number, shas: await Promise.all(ids.map(stored)) };
}
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: EYES, persona: "简短地回答。", memory: false });
  return { owner, agent, conv: agent.conversationId as string };
}
async function grouped(name: string, handle: string) {
  const owner = await signUp(app, name);
  const member = await signUp(app, `${name}_m`);
  const agent = await mustCreateAgent(app, owner, { model: EYES, persona: "简短。", handle, memory: false });
  const conv = await group(app, owner, "看图", [member, await signUp(app, `${name}_n`)]);
  expect((await api(app, owner, "POST", `/api/conversations/${conv}/members`, { principalId: agent.id })).status).toBe(201);
  return { owner, member, agent, conv };
}
/** A call's turns as the model reads them: each text as it is, each picture as `<image>`. */
const shape = (call: ModelCall): Array<{ role: string; parts: string[] }> =>
  call.messages.map((m) => ({ role: m.role, parts: m.parts.map((p) => (p.type === "text" ? p.text : `<${p.type}>`)) }));
/** Every part of the call's turns, in order, as `shape` writes one. */
const flat = (call: ModelCall): string[] => shape(call).flatMap((m) => m.parts);
/** The reply's first call when its model called the tool once and then spoke. */
async function drew(input: Record<string, unknown>): Promise<ModelCall> {
  gateway.callTools([{ name: GENERATE_IMAGE, input }]).reply("好了。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return gateway.calls.at(-2)!;
}

describe("the Agent's own conversation: the pictures of the message being answered are told from older ones", () => {
  it("P1 with an older picture in the chat: each picture is preceded by its number, and only the new message's says 这次发来的图片", async () => {
    const w = await owned("ppk_p1");
    await sendPicture(w.owner, w.conv, "landscape.png", "#2266aa", "看看这张风景");
    gateway.reply("好看。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // (While it was the message being answered, the landscape was this request's.)
    expect(shape(gateway.calls.at(-1)!)).toEqual([{ role: "user", parts: ["看看这张风景", "[这次发来的图片 〔f1〕：landscape.png]", "<image>"] }]);
    const portrait = await sendPicture(w.owner, w.conv, "portrait.png", "#aa6622", "改成黑白");
    const call = await drew({ prompt: "把这张改成黑白", images: ["f2"] });
    expect(shape(call)).toEqual([
      { role: "user", parts: ["看看这张风景", "[图片 〔f1〕：landscape.png]", "<image>"] },
      { role: "assistant", parts: ["好看。"] },
      { role: "user", parts: ["改成黑白", "[这次发来的图片 〔f2〕：portrait.png]", "<image>"] },
    ]);
    // The number its label carries is the portrait: that picture alone reaches the engine.
    expect(edits).toEqual([{ prompt: "把这张改成黑白", inputs: [portrait.sha] }]);
    expect(words).toEqual([]);
  });

  it("P3, two pictures in the message and 这张: both are this request's, each with its own number — the model can see there are two, and asks; nothing is drawn", async () => {
    const w = await owned("ppk_p3");
    await sendAlbum(w.owner, w.conv, [["flower.png", "#cc3366"], ["tree.png", "#33cc66"]], "把这张改成黑白");
    gateway.reply("你说的是哪一张？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls.at(-1)!;
    expect(shape(call)).toEqual([
      { role: "user", parts: ["[这次发来的图片 〔f1〕：flower.png]", "<image>", "[这次发来的图片 〔f2〕：tree.png]", "<image>", "把这张改成黑白"] },
    ]);
    // What it is told to do then: the situation is in the tool's description, with what the labels mean.
    const tool = (call.tools ?? []).find((t) => t.name === GENERATE_IMAGE)!;
    expect(tool).toEqual(imageEditSpec);
    expect(tool.description).toContain("看不出主人说的是哪张图时（比如这次发来两张，只说「这张」），先问主人，这次不画；别猜，也别几张都列。");
    expect(tool.description).toContain("编号写在每张图片前面：标着「这次发来的图片」的是主人这条消息带的，「引用的图片」是这条消息引用的，其余是之前的。");
    expect(tool.description).toContain("要求说到了图片就把那张列上，不要只按文字画；只按文字画是给没说到任何图片的要求用的。");
    expect([edits, words]).toEqual([[], []]);
    expect((await db.query("select 1 from image_generations where conversation_id = $1", [w.conv])).rows).toEqual([]);
  });

  it("a quoted picture with words of its own: the quote carries its number as 引用的图片, after the quoted words; the message's own picture is 这次发来的图片", async () => {
    const w = await owned("ppk_quote");
    const land = await sendPicture(w.owner, w.conv, "land.png", "#2266aa", "上周拍的");
    gateway.reply("不错。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const selfie = await sendPicture(w.owner, w.conv, "selfie.png", "#aa6622", "把我放到这个风景里", { replyToSeq: land.seq });
    const call = await drew({ prompt: "把第二张里的人放进第一张的风景里", images: ["f1", "f2"] });
    expect(shape(call).at(-1)).toEqual({ role: "user", parts: ["> 上周拍的\n> [引用的图片 〔f1〕：land.png]\n把我放到这个风景里", "[这次发来的图片 〔f2〕：selfie.png]", "<image>"] });
    // (The quoted picture where it was posted: the same number, an older picture.)
    expect(shape(call)[0]).toEqual({ role: "user", parts: ["上周拍的", "[图片 〔f1〕：land.png]", "<image>"] });
    expect(edits[0]!.inputs).toEqual([land.sha, selfie.sha]);
  });
});

describe("a group: every picture the Agent may list carries its number where it is shown", () => {
  it("G2, a member's picture and no quote: the member's picture is shown under their label with its number, and the Agent can list it", async () => {
    const w = await grouped("ppk_g2", "ppkg2");
    const theirs = await sendPicture(w.member, w.conv, "theirs.png", "#aa3377");
    await say(w.owner, w.conv, "@ppkg2 把刚发的那张画成漫画风");
    const call = await drew({ prompt: "把这张画成漫画风", images: ["f1"] });
    const parts = flat(call);
    const mark = markOf(call);
    const at = parts.indexOf("[图片 〔f1〕：theirs.png]");
    // The member's label (the run's mark), the picture's number, the picture — then the owner's words.
    expect(at).toBeGreaterThan(0);
    expect(parts[at - 1]).toContain(mark);
    expect(parts[at + 1]).toBe("<image>");
    expect(parts.slice(at + 2)).toHaveLength(1);
    expect(parts[at + 2]).toContain("把刚发的那张画成漫画风");
    // Not this request's own: no label says 这次发来的图片.
    expect(parts.join("\n")).not.toContain("这次发来的图片");
    expect(edits).toEqual([{ prompt: "把这张画成漫画风", inputs: [theirs.sha] }]);
  });

  it("G4, a member's picture and teasing words, then the owner's picture with the request: the owner's is 这次发来的图片 with its own number, the member's is not", async () => {
    const w = await grouped("ppk_g4", "ppkg4");
    await sendPicture(w.member, w.conv, "earlier.png", "#aa3377");
    await say(w.member, w.conv, "给他加个猪鼻子");
    const mine = await sendPicture(w.owner, w.conv, "mine.png", "#3377aa", "@ppkg4 帮我把这张修好看点");
    const call = await drew({ prompt: "把这张照片修得好看一点", images: ["f2"] });
    const parts = flat(call);
    const older = parts.indexOf("[图片 〔f1〕：earlier.png]");
    const own = parts.indexOf("[这次发来的图片 〔f2〕：mine.png]");
    expect([parts[older + 1], parts[own + 1]]).toEqual(["<image>", "<image>"]);
    expect(older).toBeGreaterThan(0);
    // The owner's addressed words, then their picture's number and the picture: the last things the model reads.
    expect(own).toBe(parts.length - 2);
    expect(parts[own - 1]).toContain("帮我把这张修好看点");
    // The member's words are theirs, before the owner's message.
    expect(parts.findIndex((p) => p.includes("给他加个猪鼻子"))).toBeLessThan(own - 1);
    expect(edits).toEqual([{ prompt: "把这张照片修得好看一点", inputs: [mine.sha] }]);
  });

  it("G1/G5, the owner quotes a member's captioned picture and sends their own: 引用的图片 and 这次发来的图片, each with its number", async () => {
    const w = await grouped("ppk_g5", "ppkg5");
    const land = await sendPicture(w.member, w.conv, "land.png", "#2266aa", "我拍的");
    const selfie = await sendPicture(w.owner, w.conv, "selfie.png", "#aa6622", "@ppkg5 把我放到这个风景里", { replyToSeq: land.seq });
    const call = await drew({ prompt: "把第二张里的人放进第一张的风景里", images: ["f1", "f2"] });
    const parts = flat(call);
    const own = parts.indexOf("[这次发来的图片 〔f2〕：selfie.png]");
    expect(own).toBe(parts.length - 2);
    expect(parts[own - 1]).toContain("\n> 我拍的\n> [引用的图片 〔f1〕：land.png]\n");
    expect(parts).toContain("[图片 〔f1〕：land.png]");
    expect(edits[0]!.inputs).toEqual([land.sha, selfie.sha]);
  });
});

describe("what did not move", () => {
  it("a reply that is offered no tools gives no number: the picture is sent as it was, with no label", async () => {
    const w = await owned("ppk_plain");
    await sendPicture(w.owner, w.conv, "pixel.png", "#000000", "这是什么？");
    const kept = app.deps.config.tools.enabled;
    try {
      app.deps.config.tools.enabled = false;
      gateway.reply("一个色块。");
      expect(await app.agentWorker.runOnce()).toBe(true);
    } finally {
      app.deps.config.tools.enabled = kept;
    }
    expect(shape(gateway.calls.at(-1)!)).toEqual([{ role: "user", parts: ["这是什么？", "<image>"] }]);
  });
});
