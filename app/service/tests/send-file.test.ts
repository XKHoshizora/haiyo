import { afterEach, describe, expect, it } from "vitest";
import { createToolbox, CURRENT_TIME, READ_FILE, SEARCH_MESSAGES } from "../src/agents/tools/index.ts";
import { contentPlaceholder } from "../src/agents/tools/send-file-words.ts";
import { FILE_ATTACHED, FILE_BAD_NAME, FILE_EMPTY, FILE_NO_ROOM, FILE_NOT_HERE, FILE_ONE_ONLY, fileBadKind, fileMessageFull, mimeOf, SEND_FILE, SEND_FILE_EXTENSIONS, sendFileSpec } from "../src/agents/tools/send-file.ts";
import { sweepOrphans } from "../src/attachments/store.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { previewOfWritten } from "../src/attachments/reading/preview.ts";

/**
 * `send_file` (an Agent can hand over a file, docs/design/2026-12-10-agent-sends-files.md; agents/tools/send-file.ts), on the real
 * port, toolbox, worker and database, with the scripted chat model: a reply that calls it posts ONE message carrying the file, as a
 * reply carries the picture it drew. The site's switch is at an album's 10 here; the tests of one attachment a message set it to 1 and
 * put it back.
 */
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "40", SITE_TIMEZONE: "Asia/Shanghai" };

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
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sf${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
/** An owner with an Agent called `@handle`, a member, and a group of the three. */
async function grouped(name: string, handle: string) {
  const owner = await signUp(app, name);
  const member = await signUp(app, `${name}_m`);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle });
  const g = await group(app, owner, "要文件", [member, await signUp(app, `${name}_n`)]);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
  return { owner, member, agent, conv: g };
}
const textsOf = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
/** The number the reply's context gave the file called `name` (`f2`). */
const numberOf = (call: ModelCall, name: string): string => {
  for (const m of call.messages) for (const p of m.parts) {
    if (m.role !== "user" || p.type !== "text") continue;
    for (const record of p.text.split("\n")) {
      if (record.includes(JSON.stringify(name))) return /"file":"〔(f\d+)〕"/.exec(record)?.[1] ?? "";
    }
  }
  return "";
};
/** What the tool answered each call of the round before `call`, in the calls' order. */
const resultsOf = (call: ModelCall) => (call.steps ?? []).at(-1)!.results.map((r) => r.output as Record<string, string>);
const send = (name: string, content: string) => ({ name: SEND_FILE, input: { name, content } });
/** Every attachment the Agent holds in `conv`, oldest first: whether a message carries it, and what was recorded of it. */
const filesOf = async (agentId: string, conv: string) =>
  (
    await db.query<{ id: string; name: string; mime: string; inline: boolean; size: string; linked: boolean; blob_key: string }>(
      "select id, name, mime, inline, size, message_id is not null as linked, blob_key from attachments where uploader_id = $1 and conversation_id = $2 order by created_at, id",
      [agentId, conv],
    )
  ).rows;
const bytesOf = async (key: string): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const c of await app.deps.blobs.get(key)) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
};
const lastWire = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.at(-1);
const lastBody = async (conv: string) =>
  (await db.query<{ kind: string; body: Record<string, any> }>("select kind, body from messages where conversation_id = $1 order by seq desc limit 1", [conv])).rows[0]!;
/** One attachment a message on this site, for `fn`; then the album's 10 again. */
async function oneAMessage(fn: () => Promise<void>) {
  const config = app.deps.config as { attachmentsPerMessage: 1 | 10 };
  const was = config.attachmentsPerMessage;
  config.attachmentsPerMessage = 1;
  try {
    await fn();
  } finally {
    config.attachmentsPerMessage = was;
  }
}

const REPORT = "# 周报\n\n- 本周完成了三件事\n- 下周继续\n";
const TABLE = "姓名,分数\n小红,90\n小明,85\n";

describe("the tool as it is offered", () => {
  it("to a reply in the Agent's own conversation and in a group, after the lookups; its description says when, and not to paste the content again", async () => {
    const w = await owned("sf_spec");
    await say(w.owner, w.conv, "你好");
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const offered = gateway.calls[0]!.tools ?? [];
    expect(offered.map((t) => t.name)).toContain(SEND_FILE);
    expect(offered.find((t) => t.name === SEND_FILE)).toEqual(sendFileSpec);
    expect(sendFileSpec.parameters).toMatchObject({ type: "object", required: ["name", "content"], additionalProperties: false });
    expect(sendFileSpec.description).toContain("不要把内容再贴一遍");

    const g = await grouped("sf_spec_g", "sfspec");
    await say(g.member, g.conv, "@sfspec 你好");
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.at(-1)!.tools?.map((t) => t.name)).toContain(SEND_FILE);
  });

  it("the kinds: text ones only, each with its recorded type; markup a browser could run is recorded opaque, as an upload of it is", () => {
    expect(SEND_FILE_EXTENSIONS).toEqual(expect.arrayContaining(["md", "txt", "csv", "json", "html", "py", "js", "yaml"]));
    for (const no of ["docx", "xlsx", "pptx", "pdf", "zip", "png", "exe", "bat", "ps1"]) expect([no, SEND_FILE_EXTENSIONS.includes(no)]).toEqual([no, false]);
    expect([mimeOf("md"), mimeOf("CSV"), mimeOf("json"), mimeOf("txt"), mimeOf("py")]).toEqual(["text/markdown", "text/csv", "application/json", "text/plain", "text/plain"]);
    expect([mimeOf("html"), mimeOf("svg"), mimeOf("js")]).toEqual(["application/octet-stream", "application/octet-stream", "application/octet-stream"]);
    expect([mimeOf("docx"), mimeOf("constructor"), mimeOf("")]).toEqual([null, null, null]);
  });

  it("with no limit of its own (design \"No limits of its own\"): no count of calls in the offer, and nothing the model is told names a size or a number of files", () => {
    const run = { id: "r", agentId: "a", ownerId: "o", conversationId: "c" };
    const { db: pool, blobs, config, searches } = app.deps;
    const offer = createToolbox({ db: pool, blobs, searches, config, log: app.log }).offer(run, { place: "own" });
    expect(offer.tools.map((t) => t.name)).toContain(SEND_FILE);
    expect(Object.hasOwn(offer.perTool, SEND_FILE)).toBe(false);
    for (const said of [sendFileSpec.description, JSON.stringify(sendFileSpec.parameters), FILE_ATTACHED, FILE_EMPTY, FILE_BAD_NAME, fileBadKind(), FILE_NOT_HERE, FILE_ONE_ONLY]) {
      expect(said).not.toMatch(/KB|MB|字节|太大|太长|最多 \d/);
    }
    // The one number it ever says: how many attachments ONE message carries — the album's size, whoever sends it.
    expect(fileMessageFull(10)).toBe("一条消息最多带 10 个附件，这条回复已经带满了，这个没有发。可以下一条回复再发。");
    expect(sendFileSpec.parameters).toMatchObject({ properties: { content: { type: "string", minLength: 1 } } });
    expect((sendFileSpec.parameters as any).properties.content.maxLength).toBeUndefined();
  });
});

describe("a reply that writes a file carries it", () => {
  it("a full site refuses the file and the reply can finish", async () => {
    const w = await owned("sf_quota");
    await say(w.owner, w.conv, "发个文件");
    const limit = app.deps.config.attachmentSiteQuotaBytes;
    expect(Buffer.byteLength(REPORT)).toBeLessThan(limit);
    await db.query(
      `insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline)
       values ($1, $2, 'att-full', 'a.bin', $3, 'application/octet-stream', false)`,
      [w.conv, w.owner.id, limit],
    );
    gateway.callTools([send("a.txt", REPORT)]).reply("没发成。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: FILE_NO_ROOM }]);
    expect(await filesOf(w.agent.id, w.conv)).toHaveLength(0);
    expect((await db.query("select 1 from pending_blobs")).rowCount).toBe(0);
    expect((await db.query("select status from agent_runs where agent_id = $1", [w.agent.id])).rows).toEqual([{ status: "done" }]);
  });

  it("a typed file label gets one redraft with the file tool still offered and the actual file is posted", async () => {
    const w = await owned("sf_redraft");
    await say(w.owner, w.conv, "写一份周报");
    gateway.reply("[你发的文件 〔f1〕：周报.md]").callTools([send("周报.md", REPORT)]).reply("写好了。");
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(3);
    const again = gateway.calls[1]!;
    expect(again.tools?.some((t) => t.name === SEND_FILE) && again.system.slice(gateway.calls[0]!.system.length).includes(SEND_FILE)).toBe(true);
    const posted = await lastWire(w.owner, w.conv);
    expect(posted.text === "写好了。" && posted.files?.length === 1 && posted.files[0].inline === false).toBe(true);
  });

  it("an SVG is described as visible right in the conversation", async () => {
    const w = await owned("sf_svg");
    await say(w.owner, w.conv, "画个圆");
    gateway.callTools([send("圆.SVG", '<svg><circle r="4"/></svg>')]).reply("画好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ file: expect.any(String), note: expect.stringMatching(/聊天.*显示.*不用.*浏览器/) }]);
  });

  it("one message: its words, and the file — name, type, a download, bytes equal to the content; the tool said it is attached, with its number; nothing of it in a log line", async () => {
    const w = await owned("sf_one");
    await say(w.owner, w.conv, "给我一份周报");
    gateway.callTools([send("周报.md", REPORT)]).reply("周报写好了，见附件。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [told] = resultsOf(gateway.calls.at(-1)!);
    expect(told).toEqual({ file: expect.stringMatching(/f\d+/), note: FILE_ATTACHED });

    const [file, ...more] = await filesOf(w.agent.id, w.conv);
    expect(more).toEqual([]);
    expect(file).toMatchObject({ name: "周报.md", mime: "text/markdown", inline: false, linked: true, size: String(Buffer.byteLength(REPORT)) });
    expect((await bytesOf(file!.blob_key)).toString("utf8")).toBe(REPORT);

    // The stored message: an Agent's reply as ever (`text`), the file in its body; the content itself nowhere in it.
    const stored = await lastBody(w.conv);
    expect(stored.kind).toBe("text");
    expect(stored.body.text).toBe("周报写好了，见附件。");
    expect(stored.body.attachment).toMatchObject({ id: file!.id, name: "周报.md", inline: false, mime: "text/markdown" });
    expect(JSON.stringify(stored.body)).not.toContain("本周完成了三件事");
    // Its call is kept for its later replies here, the content's length standing where the content was.
    expect(stored.body.toolCalls).toEqual([{ name: SEND_FILE, round: 1, outcome: "ok" }]);

    // The wire: `files`, beside the words; `attachment` stays a reply's picture.
    const wire = await lastWire(w.owner, w.conv);
    expect(wire).toMatchObject({ kind: "text", senderId: w.agent.id, text: "周报写好了，见附件。", files: [{ id: file!.id, name: "周报.md", size: Buffer.byteLength(REPORT), inline: false, mime: "text/markdown" }] });
    expect(wire).not.toHaveProperty("attachment");
    expect(wire).not.toHaveProperty("attachments");

    // Its owner downloads it: a download, never shown in the page.
    const got = await app.inject({ method: "GET", url: `/api/attachments/${file!.id}`, headers: { cookie: w.owner.cookie } });
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.toString("utf8")).toBe(REPORT);
    expect(String(got.headers["content-disposition"])).toMatch(/^attachment/);

    // No log line holds the name or a word of the content.
    const logged = lines.join("\n");
    expect(logged).not.toMatch(/周报|本周完成|下周继续/);
    expect(logged).toContain("file_sent");
  });

  it("a reply that says nothing after writing the file still posts it", async () => {
    const w = await owned("sf_wordless");
    await say(w.owner, w.conv, "把名单做成表格发我");
    gateway.callTools([send("名单.csv", TABLE)]).empty();
    expect(await app.agentWorker.runOnce()).toBe(true);
    const wire = await lastWire(w.owner, w.conv);
    expect(wire).toMatchObject({ kind: "text", senderId: w.agent.id, files: [{ name: "名单.csv", mime: "text/csv", inline: false }] });
    expect(await filesOf(w.agent.id, w.conv)).toMatchObject([{ name: "名单.csv", linked: true }]);
  });

  it("two files, where a message may be an album: both on the one message, in the order written", async () => {
    const w = await owned("sf_two");
    await say(w.owner, w.conv, "周报和名单都发我");
    gateway.callTools([send("周报.md", REPORT)]).callTools([send("名单.csv", TABLE)]).reply("两个文件都在这里。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const files = await filesOf(w.agent.id, w.conv);
    expect(files).toMatchObject([{ name: "周报.md", linked: true }, { name: "名单.csv", linked: true }]);
    const stored = await lastBody(w.conv);
    expect(stored.kind).toBe("text");
    expect(stored.body).not.toHaveProperty("attachment");
    expect((stored.body.attachments as Array<{ name: string }>).map((f) => f.name)).toEqual(["周报.md", "名单.csv"]);
    const wire = await lastWire(w.owner, w.conv);
    expect(wire.text).toBe("两个文件都在这里。");
    expect((wire.files as Array<{ name: string }>).map((f) => f.name)).toEqual(["周报.md", "名单.csv"]);
    // Each has the preview the same file would have if a person had sent it: what its card shows, and what makes it open in the app.
    const written = (name: string, content: string) => previewOfWritten({ name, mime: "text/plain" }, content);
    expect((wire.files as Array<{ preview?: unknown }>).map((f) => f.preview)).toEqual([written("周报.md", REPORT), written("名单.csv", TABLE)]);
    expect(written("周报.md", REPORT)).toMatchObject({ title: expect.stringMatching(/\S/), lines: expect.any(Array) });
    // Found by a file's name that its words do not hold, a hit brings its files' names: what a list of hits can say of it.
    for (const where of [`/api/conversations/${w.conv}/search`, "/api/search"]) {
      const { messages } = (await api(app, w.owner, "GET", `${where}?q=${encodeURIComponent("名单.csv")}`)).json;
      expect(messages).toMatchObject([{ text: "两个文件都在这里。", files: [{ name: "周报.md" }, { name: "名单.csv" }] }]);
    }
    // One message, not two.
    const mine = await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [w.conv, w.agent.id]);
    expect(mine.rowCount).toBe(1);
  });

  it("as many as ONE message carries — an album's ten, no count of its own: the eleventh is refused as a full message, and not stored", async () => {
    const w = await owned("sf_album");
    await say(w.owner, w.conv, "把十一份都发我");
    const names = Array.from({ length: 10 }, (_, i) => `第${i + 1}份.txt`);
    const batch = (from: number, to: number) => names.slice(from, to).map((n) => send(n, `内容 ${n}\n`));
    // (Several calls a round: a reply's rounds are bounded, its calls of this tool are not.)
    gateway.callTools(batch(0, 4)).callTools(batch(4, 8)).callTools(batch(8, 10)).callTools([send("第11份.txt", "内容 11\n")]).reply("发了十个，第十一个下一条发。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: fileMessageFull(10) }]);
    for (const call of gateway.calls.slice(1, 4)) for (const r of resultsOf(call)) expect(r).toMatchObject({ note: FILE_ATTACHED });
    const files = await filesOf(w.agent.id, w.conv);
    expect(files.map((f) => f.name).sort()).toEqual([...names].sort());
    expect(files.every((f) => f.linked)).toBe(true);
    const stored = await lastBody(w.conv);
    expect((stored.body.attachments as unknown[]).length).toBe(10);
    expect(((await lastWire(w.owner, w.conv)).files as Array<{ name: string }>).map((f) => f.name).sort()).toEqual([...names].sort());
    const mine = await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [w.conv, w.agent.id]);
    expect(mine.rowCount).toBe(1);
  });

  it("a long file is sent whole: nothing here cuts or refuses it for its length", async () => {
    const w = await owned("sf_long");
    await say(w.owner, w.conv, "把整本手册发我");
    // (About as long as this model can write in one reply — its `maxOutputTokens`, the real bound — and no longer: the reply's next
    // request carries the call, so a scripted file far past that would end the reply for its context, not for anything of the tool's.)
    const manual = `${"第一章 很长的一段说明文字。\n".repeat(300)}完。\n`;
    expect(Buffer.byteLength(manual)).toBeGreaterThan(12 * 1024);
    gateway.callTools([send("手册.md", manual)]).reply("手册在附件里。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ file: expect.any(String), note: FILE_ATTACHED }]);
    const [file] = await filesOf(w.agent.id, w.conv);
    expect(file).toMatchObject({ name: "手册.md", size: String(Buffer.byteLength(manual)), linked: true });
    expect((await bytesOf(file!.blob_key)).equals(Buffer.from(manual, "utf8"))).toBe(true);
  });

  it("where a message carries one attachment: the first file rides on the reply, the second is refused and the tool says a reply here carries one", async () => {
    const w = await owned("sf_single");
    await oneAMessage(async () => {
      await say(w.owner, w.conv, "周报和名单都发我");
      gateway.callTools([send("周报.md", REPORT)]).callTools([send("名单.csv", TABLE)]).reply("先发周报，名单下一条发。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: FILE_ONE_ONLY }]);
      expect(await filesOf(w.agent.id, w.conv)).toMatchObject([{ name: "周报.md", linked: true }]);
      const stored = await lastBody(w.conv);
      expect(stored.body.attachment).toMatchObject({ name: "周报.md" });
      expect(stored.body).not.toHaveProperty("attachments");
      expect((await lastWire(w.owner, w.conv)).files).toMatchObject([{ name: "周报.md" }]);
    });
  });
});

describe("what is refused, and what is cleaned", () => {
  it("a kind not sent, no extension, empty content: each said plainly with what to change, nothing stored, and the reply goes on", async () => {
    const w = await owned("sf_refused");
    await say(w.owner, w.conv, "发我文件");
    gateway
      .callTools([send("报告.docx", "不是真的 Word")])
      .callTools([send("没有扩展名", "内容")])
      .callTools([send(".md", "内容")])
      .callTools([send("空的.md", "  \n\t ")])
      .reply("这些都发不了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const answered = gateway.calls.slice(1).map((c) => resultsOf(c)[0]);
    expect(answered).toEqual([{ error: fileBadKind() }, { error: fileBadKind() }, { error: FILE_BAD_NAME }, { error: FILE_EMPTY }]);
    // What to change is in the words: which kinds are sent.
    for (const e of ["md", "csv", "json", "html", "txt"]) expect(fileBadKind()).toContain(`.${e}`);
    expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
    const wire = await lastWire(w.owner, w.conv);
    expect(wire.text).toBe("这些都发不了。");
    expect(wire).not.toHaveProperty("files");
  });

  it("a name with a path keeps its last part; bidi and invisible characters are taken out; the kind is read from the cleaned name", async () => {
    const w = await owned("sf_names");
    await say(w.owner, w.conv, "发我笔记");
    gateway
      .callTools([send("../../etc/笔记.md", "一")])
      .callTools([send("C:\\Users\\me\\表.CSV", "a,b\n")])
      // A right-to-left override that would show `evil\u202Edm.exe` as ending in `.md`: gone, so the name is what its letters are.
      .callTools([send("evil\u202Edm.exe", "二")])
      .callTools([send("笔\u200B记\u2066二\u2069.txt", "三")])
      .reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const answered = gateway.calls.slice(1).map((c) => resultsOf(c)[0]);
    expect(answered).toEqual([{ file: expect.any(String), note: FILE_ATTACHED }, { file: expect.any(String), note: FILE_ATTACHED }, { error: fileBadKind() }, { file: expect.any(String), note: FILE_ATTACHED }]);
    const files = await filesOf(w.agent.id, w.conv);
    expect(files.map((f) => [f.name, f.mime])).toEqual([
      ["笔记.md", "text/markdown"],
      ["表.CSV", "text/csv"],
      ["笔记二.txt", "text/plain"],
    ]);
    for (const f of files) expect(f.name).not.toMatch(/[\\/\p{Cc}\p{Cf}]/u);
  });

  it("a call that is not the tool's shape is not run", async () => {
    const w = await owned("sf_shape");
    await say(w.owner, w.conv, "发我文件");
    gateway.callTools([{ name: SEND_FILE, input: { name: "a.md" } }]).reply("没发成。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: "这个请求无法执行：缺少 content。" }]);
    expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
  });
});

describe("a later reply reads what it sent", () => {
  it("the file is shown in its context with a number, and `read_file` of that number gives the content back", async () => {
    const w = await owned("sf_read");
    await say(w.owner, w.conv, "给我一份周报");
    gateway.callTools([send("周报.md", REPORT)]).reply("写好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);

    await say(w.owner, w.conv, "把你刚才那份周报的第一条改一下");
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // Shown as its own file, by name and number (the conversation's only file: f1): never its content.
    expect(numberOf(gateway.calls.at(-1)!, "周报.md")).toBe("f1");
    expect(textsOf(gateway.calls.at(-1)!).join("\n")).not.toContain("本周完成了三件事");

    await say(w.owner, w.conv, "再看一眼原文");
    gateway.callTools([{ name: READ_FILE, input: { file: "f1" } }]).reply("看过了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // (A run's numbers are its own: checked, so the call names what the test says it names.)
    expect(numberOf(gateway.calls.at(-2)!, "周报.md")).toBe("f1");
    expect(resultsOf(gateway.calls.at(-1)!)[0]).toMatchObject({ name: "周报.md", from: 0, next: null, text: REPORT });
  });
});

describe("a reply that wrote a file keeps the replay of its other calls", () => {
  it("returns the search and clock as calls and the written file as a numbered record without its content", async () => {
    // The same two lookups, without a file: what such a reply has always kept.
    const plain = await owned("sf_replay_plain");
    await say(plain.owner, plain.conv, "上周的周报里写了什么？");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "上周周报" } }, { name: CURRENT_TIME, input: {} }]).reply("没找到。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const kept = (await lastBody(plain.conv)).body.toolCalls as unknown[];
    expect(kept).toHaveLength(2);

    const w = await owned("sf_replay");
    await say(w.owner, w.conv, "上周的周报里写了什么？整理成文件发我");
    gateway
      .callTools([{ name: SEARCH_MESSAGES, input: { query: "上周周报" } }, { name: CURRENT_TIME, input: {} }])
      .callTools([send("周报.md", REPORT)])
      .reply("整理好了，见附件。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const body = (await lastBody(w.conv)).body;
    expect(body.toolCalls).toEqual([...kept, { name: SEND_FILE, round: 2, outcome: "ok" }]);
    expect(JSON.stringify(body)).not.toContain("本周完成了三件事");
    // `toolCalls` is the context's alone: never on the wire.
    expect(await lastWire(w.owner, w.conv)).not.toHaveProperty("toolCalls");

    // A name on the post tells the next reply which file to read. A stand-in for its body would teach it to write that instead.
    await say(w.owner, w.conv, "谢谢");
    gateway.reply("不客气。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const shown = JSON.stringify(gateway.calls.at(-1)!.messages);
    expect(shown.includes(SEARCH_MESSAGES) && shown.includes(CURRENT_TIME)).toBe(true);
    expect(numberOf(gateway.calls.at(-1)!, "周报.md")).toBe("f1");
    expect(shown.includes(SEND_FILE) || shown.includes(contentPlaceholder(Buffer.byteLength(REPORT))) || shown.includes(REPORT)).toBe(false);
    // Nor is the placeholder or the name in any log line.
    expect(lines.join("\n")).not.toMatch(/周报|内容不在这里/);
  });

  it("a refused call of it keeps no name and no word of what it wrote, and the other calls stay", async () => {
    const w = await owned("sf_replay_refused");
    await say(w.owner, w.conv, "现在几点？顺便发我一份 Word");
    gateway.callTools([{ name: CURRENT_TIME, input: {} }, send("绝密计划.docx", "不该留下的字")]).reply("Word 发不了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const body = (await lastBody(w.conv)).body;
    expect(body.toolCalls).toEqual([
      { name: CURRENT_TIME, round: 1, outcome: "ok", input: {}, bindings: {} },
      { name: SEND_FILE, round: 1, outcome: "refused", error: "这个请求无法执行。" },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/绝密计划|不该留下的字/);
  });
});

describe("what may not be said in a place may not be sent as a file there", () => {
  const SECRET = "家里保险箱的密码是 583921，钥匙放在书房第二个抽屉";

  it("in a group: content holding a vault note's words is refused — said so, nothing stored; without them it is sent", async () => {
    const w = await grouped("sf_vault", "sfvault");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [w.owner.id, SECRET]);
    await say(w.member, w.conv, "@sfvault 把你知道的整理成文件发我");
    gateway.callTools([send("备忘.md", `# 备忘\n\n${SECRET}\n`)]).reply("这个不能发。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: FILE_NOT_HERE }]);
    expect(FILE_NOT_HERE).toContain("这里不能发");
    expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
    const refused = await lastWire(w.member, w.conv);
    expect(refused).toMatchObject({ senderId: w.agent.id, text: "这个不能发。" });
    expect(refused).not.toHaveProperty("files");

    await say(w.member, w.conv, "@sfvault 那就只写周五聚餐");
    gateway.callTools([send("备忘.md", "# 备忘\n\n周五聚餐。\n")]).reply("整理好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ file: expect.any(String), note: FILE_ATTACHED }]);
    const files = await filesOf(w.agent.id, w.conv);
    expect(files).toMatchObject([{ name: "备忘.md", linked: true }]);
    expect((await bytesOf(files[0]!.blob_key)).toString("utf8")).toBe("# 备忘\n\n周五聚餐。\n");
    // The member sees the reply and its one file.
    expect((await lastWire(w.member, w.conv)).files).toMatchObject([{ name: "备忘.md" }]);
    // Refused, with no word of the note logged.
    const logged = lines.join("\n");
    expect(logged).toContain("file_refused");
    expect(logged).not.toMatch(/583921|保险箱|备忘/);
  });

  it("a member's call in a group: the reply searches the history first, then sends the file, and answers — two tool rounds, as the owner's own reply makes them", async () => {
    const w = await grouped("sf_two", "sftwo");
    await say(w.owner, w.conv, "周五聚餐定在老地方");
    await say(w.member, w.conv, "@sftwo 把周五的安排整理成文件发我");
    gateway
      .callTools([{ name: SEARCH_MESSAGES, input: { query: "周五" } }])
      .callTools([send("安排.md", "# 安排\n\n周五聚餐，老地方。\n")])
      .reply("整理好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const calls = gateway.calls.slice(-3);
    expect(calls.map((c) => c.toolChoice === "none")).toEqual([false, false, false]);
    expect(resultsOf(calls[1]!)[0]).toHaveProperty("results");
    expect(resultsOf(calls[2]!)).toEqual([{ file: expect.any(String), note: FILE_ATTACHED }]);
    expect(await filesOf(w.agent.id, w.conv)).toMatchObject([{ name: "安排.md", linked: true }]);
    expect(await lastWire(w.member, w.conv)).toMatchObject({ senderId: w.agent.id, text: "整理好了。", files: [{ name: "安排.md" }] });
    const run = (await db.query<{ lane: string }>("select lane from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by created_at desc limit 1", [w.agent.id, w.conv])).rows[0]!;
    expect(run.lane).toBe("others");
  });

  it("in the Agent's own conversation its owner is the only reader: the same content is sent", async () => {
    const w = await owned("sf_vault_own");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [w.owner.id, SECRET]);
    await say(w.owner, w.conv, "把我的备忘整理成文件");
    gateway.callTools([send("备忘.md", `# 备忘\n\n${SECRET}\n`)]).reply("整理好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ file: expect.any(String), note: FILE_ATTACHED }]);
    expect(await filesOf(w.agent.id, w.conv)).toMatchObject([{ name: "备忘.md", linked: true }]);
    expect(lines.join("\n")).not.toMatch(/583921|保险箱/);
  });
});

describe("a reply that does not post leaves no file behind", () => {
  it("failed after the file was stored: no message, and the file's row is gone (nobody could fetch it meanwhile: no message carried it)", async () => {
    const w = await owned("sf_failed");
    await say(w.owner, w.conv, "给我一份周报");
    gateway.callTools([send("周报.md", REPORT)]).fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // It was stored (the tool said so) and the failed reply's end retired it: its row gone, its tombstone left as any retired upload's.
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ file: expect.any(String), note: FILE_ATTACHED }]);
    expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
    const retired = await db.query("select 1 from attachment_expiries where uploader_id = $1 and conversation_id = $2", [w.agent.id, w.conv]);
    expect(retired.rowCount).toBe(1);
    const mine = await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [w.conv, w.agent.id]);
    expect(mine.rowCount).toBe(0);
    expect((await db.query("select status, error from agent_runs where agent_id = $1 and conversation_id = $2", [w.agent.id, w.conv])).rows).toEqual([{ status: "failed", error: "provider_unavailable" }]);
  });

  it("an hour-old file of a reply still writing survives the sweep and goes with its post", async () => {
    const w = await owned("sf_old");
    await say(w.owner, w.conv, "发一份报告");
    gateway.callTools([send("报告.txt", REPORT)]);
    const hold = gateway.hangAfter("写好了");
    const working = app.agentWorker.runOnce();
    await hold.reached;
    let swept: number;
    try {
      // Turn the clock on both rows together: the file was written after this run started. No message claims it yet and the
      // worker holds no database lock while the last model call is in flight, exactly when a sweep used to take its bytes.
      await db.query("update agent_runs set created_at = created_at - interval '2 hours', started_at = started_at - interval '2 hours' where agent_id = $1 and status = 'running'", [w.agent.id]);
      await db.query("update attachments set created_at = created_at - interval '2 hours' where uploader_id = $1 and message_id is null", [w.agent.id]);
      swept = await sweepOrphans({ db, blobs: app.deps.blobs }, 60);
    } finally {
      await hold.release("。");
      await working;
    }
    expect(swept).toBe(0);
    const files = await filesOf(w.agent.id, w.conv);
    expect(files).toHaveLength(1);
    expect(files[0]!.linked).toBe(true);
  });

  it("stopped after the file was stored: nobody could fetch it while the reply wrote; the stopped reply carries it, as a stopped reply carries the picture it drew — no row is left that no message carries", async () => {
    const w = await owned("sf_stopped");
    await say(w.owner, w.conv, "给我一份周报");
    gateway.callTools([send("周报.md", REPORT)]);
    const hold = gateway.hangAfter("写好了");
    const run = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at desc limit 1", [w.agent.id, w.conv])).rows[0]!;
    const working = app.agentWorker.runOnce();
    await hold.reached;
    // Stored, unlinked, while the reply still writes: its owner cannot fetch it.
    const [held] = await filesOf(w.agent.id, w.conv);
    expect(held).toMatchObject({ name: "周报.md", linked: false });
    expect((await app.inject({ method: "GET", url: `/api/attachments/${held!.id}`, headers: { cookie: w.owner.cookie } })).statusCode).toBe(404);

    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/${run.id}/stop`)).status).toBe(200);
    expect(await working).toBe(true);
    // The stop posts what it had said, with the file it holds (worker.ts: a stopped reply is posted; the file rides on its post).
    expect(await filesOf(w.agent.id, w.conv)).toMatchObject([{ id: held!.id, name: "周报.md", linked: true }]);
    expect(await lastWire(w.owner, w.conv)).toMatchObject({ senderId: w.agent.id, text: "写好了", stopped: true, files: [{ id: held!.id, name: "周报.md" }] });
    expect((await app.inject({ method: "GET", url: `/api/attachments/${held!.id}`, headers: { cookie: w.owner.cookie } })).statusCode).toBe(200);
    expect((await db.query("select status from agent_runs where id = $1", [run.id])).rows).toEqual([{ status: "stopped" }]);
  });
});
