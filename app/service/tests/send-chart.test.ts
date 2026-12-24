import { afterEach, describe, expect, it } from "vitest";
import { DIAGRAM_LINE, DIAGRAM_LINE_CHART, TOOL_MATERIAL } from "../src/agents/runtime/prompt.ts";
import { MADE_CHART_NOTE, READ_FILE } from "../src/agents/tools/file.ts";
import {
  CHART_ATTACHED,
  CHART_LEFT_OUT,
  CHART_NOT_DRAWN,
  chartNotSent,
  FILE_ATTACHED,
  fileNotHere,
  fileReplaced,
  NO_SUCH_FROM,
  SEND_FILE,
  numbersAreIn,
  TABLE_NOT_MADE, READ_SAID } from "../src/agents/tools/send-file.ts";
import { CHART_ONLY_TABLES, CHART_SHAPE } from "../src/attachments/making/chart.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * 「把这几个月的开销画成图」 (design 2026-12-23, docs/design/2026-12-23-charts.md): `send_file` with `chart`, on the real port, toolbox, making
 * worker and database, with the scripted chat model. What each drawing holds is made-chart.test.ts's; here: where it is kept, who is
 * shown it, what the model is told of it now and later, and that an earlier table is drawn without being written again.
 */
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "40", SITE_TIMEZONE: "Asia/Shanghai", SITE_MODEL_OFFICE: "on", ATTACHMENTS_PER_MESSAGE: "10" };
const gateway = scriptedGateway();
const lines: string[] = [];
const { app, db } = useApp({ judge: scriptedJudge(), env: ENV, models: gateway, agentWorker: false, tools: true, logStream: { write: (line) => void lines.push(line) } });
const config = () => app.deps.config as { siteModelOffice: "off" | "on"; attachmentsPerMessage: number };

afterEach(() => {
  expect(gateway.pending()).toBe(0);
  lines.length = 0;
  (gateway.calls as ModelCall[]).length = 0;
  config().siteModelOffice = "on";
  config().attachmentsPerMessage = 10;
});

const FAST = { source: "site", id: "fast" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<void> => {
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sc${++txn}` })).status).toBe(201);
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
const make = (input: Record<string, unknown>) => ({ name: SEND_FILE, input, text: JSON.stringify(input) });
const resultsOf = (call: ModelCall) => (call.steps ?? []).at(-1)!.results.map((r) => r.output as Record<string, any>);
const systemOf = (call: ModelCall): string => JSON.stringify(call.system ?? "") + JSON.stringify(call.messages);
/** The record of a file the reply before sent, as the next request states it. */
const recordOf = (call: ModelCall): Record<string, any> => {
  const line = call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? p.text.split("\n") : []))).filter((l) => l.startsWith("（系统记录，你当时写了文件，随回复一起发出）")).at(-1)!;
  return JSON.parse(line.slice(line.indexOf("{")));
};
const filesOf = async (agentId: string, conv: string) =>
  (
    await db.query<{ id: string; name: string; linked: boolean; blob_key: string; made: any; preview: any }>(
      "select id, name, message_id is not null as linked, blob_key, made, preview from attachments where uploader_id = $1 and conversation_id = $2 order by created_at, id",
      [agentId, conv],
    )
  ).rows;
const lastWire = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.at(-1);

const SHEETS = [
  {
    name: "开销",
    columns: [{ title: "日期", type: "date" }, { title: "项目", type: "text" }, { title: "支出", type: "money", unit: "元", total: "sum" }],
    rows: [["2026-09-03", "午饭", "28.50"], ["2026-09-21", "打车", "41.50"], ["2026-10-11", "鞋", "399"], ["2026-11-02", "房租", "2100"]],
  },
];
const MONTHLY = { kind: "bar", labels: "日期", values: ["支出"], by: "month" };
const EXPENSES = { name: "开销.xlsx", sheets: SHEETS, chart: MONTHLY };
const SAID = {
  drawn: "bar",
  labels: "日期",
  by: "month",
  numbers: [{ title: "支出（元）", values: ["9月 70.00", "10月 399.00", "11月 2,100.00"], highest: "11月 2,100.00", lowest: "9月 70.00", total: "2,569.00" }],
  note: "按月合计，共 4 行",
};
const DRAWN = {
  kind: "bar",
  names: "日期",
  labels: ["9月", "10月", "11月"],
  series: [{ title: "支出（元）", unit: "元", values: ["70.00", "399.00", "2,100.00"], exact: [70, 399, 2100], total: "2,569.00" }],
  note: "按月合计，共 4 行",
};

describe("a chart of the table a reply makes", () => {
  it("is on the card's message, kept with the file alone, and told to the model now and in a later reply", async () => {
    const w = await owned("sc_make");
    await say(w.owner, w.conv, "把这几个月的开销画成图");
    gateway.callTools([make(EXPENSES)]).reply("十一月花得最多，主要是房租。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [told] = resultsOf(gateway.calls.at(-1)!);
    expect(told).toMatchObject({ name: "开销.xlsx", table: "「开销」4 行 · 3 列", chart: SAID, note: CHART_ATTACHED });
    // (A long result is cut from its end: the chart stands before the calculated rows.)
    expect(Object.keys(told!).indexOf("chart")).toBeLessThan(Object.keys(told!).indexOf("totals"));

    const [file, ...more] = await filesOf(w.agent.id, w.conv);
    expect(more).toEqual([]);
    expect(file!.preview).toMatchObject({ columns: ["日期", "项目", "支出（元）"], rowCount: 4, chart: DRAWN });
    expect(file!.made.chart).toEqual(SAID);
    const wire = await lastWire(w.owner, w.conv);
    expect(wire.files[0].preview.chart).toEqual(DRAWN);
    // Nothing of it is in the message's body: it lives and goes with the file.
    expect(JSON.stringify((await db.query("select body from messages where conversation_id = $1", [w.conv])).rows)).not.toMatch(/2,569|按月合计/);
    expect(lines.join("\n")).toMatch(/"metric":"office_checked","kind":"xlsx","outcome":"made".*"charts":1/);
    expect(lines.join("\n")).not.toMatch(/2,569|房租/);

    await say(w.owner, w.conv, "十一月怎么这么多");
    gateway.reply("因为房租。");
    await app.agentWorker.runOnce();
    expect(recordOf(gateway.calls.at(-1)!)).toMatchObject({ name: "开销.xlsx", chart: SAID, sheets: [{ name: "开销" }] });
  });

  it("titles that match nothing: the file goes out without one, and the same reply adds it to that file, even where a message carries one file", async () => {
    config().attachmentsPerMessage = 1;
    const w = await owned("sc_again");
    await say(w.owner, w.conv, "把这几个月的开销画成图");
    gateway
      .callTools([make({ ...EXPENSES, chart: { ...MONTHLY, values: ["金额"] } })])
      .callTools([make({ name: "开销.xlsx", from: "f1", chart: MONTHLY })])
      .reply("十一月最多。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const first = resultsOf(gateway.calls[1]!)[0]!;
    expect(first).toMatchObject({ chart: { drawn: null, why: "没有对上「金额」这一列，图没有画。有的列：日期、项目、支出。" }, note: CHART_NOT_DRAWN });
    expect(resultsOf(gateway.calls[2]!)[0]).toMatchObject({ file: first.file, name: "开销.xlsx", chart: SAID, changes: fileReplaced("f1"), note: `${CHART_ATTACHED}${READ_SAID}` });
    const files = await filesOf(w.agent.id, w.conv);
    expect(files.map((f) => [f.name, f.linked, f.preview.chart, f.made.chart])).toEqual([["开销.xlsx", true, DRAWN, SAID]]);
    expect((await lastWire(w.owner, w.conv)).attachment?.preview?.chart ?? (await lastWire(w.owner, w.conv)).files[0].preview.chart).toEqual(DRAWN);
  });

  it("no `total` on the column: the model is told to write it and send the table again, which ends in one card and a chart", async () => {
    config().attachmentsPerMessage = 1;
    const w = await owned("sc_total");
    await say(w.owner, w.conv, "把这几个月的开销画成图");
    const plain = [{ ...SHEETS[0]!, columns: SHEETS[0]!.columns.map(({ total: _, ...column }) => column) }];
    gateway
      .callTools([make({ ...EXPENSES, sheets: plain })])
      .callTools([make({ ...EXPENSES, from: "f1" })])
      .reply("十一月最多。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const first = resultsOf(gateway.calls[1]!)[0]!;
    expect(first).toMatchObject({ chart: { drawn: null, why: expect.stringContaining('就在这一列写 total（要加起来写 "sum"') }, note: CHART_NOT_DRAWN });
    expect(resultsOf(gateway.calls[2]!)[0]).toMatchObject({ file: first.file, name: "开销.xlsx", chart: SAID, changes: fileReplaced("f1"), note: CHART_ATTACHED });
    // The one it took the place of went with the run's end.
    expect((await filesOf(w.agent.id, w.conv)).map((f) => [f.name, f.linked, f.preview.chart])).toEqual([["开销.xlsx", true, DRAWN]]);
  });

  it("two drawings of one table asked for in one reply are two cards", async () => {
    const w = await owned("sc_two");
    await say(w.owner, w.conv, "把这几个月的开销画成柱状图和折线图");
    gateway.callTools([make(EXPENSES)]).callTools([make({ name: "开销.xlsx", from: "f1", chart: { ...MONTHLY, kind: "line" } })]).reply("画好了。");
    await app.agentWorker.runOnce();
    expect((await filesOf(w.agent.id, w.conv)).map((f) => [f.name, f.linked, f.preview.chart.kind])).toEqual([["开销.xlsx", true, "bar"], ["开销 2.xlsx", true, "line"]]);
  });

  it("a `chart` that is not an object is one that cannot be drawn: the table goes out all the same", async () => {
    const w = await owned("sc_shape");
    await say(w.owner, w.conv, "把这几个月的开销画成图");
    gateway.callTools([make({ ...EXPENSES, chart: "bar" })]).reply("表做好了。");
    await app.agentWorker.runOnce();
    expect(resultsOf(gateway.calls.at(-1)!)[0]).toMatchObject({ name: "开销.xlsx", chart: { drawn: null, why: CHART_SHAPE }, note: CHART_NOT_DRAWN });
    const [file] = await filesOf(w.agent.id, w.conv);
    expect([file!.linked, file!.preview.rowCount, file!.preview.chart]).toEqual([true, 4, undefined]);
  });

  it("with a file that is not a workbook: the file, and one sentence", async () => {
    const w = await owned("sc_md");
    await say(w.owner, w.conv, "写个说明");
    gateway.callTools([make({ name: "说明.md", content: "# 说明\n好。", chart: MONTHLY }), make({ name: "说明.docx", content: "# 说明\n好。", chart: MONTHLY })]).reply("好了。");
    await app.agentWorker.runOnce();
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([expect.objectContaining({ note: FILE_ATTACHED, chart: CHART_ONLY_TABLES }), expect.objectContaining({ name: "说明.docx", chart: CHART_ONLY_TABLES })]);
  });
});

describe("an earlier table, drawn without being written again", () => {
  it("「换成折线」: only name, from and chart; a new file of the same rows, the earlier one as it was", async () => {
    const w = await owned("sc_line");
    await say(w.owner, w.conv, "把这几个月的开销画成图");
    gateway.callTools([make(EXPENSES)]).reply("好了。");
    await app.agentWorker.runOnce();
    await say(w.owner, w.conv, "换成折线");
    gateway
      .callTools([{ name: READ_FILE, input: { file: "f1" } }])
      .callTools([make({ name: "开销.xlsx", from: "f1", chart: { ...MONTHLY, kind: "line" } })])
      .reply("换好了。");
    await app.agentWorker.runOnce();
    expect(resultsOf(gateway.calls.at(-2)!)[0]!.note).toBe(MADE_CHART_NOTE);
    const [told] = resultsOf(gateway.calls.at(-1)!);
    // (By the month: that rows of one month are together is told, in `read`.)
    expect(told).toMatchObject({ name: "开销 2.xlsx", chart: { ...SAID, drawn: "line" }, read: expect.arrayContaining(["同一个月的行合在一起了。"]), note: `${CHART_ATTACHED}${READ_SAID}` });
    expect(told).not.toHaveProperty("changes");
    const files = await filesOf(w.agent.id, w.conv);
    expect(files.map((f) => [f.name, f.linked, f.preview.chart.kind, f.preview.chart.at])).toEqual([["开销.xlsx", true, "bar", undefined], ["开销 2.xlsx", true, "line", ["2026-09-01", "2026-10-01", "2026-11-01"]]]);
    expect(files[1]!.made.sheets).toEqual(files[0]!.made.sheets);
  });

  it("no such table, a file without those columns, or a chart that cannot be drawn: nothing is sent, and the reason is said", async () => {
    const w = await owned("sc_none");
    const uploaded = await app.inject({ method: "POST", url: `/api/conversations/${w.conv}/attachments`, headers: { cookie: w.owner.cookie, "content-type": MULTIPART }, payload: multipart([{ name: "file", filename: "a.csv", type: "text/csv", data: "a,b\n1,2" }]) });
    await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages`, { attachmentId: uploaded.json().id, clientTxn: `sc${++txn}` });
    await say(w.owner, w.conv, "做个表");
    gateway.callTools([make({ name: "开销.xlsx", sheets: SHEETS })]).reply("好了。");
    await app.agentWorker.runOnce();
    const own = recordAfter(w);
    await say(w.owner, w.conv, "画成图");
    gateway
      .callTools([
        make({ name: "开销.xlsx", from: "f9", chart: MONTHLY }),
        make({ name: "开销.xlsx", from: "f1", chart: MONTHLY }),
        make({ name: "开销.xlsx", from: "f2", chart: { ...MONTHLY, values: ["项目"] } }),
        make({ name: "开销.xlsx", chart: MONTHLY }),
      ])
      .reply("画不了。");
    await app.agentWorker.runOnce();
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([
      { error: NO_SUCH_FROM },
      { about: TOOL_MATERIAL, error: TABLE_NOT_MADE, problems: ["文件里没有对上「日期」「支出」这几列。文件里有的列：a、b。用文件里的列名再发一次；要加新的列，写 calc。"] },
      { error: chartNotSent("「项目」不是数字列，图没有画。数字列有：支出。") },
      // (Which one it is, the model is asked: the rows of neither are to be written out.)
      { error: TABLE_NOT_MADE, problems: [numbersAreIn(["f1", "f2"])] },
    ]);
    expect(await own()).toEqual([["开销.xlsx", true]]);
  });
  const recordAfter = (w: { agent: { id: string }; conv: string }) => async () => (await filesOf(w.agent.id, w.conv)).map((f) => [f.name, f.linked]);

  it("a table changed without `chart` says that the earlier one had a drawing", async () => {
    const w = await owned("sc_left");
    await say(w.owner, w.conv, "把这几个月的开销画成图");
    gateway.callTools([make(EXPENSES)]).reply("好了。");
    await app.agentWorker.runOnce();
    await say(w.owner, w.conv, "鞋是 299");
    const sheets = [{ ...SHEETS[0]!, rows: SHEETS[0]!.rows.map((r) => (r[1] === "鞋" ? [r[0], r[1], "299"] : r)) }];
    gateway.callTools([make({ name: "开销.xlsx", sheets, from: "f1" })]).callTools([make({ name: "开销.xlsx", from: "f2", chart: MONTHLY })]).reply("改好了。");
    await app.agentWorker.runOnce();
    expect(resultsOf(gateway.calls.at(-2)!)[0]).toMatchObject({ name: "开销 2.xlsx", chart: CHART_LEFT_OUT });
    // The chart then goes on that very file: two cards in all, one a turn.
    expect((await filesOf(w.agent.id, w.conv)).map((f) => [f.name, f.preview.chart?.series[0].total])).toEqual([["开销.xlsx", "2,569.00"], ["开销 2.xlsx", "2,469.00"]]);
  });
});

describe("who is told of it, and what is kept back", () => {
  it("in a group, a sum that is a vault note's number keeps the whole file back, new or drawn again; the model is told where, never what", async () => {
    const owner = await signUp(app, "sc_vault");
    const member = await signUp(app, "sc_vault_m");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle: "scvault" });
    const conv = await group(app, owner, "开销", [member, await signUp(app, "sc_vault_n")]);
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/members`, { principalId: agent.id })).status).toBe(201);
    await say(member, conv, "@scvault 做个表");
    gateway.callTools([make({ name: "开销.xlsx", sheets: SHEETS.map((s) => ({ ...s, columns: s.columns.map(({ total: _, ...c }) => (c.title === "支出" ? { ...c, total: "sum" } : c)), rows: [["2026-09-03", "甲", "4310"], ["2026-09-21", "乙", "4330"], ["2026-10-02", "丙", "1"]] })) })]).reply("好了。");
    await app.agentWorker.runOnce();
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "月薪 8640"]);
    await say(member, conv, "@scvault 画成图");
    gateway.callTools([make({ name: "开销.xlsx", from: "f1", chart: MONTHLY })]).reply("画不了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: fileNotHere("chart") }]);
    expect((await filesOf(agent.id, conv)).map((f) => f.name)).toEqual(["开销.xlsx"]);
    expect(lines.join("\n")).toMatch(/"checks":\["vault"\],"where":"chart"/);
    expect(lines.join("\n")).not.toMatch(/(?<![\d.])8640(?!\d)|月薪/);
  });

  it("only a reply that is offered `chart` is told to draw numbers with it; every other prompt is as it was", async () => {
    const w = await owned("sc_words");
    await say(w.owner, w.conv, "你好");
    gateway.reply("你好。");
    await app.agentWorker.runOnce();
    const whole = (line: string) => JSON.stringify(line).slice(1, -1);
    expect(systemOf(gateway.calls[0]!)).toContain(whole(DIAGRAM_LINE_CHART));
    config().siteModelOffice = "off";
    await say(w.owner, w.conv, "在吗");
    gateway.reply("在。");
    await app.agentWorker.runOnce();
    expect(systemOf(gateway.calls[1]!)).toContain(whole(DIAGRAM_LINE));
    expect(systemOf(gateway.calls[1]!)).not.toContain("send_file 的 chart");
  });

  it("a stored chart that this version cannot read is not sent; the first rows are", async () => {
    const w = await owned("sc_bad");
    await say(w.owner, w.conv, "把这几个月的开销画成图");
    gateway.callTools([make(EXPENSES)]).reply("好了。");
    await app.agentWorker.runOnce();
    const [file] = await filesOf(w.agent.id, w.conv);
    await db.query("update attachments set preview = jsonb_set(preview, '{chart,kind}', '\"radar\"') where id = $1", [file!.id]);
    const { chart: _, ...rows } = file!.preview;
    expect((await lastWire(w.owner, w.conv)).files[0].preview).toEqual(rows);
  });
});
