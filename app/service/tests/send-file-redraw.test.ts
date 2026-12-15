import { afterEach, describe, expect, it } from "vitest";
import { GENERATE_IMAGE, IMAGE_MADE, imageNoPoints } from "../src/agents/tools/image.ts";
import { FILE_ATTACHED, IMAGE_AFTER_FILE, imageMessageFull, SEND_FILE } from "../src/agents/tools/send-file.ts";
import type { ImageEngine, ImageOutcome } from "../src/images/engine.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * 重新生成 and a reply that carries a FILE it wrote (`send_file`; agents/runs.ts `redrawPicture`'s "latest attempt" rule). A later reply
 * for the same owner message leaves the failed card nothing to do only when it shows a card of its own — its picture, or its failed
 * card. A file is not a picture: a later reply that drew nothing (no points left) and wrote a file leaves the card the one to press,
 * exactly as the same reply without the file does; a later reply that drew its picture — with a file beside it or not — does not.
 * The setup is tests/image-redraw.test.ts's (real routes, port, worker and database; the scripted chat model; a FAKE image engine),
 * with the site's switch at an album's 10 so that a reply may carry a picture and a file. On the same setup (the one send_file test file
 * with an image engine): a picture asked after the reply's files took every place its message has is refused before anything is drawn.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "40", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify(IMAGES), ATTACHMENTS_PER_MESSAGE: "10" };

/** The fake engine: its next answers in order (then a picture). */
const vendor = { answers: [] as ImageOutcome[] };
const engine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate() {
    return vendor.answers.shift() ?? { kind: "made", bytes: await plainPng(64, 48) };
  },
};
const gateway = scriptedGateway();
const { app, db } = useApp({ env: ENV, models: gateway, agentWorker: false, tools: true, imageEngine: engine });

afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
  vendor.answers = [];
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
const PROMPT = "一只在雨里的橘猫，水彩风格";
const NOTES = "# 画的说明\n\n一只在雨里的橘猫。\n";
const NO_ANSWER: ImageOutcome = { kind: "unknown", reason: "timeout" };
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sr${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
const draw = { name: GENERATE_IMAGE, input: { prompt: PROMPT } };
const write = { name: SEND_FILE, input: { name: "说明.md", content: NOTES } };
const resultsOf = (call: ModelCall) => (call.steps ?? []).at(-1)!.results.map((r) => r.output as Record<string, string>);
const fromAgent = async (who: Actor, conv: string, agentId: string): Promise<any[]> =>
  (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: any) => m.senderId === agentId && !m.ack);
const bodyOf = async (conv: string, seq: number) => (await db.query<{ body: Record<string, any> }>("select body from messages where conversation_id = $1 and seq = $2", [conv, seq])).rows[0]!.body;
const records = async (conv: string) => (await db.query("select n, state from image_generations where conversation_id = $1 order by n", [conv])).rows;
const redraw = (who: Actor, conv: string, seq: number) => api(app, who, "POST", `/api/conversations/${conv}/pictures/redraw`, { seq });
const used = (ownerId: string, micro: number) =>
  db.query(
    "insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, $2) on conflict (owner_id, day) do update set used_micro = excluded.used_micro",
    [ownerId, micro],
  );

/** The owner's message, a first attempt that does not come, and the failed reply. */
async function failedOnce(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  const conv = agent.conversationId as string;
  const asked = await say(owner, conv, "画一只淋雨的橘猫，再写个说明");
  vendor.answers = [NO_ANSWER];
  gateway.callTools([draw]).reply("这张图创作失败。");
  await app.agentWorker.runOnce();
  const [failed] = await fromAgent(owner, conv, agent.id);
  expect(failed).toMatchObject({ pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: asked });
  return { owner, agent, conv, asked, failed };
}

describe("重新生成 after a later reply that carries a file", () => {
  it("a later reply that drew NOTHING (no points left) but wrote a file is not an attempt that drew: the failed card is still the one to press", async () => {
    const { owner, agent, conv, asked, failed } = await failedOnce("sr_file");
    // No points left for a picture, though one micro-point for the reply itself to start on: its own hold takes it (a picture finding
    // anything left is drawn on it: owner's ruling 2026-12-12). Started past its pots, the reply's next call is its last: it draws and
    // writes in one round.
    await used(owner.id, 39_999_999);
    expect((await redraw(owner, conv, failed.seq)).status).toBe(201);
    gateway.callTools([draw, write]).reply("今天画不了，说明先发你。");
    await app.agentWorker.runOnce();
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: imageNoPoints("6") }, { file: expect.any(String), note: FILE_ATTACHED }]);
    const short = (await fromAgent(owner, conv, agent.id)).at(-1);
    // What made "has an attachment" the wrong question: this reply's body HAS one — the file — and no picture.
    expect(short).toMatchObject({ pictureNote: { status: "no_points" }, pictureFor: asked, files: [{ name: "说明.md", inline: false }] });
    expect(short).not.toHaveProperty("attachment");
    expect(short.pictureFailed).toBeUndefined();
    const body = await bodyOf(conv, short.seq);
    expect(body.attachment).toMatchObject({ name: "说明.md", inline: false });
    expect(body.pictureNote).toMatchObject({ status: "no_points", quote: "6" });
    expect(await records(conv)).toEqual([{ n: 1, state: "unknown" }]);
    // The reply with the file has no card to press; the failed card is still the latest attempt, and its press is taken.
    expect((await redraw(owner, conv, short.seq)).json.error).toBe("invalid_request");
    await used(owner.id, 0);
    const again = await redraw(owner, conv, failed.seq);
    expect([again.status, again.json.error]).toEqual([201, undefined]);
    gateway.callTools([draw]).reply("这次画好了。");
    await app.agentWorker.runOnce();
    expect(await records(conv)).toEqual([
      { n: 1, state: "unknown" },
      { n: 2, state: "captured" },
    ]);
  });

  it("a later reply whose picture did not come AND that wrote a file shows a failed card of its own: it is the one to press, the older is not", async () => {
    const { owner, agent, conv, asked, failed } = await failedOnce("sr_failed_file");
    expect((await redraw(owner, conv, failed.seq)).status).toBe(201);
    vendor.answers = [NO_ANSWER];
    gateway.callTools([draw]).callTools([write]).reply("这次创作还是失败了，说明先发你。");
    await app.agentWorker.runOnce();
    const second = (await fromAgent(owner, conv, agent.id)).at(-1);
    expect(second).toMatchObject({ pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: asked, files: [{ name: "说明.md" }] });
    expect((await redraw(owner, conv, failed.seq)).json.error).toBe("nothing_to_retry");
    expect((await redraw(owner, conv, second.seq)).status).toBe(201);
    gateway.callTools([draw]).reply("这次画好了。");
    await app.agentWorker.runOnce();
  });

  it("pictures as before: a later reply that drew its picture leaves the failed card nothing to do — with a file beside the picture, and without", async () => {
    // Without a file: the body's one `attachment` is the picture.
    const plain = await failedOnce("sr_picture");
    expect((await redraw(plain.owner, plain.conv, plain.failed.seq)).status).toBe(201);
    gateway.callTools([draw]).reply("画好了。");
    await app.agentWorker.runOnce();
    expect(resultsOf(gateway.calls.at(-1)!)[0]).toMatchObject({ note: IMAGE_MADE });
    const drawn = (await fromAgent(plain.owner, plain.conv, plain.agent.id)).at(-1);
    expect(drawn).toMatchObject({ attachment: { inline: true }, pictureFor: plain.asked });
    expect(drawn).not.toHaveProperty("pictureNote");
    expect((await redraw(plain.owner, plain.conv, plain.failed.seq)).json.error).toBe("nothing_to_retry");

    // With a file: the body holds an album — the picture first, then the file — and no `attachment` key at all.
    const both = await failedOnce("sr_both");
    expect((await redraw(both.owner, both.conv, both.failed.seq)).status).toBe(201);
    gateway.callTools([draw]).callTools([write]).reply("画好了，说明也在。");
    await app.agentWorker.runOnce();
    const carried = (await fromAgent(both.owner, both.conv, both.agent.id)).at(-1);
    expect(carried).toMatchObject({ attachment: { inline: true }, files: [{ name: "说明.md", inline: false }], pictureFor: both.asked });
    const body = await bodyOf(both.conv, carried.seq);
    expect(body).not.toHaveProperty("attachment");
    expect(body).not.toHaveProperty("pictureNote");
    expect((body.attachments as Array<{ inline: boolean }>).map((f) => f.inline)).toEqual([true, false]);
    expect(await records(both.conv)).toEqual([
      { n: 1, state: "unknown" },
      { n: 2, state: "captured" },
    ]);
    expect((await redraw(both.owner, both.conv, both.failed.seq)).json.error).toBe("nothing_to_retry");
  });
});

describe("a picture asked after the reply's files took every place its message has", () => {
  it("is refused before anything is drawn or reserved, and the files are carried — an album's ten, and, where a message carries one, one", async () => {
    const owner = await signUp(app, "sr_full");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
    const conv = agent.conversationId as string;
    await say(owner, conv, "十份说明，再画一张图");
    const ten = Array.from({ length: 10 }, (_, i) => ({ name: SEND_FILE, input: { name: `说明${i + 1}.md`, content: `第 ${i + 1} 份\n` } }));
    gateway.callTools(ten.slice(0, 5)).callTools(ten.slice(5)).callTools([draw]).reply("十份都在，图下次画。");
    await app.agentWorker.runOnce();
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: imageMessageFull(10) }]);
    const album = (await fromAgent(owner, conv, agent.id)).at(-1);
    expect(album.files.map((f: { name: string }) => f.name).sort()).toEqual(ten.map((c) => c.input.name).sort());
    expect(album).not.toHaveProperty("attachment");
    expect(await records(conv)).toEqual([]);

    const config = app.deps.config as { attachmentsPerMessage: 1 | 10 };
    config.attachmentsPerMessage = 1;
    try {
      await say(owner, conv, "一份说明，再画一张图");
      gateway.callTools([write]).callTools([draw]).reply("说明在这里，图下次画。");
      await app.agentWorker.runOnce();
      expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: IMAGE_AFTER_FILE }]);
      const one = (await fromAgent(owner, conv, agent.id)).at(-1);
      expect(one).toMatchObject({ text: "说明在这里，图下次画。", files: [{ name: "说明.md", inline: false }] });
      expect(one).not.toHaveProperty("attachment");
      expect(await records(conv)).toEqual([]);
    } finally {
      config.attachmentsPerMessage = 10;
    }
  });
});
