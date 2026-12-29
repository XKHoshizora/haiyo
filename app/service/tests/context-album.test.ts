import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestFor } from "../src/agents/proactive/candidates.ts";
import {
  ALBUM_NOTE,
  contextBudget,
  ContextPlan,
  holdsNewest,
  IMAGES_PER_CALL,
  minimalTokens,
  MIN_CONVERSATION_TOKENS,
  notShownSuffix,
  PDF_NOT_OPENED,
  type ContextAttachment,
  type ContextEntry,
} from "../src/agents/runtime/context.ts";
import { lineText } from "../src/agents/summary/job.ts";
import { readPlaced, type PlacedMessage } from "../src/agents/summary/store.ts";
import { IMAGE_TOKENS } from "../src/metering/prices.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import { storedFilesProblem, type AttachmentRef } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { behind, markOf, mustCreateAgent, PNG } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * What the model is shown of an album (design 2026-12-01 §6.2-6.3, step 0): two to ten files in one message, stored as T0's
 * `attachments` (no writer exists yet: each album here is sent through today's one-file route, which queues the reply, and then
 * made an album in place — the body as T0 defines it, the other files linked). The plan (pure) and the real port alike.
 */

// --- the plan, pure ------------------------------------------------------------------------------------------------

const img = (id: string, ref?: string): ContextAttachment => ({ id, name: `${id}.png`, image: true, ...(ref ? { ref } : {}) });
const doc = (id: string, ext = "pdf", ref?: string): ContextAttachment => ({ id, name: `${id}.${ext}`, image: false, ...(ref ? { ref } : {}) });
const album = (files: ContextAttachment[], text = "", over: Partial<ContextEntry> = {}): ContextEntry => ({
  role: "user",
  text,
  attachments: files,
  source: { seq: 1, senderId: "u1" },
  ...over,
});
const PIXEL = { type: "image" as const, mime: "image/png", data: new Uint8Array(10) };
const PDF_BYTES = { type: "pdf" as const, data: new Uint8Array(10) };
const partsOf = (plan: ContextPlan) => plan.build().messages.flatMap((m) => m.parts);

describe("an album in the plan", () => {
  it("is shown as its lead, then each file's label followed by its content, in the sender's order, then its quote and caption; a file not shown carries why", () => {
    const entry = album([img("a", "f1"), doc("b", "pdf", "f2"), doc("c", "bin", "f3"), doc("d", "txt", "f4")], "> 旧话\n这些是什么？", { lead: "〔k1 甲｜群成员〕" });
    const plan = new ContextPlan([entry], 100_000);
    const offers = plan.attachments(false);
    expect(offers.map(([slot, a, i]) => [slot, a.id, i])).toEqual([
      [0, "a", 0],
      [0, "b", 1],
      [0, "c", 2],
      [0, "d", 3],
    ]);
    expect(plan.offer(0, PIXEL, 0)).toBe(true);
    expect(plan.offer(0, PDF_BYTES, 1)).toBe(true);
    plan.omit(0, 2, "not_text");
    expect(plan.offer(0, { type: "text", text: "第一行", chars: 3 }, 3)).toBe(true);
    expect(partsOf(plan)).toEqual([
      { type: "text", text: "〔k1 甲｜群成员〕" },
      { type: "text", text: "[图片 f1：a.png]" },
      PIXEL,
      { type: "text", text: "[文件 f2：b.pdf]" },
      { type: "file", mime: "application/pdf", name: "b.pdf", instead: PDF_NOT_OPENED, data: PDF_BYTES.data },
      { type: "text", text: `[文件 f3：c.bin]${notShownSuffix("not_text")}` },
      { type: "text", text: "[文件 f4：d.txt]" },
      { type: "text", text: "第一行" },
      { type: "text", text: "> 旧话\n这些是什么？" },
    ]);
    expect(notShownSuffix("not_text")).toContain("未展示");
    expect(ALBUM_NOTE).toBe("附件后若注明“未展示”，说明你没有看到它的内容，不要猜测。");
  });

  it("two speakers in one turn: each one's files sit between that one's label and caption, never under the other's name", () => {
    const first = album([img("a"), img("b")], "我的", { lead: "〔k1 甲｜群成员〕", source: { seq: 4, senderId: "u1" } });
    const second = album([doc("c"), doc("d")], "我的也看看", { lead: "〔k1 乙｜群成员〕", source: { seq: 5, senderId: "u2" } });
    const plan = new ContextPlan([first, second], 100_000);
    const texts = plan
      .build()
      .messages.flatMap((m) => m.parts)
      .map((p) => (p.type === "text" ? p.text.replace(/（未展示：.*）$/, "") : p.type));
    expect(plan.build().messages).toHaveLength(1);
    expect(texts).toEqual(["〔k1 甲｜群成员〕", "[图片：a.png]", "[图片：b.png]", "我的", "〔k1 乙｜群成员〕", "[文件：c.pdf]", "[文件：d.pdf]", "我的也看看"]);
  });

  it("one file is shown exactly as before albums: its text, then the file, whether written as attachments or attachment", () => {
    const one = new ContextPlan([{ role: "user", text: "这是什么？", attachments: [img("a")] }], 100_000);
    const legacy = new ContextPlan([{ role: "user", text: "这是什么？", attachment: img("a") }], 100_000);
    expect(one.offer(0, PIXEL, 0)).toBe(true);
    expect(legacy.offer(0, PIXEL)).toBe(true);
    const expected = [{ role: "user", parts: [{ type: "text", text: "这是什么？" }, PIXEL] }];
    expect(one.build().messages).toEqual(expected);
    expect(legacy.build().messages).toEqual(expected);
    // Not shown: its name, with no reason after it (only an album's files carry one).
    const named = new ContextPlan([{ role: "user", text: "", attachments: [doc("b")] }], 100_000);
    named.omit(0, 0, "no_pdf");
    expect(named.build().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "[文件：b.pdf]" }] }]);
  });

  it("offers the current turn newest first and, within an album, first to last: each limit skips a file and the next is tried", () => {
    // Twelve images in two albums: the newest album's six, then the older album's first four; its last two are over the ten.
    const older = album([1, 2, 3, 4, 5, 6].map((i) => img(`o${i}`)), "", { source: { seq: 1, senderId: "u1" } });
    const newer = album([1, 2, 3, 4, 5, 6].map((i) => img(`n${i}`)), "", { source: { seq: 2, senderId: "u1" } });
    const plan = new ContextPlan([older, newer], 1_000_000);
    const order = plan.attachments(false).map(([, a]) => a.id);
    expect(order).toEqual(["n1", "n2", "n3", "n4", "n5", "n6", "o1", "o2", "o3", "o4", "o5", "o6"]);
    const shown = plan.attachments(false).map(([slot, , i]) => plan.offer(slot, PIXEL, i));
    expect(shown).toEqual([true, true, true, true, true, true, true, true, true, true, false, false]);
    expect(IMAGES_PER_CALL).toBe(10);
    expect(plan.coverage()).toEqual([
      { seq: 1, senderId: "u1", n: 6, items: [1, 2, 3, 4].map((i) => ({ i, id: `o${i}`, state: "shown" })).concat([5, 6].map((i) => ({ i, id: `o${i}`, state: "omitted", reason: "images_max" }) as never)) },
      { seq: 2, senderId: "u1", n: 6, items: [1, 2, 3, 4, 5, 6].map((i) => ({ i, id: `n${i}`, state: "shown" })) },
    ]);
  });

  it("records the call's byte limit, its text limit and the budget as the reason a file was skipped; a file cut to fit is truncated", () => {
    const nineMiB = { type: "pdf" as const, data: new Uint8Array(9 * 1024 * 1024) };
    const bytes = new ContextPlan([album([doc("a"), doc("b"), doc("c")])], 100_000_000);
    expect([0, 1, 2].map((i) => bytes.offer(0, nineMiB, i))).toEqual([true, true, false]);
    expect(bytes.coverage()[0]!.items.map((it) => it.reason ?? it.state)).toEqual(["shown", "shown", "call_bytes"]);

    const chars = new ContextPlan([album([doc("a", "txt"), doc("b", "txt")])], 100_000_000);
    chars.fileCharsLeft = 5;
    expect(chars.offer(0, { type: "text", text: "一二三", chars: 3 }, 0)).toBe(true);
    expect(chars.offer(0, { type: "text", text: "四五六", chars: 3 }, 1)).toBe(false);
    expect(chars.coverage()[0]!.items.map((it) => it.reason ?? it.state)).toEqual(["shown", "text_budget"]);

    const cut = new ContextPlan([album([doc("a", "txt"), img("b")])], 100_000_000);
    expect(cut.offer(0, { type: "text", text: "一二…（已截断）", chars: 2, cut: true }, 0)).toBe(true);
    const tight = new ContextPlan([album([img("a"), img("b")])], minimalTokens(album([img("a"), img("b")])) + IMAGE_TOKENS + 20);
    expect([0, 1].map((i) => tight.offer(0, PIXEL, i))).toEqual([true, false]);
    expect(cut.coverage()[0]!.items.map((it) => it.state)).toEqual(["truncated", "omitted"]);
    expect(tight.coverage()[0]!.items.map((it) => it.reason ?? it.state)).toEqual(["shown", "budget"]);
  });

  it("ten images in a group's 12 000 tokens: about seven are shown, the rest recorded as the budget's", () => {
    const ten = album(Array.from({ length: 10 }, (_, i) => img(`p${i + 1}`)), "这十张", { lead: "〔k1 甲｜群成员〕" });
    const plan = new ContextPlan([ten], 12_000);
    for (const [slot, , i] of plan.attachments(false)) plan.offer(slot, PIXEL, i);
    const items = plan.coverage()[0]!.items;
    expect(items.filter((it) => it.state === "shown")).toHaveLength(7);
    expect(items.slice(7).map((it) => it.reason)).toEqual(["budget", "budget", "budget"]);
    // The first seven, in the sender's order.
    expect(items.slice(0, 7).map((it) => it.id)).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
  });

  it("the newest album's mandatory part — lead, every label, quote and the whole caption — must fit: no 200-token shortcut; one file keeps today's rule", () => {
    const caption = "说".repeat(400);
    const files = Array.from({ length: 10 }, (_, i) => doc(`file-with-a-long-name-${i}`));
    const newest = album(files, caption, { lead: "〔k1 甲｜群成员〕" });
    const least = minimalTokens(newest);
    expect(least).toBeGreaterThan(MIN_CONVERSATION_TOKENS);
    expect(least).toBeGreaterThanOrEqual(
      estimateTokens("〔k1 甲｜群成员〕") + estimateTokens(caption) + files.reduce((n, a) => n + estimateTokens(`[文件：${a.name}]`), 0),
    );
    expect(holdsNewest([newest], least - 1)).toBe(false);
    expect(holdsNewest([newest], least)).toBe(true);
    // One file with the same caption: 200 tokens of it are enough, as today.
    const one: ContextEntry = { role: "user", text: caption, attachments: [files[0]!] };
    expect(minimalTokens(one)).toBeGreaterThan(MIN_CONVERSATION_TOKENS);
    expect(holdsNewest([one], MIN_CONVERSATION_TOKENS)).toBe(true);
  });

  it("the mandatory part is what the album costs at least, shown or not — its labels alone: two one-character texts fit the 20 tokens they take shown", () => {
    // The reviewer's case (ratio 1): captionless a.txt and b.txt of one character each cost 14 tokens shown; the budget is 20.
    const two = album([doc("a", "txt"), doc("b", "txt")]);
    const label = (name: string) => estimateTokens(`[文件：${name}]`);
    const least = label("a.txt") + label("b.txt");
    expect(minimalTokens(two)).toBe(least);
    expect(least).toBe(12);
    const shownParts = (plan: ContextPlan) => {
      expect(plan.offer(0, { type: "text", text: "x", chars: 1 }, 0)).toBe(true);
      expect(plan.offer(0, { type: "text", text: "y", chars: 1 }, 1)).toBe(true);
      return plan.build();
    };
    expect(shownParts(new ContextPlan([two], 100)).tokens).toBe(14);
    // 20 tokens hold it (22 were reserved before: a mark after every label); shown there, both texts, within the budget.
    expect(holdsNewest([two], 20)).toBe(true);
    expect(shownParts(new ContextPlan([two], 20)).tokens).toBeLessThanOrEqual(20);
    // At its least, nothing shown: the labels alone — no room for a mark — and the call stays within it.
    const bare = new ContextPlan([two], least);
    bare.omit(0, 0, "read_failed");
    bare.omit(0, 1, "read_failed");
    const atLeast = bare.build();
    expect(atLeast.messages.flatMap((m) => m.parts)).toEqual([
      { type: "text", text: "[文件：a.txt]" },
      { type: "text", text: "[文件：b.txt]" },
    ]);
    expect(atLeast.tokens).toBeLessThanOrEqual(least);
    // At 20, nothing shown: what is left marks the first file (newest message first, first to last), not the second; within 20.
    const marked = (name: string) => estimateTokens(`[文件：${name}]（未展示）`);
    expect(20 - least).toBeGreaterThanOrEqual(marked("a.txt") - label("a.txt"));
    expect(20 - least).toBeLessThan(marked("a.txt") - label("a.txt") + marked("b.txt") - label("b.txt"));
    const twenty = new ContextPlan([two], 20);
    twenty.omit(0, 0, "read_failed");
    twenty.omit(0, 1, "read_failed");
    const at20 = twenty.build();
    expect(at20.messages.flatMap((m) => m.parts)).toEqual([
      { type: "text", text: "[文件：a.txt]（未展示）" },
      { type: "text", text: "[文件：b.txt]" },
    ]);
    expect(at20.tokens).toBeLessThanOrEqual(20);
    // Room for both marks: both marked. And for one reason besides: the first file's is said, the second keeps its mark.
    const both = marked("a.txt") + marked("b.txt");
    const extra = estimateTokens(`[文件：a.txt]${notShownSuffix("read_failed")}`) - marked("a.txt");
    const one = new ContextPlan([two], both + extra);
    one.omit(0, 0, "read_failed");
    one.omit(0, 1, "read_failed");
    const built = one.build();
    expect(built.messages.flatMap((m) => m.parts)).toEqual([
      { type: "text", text: `[文件：a.txt]${notShownSuffix("read_failed")}` },
      { type: "text", text: "[文件：b.txt]（未展示）" },
    ]);
    expect(built.tokens).toBeLessThanOrEqual(both + extra);
  });

  it("an older call of the assignment that is an album and does not fit whole is left out item by item, the last file first (never a caption fragment); each file left out recorded as the budget's", () => {
    const pinned = album([doc("a"), doc("b"), doc("c")], "尾巴在这里", { lead: "〔k1 甲｜群成员｜叫你〕", pinned: true, source: { seq: 1, senderId: "u1" } });
    const newest: ContextEntry = { role: "user", text: "〔k1 乙｜群成员｜叫你〕再看看", pinned: true };
    const fixed = estimateTokens("〔k1 甲｜群成员｜叫你〕") + estimateTokens("尾巴在这里");
    const label = (id: string) => estimateTokens(`[文件：${id}.pdf]`);
    expect(minimalTokens(pinned)).toBe(fixed + label("a") + label("b") + label("c"));
    const textsOf = (plan: ContextPlan) =>
      plan
        .build()
        .messages.flatMap((m) => m.parts)
        .map((p) => (p.type === "text" ? p.text : p.type));
    // Room for its lead, caption and one label: the first file is kept, the other two are left out.
    const roomy = new ContextPlan([pinned, newest], minimalTokens(newest) + fixed + label("a"));
    roomy.keepOlder();
    expect(textsOf(roomy)).toEqual(["〔k1 甲｜群成员｜叫你〕", "[文件：a.pdf]", "尾巴在这里", "〔k1 乙｜群成员｜叫你〕再看看"]);
    // Only the file kept is offered (both messages are the current turn's).
    expect(roomy.attachments(false).map(([, a]) => a.id)).toEqual(["a"]);
    expect(roomy.coverage()).toEqual([
      {
        seq: 1,
        senderId: "u1",
        n: 3,
        items: [
          { i: 1, id: "a", state: "omitted", reason: "budget" },
          { i: 2, id: "b", state: "omitted", reason: "budget" },
          { i: 3, id: "c", state: "omitted", reason: "budget" },
        ],
      },
    ]);
    // Room for its lead and caption only: no file, the rest whole.
    const files = new ContextPlan([pinned, newest], minimalTokens(newest) + fixed);
    files.keepOlder();
    expect(textsOf(files)).toEqual(["〔k1 甲｜群成员｜叫你〕", "尾巴在这里", "〔k1 乙｜群成员｜叫你〕再看看"]);
    // Not even that: left out whole, never cut.
    const none = new ContextPlan([pinned, newest], minimalTokens(newest) + fixed - 1);
    none.keepOlder();
    expect(textsOf(none)).toEqual(["〔k1 乙｜群成员｜叫你〕再看看"]);
    expect(none.coverage()[0]!.items.map((it) => it.reason)).toEqual(["budget", "budget", "budget"]);
  });

  it("a current-turn message left out for the budget records every file as the budget's; only messages with files are recorded", () => {
    const old = album([doc("a"), doc("b")], "字".repeat(3000), { source: { seq: 1, senderId: "u1" } });
    const plan = new ContextPlan([old, { role: "user", text: "再看看" }], 200);
    expect(plan.coverage()).toEqual([
      { seq: 1, senderId: "u1", n: 2, items: [{ i: 1, id: "a", state: "omitted", reason: "budget" }, { i: 2, id: "b", state: "omitted", reason: "budget" }] },
    ]);
  });
});

// --- the summary's and the proactive judgement's lines -----------------------------------------------------------------

const ref = (id: string, name: string, inline = false): AttachmentRef => ({ id, name, size: 10, inline });
const placed = (over: Partial<PlacedMessage>): PlacedMessage => ({ at: 1, seq: 1, senderId: "u", name: "甲", handle: "jia", kind: "human", text: "", mentions: null, attachments: [], ...over });

describe("the rolling summary's line", () => {
  it("one file: its label then its text, as before albums", () => {
    expect(lineText(placed({ text: "看看", attachments: [ref("a", "a.pdf")] }), 500)).toBe("[文件：a.pdf] 看看");
    expect(lineText(placed({ text: "只有字" }), 500)).toBe("只有字");
  });

  it("an album: the caption first, then the labels in what weight is left, then 等 N 个附件", () => {
    const files = [ref("a", "a.pdf"), ref("b", "b.png", true), ref("c", "c.txt")];
    expect(lineText(placed({ text: "这些是什么", attachments: files }), 500)).toBe("这些是什么 [文件：a.pdf] [图片：b.png] [文件：c.txt] 等 3 个附件");
    expect(lineText(placed({ attachments: files }), 500)).toBe("[文件：a.pdf] [图片：b.png] [文件：c.txt] 等 3 个附件");
    // Little weight: the caption whole, a label, and the count.
    const tight = lineText(placed({ text: "这些是什么", attachments: files }), 25);
    expect(tight.startsWith("这些是什么 [文件：a.pdf]")).toBe(true);
    expect(tight.endsWith(" 等 3 个附件")).toBe(true);
    expect(tight).not.toContain("c.txt");
  });
});

// --- the real port ----------------------------------------------------------------------------------------------------

const model = (id: string, over: Record<string, unknown>) => ({
  id,
  label: id,
  tier: "free",
  protocol: "anthropic",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "ALBUM_TEST_KEY",
  model: `${id}-1`,
  inputMicroPerToken: 1,
  outputMicroPerToken: 0,
  maxOutputTokens: 4096,
  contextTokens: 1_000_000,
  vision: true,
  pdf: true,
  reasoning: [],
  ...over,
});
const ENV = {
  ALBUM_TEST_KEY: "not-a-real-key",
  SITE_MODELS: JSON.stringify([model("eyes", {}), model("blind", { vision: false, pdf: false }), model("tiny", { contextTokens: 3000, maxOutputTokens: 200 })]),
};
const gateway = scriptedGateway();
const store = useProbeBlobs("af-album-");
const { app, db } = useApp({ env: ENV, models: gateway, blobs: store.blobs, agentWorker: false });

let first = 0;
beforeEach(() => {
  first = gateway.calls.length;
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
});
const lastCall = (): ModelCall => {
  const calls = gateway.calls.slice(first);
  expect(calls.length).toBeGreaterThan(0);
  return calls.at(-1)!;
};
const textsOf = (call: ModelCall) => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
async function answer(reply: string) {
  gateway.reply(reply);
  expect(await app.agentWorker.runOnce()).toBe(true);
}
const PDF = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${"% filler\n".repeat(30)}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
/** Another file: one PDF sent twice is shown once (context.test.ts). */
const OTHER_PDF = Buffer.concat([PDF, Buffer.from("% another\n")]);
const BINARY = Buffer.from([0x50, 0x4b, 0x00, 0x01, 0xff, 0xfe, 0x00, 0x00, 0x13, 0x37]);

let txn = 0;
async function owned(name: string, modelId = "eyes") {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, model: { source: "site", id: modelId }, persona: "简短。", memory: false });
  return { owner, agent, conv: agent.conversationId as string };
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
/**
 * An album of `files` with `caption` from `who`: the first file sent through today's route (so the reply is queued as for any
 * message), then the message made an album as T0's shape stores one — `attachments` in this order, no `attachment` — and the
 * other files linked to it.
 */
async function sendAlbum(who: Actor, conv: string, files: Array<[string, Buffer | string]>, caption?: string, extra: Record<string, unknown> = {}) {
  const ids: string[] = [];
  for (const [name, data] of files) ids.push(await upload(who, conv, name, data));
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: ids[0], ...(caption === undefined ? {} : { text: caption }), clientTxn: `al${++txn}`, ...extra });
  expect(sent.status).toBe(201);
  const seq = sent.json.message.seq as number;
  const rows = await db.query<{ id: string; name: string; size: number; inline: boolean; mime: string }>(
    "select id::text as id, name, size::int as size, inline, mime from attachments where id = any($1::uuid[])",
    [ids],
  );
  const refs = ids.map((id) => rows.rows.find((r) => r.id === id)!);
  const body = { ...(caption === undefined ? {} : { text: caption }), ...(extra.replyToSeq === undefined ? {} : { replyToSeq: extra.replyToSeq }), attachments: refs };
  await storeBody(conv, seq, body);
  await db.query("update attachments set message_id = (select id from messages where conversation_id = $1 and seq = $2) where id = any($3::uuid[])", [conv, seq, ids]);
  return { ids, seq };
}
/** Stores `body` as message `seq`'s — only a body T0 may store (`storedFilesProblem`: an album of 2 to 10 well-formed files). */
async function storeBody(conv: string, seq: number, body: Record<string, unknown>) {
  expect(storedFilesProblem(body)).toBe(null);
  await db.query("update messages set body = $3::jsonb where conversation_id = $1 and seq = $2", [conv, seq, JSON.stringify(body)]);
}
const bodyOf = async (conv: string, seq: number) =>
  (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and seq = $2", [conv, seq])).rows[0]!.body;

describe("an album's files are read as its own message's, and nothing else", () => {
  it("a file reference that is not the album's own — another conversation's file the Agent may read — is never read into a group's call", async () => {
    const [v, m, n] = [await signUp(app, "albxv"), await signUp(app, "albxm"), await signUp(app, "albxn")];
    const agent = await mustCreateAgent(app, v, { handle: "albx_bot", model: { source: "site", id: "eyes" }, persona: "简短。", memory: false });
    // The owner's file in the Agent's own conversation: the Agent may read it there.
    const own = agent.conversationId as string;
    const secret = await upload(v, own, "secret.txt", "只给我的Agent看的秘密");
    expect((await api(app, v, "POST", `/api/conversations/${own}/messages`, { attachmentId: secret, clientTxn: `al${++txn}` })).status).toBe(201);
    await answer("收到。");
    const g = await group(app, v, "外泄群", [m, n]);
    expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const { seq } = await sendAlbum(m, g, [["a.txt", "甲"], ["b.txt", "乙"]], "@albx_bot 看看");
    // A stale reference in the album: the second file names the owner's private file.
    const body = await bodyOf(g, seq);
    const files = body.attachments as Array<Record<string, unknown>>;
    const row = (await db.query<{ size: number }>("select size::int as size from attachments where id = $1", [secret])).rows[0]!;
    await storeBody(g, seq, { ...body, attachments: [files[0], { id: secret, name: "b.txt", size: row.size, inline: false }] });
    await answer("看了。");
    const texts = textsOf(lastCall()).join("\n");
    expect(texts).not.toContain("秘密");
    expect(texts).toContain(`[文件：b.txt]${notShownSuffix("read_failed")}`);
  });

  it("a file whose id is not a uuid is shown by name as not read, and the run still answers", async () => {
    const { owner, conv } = await owned("albbadid");
    const { seq } = await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], "看看");
    const body = await bodyOf(conv, seq);
    const files = body.attachments as Array<Record<string, unknown>>;
    await storeBody(conv, seq, { ...body, attachments: [files[0], { id: "not-a-uuid", name: "x.txt", size: 1, inline: false }] });
    await answer("看了。");
    expect(textsOf(lastCall())).toContain(`[文件：x.txt]${notShownSuffix("read_failed")}`);
    const run = (await api(app, owner, "GET", `/api/conversations/${conv}/run`)).json.run;
    expect(run.status).toBe("done");
  });
});

describe("an album, on the real port", () => {
  it("shows each file's label followed by its content in the sender's order, then the caption; a file it cannot show says why; the system text says what that means", async () => {
    const { owner, conv } = await owned("alb");
    await sendAlbum(
      owner,
      conv,
      [
        ["a.png", PNG],
        ["b.pdf", PDF],
        ["c.txt", "第一行\n第二行"],
        ["d.bin", BINARY],
      ],
      "这些都是什么文件？",
    );
    await answer("一张图、一个 PDF、一个文本和一个二进制文件。");
    const call = lastCall();
    expect(call.messages).toEqual([
      {
        role: "user",
        parts: [
          { type: "text", text: "[图片：a.png]" },
          { type: "image", mime: "image/png", data: PNG },
          { type: "text", text: "[文件：b.pdf]" },
          { type: "file", mime: "application/pdf", name: "b.pdf", instead: PDF_NOT_OPENED, data: PDF },
          { type: "text", text: "[文件：c.txt]" },
          { type: "text", text: "第一行\n第二行" },
          { type: "text", text: `[文件：d.bin]${notShownSuffix("not_text")}` },
          { type: "text", text: "这些都是什么文件？" },
        ],
      },
    ]);
    expect(call.system).toContain(ALBUM_NOTE);
  });

  it("a model that cannot see images or read PDFs is told so file by file, and those blobs are not read", async () => {
    const { owner, conv } = await owned("albblind", "blind");
    const { ids } = await sendAlbum(owner, conv, [["a.png", PNG], ["b.pdf", PDF]]);
    // (Only the reply's reads are measured: the upload itself reads a picture once, for its metadata — attachments/strip.ts.)
    store.probe.gets = [];
    await answer("看不了。");
    expect(textsOf(lastCall())).toEqual([`[图片：a.png]${notShownSuffix("no_vision")}`, `[文件：b.pdf]${notShownSuffix("no_pdf")}`]);
    const keys = (await db.query<{ blob_key: string }>("select blob_key from attachments where id = any($1::uuid[])", [ids])).rows.map((r) => r.blob_key);
    for (const key of keys) expect(store.probe.gets).not.toContain(key);
  });

  it("a message without an album changes nothing: no note in the system text", async () => {
    const { owner, conv } = await owned("albnone");
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "你好", clientTxn: `al${++txn}` });
    expect(sent.status).toBe(201);
    await answer("你好。");
    expect(lastCall().system).not.toContain(ALBUM_NOTE);
  });

  it("a quote of a captionless album is shown as how many files and the first one's name", async () => {
    const { owner, conv } = await owned("albquote");
    const { seq } = await sendAlbum(owner, conv, [["a.png", PNG], ["b.txt", "乙"], ["c.txt", "丙"]]);
    await answer("收到。");
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "第一张是什么？", replyToSeq: seq, clientTxn: `al${++txn}` });
    expect(sent.status).toBe(201);
    await answer("一个像素。");
    expect(textsOf(lastCall()).at(-1)).toBe("> [3 个附件：a.png 等]\n第一张是什么？");
  });

  it("gives up activity before it cuts an album that fits without the extra text", async () => {
    // Measure the real allowance, including the album wording. Leave enough for both labels and their
    // contents but less than one activity line. The same caption must reach the model both times, even
    // when this model has no tool offer left to sacrifice to get the owner's message through.
    const { owner, agent, conv } = await owned("albroom", "tiny");
    const send = async (caption: string) => {
      await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], caption);
      const n = gateway.calls.length;
      await answer("好。");
      expect(gateway.calls.length - n).toBe(1);
      expect(textsOf(lastCall()).at(-1) === caption).toBe(true);
    };
    await send("说");
    const room = contextBudget(3000, 200, { rest: lastCall().system, passage: "" });
    const caption = "说".repeat(room - 60);
    await send(caption);
    await db.query(
      `insert into memory_changes (owner_id, agent_id, conversation_id, status, ops)
       values ($1, $2, $3, 'applied', '[{"op":"add","kind":"self"}]')`, [owner.id, agent.id, conv],
    );
    await send(caption);
    const result = await db.query(
      "select 1 from messages where conversation_id = $1 and sender_id = $2 and body ? 'material'", [conv, agent.id],
    );
    expect(result.rowCount).toBe(0);
  });

  it("the newest album whose mandatory part does not fit ends the run context_too_small with no call; one file with the same caption is answered, cut", async () => {
    const caption = "说".repeat(2_600);
    const { owner, conv } = await owned("albtiny", "tiny");
    const calls = gateway.calls.length;
    await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], caption);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    const run = (await api(app, owner, "GET", `/api/conversations/${conv}/run`)).json.run;
    expect(run).toMatchObject({ status: "failed", error: "context_too_small", retryable: true });

    const single = await owned("onetiny", "tiny");
    const id = await upload(single.owner, single.conv, "a.txt", "甲");
    expect((await api(app, single.owner, "POST", `/api/conversations/${single.conv}/messages`, { attachmentId: id, text: caption, clientTxn: `al${++txn}` })).status).toBe(201);
    await answer("收到。");
    expect(textsOf(lastCall()).at(-1)!.startsWith("…")).toBe(true);
  });

  it("in a group, each speaker's label comes first, then that speaker's files, then the caption: two speakers in one turn", async () => {
    const [v, m, n] = [await signUp(app, "albgv"), await signUp(app, "albgm"), await signUp(app, "albgn")];
    const g = await group(app, v, "看图群", [m, n]);
    const agent = await mustCreateAgent(app, v, { handle: "albg_bot", model: { source: "site", id: "eyes" }, persona: "简短。", memory: false });
    expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await sendAlbum(m, g, [["m1.png", PNG], ["m2.txt", "米"]], "我的两个");
    const sent = await api(app, n, "POST", `/api/conversations/${g}/messages`, { text: "@albg_bot 看看上面的", clientTxn: `al${++txn}` });
    expect(sent.status).toBe(201);
    await answer("看了。");
    const call = lastCall();
    const mark = markOf(call);
    const parts = call.messages.flatMap((p) => p.parts).map((p) => (p.type === "text" ? p.text : p.type));
    expect(parts).toEqual([
      expect.stringMatching(new RegExp(`^〔${mark} [^〕]*albgm[^〕]*〕$`)),
      "[图片：m1.png]",
      "image",
      "[文件：m2.txt]",
      "米",
      "我的两个",
      expect.stringMatching(new RegExp(`^${behind(mark)}〔${mark} [^〕]*albgn[^〕]*〕@albg_bot 看看上面的$`)),
    ]);
  });
});

describe("albums as stored, through the readers", () => {
  it("the rolling summary reads a stored album of two and of ten files whole, in the sender's order, and lines them caption first", async () => {
    const { owner, agent, conv } = await owned("albplaced");
    const two = await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.png", PNG]], "两个");
    await answer("收到。");
    const tenFiles = Array.from({ length: 10 }, (_, i): [string, string] => [`t${i + 1}.txt`, `第${i + 1}个`]);
    const ten = await sendAlbum(owner, conv, tenFiles);
    await answer("收到。");
    const reader = { agentId: agent.id as string, ownerId: owner.id, conversationId: conv, group: false };
    const read = await readPlaced(db, reader, 0, ten.seq, 50);
    const stored = async (ids: string[]) =>
      (await db.query<AttachmentRef & { id: string }>("select id::text as id, name, size::int as size, inline, mime from attachments where id = any($1::uuid[])", [ids])).rows;
    const ordered = (rows: AttachmentRef[], ids: string[]) => ids.map((id) => rows.find((r) => r.id === id)!);
    const byseq = (seq: number) => read.find((m) => m.seq === seq)!;
    expect(byseq(two.seq).attachments).toEqual(ordered(await stored(two.ids), two.ids));
    expect(byseq(ten.seq).attachments).toEqual(ordered(await stored(ten.ids), ten.ids));
    expect(lineText(byseq(two.seq), 500)).toBe("两个 [文件：a.txt] [图片：b.png] 等 2 个附件");
    expect(lineText(byseq(ten.seq), 500)).toBe(`${tenFiles.map(([n]) => `[文件：${n}]`).join(" ")} 等 10 个附件`);
  });

  it("a ten-file album of every kind on the real port: each label then its content, in the sender's order; the one that is not text says so", async () => {
    const { owner, conv } = await owned("albten");
    const files: Array<[string, Buffer | string]> = [
      ["p1.png", PNG],
      ["d1.pdf", PDF],
      ["t1.txt", "一"],
      ["p2.png", PNG],
      ["x.bin", BINARY],
      ["t2.txt", "二"],
      ["p3.png", PNG],
      ["d2.pdf", OTHER_PDF],
      ["p4.png", PNG],
      ["t3.txt", "三"],
    ];
    await sendAlbum(owner, conv, files, "十个");
    await answer("看完了。");
    const parts = lastCall().messages.flatMap((m) => m.parts);
    const expected = files.flatMap(([name, data]) => {
      if (name.endsWith(".png")) return [{ type: "text", text: `[图片：${name}]` }, { type: "image", mime: "image/png", data: PNG }];
      if (name.endsWith(".pdf")) return [{ type: "text", text: `[文件：${name}]` }, { type: "file", mime: "application/pdf", name, instead: PDF_NOT_OPENED, data: data as typeof PDF }];
      if (name.endsWith(".txt")) return [{ type: "text", text: `[文件：${name}]` }, { type: "text", text: data as string }];
      return [{ type: "text", text: `[文件：${name}]${notShownSuffix("not_text")}` }];
    });
    expect(parts).toEqual([...expected, { type: "text", text: "十个" }]);
  });

  it("a quote of an album the Agent cannot see (sent before it joined the group) is not shown: the quoting message's own text only", async () => {
    const [v, m, n] = [await signUp(app, "albhv"), await signUp(app, "albhm"), await signUp(app, "albhn")];
    const g = await group(app, v, "隐藏群", [m, n]);
    const { seq } = await sendAlbum(m, g, [["h1.txt", "藏一"], ["h2.txt", "藏二"]], "加入前的相册");
    const agent = await mustCreateAgent(app, v, { handle: "albh_bot", model: { source: "site", id: "eyes" }, persona: "简短。", memory: false });
    expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    expect((await api(app, n, "POST", `/api/conversations/${g}/messages`, { text: "@albh_bot 这是什么", replyToSeq: seq, clientTxn: `al${++txn}` })).status).toBe(201);
    await answer("看不到。");
    const texts = textsOf(lastCall());
    expect(texts.join("\n")).not.toMatch(/藏|h1\.txt|加入前|个附件/);
    expect(texts.at(-1)).toMatch(/〕@albh_bot 这是什么$/);
  });

  it("a malformed element of a stored album (one insertMessage refuses, left by no writer) is no file: the others are shown as the album", async () => {
    const { owner, conv } = await owned("albmal");
    const { seq } = await sendAlbum(owner, conv, [["a.txt", "甲"], ["c.txt", "丙"]], "三个？");
    const body = await bodyOf(conv, seq);
    const [a, c] = body.attachments as Array<Record<string, unknown>>;
    const malformed = { ...body, attachments: [a, { id: "00000000-0000-4000-8000-000000000000", name: "b.txt" }, c] };
    expect(storedFilesProblem(malformed)).not.toBe(null);
    await db.query("update messages set body = $3::jsonb where conversation_id = $1 and seq = $2", [conv, seq, JSON.stringify(malformed)]);
    await answer("两个。");
    expect(textsOf(lastCall())).toEqual(["[文件：a.txt]", "甲", "[文件：c.txt]", "丙", "三个？"]);
  });
});

describe("the proactive judgement's transcript line", () => {
  it("an album: [文件×N] and the caption, or its names when it has none; one file as before", async () => {
    const [v, m, n] = [await signUp(app, "albpv"), await signUp(app, "albpm"), await signUp(app, "albpn")];
    const g = await group(app, v, "判断群", [m, n]);
    await sendAlbum(m, g, [["a.png", PNG], ["b.txt", "乙"], ["c.txt", "丙"]], "看看这些");
    await sendAlbum(m, g, [["d.txt", "丁"], ["e.txt", "戊"]]);
    const one = await upload(m, g, "f.txt", "己");
    const last = await api(app, m, "POST", `/api/conversations/${g}/messages`, { attachmentId: one, text: "单个", clientTxn: `al${++txn}` });
    const option = { key: "a1", agentId: v.id, joinedSeq: 0, name: "x", description: "x" };
    const req = await requestFor(db, g, last.json.message.seq, [option], { transcriptMessages: 10, transcriptChars: 200 });
    const lines = req!.state.split("\n").slice(1);
    expect(lines.map((l) => l.replace(/^.*?：/, ""))).toEqual(["[文件×3] 看看这些", "[文件×2] d.txt、e.txt", "[文件] 单个"]);
  });
});
