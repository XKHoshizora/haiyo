import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { connect } from "./helpers/ws.ts";
import { GENERATE_IMAGE, generateImageTool, IMAGE_AGAIN_GONE, IMAGE_AGAIN_NO_EDIT, IMAGE_AGAIN_WORDS, IMAGE_ASK_WHICH, IMAGE_LOOK_AGAIN, IMAGE_GROUP_UNCHECKED, IMAGE_MADE, IMAGE_OTHERS_WORDS, imageAgainList, imageUnreadable, imageNoPoints, imageEditSpec, imageGone, imageNotPicture, imageSpec } from "../src/agents/tools/image.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import type { ImageEngine, ImageOutcome } from "../src/images/engine.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge } from "./helpers/judge.ts";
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
const edits = { calls: [] as Array<{ prompt: string; inputs: Array<{ sha: string; mime: string }> }>, options: [] as string[][], answer: null as ImageOutcome | null, during: null as (() => Promise<void>) | null };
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
    edits.options.push(Object.keys(o).sort());
    await edits.during?.();
    return edits.answer ?? { kind: "made", bytes: await plainPng(64, 48, "#112233") };
  },
};
const gateway = scriptedGateway();
const lines: string[] = [];
const judge = scriptedJudge();
const { app, db } = useApp({ judge, env: { ...ENV, ATTACHMENTS_PER_MESSAGE: "10" }, models: gateway, agentWorker: false, tools: true, imageEngine: engine, imageEditEngine: editEngine, logStream: { write: (line) => void lines.push(line) } });

/** The judgements counted in the site's day so far. */
const siteJudged = async () => Number((await db.query<{ n: string }>("select coalesce(sum(calls), 0) as n from judge_usage")).rows[0]!.n);

afterEach(() => {
  expect(gateway.pending()).toBe(0);
  words.prompts.length = 0;
  words.answer = null;
  edits.calls.length = 0;
  edits.options.length = 0;
  edits.answer = null;
  edits.during = null;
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
  return { id, key, seq: sent.json.message.seq as number, sha: sha(Buffer.concat(chunks)) };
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

  it("psm H2/H4/H5: the tool says, as situations, what goes in — the pictures this request is about, the last result alone when going on with it, asking when it is unclear which, and only what the owner asked this time; the words-only tool is what it was", () => {
    // Pinned on purpose (design 2026-12-09, "Nothing else gets into the picture"): a change here is a change of what the Agent is told.
    // Moved after the first live run (2026-12-09; image-picked.test.ts): where the numbers are and what their labels say; a request
    // about a picture lists it (words alone are for a request with no picture in it); asking means not drawing this time.
    expect(imageEditSpec).toEqual({
      name: GENERATE_IMAGE,
      description:
        "画一张照片或插画：主人让你画图、生成图片、改图时用。它只会画静态的画面；要会动的图、SVG、流程图、结构图、对比、表格时不要用它，直接写在回复里。prompt 用文字写清楚要画什么（画面内容、风格），会发给外部的画图服务。主人的要求说到对话里的图片时（主人发的、群里别人发的、你之前画的），只把这次说到的那几张的文件编号按顺序写进 images，并在 prompt 里按这个顺序说清每张怎么用（比如「第一张里的人穿上第二张里圈出来的那件」）；这些图会和描述一起发给画图服务，没列进去的图不会发。编号写在每张图片前面：标着「这次发来的图片」的是主人这条消息带的，「引用的图片」是这条消息引用的，其余是之前的。要求说到了图片就把那张列上，不要只按文字画；只按文字画是给没说到任何图片的要求用的。接着改你刚画好的图时（比如「背景再亮一点」），只列你最后画的那张，原来的图不再列。看不出主人说的是哪张图时（比如这次发来两张，只说「这张」），先问主人，这次不画；别猜，也别几张都列。prompt 只写主人这次要的：别人说的、之前聊过的、你记得的主人喜好，主人这次没提就不写。一条消息只画一张；图会显示在你这条回复文字的上方，你自己看不到它。",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 1000, description: "要画什么、每张图怎么用，只写主人这次要的，最多 1000 字" },
          images: { type: "array", items: { type: "string" }, description: "要用到的图片的文件编号（对话里图片前面的那个，比如 f1），只写这次说到的，按 prompt 里说到它们的顺序。接着改你刚画的图时只写最后那张。不用图片就不写。" },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
    });
    expect(imageSpec).toEqual({
      name: GENERATE_IMAGE,
      description: "画一张照片或插画：主人让你画图、生成图片时用。它只会画静态的画面；要会动的图、SVG、流程图、结构图、对比、表格时不要用它，直接写在回复里。prompt 用文字写清楚要画什么（画面内容、风格），会发给外部的画图服务。一条消息只画一张；图会显示在你这条回复文字的上方，你自己看不到它。",
      parameters: { type: "object", properties: { prompt: { type: "string", minLength: 1, maxLength: 1000, description: "要画什么，最多 1000 字" } }, required: ["prompt"], additionalProperties: false },
    });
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

  it("several pictures in the owner's own message: the reply's first call is turned back once, unpaid, to check which is meant — the same call again draws; a reply that asks instead draws nothing", async () => {
    const upload = async (w: { owner: Actor; conv: string }, filename: string, colour: string) => {
      const up = await app.inject({ method: "POST", url: `/api/conversations/${w.conv}/attachments`, headers: { cookie: w.owner.cookie, "content-type": MULTIPART }, payload: multipart([{ name: "file", filename, type: "image/png", data: await plainPng(40, 40, colour) }]) });
      expect(up.statusCode).toBe(201);
      return up.json().id as string;
    };
    const album = async (x: { owner: Actor; conv: string }, text: string) =>
      expect((await api(app, x.owner, "POST", `/api/conversations/${x.conv}/albums`, { text, clientTxn: `ii${++txn}`, attachmentIds: [await upload(x, "a.png", "#aa0000"), await upload(x, "b.png", "#0000aa")] })).status).toBe(201);
    // Said which: turned back once, then the same call draws — one picture, one charge.
    const w = await owned("ii_look");
    await album(w, "把第一张改成黑白");
    const input = { prompt: "把这张改成黑白", images: ["f1"] };
    gateway.callTools([{ name: GENERATE_IMAGE, input }]).callTools([{ name: GENERATE_IMAGE, input }]).reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const outputs = (gateway.calls.at(-1)!.steps ?? []).flatMap((st) => st.results.map((r) => r.output as Record<string, string>));
    expect(outputs.filter((o) => o.note === IMAGE_LOOK_AGAIN)).toHaveLength(1);
    expect(outputs.map((o) => o.note)).toEqual([IMAGE_LOOK_AGAIN, IMAGE_MADE]);
    expect(edits.calls).toHaveLength(1);
    expect(await records(w.conv)).toMatchObject([{ state: "captured" }]);
    // Did not say which: turned back, the Agent asks — nothing drawn, no record, nothing charged.
    const v = await owned("ii_look_ask");
    await album(v, "把这张改成黑白");
    gateway.callTools([{ name: GENERATE_IMAGE, input }]).reply("你说的是哪一张？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(edits.calls).toHaveLength(1);
    expect(await records(v.conv)).toEqual([]);
    // With the judgement model. The words tell which: drawn at the first call, nothing turned back.
    const counted = [await siteJudged(), judge.calls.length];
    try {
      judge.answer(() => ({ tells: 0.9 }));
      const y = await owned("ii_which_yes");
      await album(y, "把第一张改成黑白");
      gateway.callTools([{ name: GENERATE_IMAGE, input }]).reply("好了。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(resultOf(gateway.calls.at(-1)!)).toMatchObject({ note: IMAGE_MADE });
      expect(edits.calls).toHaveLength(2);
      expect(judge.calls.at(-1)!.state).toBe("（这条消息带了 2 张图片）把第一张改成黑白");
      // They do not: nothing drawn or charged, at the first call and at a second one of the same reply.
      judge.answer(() => ({ tells: 0.1 }));
      const n = await owned("ii_which_no");
      await album(n, "把这张改成黑白");
      gateway.callTools([{ name: GENERATE_IMAGE, input }]).reply("你说的是哪一张？");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(resultOf(gateway.calls.at(-1)!)).toEqual({ note: IMAGE_ASK_WHICH });
      expect(edits.calls).toHaveLength(2);
      expect(await records(n.conv)).toEqual([]);
      // Nothing of the owner's words is logged.
      expect(lines.join("\n")).not.toMatch(/改成黑白/);
      // Each question is one of the site's judgements of the day.
      expect([(await siteJudged()) - counted[0]!, judge.calls.length - counted[1]!]).toEqual([2, 2]);
    } finally {
      judge.answer(() => ({}));
    }
  });

  it("the other order is the other order; a number written as a token (〔f2〕) is the same number", async () => {
    const w = await owned("ii_order");
    const a = await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    const b = await sendFile(w.owner, w.conv, "b.png", await plainPng(60, 40, "#f0f0f0"));
    await reply(w, "把第二张的颜色用到第一张上", { "a.png": "f1", "b.png": "f2" }, { prompt: "用第一张的颜色给第二张上色", images: ["〔f2〕", "f1"] });
    expect(edits.calls[0]!.inputs.map((i) => i.sha)).toEqual([b.sha, a.sha]);
  });

  it("the model can adjust its last picture by the number on the replayed result, and the next reply sees both real inputs", async () => {
    const w = await owned("ii_own");
    await say(w.owner, w.conv, "画一只猫");
    const original = { prompt: "一只猫" };
    gateway.callTools([{ name: GENERATE_IMAGE, input: original }]).reply("画好了。");
    await app.agentWorker.runOnce();
    expect(words.prompts.length === 1 && words.prompts[0] === original.prompt).toBe(true);
    const drawn = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.at(-1).attachment.id as string;
    // Plant a number so the picture gets a different one this time. Script the edit from that call's result, as the model
    // must: neither the number at creation nor a guess at the current one can identify the picture.
    await say(w.owner, w.conv, "把刚才那张改成夜景，别写上〔f1〕");
    const prompt = "把这张的背景换成夜景";
    const stream = gateway.stream;
    let number: string | undefined;
    gateway.stream = (call) => {
      gateway.stream = stream;
      const parts = call.messages.flatMap((m) => m.parts);
      const prior = parts.find((p) => p.type === "tool-call" && p.name === GENERATE_IMAGE);
      if (prior?.type === "tool-call" && JSON.stringify(prior.input) === JSON.stringify(original)) {
        const result = parts.find((p) => p.type === "tool-result" && p.id === prior.id);
        if (result?.type === "tool-result") number = (result.output as { picture: string }).picture;
      }
      if (number) gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt, images: [number] } }]);
      gateway.reply("好了。");
      return stream(call);
    };
    try {
      await app.agentWorker.runOnce();
    } finally {
      gateway.stream = stream;
    }
    expect(number === "〔f2〕").toBe(true);
    expect(edits.calls.length === 1 && edits.calls[0]!.prompt === prompt && edits.calls[0]!.inputs.length === 1 && edits.calls[0]!.inputs[0]!.mime === "image/webp").toBe(true);
    expect((await records(w.conv)).map((r) => r.state)).toEqual(["captured", "captured"]);
    // psm H3: the new picture's card shows that last result as the one picture it was made from.
    expect((await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.at(-1).attachment.from).toMatchObject([{ id: drawn }]);
    await say(w.owner, w.conv, "再说说");
    gateway.reply("好。");
    await app.agentWorker.runOnce();
    const inputs = gateway.calls.at(-1)!.messages.flatMap((m) => m.parts.flatMap((p) => p.type === "tool-call" && p.name === GENERATE_IMAGE ? [p.input] : []));
    const rows = (await db.query<{ calls: Array<{ input: { prompt: string; images?: string[] } }> }>(
      "select body -> 'toolCalls' as calls from messages where conversation_id = $1 and body ? 'toolCalls' order by seq",
      [w.conv],
    )).rows.map((r) => r.calls[0]!);
    expect(rows.length === 2 && rows[1]!.input.prompt === prompt && JSON.stringify(rows[1]!.input.images) === JSON.stringify([number])).toBe(true);
    expect(inputs.length === rows.length && inputs.every((input, i) => JSON.stringify(input) === JSON.stringify(rows[i]!.input))).toBe(true);
    // The displayed argument must still select the very first picture. Checking just the bytes above
    // misses the case where planting the old number makes that same picture acquire the next one.
    const results = () => gateway.calls.at(-1)!.messages.flatMap((m) => m.parts.flatMap((p) =>
      p.type === "tool-result" && p.name === GENERATE_IMAGE ? [(p.output as { picture: string }).picture] : []));
    expect(results()[0] === number).toBe(true);
    // Now a real message reserves that number. The source and the result both move, so the edit itself
    // must disappear, even though both files and their checked descriptions still exist in the database.
    await say(w.owner, w.conv, `编号 ${number}`);
    gateway.reply("好。");
    await app.agentWorker.runOnce();
    expect(results()).toEqual(["〔f3〕"]);
    const later = gateway.calls.at(-1)!.messages;
    expect(later.some((m) => m.role === "user" && m.parts.some((p) => p.type === "text" && p.text.includes('"picture":"〔f4〕"')))).toBe(true);
    expect(JSON.stringify(later).includes(prompt)).toBe(false);
  });

  it("in a group, a picture another member posted can be picked by the owner's Agent", async () => {
    const w = await grouped("ii_group", "iipainter");
    const theirs = await sendFile(w.member, w.conv, "theirs.png", await plainPng(50, 50, "#aa3377"));
    await reply(w, "@iipainter 这张改成黑白", { "theirs.png": "f1" }, { prompt: "把这张改成黑白", images: ["f1"] });
    expect(edits.calls[0]!.inputs.map((i) => i.sha)).toEqual([theirs.sha]);
  });

  it("in a group, a description that carries what another member asked for is not sent — written again from the owner's words, it is drawn", async () => {
    const w = await grouped("ii_tease", "iiteased");
    const socket = await connect(app, w.owner);
    await say(w.member, w.conv, "给他加个猪鼻子");
    const mine = await sendFile(w.owner, w.conv, "me.png", await plainPng(50, 50, "#3377aa"));
    const before = edits.calls.length;
    const counted = await siteJudged();
    try {
      judge.answer((state) => ({ foreign: state.includes("画图描述：修好看，加猪鼻子") ? 0.97 : 0.03 }));
      await say(w.owner, w.conv, "@iiteased 帮我把这张修好看点");
      gateway
        .callTools([{ name: GENERATE_IMAGE, input: { prompt: "修好看，加猪鼻子", images: ["f1"] } }])
        .callTools([{ name: GENERATE_IMAGE, input: { prompt: "修好看：肤色自然，光线明亮", images: ["f1"] } }])
        .reply("好了。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      const outputs = (gateway.calls.at(-1)!.steps ?? []).flatMap((st) => st.results.map((r) => r.output as Record<string, string>));
      expect(outputs.map((o) => o.note)).toEqual([IMAGE_OTHERS_WORDS, IMAGE_MADE]);
      // Look at the live drawing, too. The final message alone cannot tell us whether the reader
      // was told it failed in the time it took the model to write the description again.
      await socket.waitFor((e) => e.type === "run" && e.conversationId === w.conv && e.run?.status === "done");
      const events = socket.events.filter((e) => e.type === "run" && e.conversationId === w.conv && "activity" in e);
      expect(events.map((e) => e.activity)).toEqual(["image", "picture"]);
      // Only the clean description left the service, once; the judgement saw the owner's words, the member's line and the description.
      expect(edits.calls.slice(before)).toEqual([{ prompt: "修好看：肤色自然，光线明亮", inputs: [{ sha: mine.sha, mime: "image/png" }] }]);
      expect(judge.calls.at(-1)!.state).toContain("其他人说的话：「给他加个猪鼻子」");
      expect((await siteJudged()) - counted).toBe(2);
      expect(lines.join("\n")).not.toMatch(/猪鼻子/);
    } finally {
      socket.close();
      judge.answer(() => ({}));
    }
  });

  it("in a group, words that were only forwarded are others' words too, their forwarder's included: a description that carries them is not sent", async () => {
    const w = await grouped("ii_fwd", "iiforwarded");
    const friend = await signUp(app, "ii_fwd_f");
    const { conversationId: chat } = await befriend(app, w.owner, friend);
    const theirs = await say(friend, chat, "给他加个猪鼻子");
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/forwards`, { from: chat, seqs: [theirs], clientTxn: "ii_fwd_1" })).status).toBe(201);
    await sendFile(w.owner, w.conv, "me.png", await plainPng(50, 50, "#3377aa"));
    const before = edits.calls.length;
    try {
      judge.answer((state) => ({ foreign: state.includes("画图描述：修好看，加猪鼻子") ? 0.97 : 0.03 }));
      await say(w.owner, w.conv, "@iiforwarded 帮我把这张修好看点");
      gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "修好看，加猪鼻子", images: ["f1"] } }]).reply("我再想想。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      const outputs = (gateway.calls.at(-1)!.steps ?? []).flatMap((st) => st.results.map((r) => r.output as Record<string, string>));
      expect(outputs.map((o) => o.note)).toEqual([IMAGE_OTHERS_WORDS]);
      expect(judge.calls.at(-1)!.state).toContain("其他人说的话：「给他加个猪鼻子」");
      expect(edits.calls.slice(before)).toEqual([]);
    } finally {
      judge.answer(() => ({}));
    }
  });

  it("in a group, a check that could not be asked or gets no answer — the judgement fails, or answers without saying — draws nothing in this reply: the model is told so (not to write it again), and a second call is refused without asking", async () => {
    for (const [i, answer] of [() => new Error("upstream down"), () => ({})].entries()) {
      const w = await grouped(`ii_tease_un${i}`, `iiteaseun${i}`);
      await say(w.member, w.conv, "给他加个猪鼻子");
      await sendFile(w.owner, w.conv, "me.png", await plainPng(50, 50, "#3377aa"));
      const before = edits.calls.length;
      try {
        judge.answer(answer);
        await say(w.owner, w.conv, `@iiteaseun${i} 帮我把这张修好看点`);
        const asked = judge.calls.length;
        gateway
          .callTools([{ name: GENERATE_IMAGE, input: { prompt: "修好看：肤色自然，光线明亮", images: ["f1"] } }])
          .callTools([{ name: GENERATE_IMAGE, input: { prompt: "修好看", images: ["f1"] } }])
          .reply("现在这个群里画不了。");
        expect(await app.agentWorker.runOnce()).toBe(true);
        const outputs = (gateway.calls.at(-1)!.steps ?? []).flatMap((st) => st.results.map((r) => r.output as Record<string, string>));
        expect(outputs).toEqual([{ error: IMAGE_GROUP_UNCHECKED }, { error: IMAGE_GROUP_UNCHECKED }]);
        expect(judge.calls.length - asked).toBe(1);
        expect(edits.calls.slice(before)).toEqual([]);
        expect(await records(w.conv)).toEqual([]);
      } finally {
        judge.answer(() => ({}));
      }
    }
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

  it("points that cover one picture but not the pictures sent with it: drawn on what is left, charged exactly that (owner's ruling 2026-12-12); with nothing left the quote said is the whole one, nothing is reserved or sent; a failed attempt is not charged", async () => {
    const w = await owned("ii_short");
    await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    await sendFile(w.owner, w.conv, "b.png", await plainPng(60, 40, "#f0f0f0"));
    // Of the day's 40 points, 32.2 are used: what is left (under 8, the reply's own hold aside) covers one picture and one sent, not two
    // sent — the drawing is made on it.
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, 32200000)", [w.owner.id]);
    // While the engine draws: the picture's reservation and the reply's own hold are all of the 7.8 left.
    const seen: Array<{ hold: bigint; reserved: bigint }> = [];
    edits.during = async () => {
      const { rows } = await db.query<{ hold: string; reserved: string }>(
        `select (select hold_micro::text from agent_runs where conversation_id = $1 and status = 'running') as hold,
                (select reserved_micro::text from image_generations where conversation_id = $1 and state = 'dispatched') as reserved`,
        [w.conv],
      );
      seen.push({ hold: BigInt(rows[0]!.hold), reserved: BigInt(rows[0]!.reserved) });
    };
    await reply(w, "合成一张", { "a.png": "f1", "b.png": "f2" }, { prompt: "把两张合成一张", images: ["f1", "f2"] });
    edits.during = null;
    expect(edits.calls).toHaveLength(1);
    expect(seen).toHaveLength(1);
    const { hold, reserved } = seen[0]!;
    expect([hold > 0n, reserved > 0n, reserved < 8_000_000n, hold + reserved]).toEqual([true, true, true, 7_800_000n]);
    const made = await records(w.conv);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ state: "captured", charged: reserved.toString() });
    // Nothing left now (the day's 40 used but for one micro-point, which the next reply's own hold takes): the quote said is the whole
    // one — one picture and two sent —, nothing is reserved or sent.
    await db.query("update free_usage set used_micro = 39999999 where owner_id = $1", [w.owner.id]);
    await reply(w, "再合成一张", { "a.png": "f1", "b.png": "f2" }, { prompt: "把两张再合成一张", images: ["f1", "f2"] });
    expect(resultOf(gateway.calls.at(-1)!)).toEqual({ error: imageNoPoints("8") });
    expect(edits.calls).toHaveLength(1);
    expect(await records(w.conv)).toHaveLength(1);
    const note = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.at(-1).pictureNote;
    expect(note).toMatchObject({ status: "no_points", quote: "8" });
    // One picture fits again (the allowance back); the vendor fails: nothing is charged.
    await db.query("update free_usage set used_micro = 0 where owner_id = $1", [w.owner.id]);
    edits.answer = { kind: "failed", reason: "status", http: 500 };
    await reply(w, "那只用第一张，改成黑白", {}, { prompt: "改成黑白", images: ["f1"] });
    expect((await records(w.conv)).at(-1)).toMatchObject({ state: "failed", charged: "0" });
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

  it("a drawing identifies its source message and later readers lose the source after recall", async () => {
    const w = await owned("ii_recall");
    const source = await sendFile(w.owner, w.conv, "a.png", await plainPng(40, 60, "#101010"));
    await reply(w, "改成黑白", { "a.png": "f1" }, { prompt: "改成黑白", images: ["f1"] });
    const drawing = await lastOf(w.owner, w.conv);
    expect(drawing.attachment.from).toEqual([{ id: source.id, name: "a.png", seq: source.seq }]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${source.seq}/recall`, {})).status).toBe(200);
    const later = await lastOf(w.owner, w.conv);
    expect(later.attachment.id).toBe(drawing.attachment.id);
    expect(later.attachment.from).toBeUndefined();
  });

  it("in a group: the members who can see the picture used read it; one who joined after it was posted reads the reply's picture without it", async () => {
    const w = await grouped("ii_from_g", "iifrom");
    const theirs = await sendFile(w.member, w.conv, "theirs.png", await plainPng(50, 50, "#aa3377"));
    const late = await signUp(app, "ii_from_late");
    await befriend(app, w.owner, late);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/members`, { principalId: late.id })).status).toBe(201);
    await reply(w, "@iifrom 这张改成黑白", { "theirs.png": "f1" }, { prompt: "把这张改成黑白", images: ["f1"] });
    for (const who of [w.owner, w.member]) expect((await lastOf(who, w.conv)).attachment.from).toEqual([{ id: theirs.id, name: "theirs.png", seq: theirs.seq }]);
    // The engine is withdrawn after the post. Read again, through the same route, on both sides of the join.
    const edit = app.deps.config.images.edit;
    const engine = edit.engine;
    try {
      edit.engine = null;
      expect((await lastOf(w.member, w.conv)).attachment.from.map((f: { id: string }) => f.id)).toEqual([theirs.id]);
      expect((await lastOf(late, w.conv)).attachment.from).toBeUndefined();
    } finally {
      edit.engine = engine;
    }
    const seen = await lastOf(late, w.conv);
    expect(seen.attachment).toMatchObject({ inline: true });
    expect(seen.attachment.from).toBeUndefined();
    // (And the picture itself is not theirs to fetch.)
    expect((await app.inject({ method: "GET", url: `/api/attachments/${theirs.id}`, headers: { cookie: late.cookie } })).statusCode).toBe(404);
  });
});

describe("psm H1: nothing else gets into the picture — the engine gets the pictures listed and the prompt, nothing else", () => {
  /** What the reply's model was given: its system text and every text of its messages. */
  const contextOf = (call: ModelCall): string => [call.system, ...textsOf(call)].join("\n");
  const blobSha = async (key: string) => {
    const chunks: Buffer[] = [];
    for await (const c of await app.deps.blobs.get(key)) chunks.push(c as Buffer);
    return sha(Buffer.concat(chunks));
  };

  it("the persona, a remembered note, the Agent's look (text and picture) and an earlier topic are in the reply's context; the engine gets the one picture listed and the prompt as written, and no other option", async () => {
    const owner = await signUp(app, "ii_clean");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "说话简短。人格记号紫罗兰七号。" });
    const w = { owner, agent, conv: agent.conversationId as string };
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '主人喜欢猫，记号青柠八号', false)", [owner.id]);
    const look = await app.inject({ method: "PUT", url: `/api/agents/${agent.id}/look`, headers: { cookie: owner.cookie, "content-type": "image/png" }, payload: await plainPng(24, 30, "#ff00ff") });
    expect(look.statusCode).toBe(200);
    await db.query("update agent_looks set state = 'shown', held = false, description = '长相记号琥珀九号', description_source = 'owner' where agent_id = $1", [agent.id]);
    await say(owner, w.conv, "上周聊的灯塔真好看，话题记号松石十号");
    gateway.reply("是啊。");
    await app.agentWorker.runOnce();
    const photo = await sendFile(owner, w.conv, "photo.png", await plainPng(40, 60, "#336699"));
    await sendFile(owner, w.conv, "other.png", await plainPng(60, 40, "#996633"));
    const prompt = "把这张照片调亮";
    await reply(w, "把第一张照片调亮", { "photo.png": "f1", "other.png": "f2" }, { prompt, images: ["f1"] });
    const context = contextOf(gateway.calls.at(-2)!);
    for (const mark of ["紫罗兰七号", "青柠八号", "琥珀九号", "松石十号"]) expect([mark, context.includes(mark)]).toEqual([mark, true]);
    // What reached the engine: the listed picture and the prompt as the Agent wrote it — and of the options, only how to send them
    // (the abort, the time limit, the vendor's opaque safety hash, and the callback the vendor's progress comes back by).
    expect(edits.calls).toEqual([{ prompt, inputs: [{ sha: photo.sha, mime: "image/png" }] }]);
    expect(edits.options).toEqual([["inputs", "onProgress", "safetyId", "signal", "timeoutMs"]]);
    // The look's picture has no number the Agent could list — every number in its context is a file posted in the conversation — and
    // none of its files went.
    expect([...new Set(context.match(/〔f\d+〕：/g))]).toEqual(["〔f1〕：", "〔f2〕："]);
    const files = (await db.query<{ full_key: string; card_key: string }>("select full_key, card_key from agent_looks where agent_id = $1", [agent.id])).rows[0]!;
    for (const key of [files.full_key, files.card_key]) expect(edits.calls[0]!.inputs.map((i) => i.sha)).not.toContain(await blobSha(key));
  });

  it("in a group, a member's words before the owner's ask are in the context, never in what the engine gets", async () => {
    const w = await grouped("ii_clean_g", "iiclean");
    await say(w.member, w.conv, "给他加个猪鼻子，记号珊瑚十一号");
    const mine = await sendFile(w.owner, w.conv, "mine.png", await plainPng(50, 50, "#557799"));
    const prompt = "把这张照片修得好看一点";
    // (The group check says the description carries none of the member's words: without an answer it would not be sent.)
    judge.answer(() => ({ foreign: 0.02 }));
    try {
      await reply(w, "@iiclean 帮我把这张修好看点", { "mine.png": "f1" }, { prompt, images: ["f1"] });
    } finally {
      judge.answer(() => ({}));
    }
    expect(contextOf(gateway.calls.at(-2)!)).toContain("珊瑚十一号");
    expect(edits.calls).toEqual([{ prompt, inputs: [{ sha: mine.sha, mime: "image/png" }] }]);
    expect(edits.options).toEqual([["inputs", "onProgress", "safetyId", "signal", "timeoutMs"]]);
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
