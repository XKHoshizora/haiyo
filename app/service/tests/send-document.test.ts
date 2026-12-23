import { afterEach, describe, expect, it } from "vitest";
import { MADE_DOCUMENT_NOTE, READ_FILE } from "../src/agents/tools/file.ts";
import { DOCUMENT_ATTACHED, DOCUMENT_NOT_MADE, fileNotHere, pictureUnknown, SEND_FILE } from "../src/agents/tools/send-file.ts";
import { glyphsMissing } from "../src/attachments/making/document.ts";
import { DOCX_MIME, PDF_MIME } from "../src/attachments/making/document.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { checkDocx } from "./helpers/ooxml.ts";
import { connect } from "./helpers/ws.ts";

/**
 * An Agent makes a real Word file or PDF (design 2026-12-16 §1–§3): `send_file` with Markdown `content` and a `.docx` or `.pdf` name, on
 * the real port, toolbox, worker and database, with the scripted chat model. The site's models may make Office files here.
 */
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "40", SITE_TIMEZONE: "Asia/Shanghai", SITE_MODEL_OFFICE: "on" };
const gateway = scriptedGateway();
const lines: string[] = [];
const { app, db } = useApp({ judge: scriptedJudge(), env: { ...ENV, ATTACHMENTS_PER_MESSAGE: "10" }, models: gateway, agentWorker: false, tools: true, logStream: { write: (line) => void lines.push(line) } });

afterEach(() => {
  expect(gateway.pending()).toBe(0);
  lines.length = 0;
  (gateway.calls as ModelCall[]).length = 0;
});

let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sd${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status}`);
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
async function upload(who: Actor, conv: string, filename: string, data: Buffer): Promise<void> {
  const uploaded = await app.inject({ method: "POST", url: `/api/conversations/${conv}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART }, payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]) });
  expect(uploaded.statusCode).toBe(201);
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: uploaded.json().id, clientTxn: `sd${++txn}` })).status).toBe(201);
}
const resultsOf = (call: ModelCall) => (call.steps ?? []).at(-1)!.results.map((r) => r.output as Record<string, any>);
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
const make = (input: Record<string, unknown>) => ({ name: SEND_FILE, input });
const MINUTES = "# 周会纪要\n\n今天定了**三件事**。\n\n- 下周一交方案\n- 预算三千元\n\n| 事项 | 负责人 |\n|---|---|\n| 方案 | 小王 |";

describe("a reply that makes a document", () => {
  it("a Word file: stored with its Markdown and its preview, shown under its card, 正在写文档… while it is made", async () => {
    const w = await owned("sd_docx");
    const socket = await connect(app, w.owner);
    await say(w.owner, w.conv, "把会上定的写成 Word");
    gateway.callTools([make({ name: "周会纪要.docx", content: MINUTES })]).reply("写好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [told] = resultsOf(gateway.calls.at(-1)!);
    expect(told).toEqual({ file: expect.stringMatching(/f\d+/), name: "周会纪要.docx", note: DOCUMENT_ATTACHED });
    const [file] = await filesOf(w.agent.id, w.conv);
    expect(file).toMatchObject({ name: "周会纪要.docx", mime: DOCX_MIME, linked: true, made: { kind: "docx", content: MINUTES, pictures: [] } });
    expect(file!.preview).toEqual({ title: "周会纪要", lines: ["今天定了三件事。", "• 下周一交方案", "• 预算三千元"] });
    checkDocx(await bytesOf(file!.blob_key));
    const wire = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.at(-1);
    expect(wire.files[0].preview).toEqual(file!.preview);
    await socket.waitFor((e) => e.type === "run" && e.conversationId === w.conv && e.run?.status === "done");
    expect(socket.events.filter((e) => e.type === "run" && e.conversationId === w.conv && "activity" in e).map((e) => e.activity)).toEqual(["document", null]);
    expect(lines.join("\n")).toMatch(/"metric":"office_checked","kind":"docx","outcome":"made"/);
    expect(lines.join("\n")).not.toMatch(/周会|方案|小王/);
  });

  it("a PDF with a picture from the chat: its pages in the preview; read again later as its Markdown with the picture's number in THAT run; a new version with from", async () => {
    const w = await owned("sd_pdf");
    await upload(w.owner, w.conv, "现场.png", await plainPng(320, 200, "#88aa55"));
    await say(w.owner, w.conv, "做个带这张图的 PDF");
    const content = "# 现场报告\n\n现场情况如下。\n\n![现场照片](f1)\n\n以上。";
    gateway.callTools([make({ name: "现场报告.pdf", content })]).reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [made] = resultsOf(gateway.calls.at(-1)!);
    expect(made).toMatchObject({ name: "现场报告.pdf", pages: 1, note: DOCUMENT_ATTACHED });
    const file = (await filesOf(w.agent.id, w.conv)).find((f) => f.mime === PDF_MIME);
    expect(file!.made).toMatchObject({ kind: "pdf", content: "# 现场报告\n\n现场情况如下。\n\n![现场照片](picture:1)\n\n以上。" });
    expect(file!.made.pictures).toHaveLength(1);
    expect(file!.preview).toEqual({ title: "现场报告", lines: ["现场情况如下。", "以上。"], pages: 1 });
    expect((await bytesOf(file!.blob_key)).subarray(0, 5).toString()).toBe("%PDF-");

    await say(w.owner, w.conv, "加一句结论");
    gateway
      .callTools([{ name: READ_FILE, input: { file: "f2" } }])
      .callTools([make({ name: "现场报告.pdf", content: "# 现场报告\n\n现场情况如下。\n\n![现场照片](f1)\n\n以上。\n\n## 结论\n\n可以开工。", from: "f2" })])
      .reply("加好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [read] = resultsOf(gateway.calls.at(-2)!);
    expect(read!.note).toBe(MADE_DOCUMENT_NOTE);
    expect(read!.text).toContain("![现场照片](f1)");
    const [again] = resultsOf(gateway.calls.at(-1)!);
    expect(again).toMatchObject({ name: "现场报告 2.pdf", changes: "比 f2：多了「结论」一节；原来的 4 段都在；新写了 2 段。" });
  });

  it("what its fonts cannot draw, and a picture it cannot show, are each said; nothing is stored", async () => {
    const w = await owned("sd_refused");
    await say(w.owner, w.conv, "写个 PDF");
    gateway.callTools([make({ name: "a.pdf", content: "# 旅行\n\n很开心😀" })]).callTools([make({ name: "b.pdf", content: "# 图\n\n![图](f9)" })]).reply("没做成。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls[1]!)).toEqual([{ error: DOCUMENT_NOT_MADE, problems: [glyphsMissing(["😀"])] }]);
    expect(resultsOf(gateway.calls[2]!)).toEqual([{ error: DOCUMENT_NOT_MADE, problems: [pictureUnknown("f9")] }]);
    expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
  });

  it("in a group: a Word file or PDF holding a vault note's words — in its text, split over a table's cells, in its name — is not sent; the model is told where, never what", async () => {
    const owner = await signUp(app, "sd_vault");
    const member = await signUp(app, "sd_vault_m");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短。", handle: "sdvault" });
    const conv = await group(app, owner, "要文档", [member, await signUp(app, "sd_vault_n")]);
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/members`, { principalId: agent.id })).status).toBe(201);
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, "门禁密码是 884212"]);
    await say(member, conv, "@sdvault 写个文档");
    gateway
      .callTools([make({ name: "周报.docx", content: "# 周报\n\n门禁 884212 记一下。" })])
      .callTools([make({ name: "周报.pdf", content: "# 周报\n\n| 号 | 码 |\n|---|---|\n| 884 | 212 |" })])
      .callTools([make({ name: "884212.pdf", content: "# 周报\n\n没什么。" })])
      .callTools([make({ name: "周报.pdf", content: "# 周报\n\n没什么。" })])
      .reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect([1, 2, 3].map((k) => resultsOf(gateway.calls[k]!))).toEqual([[{ error: fileNotHere("words") }], [{ error: fileNotHere("together") }], [{ error: fileNotHere("name") }]]);
    expect(resultsOf(gateway.calls[4]!)[0]).toMatchObject({ name: "周报.pdf", note: DOCUMENT_ATTACHED });
    expect((await filesOf(agent.id, conv)).map((f) => f.name)).toEqual(["周报.pdf"]);
    expect(lines.join("\n")).not.toMatch(/884212|门禁/);
  });

  /** What the run in `conv` was charged, and forgiven. */
  const chargeOf = async (conv: string) =>
    (
      await db.query<{ status: string; cost: string; forgiven: string }>(
        `select r.status, u.cost_micro::text as cost, u.forgiven_micro::text as forgiven
           from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1 order by r.created_at desc limit 1`,
        [conv],
      )
    ).rows[0];
  const SPENT = { inputTokens: 1500, outputTokens: 4200 };

  it("a reply whose last round is lost after it made a file: nothing reaches its owner — no message, no file —; the round that finished is charged, the lost one is not", async () => {
    const w = await owned("sd_lost");
    await say(w.owner, w.conv, "写个周报");
    gateway.callTools([make({ name: "周报.docx", content: MINUTES })], { usage: SPENT }).fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const wire = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages;
    expect(wire.filter((m: { senderId: string }) => m.senderId === w.agent.id)).toEqual([]);
    const charged = await chargeOf(w.conv);
    // 1 500 × 1 + 4 200 × 2 = 9 900.
    expect(charged).toEqual({ status: "failed", cost: "9900", forgiven: "0" });
  });

  it("stopped while its PDF is being made: no file, no message, no charge — and the making ends with the run", async () => {
    const w = await owned("sd_stop");
    const socket = await connect(app, w.owner);
    await say(w.owner, w.conv, "写个长 PDF");
    const paragraph = "本日の会議では、来期の計画について議論しました。売上目標、人員配置、新製品の発売時期について、各部署から意見が出されました。";
    const long = `# 議事録\n\n${Array.from({ length: 30 }, (_, i) => `## 第${i + 1}章\n\n${Array.from({ length: 14 }, () => paragraph).join("\n\n")}`).join("\n\n")}`;
    gateway.callTools([make({ name: "議事録.pdf", content: long })], { usage: SPENT });
    const run = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at desc limit 1", [w.agent.id, w.conv])).rows[0]!;
    const working = app.agentWorker.runOnce();
    await socket.waitFor((e) => e.type === "run" && e.conversationId === w.conv && e.activity === "pdf");
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/${run.id}/stop`)).status).toBe(200);
    expect(await working).toBe(true);
    expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
    const wire = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages;
    expect(wire.filter((m: { senderId: string }) => m.senderId === w.agent.id)).toEqual([]);
    const charged = await chargeOf(w.conv);
    expect(charged!.status).toBe("stopped");
    expect(charged!.forgiven).toBe(charged!.cost);
  });
});
