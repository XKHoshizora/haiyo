import { afterEach, describe, expect, it } from "vitest";
import { UNUSABLE } from "../src/agents/runtime/loop.ts";
import { READ_FILE, MADE_NOTE } from "../src/agents/tools/file.ts";
import { fileNotHere } from "../src/agents/tools/send-file.ts";
import {
  delimitedProtected,
  FILE_ATTACHED,
  fileBadKind,
  SEND_FILE,
  sendFileSpec,
  sendFileOfficeSpec,
  TABLE_ATTACHED,
  TABLE_NOT_MADE,
} from "../src/agents/tools/send-file.ts";
import { previewsOf } from "../src/attachments/making/store.ts";
import { XLSX_MIME } from "../src/attachments/making/table.ts";
import { weight } from "../src/metering/tokens.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { checkWorkbook } from "./helpers/ooxml.ts";
import { providerBody } from "./helpers/providers.ts";
import { connect } from "./helpers/ws.ts";

/**
 * An Agent makes a real Excel file and changes it when asked (design 2026-12-16, docs/design/2026-12-16-office-files.md §1, §3, §5):
 * `send_file` with `sheets`, on the real port, toolbox, worker and database, with the scripted chat model. The site's models may make
 * tables here (`SITE_MODEL_OFFICE` on); one test turns it off.
 */
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "40", SITE_TIMEZONE: "Asia/Shanghai", SITE_MODEL_OFFICE: "on" };

const gateway = scriptedGateway();
const lines: string[] = [];
const judge = scriptedJudge();
const { app, db } = useApp({ judge, env: { ...ENV, ATTACHMENTS_PER_MESSAGE: "10" }, models: gateway, agentWorker: false, tools: true, logStream: { write: (line) => void lines.push(line) } });

afterEach(() => {
  expect(gateway.pending()).toBe(0);
  lines.length = 0;
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `st${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
async function upload(who: Actor, conv: string, filename: string, data: string): Promise<void> {
  const uploaded = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(uploaded.statusCode).toBe(201);
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: uploaded.json().id, clientTxn: `st${++txn}` })).status).toBe(201);
}
/** What the tool answered each call of the round before `call`, in the calls' order. */
const resultsOf = (call: ModelCall) => (call.steps ?? []).at(-1)!.results.map((r) => r.output as Record<string, any>);
const textsOf = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
const filesOf = async (agentId: string, conv: string) =>
  (
    await db.query<{ id: string; name: string; mime: string; linked: boolean; blob_key: string; made: any; preview: any }>(
      "select id, name, mime, message_id is not null as linked, blob_key, made, preview from attachments where uploader_id = $1 and conversation_id = $2 order by created_at, id",
      [agentId, conv],
    )
  ).rows;
const bytesOf = async (key: string): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const c of await app.deps.blobs.get(key)) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
};
const lastWire = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.at(-1);

const QUOTES = {
  name: "三家报价对比.xlsx",
  sheets: [
    {
      name: "报价",
      columns: [
        { title: "供应商", type: "text" },
        { title: "单价（元）", type: "money" },
        { title: "运费（元）", type: "money" },
        { title: "含运费（元）", type: "money", calc: "[单价（元）]+[运费（元）]", total: "sum" },
      ],
      rows: [
        ["A公司", 12000, 1500, null],
        ["B公司", "12300", 0, null],
        ["C公司", 12500, 800, null],
      ],
    },
  ],
};
const make = (input: Record<string, unknown>) => ({ name: SEND_FILE, input, text: JSON.stringify(input) });

describe("the tool as a reply that may make tables is offered it", () => {
  it("with sheets and from where the site lets its models make tables; exactly as before where it does not, and .xlsx then refused as any other kind", async () => {
    const w = await owned("st_spec");
    await say(w.owner, w.conv, "你好");
    gateway.reply("你好。");
    await app.agentWorker.runOnce();
    expect(gateway.calls[0]!.tools!.find((t) => t.name === SEND_FILE)).toEqual(sendFileOfficeSpec);

    const config = app.deps.config as { siteModelOffice: "off" | "on" };
    config.siteModelOffice = "off";
    try {
      await say(w.owner, w.conv, "做个表");
      gateway.callTools([make({ name: "表.xlsx", content: "a,b\n1,2\n" })]).reply("做不了。");
      await app.agentWorker.runOnce();
      expect(gateway.calls[1]!.tools!.find((t) => t.name === SEND_FILE)).toEqual(sendFileSpec);
      expect(resultsOf(gateway.calls[2]!)).toEqual([{ error: fileBadKind() }]);
      expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
    } finally {
      config.siteModelOffice = "on";
    }
  });

  it("the same deployment switch controls both the offer and execution on an owner's model", async () => {
    const owner = await signUp(app, "st_provider");
    const provider = await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "mine" }] }));
    expect(provider.status).toBe(201);
    const agent = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: provider.json.id, model: "mine" } });
    const conv = agent.conversationId as string;
    const config = app.deps.config as { siteModelOffice: "off" | "on" };
    config.siteModelOffice = "off";
    try {
      await say(owner, conv, "做个表");
      gateway.callTools([make(QUOTES), make({ name: "a.pdf", content: "a" }), make({ name: "b.docx", content: "b" })]).reply("做不了。");
      await app.agentWorker.runOnce();
      expect(gateway.calls[0]!.tools!.find((t) => t.name === SEND_FILE)).toEqual(sendFileSpec);
      // The old schema rejects sheets, without content, before dispatch. The two content calls reach the old extension check.
      expect(resultsOf(gateway.calls[1]!)).toEqual([{ error: "这个请求无法执行：缺少 content。" }, { error: fileBadKind() }, { error: fileBadKind() }]);
      expect(await filesOf(agent.id, conv)).toEqual([]);
    } finally {
      config.siteModelOffice = "on";
    }
    await say(owner, conv, "再试一次");
    gateway.callTools([make(QUOTES)]).reply("好了。");
    await app.agentWorker.runOnce();
    expect(gateway.calls[2]!.tools).toEqual(gateway.calls[0]!.tools!.map((tool) => tool.name === SEND_FILE ? sendFileOfficeSpec : tool));
    expect((await filesOf(agent.id, conv))[0]?.linked).toBe(true);
  });

  it("an already parsed amount and ID need their original digits again as text", async () => {
    const w = await owned("st_parsed");
    await say(w.owner, w.conv, "做个表");
    const table = (cells: unknown[]) => ({ name: "t.xlsx", sheets: [{ columns: [{ title: "编号", type: "text" }, { title: "金额", type: "money" }], rows: [cells] }] });
    gateway.callTools([{ name: SEND_FILE, input: table(JSON.parse("[1234567890123456789,999999999.00000001]")) }])
      .callTools([{ name: SEND_FILE, input: table(["1234567890123456789", "12.34"]) }]).reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [refused] = resultsOf(gateway.calls[1]!);
    expect(refused!.error).toBe(TABLE_NOT_MADE);
    expect(refused!.problems).toEqual([expect.stringMatching(/重新.*文字/), expect.stringMatching(/重新.*文字/)]);
    expect(JSON.stringify(refused)).not.toMatch(/123456789|999999999/);
    const files = await filesOf(w.agent.id, w.conv);
    expect(files).toHaveLength(1);
    expect(files[0]!.made.sheets[0].rows).toEqual([["1234567890123456789", 12.34]]);
  });

  it("what its description and schema cost in every reply that is offered it", () => {
    const cost = (spec: typeof sendFileSpec) => weight(JSON.stringify({ name: spec.name, description: spec.description, parameters: spec.parameters }));
    // Measured by the service's own estimate (metering/tokens.ts `weight`: a token per three UTF-8 bytes).
    // (581 of it since tables; `chart` is the other 215: design 2026-12-23.)
    expect(cost(sendFileOfficeSpec) - cost(sendFileSpec)).toBeLessThan(800);
  });
});

describe("a reply that makes a table", () => {
  it("carries a real workbook: the file, its structure and preview beside it, our numbers told to the model, 正在做表格… from the start of the call", async () => {
    const w = await owned("st_make");
    const socket = await connect(app, w.owner);
    await say(w.owner, w.conv, "把三家报价做成表");
    gateway.callTools([make(QUOTES)]).reply("做好了，含运费最低的是 B公司。");
    expect(await app.agentWorker.runOnce()).toBe(true);

    const [told] = resultsOf(gateway.calls.at(-1)!);
    expect(told).toEqual({
      file: expect.stringMatching(/f\d+/),
      name: "三家报价对比.xlsx",
      table: "「报价」3 行 · 4 列",
      totals: [{ column: "含运费（元）", total: "sum", value: 39100 }],
      calculated: [{ column: "含运费（元）", rows: [13500, 12300, 13300].map((value) => ({ row: expect.any(String), value })) }],
      note: TABLE_ATTACHED,
    });

    const [file, ...more] = await filesOf(w.agent.id, w.conv);
    expect(more).toEqual([]);
    expect(file).toMatchObject({ name: "三家报价对比.xlsx", mime: XLSX_MIME, linked: true });
    const { strings } = checkWorkbook(await bytesOf(file!.blob_key));
    expect(strings).toContain("B公司");
    // Stored as the file shows it: the calc cells and the totals we calculated in it.
    expect(file!.made.sheets[0].rows).toEqual([["A公司", 12000, 1500, 13500], ["B公司", 12300, 0, 12300], ["C公司", 12500, 800, 13300]]);
    expect(file!.made.sheets[0].totals).toEqual({ "含运费（元）": 39100 });
    expect(file!.preview).toEqual({
      columns: ["供应商", "单价（元）", "运费（元）", "含运费（元）"],
      rows: [["A公司", "12,000", "1,500", "13,500"], ["B公司", "12,300", "0", "12,300"], ["C公司", "12,500", "800", "13,300"]],
      rowCount: 3,
      columnCount: 4,
    });

    // The wire: the file under the reply's words, its preview with it.
    const wire = await lastWire(w.owner, w.conv);
    expect(wire.files).toEqual([{ id: file!.id, name: "三家报价对比.xlsx", size: expect.any(Number), inline: false, mime: XLSX_MIME, preview: file!.preview }]);
    // A preview is read only as the file of the message that carries it: never through another message's body.
    const ids = (await db.query<{ id: string }>("select id::text as id from messages where conversation_id = $1 order by seq", [w.conv])).rows.map((r) => r.id);
    expect((await previewsOf(db, [{ id: file!.id, messageId: ids.at(-1)! }])).size).toBe(1);
    expect((await previewsOf(db, [{ id: file!.id, messageId: ids.at(-2)! }])).size).toBe(0);

    // The status said 正在做表格… once, from when the model began writing the call, until the model was asked for its words.
    await socket.waitFor((e) => e.type === "run" && e.conversationId === w.conv && e.run?.status === "done");
    expect(socket.events.filter((e) => e.type === "run" && e.conversationId === w.conv && "activity" in e).map((e) => e.activity)).toEqual(["table", null]);

    // Counted, never a word of it in a log line.
    const logged = lines.join("\n");
    expect(logged).toMatch(/"metric":"office_checked","kind":"xlsx".*"outcome":"made"/);
    expect(logged).not.toMatch(/报价|供应商|公司/);
  });

  it("a table that does not pass its checks is not stored: the model is told each problem and fixes it in the same reply", async () => {
    const w = await owned("st_fix");
    await say(w.owner, w.conv, "做个表");
    const wrong = { ...QUOTES, sheets: [{ ...QUOTES.sheets[0]!, rows: [["A公司", "约一万二", 1500, null], ["B公司", 12300, 0, null]] }] };
    gateway.callTools([make(wrong)]).callTools([make(QUOTES)]).reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [refused] = resultsOf(gateway.calls[1]!);
    expect(refused).toEqual({ error: TABLE_NOT_MADE, problems: ["「单价（元）」第 1 行是「约一万二」：数字列的格子只写数，比如 1234.5；千分位、货币、单位和 % 都不写进格子，单位写在这一列的 unit 上。"] });
    const [made] = resultsOf(gateway.calls[2]!);
    expect(made!.note).toBe(TABLE_ATTACHED);
    expect((await filesOf(w.agent.id, w.conv)).map((f) => f.name)).toEqual(["三家报价对比.xlsx"]);
    expect(lines.join("\n")).toMatch(/"metric":"office_checked","kind":"xlsx".*"outcome":"refused".*"checks":\["value"\]/);
  });

  it("a source cell names the file by its name; a number not in what the reply read of that file is counted, never refused", async () => {
    const w = await owned("st_source");
    await upload(w.owner, w.conv, "A公司报价.txt", "A公司：单价 12,000 元，运费 1,500 元。");
    await say(w.owner, w.conv, "照这个做表");
    const table = {
      name: "表.xlsx",
      sheets: [{ columns: [{ title: "供应商", type: "text" }, { title: "单价", type: "money" }, { title: "运费", type: "money" }, { title: "出处", type: "source" }], rows: [["A公司", 12000, 1600, "f1 第1行"]] }],
    };
    gateway.callTools([{ name: READ_FILE, input: { file: "f1" } }]).callTools([make(table)]).reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [file] = await filesOf(w.agent.id, w.conv);
    expect(file!.made.sheets[0].rows).toEqual([["A公司", 12000, 1600, "A公司报价.txt 第1行"]]);
    expect(lines.join("\n")).toMatch(/"outcome":"made".*"source_misses":1/);
  });

  it("「加一列保修」: read_file shows the structure; the new structure, with from, is a new file beside the earlier one, and what changed is said", async () => {
    const w = await owned("st_change");
    await say(w.owner, w.conv, "把三家报价做成表");
    gateway.callTools([make(QUOTES)]).reply("做好了。");
    await app.agentWorker.runOnce();
    await say(w.owner, w.conv, "加一列保修");
    const withWarranty = {
      ...QUOTES,
      sheets: [{ ...QUOTES.sheets[0]!, columns: [...QUOTES.sheets[0]!.columns, { title: "保修", type: "text" }], rows: [["A公司", 12000, 1500, null, "1年"], ["B公司", 12300, 0, null, "2年"], ["C公司", 12500, 800, null, null]] }],
    };
    // The record of the reply that made it states the structure, as a fact on the input side (agents/replay.ts `withDeliveries`).
    gateway.callTools([{ name: READ_FILE, input: { file: "f1" } }]).callTools([make({ ...withWarranty, from: "f1" })]).reply("加好了。");
    await app.agentWorker.runOnce();
    const asked = gateway.calls.at(-3)!;
    const record = textsOf(asked).flatMap((t) => t.split("\n")).find((l) => l.startsWith("（系统记录，你当时写了文件，随回复一起发出）"))!;
    expect(JSON.parse(record.slice(record.indexOf("{")))).toMatchObject({ file: "〔f1〕", name: "三家报价对比.xlsx", sheets: [{ name: "报价", rows: [["A公司", 12000, 1500, 13500], ["B公司", 12300, 0, 12300], ["C公司", 12500, 800, 13300]], totals: { "含运费（元）": 39100 } }] });

    const [read] = resultsOf(gateway.calls.at(-2)!);
    expect(read!.note).toBe(MADE_NOTE);
    expect(JSON.parse(read!.text).sheets[0].columns.map((c: { title: string }) => c.title)).toEqual(["供应商", "单价（元）", "运费（元）", "含运费（元）"]);

    const [made] = resultsOf(gateway.calls.at(-1)!);
    expect(made).toMatchObject({ name: "三家报价对比 2.xlsx", changes: "比 f1：多了「保修」一列；原来的 3 行都在；其他格子没变。" });
    const files = await filesOf(w.agent.id, w.conv);
    expect(files.map((f) => [f.name, f.linked])).toEqual([["三家报价对比.xlsx", true], ["三家报价对比 2.xlsx", true]]);
  });

  it("a .csv's cells that a spreadsheet would read as a formula open as text, and the model is told how many", async () => {
    const w = await owned("st_csv");
    await say(w.owner, w.conv, "名单发我");
    gateway.callTools([make({ name: "名单.csv", content: "名字,备注\n小红,=1+1\n小明,＠x\n小刚,-5\n" })]).reply("好了。");
    await app.agentWorker.runOnce();
    const [told] = resultsOf(gateway.calls.at(-1)!);
    expect(told).toEqual({ file: expect.stringMatching(/f\d+/), note: FILE_ATTACHED, cells: delimitedProtected(2) });
    const [file] = await filesOf(w.agent.id, w.conv);
    expect((await bytesOf(file!.blob_key)).toString("utf8")).toBe("名字,备注\n小红,'=1+1\n小明,'＠x\n小刚,-5\n");
  });
});

/** The independent review of the first slice (2026-12-16): its cases on the real service. */
describe("the review's cases, end to end", () => {
  /** An owner with an Agent called `@handle`, a member, and a group of the three. */
  async function grouped(name: string, handle: string) {
    const owner = await signUp(app, name);
    const member = await signUp(app, `${name}_m`);
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle });
    const g = await group(app, owner, "要表格", [member, await signUp(app, `${name}_n`)]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    return { owner, member, agent, conv: g };
  }

  it("(1) in a group: a vault note's number anywhere a person would see it — a cell, a calc's constant, split over two cells, a cited file's name — keeps the whole file from being sent; the model is told where, never what", async () => {
    const w = await grouped("st_vault", "stvault");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [w.owner.id, "门禁密码是 884212"]);
    await upload(w.owner, w.conv, "门禁 884212.txt", "随便写点什么");
    await say(w.member, w.conv, "@stvault 把号码做成表");
    const one = (name: string, columns: unknown[], rows: unknown[][]) => make({ name, sheets: [{ columns, rows }] });
    gateway
      .callTools([one("号码.xlsx", [{ title: "名", type: "text" }, { title: "号", type: "number" }, { title: "两倍", type: "number", calc: "[号]*2", total: "sum" }], [["门", 884212], ["窗", 5]])])
      .callTools([one("算式.xlsx", [{ title: "n", type: "number" }, { title: "q", type: "number", calc: "884212/[n]" }], [[2]])])
      .callTools([one("拆开.xlsx", [{ title: "a", type: "text" }, { title: "b", type: "text" }], [["884", "212"]])])
      .callTools([one("出处.xlsx", [{ title: "a", type: "text" }, { title: "出处", type: "source" }], [["x", "f1"]])])
      .callTools([one("干净.xlsx", [{ title: "a", type: "text" }], [["窗"]])])
      .reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect([1, 2, 3, 4].map((k) => resultsOf(gateway.calls[k]!))).toEqual([
      [{ error: fileNotHere("cell") }],
      [{ error: fileNotHere("formula") }],
      [{ error: fileNotHere("together") }],
      [{ error: fileNotHere("cell") }],
    ]);
    expect(resultsOf(gateway.calls[5]!)[0]).toMatchObject({ name: "干净.xlsx", note: TABLE_ATTACHED });
    expect((await filesOf(w.agent.id, w.conv)).map((f) => f.name)).toEqual(["干净.xlsx"]);
    // Counted by where it was, never a word of it.
    const logged = lines.join("\n");
    expect(logged).toMatch(/"metric":"office_checked","kind":"xlsx","outcome":"refused".*"checks":\["vault"\],"where":"formula"/);
    expect(logged).not.toMatch(/884212|门禁/);
  });

  it("(7) a table read by pages: each page goes on from where the last one ended, never repeating it, to the end", async () => {
    const w = await owned("st_pages");
    await say(w.owner, w.conv, "做个长表");
    // (About twice what one page holds.)
    const rows = Array.from({ length: 300 }, (_, i) => [`第${i + 1}项：这一行写的是一个比较长的说明文字`, i + 1]);
    gateway.callTools([make({ name: "长表.xlsx", sheets: [{ columns: [{ title: "项", type: "text" }, { title: "数", type: "number" }], rows }] })]).reply("好了。");
    await app.agentWorker.runOnce();
    // Page by page, each in a reply of its own, each from where the page before ended.
    const pages: Array<{ from: number; next: number | null; text: string }> = [];
    let from: number | null = 0;
    for (let i = 0; i < 10 && from !== null; i++) {
      await say(w.owner, w.conv, `读第 ${i + 1} 页`);
      gateway.callTools([{ name: READ_FILE, input: from === 0 ? { file: "f1" } : { file: "f1", from } }]).reply("嗯。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      const [page] = resultsOf(gateway.calls.at(-1)!);
      pages.push(page as { from: number; next: number | null; text: string });
      from = page!.next as number | null;
    }
    expect(from).toBeNull();
    expect(pages.length).toBeGreaterThan(1);
    const [file] = await filesOf(w.agent.id, w.conv);
    expect(pages.map((p) => p.text).join("")).toBe(JSON.stringify({ sheets: file!.made.sheets }));
    for (let i = 1; i < pages.length; i++) expect(pages[i]!.from).toBe(pages[i - 1]!.next);
  });

  it("(fourth review) a number is read from the arguments as the model wrote them: 999999999.00000001 is refused, never stored as 999999999; 1500000000 is taken", async () => {
    const w = await owned("st_written");
    await say(w.owner, w.conv, "做个表");
    const table = (n: string) => `{"name":"大数.xlsx","sheets":[{"columns":[{"title":"项","type":"text"},{"title":"金额","type":"money"}],"rows":[["a",${n}]]}]}`;
    gateway
      .callTools([{ name: SEND_FILE, input: JSON.parse(table("999999999.00000001")), text: table("999999999.00000001") }])
      .callTools([{ name: SEND_FILE, input: JSON.parse(table("1500000000")), text: table("1500000000") }])
      .reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [refused] = resultsOf(gateway.calls[1]!);
    expect(refused!.error).toBe(TABLE_NOT_MADE);
    expect(refused!.problems[0]).toMatch(/999999999\.00000001 超过 15 位有效数字/);
    const [made] = resultsOf(gateway.calls[2]!);
    expect(made!.note).toBe(TABLE_ATTACHED);
    const [file] = await filesOf(w.agent.id, w.conv);
    expect(file!.made.sheets[0].rows).toEqual([["a", 1500000000]]);
  });
});
