import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startReading } from "../src/attachments/reading/gate.ts";
import { childrenStarted } from "../src/attachments/reading/launch.ts";
import { ALBUM_NOTE, ContextPlan, minimalTokens, OPEN_FIRST, OPEN_WANTED, type ContextAttachment, type ContextEntry } from "../src/agents/runtime/context.ts";
import { ENCRYPTED_OFFICE, OLD_OFFICE } from "../src/agents/tools/file.ts";
import { READ_FILE } from "../src/agents/tools/index.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { docx, encode, esc, oleFile, xlsx, zip } from "./fixtures/reading/make.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Files `read_file` can open, in what the model is shown and in the run's record (2026-12-22, seen on the acceptance site): a person sent
 * a workbook, a Word file and a text file in one message, without a word. The workbook and the Word file were labelled 「未展示：内容不是
 * 文字」, which the system text explains as "you have not seen it", so the Agent answered from the text file alone and the page told the
 * person that the two could not be read. Through the real album route, port, worker and reader; the files are invented.
 */
const gateway = scriptedGateway();
/** With two more models: one whose context holds a turn's labels and little of its files, one that cannot use tools. */
const SITE = JSON.parse(SITE_ENV.SITE_MODELS) as Array<Record<string, unknown>>;
const ENV = {
  ...SITE_ENV,
  ATTACHMENTS_PER_MESSAGE: "10",
  SITE_MODELS: JSON.stringify([
    ...SITE,
    { ...SITE[0], id: "small", label: "Small", model: "small-1", contextTokens: 16_000, maxOutputTokens: 300 },
    { ...SITE[0], id: "plain", label: "Plain", model: "plain-1", tools: false },
  ]),
};
const { app, db } = useApp({ env: ENV, models: gateway, agentWorker: false, tools: true });
const log = { info: () => {}, warn: () => {} } as never;
const reading = (on: boolean) => startReading({ env: on ? { READING_UNBOUNDED: "1" } : {}, platform: "win32", log });
beforeAll(async () => expect(await reading(true)).toBe(true));
afterAll(() => reading(false));
afterEach(() => expect(gateway.pending()).toBe(0));

type Sent = [name: string, data: Buffer | string];
const para = (s: string) => `<w:p><w:r><w:t>${esc(s)}</w:t></w:r></w:p>`;
const PRICES: Sent = ["报价.xlsx", xlsx({ sheets: [{ name: "报价", xml: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>帐篷</t></is></c><c r="B1"><v>320</v></c></row></sheetData>' }] })];
const PLAN: Sent = ["活动方案.docx", docx(para("周六上午九点在南门集合"))];
const LIST: Sent = ["野餐清单.txt", "野餐垫\n水果"];
const ARCHIVE: Sent = ["照片.zip", zip([{ name: "a.txt", data: "a" }])];

let txn = 0;
async function owned(name: string, model = "fast") {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, name: "小助手", model: { source: "site", id: model }, persona: "简短。", memory: false });
  return { owner, agent, conv: agent.conversationId as string };
}
async function upload(who: Actor, conv: string, [filename, data]: Sent): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
/** `files` in one message: one by the message route, more as an album. */
async function send(who: Actor, conv: string, files: Sent[], text?: string): Promise<void> {
  const ids: string[] = [];
  for (const file of files) ids.push(await upload(who, conv, file));
  const said = { clientTxn: `caf${++txn}`, ...(text === undefined ? {} : { text }) };
  const sent = await (ids.length === 1
    ? api(app, who, "POST", `/api/conversations/${conv}/messages`, { ...said, attachmentId: ids[0] })
    : api(app, who, "POST", `/api/conversations/${conv}/albums`, { ...said, attachmentIds: ids }));
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
}
/** Every text the call shows the model, a group's mark written as K. */
const shownIn = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text.replace(/〔[^｜〕]* /, "〔K ")] : [])));
/** The calls of the one reply made now, scripted by `reply`. */
async function answered(reply: () => unknown = () => gateway.reply("好。")): Promise<ModelCall[]> {
  const first = gateway.calls.length;
  reply();
  expect(await app.agentWorker.runOnce()).toBe(true);
  return gateway.calls.slice(first);
}
/** Of the latest run's files, each one's reason, or its state when it has none. */
async function outcomes(conv: string) {
  const { rows } = await db.query<{ c: Array<{ items: Array<{ state: string; reason?: string }> }> | null }>("select attachment_coverage as c from agent_runs where id = $1", [await latestRunId(db, conv)]);
  return rows[0]!.c?.flatMap((e) => e.items.map((it) => it.reason ?? it.state));
}
/** What the line under the latest reply is written from, as `who` reads it; undefined: no line. */
async function lineFor(who: Actor, conv: string) {
  const { rows } = await db.query<{ seq: string }>("select seq::text as seq from messages where client_txn = $1", [await latestRunId(db, conv)]);
  return (await api(app, who, "GET", `/api/conversations/${conv}/messages/${rows[0]!.seq}`)).json.message.coverage;
}

describe("a file read_file can open is labelled with the way to it", { timeout: 60_000 }, () => {
  it("alone, in an album without a word, in one with a caption, and in a group: the same words after every such file, and no child is started to say them", async () => {
    const one = await owned("cafone");
    await send(one.owner, one.conv, [PRICES]);
    expect(shownIn((await answered())[0]!)).toEqual([`[文件 〔f1〕：报价.xlsx]${OPEN_FIRST}`]);

    const labels = [`[文件 〔f1〕：报价.xlsx]${OPEN_FIRST}`, `[文件 〔f2〕：活动方案.docx]${OPEN_FIRST}`, "[文件 〔f3〕：野餐清单.txt]", "野餐垫\n水果"];
    const album = await owned("cafalbum");
    await send(album.owner, album.conv, [PRICES, PLAN, LIST]);
    // (An upload starts one, for its preview; the reply none.)
    const before = childrenStarted();
    const [call] = await answered();
    expect(childrenStarted()).toBe(before);
    expect(shownIn(call!)).toEqual(labels);
    expect(OPEN_FIRST).toBe("（这里只有文件名，先用 read_file 读内容）");
    // Nothing else the model is told says otherwise: the tool is no longer said to read "text files" alone.
    expect(call!.system).toContain("read_file 读对话里的文件（用文件名前面的编号，原样照抄；图片和 PDF 不用它，能给你看的已经附在消息里）");
    expect(call!.tools!.find((t) => t.name === READ_FILE)!.description).toContain("Word、Excel、CSV 和 PPT 能读");

    const captioned = await owned("cafcaption");
    await send(captioned.owner, captioned.conv, [PRICES, PLAN, LIST], "帮我看看");
    expect(shownIn((await answered())[0]!)).toEqual([...labels, "帮我看看"]);

    const { owner, agent } = await owned("cafgroup");
    const [m, n] = [await signUp(app, "cafm"), await signUp(app, "cafn")];
    const g = await group(app, owner, "春游", [m, n]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await send(m, g, [PRICES, PLAN, LIST], "@cafgroup_bot");
    expect(shownIn((await answered())[0]!)).toEqual(["〔K cafm｜群成员〕", ...labels, "@cafgroup_bot"]);
  });

  it("once answered, or posted beside the call, a file is there when it is wanted: no order to read it again for every answer after it", async () => {
    const { owner, conv } = await owned("cafold");
    await send(owner, conv, [PRICES, LIST]);
    await answered();
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "谢谢", clientTxn: `caf${++txn}` })).status).toBe(201);
    expect(shownIn((await answered())[0]!)).toEqual([`[文件 〔f1〕：报价.xlsx]${OPEN_WANTED}`, "[文件 〔f2〕：野餐清单.txt]", "野餐垫\n水果", "好。", "谢谢"]);

    const { owner: v, agent } = await owned("cafbeside");
    const [m, n] = [await signUp(app, "cafbm"), await signUp(app, "cafbn")];
    const g = await group(app, v, "春游", [m, n]);
    expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await send(m, g, [PRICES]);
    expect((await api(app, n, "POST", `/api/conversations/${g}/messages`, { text: "@cafbeside_bot 你好", clientTxn: `caf${++txn}` })).status).toBe(201);
    expect(shownIn((await answered())[0]!)).toContain(`[文件 〔f1〕：报价.xlsx]${OPEN_WANTED}`);
    // Nobody addressed it to the Agent: no line is owed for it.
    expect(await outcomes(g)).toBe(undefined);
  });

  it("text in an old encoding, an old Office file and an encrypted one go to the tool too, whose answer says what can be done; so does a text the budget cannot hold", async () => {
    const { owner, conv } = await owned("cafother");
    await send(owner, conv, [
      ["旧清单.txt", encode("帐篷三顶，睡袋六个，周六上午九点在南门集合。".repeat(4), "gb18030")],
      ["旧.doc", oleFile(["WordDocument"])],
      ["合同.docx", oleFile(["EncryptedPackage"])],
      ["导出.txt", Buffer.from("\ufeff帐篷", "utf16le")],
    ]);
    const calls = await answered(() => gateway.callTools(["f1", "f2", "f3"].map((file) => ({ name: READ_FILE, input: { file } }))).reply("好。"));
    expect(shownIn(calls[0]!)).toEqual(["〔f1〕：旧清单.txt", "〔f2〕：旧.doc", "〔f3〕：合同.docx", "〔f4〕：导出.txt"].map((s) => `[文件 ${s}]${OPEN_FIRST}`));
    const results = calls[1]!.steps!.flatMap((s) => s.results.map((r) => r.output as { text?: string; error?: string }));
    expect(results[0]!.text).toContain("帐篷三顶");
    expect(results.slice(1)).toEqual([{ error: OLD_OFFICE }, { error: ENCRYPTED_OFFICE }]);
    // Read, or not opened: no reason is named that is not true of the file.
    expect(await outcomes(conv)).toEqual(["shown", "not_opened", "not_opened", "not_opened"]);

    // The line keeps the budget's reason, which is true.
    const tight = await owned("caftight", "small");
    await send(tight.owner, tight.conv, [["长.txt", "长".repeat(60_000)], LIST]);
    expect(shownIn((await answered())[0]!)).toEqual([`[文件 〔f1〕：长.txt]${OPEN_FIRST}`, "[文件 〔f2〕：野餐清单.txt]", "野餐垫\n水果"]);
    expect(await outcomes(tight.conv)).toEqual(["budget", "shown"]);
  });

  it("an old encoding's own characters are kept: in the file's preview, in what the tool gives, in a reply that quotes them and in a line somebody pastes", async () => {
    // Shift_JIS F040–F042, Big5 FA40–FA42 and GBK AAA1–AAA3 are the first three characters a user may define: U+E000–U+E002 once read.
    const signs = "\uE000、\uE001\uE002";
    const { owner, conv } = await owned("cafsigns");
    await send(owner, conv, [
      ["日本.txt", encode(`週末は家族と一緒に公園へ出かけました。${signs}図書館の開館時間が夜九時まで延長されます。`.repeat(4), "shift_jis")],
      ["臺灣.txt", encode(`春節期間，很多人會回家和家人團聚。${signs}圖書館週末開放時間延長到晚上九點。`.repeat(4), "big5")],
      ["大陆.txt", encode(`春节期间，很多人会回家和家人团聚。${signs}图书馆周末开放时间延长到晚上九点。`.repeat(4), "gb18030")],
    ]);
    const { rows } = await db.query<{ preview: unknown }>("select preview from attachments where conversation_id = $1", [conv]);
    expect(rows.map((r) => JSON.stringify(r.preview).includes(signs))).toEqual([true, true, true]);

    const calls = await answered(() => gateway.callTools(["f1", "f2", "f3"].map((file) => ({ name: READ_FILE, input: { file } }))).reply(`三份里都有${signs}这几个字。`));
    const results = calls[1]!.steps!.flatMap((s) => s.results.map((r) => r.output as { text?: string }));
    expect(results.map((r) => r.text?.includes(signs))).toEqual([true, true, true]);
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: `我也抄一遍${signs}`, clientTxn: `caf${++txn}` })).status).toBe(201);
    const texts = (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.map((m: { text?: string }) => m.text);
    expect(texts.slice(-2)).toEqual([`三份里都有${signs}这几个字。`, `我也抄一遍${signs}`]);
  });

  it("what the tool cannot read keeps its own words: an archive; and every such file where the reader is off, or the reply is offered no tools", async () => {
    const { owner, conv } = await owned("cafarchive");
    await send(owner, conv, [ARCHIVE, PLAN, LIST]);
    expect(shownIn((await answered())[0]!).slice(0, 2)).toEqual(["[文件 〔f1〕：照片.zip]（未展示：内容不是文字）", `[文件 〔f2〕：活动方案.docx]${OPEN_FIRST}`]);
    expect(await outcomes(conv)).toEqual(["not_text", "not_opened", "shown"]);
    expect(await lineFor(owner, conv)).toEqual({ n: 3, shown: 1, truncated: 0, reasons: { not_text: 1, not_opened: 1 } });

    const toolless = await owned("cafplain", "plain");
    await send(toolless.owner, toolless.conv, [PLAN, LIST]);
    const [plain] = await answered();
    expect(plain!.tools ?? []).toEqual([]);
    expect(shownIn(plain!)[0]).toBe("[文件：活动方案.docx]（未展示：内容不是文字）");
    expect(await outcomes(toolless.conv)).toEqual(["not_text", "shown"]);

    await reading(false);
    try {
      const off = await owned("cafoff");
      await send(off.owner, off.conv, [PLAN, LIST]);
      expect(shownIn((await answered())[0]!)[0]).toBe("[文件 〔f1〕：活动方案.docx]（未展示：内容不是文字）");
      expect(await outcomes(off.conv)).toEqual(["not_text", "shown"]);
    } finally {
      expect(await reading(true)).toBe(true);
    }
  });
});

describe("the line under the reply says what became of them", { timeout: 60_000 }, () => {
  it("not opened: counted, with no reason of the file's own; opened with the tool: looked at, and no line", async () => {
    const { owner, conv } = await owned("caflazy");
    await send(owner, conv, [PRICES, PLAN, LIST]);
    await answered();
    expect(await outcomes(conv)).toEqual(["not_opened", "not_opened", "shown"]);
    expect(await lineFor(owner, conv)).toEqual({ n: 3, shown: 1, truncated: 0, reasons: { not_opened: 2 } });

    const { owner: o2, conv: c2 } = await owned("cafreads");
    await send(o2, c2, [PRICES, PLAN, LIST]);
    const calls = await answered(() => gateway.callTools(["f1", "f2"].map((file) => ({ name: READ_FILE, input: { file } }))).reply("三份都看了。"));
    const read = JSON.stringify(calls[1]!.steps);
    expect([read.includes("帐篷"), read.includes("周六上午九点在南门集合")]).toEqual([true, true]);
    expect(await outcomes(c2)).toEqual(["shown", "shown", "shown"]);
    expect(await lineFor(o2, c2)).toBe(undefined);
  });
});

describe("the label's words in the plan", () => {
  const doc = (n: number): ContextAttachment => ({ id: `d${n}`, name: `d${n}.docx`, image: false, ref: `〔f${n}〕` });
  const entry = (files: ContextAttachment[]): ContextEntry => ({ role: "user", text: "", attachments: files, source: { seq: 1, senderId: "u" } });
  const partsOf = (plan: ContextPlan) => plan.build().messages.flatMap((m) => m.parts);
  const textsOf = (plan: ContextPlan) => partsOf(plan).map((p) => (p.type === "text" ? p.text : p.type));

  it("a request that sends no tools has other words beside them: one file its name, an album's the mark its system text explains", () => {
    const one = new ContextPlan([entry([doc(1)])], 1000);
    one.toOpen(0, 0, OPEN_FIRST);
    expect(partsOf(one)).toEqual([{ type: "text", text: `[文件 〔f1〕：d1.docx]${OPEN_FIRST}`, whenNoTools: "[文件 〔f1〕：d1.docx]" }]);
    const two = new ContextPlan([entry([doc(1), doc(2)])], 1000);
    two.toOpen(0, 0, OPEN_WANTED);
    two.omit(0, 1, "read_failed");
    expect(partsOf(two)).toEqual([
      { type: "text", text: `[文件 〔f1〕：d1.docx]${OPEN_WANTED}`, whenNoTools: "[文件 〔f1〕：d1.docx]（未展示）" },
      { type: "text", text: "[文件 〔f2〕：d2.docx]（未展示：暂时读不出来）" },
    ]);
    expect(ALBUM_NOTE).toContain("未展示");
  });

  it("they are said from what the budget has left, never past it: the name alone, an album's marked, when it holds no more", () => {
    const one = entry([doc(1)]);
    const least = minimalTokens(one);
    const words = estimateTokens(`[文件 〔f1〕：d1.docx]${OPEN_FIRST}`) - least;
    for (const [budget, note] of [
      [least, ""],
      [least + words - 1, ""],
      [least + words, OPEN_FIRST],
    ] as const) {
      const plan = new ContextPlan([one], budget);
      plan.toOpen(0, 0, OPEN_FIRST);
      expect([budget, textsOf(plan)]).toEqual([budget, [`[文件 〔f1〕：d1.docx]${note}`]]);
      expect(plan.build().tokens).toBeLessThanOrEqual(budget);
    }
    const two = entry([doc(1), doc(2)]);
    const marked = new ContextPlan([two], minimalTokens(two) + 12);
    for (const at of [0, 1]) marked.toOpen(0, at, OPEN_FIRST);
    expect(textsOf(marked)).toEqual(["[文件 〔f1〕：d1.docx]（未展示）", "[文件 〔f2〕：d2.docx]（未展示）"]);
  });

  it("a file whose content is shown carries none of them; the plan made again with less room still has them", () => {
    const plan = new ContextPlan([entry([doc(1), doc(2)])], 1000);
    for (const at of [0, 1]) plan.toOpen(0, at, OPEN_FIRST);
    expect(plan.offer(0, { type: "text", text: "长".repeat(300), chars: 300 }, 0)).toBe(true);
    plan.omit(0, 1, "not_opened");
    const less = plan.withLessRoom([entry([doc(1), doc(2)])], 200);
    expect(textsOf(plan)).toEqual(["[文件 〔f1〕：d1.docx]", "长".repeat(300), `[文件 〔f2〕：d2.docx]${OPEN_FIRST}`]);
    expect(textsOf(less)).toEqual([`[文件 〔f1〕：d1.docx]${OPEN_FIRST}`, `[文件 〔f2〕：d2.docx]${OPEN_FIRST}`]);
    expect(less.coverage()[0]!.items.map((it) => it.reason)).toEqual(["budget", "not_opened"]);
  });
});
