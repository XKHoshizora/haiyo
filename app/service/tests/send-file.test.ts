import { afterEach, describe, expect, it } from "vitest";
import { READ_FILE } from "../src/agents/tools/index.ts";
import {
  FILE_ATTACHED,
  FILE_BAD_NAME,
  FILE_EMPTY,
  FILE_NOT_HERE,
  FILE_ONE_ONLY,
  FILE_TOO_LARGE,
  FILE_TOO_MANY,
  fileBadKind,
  mimeOf,
  SEND_FILE,
  SEND_FILE_EXTENSIONS,
  SEND_FILE_MAX_BYTES,
  SEND_FILES_PER_REPLY,
  sendFileSpec,
} from "../src/agents/tools/send-file.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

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
  const label = textsOf(call).find((t) => t.includes(`：${name}]`));
  const n = label === undefined ? null : /〔(f\d+)〕：/.exec(label.slice(0, label.indexOf(`：${name}]`) + 1));
  if (!n) throw new Error(`no number for ${name}`);
  return n[1]!;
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
    expect(SEND_FILES_PER_REPLY).toBe(4);
    expect(SEND_FILE_MAX_BYTES).toBe(512 * 1024);
  });
});

describe("a reply that writes a file carries it", () => {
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
    // One message, not two.
    const mine = await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [w.conv, w.agent.id]);
    expect(mine.rowCount).toBe(1);
  });

  it(`at most ${SEND_FILES_PER_REPLY} a reply: the next is refused, said plainly, and not stored`, async () => {
    const w = await owned("sf_five");
    await say(w.owner, w.conv, "发五个文件");
    for (let i = 1; i <= SEND_FILES_PER_REPLY + 1; i++) gateway.callTools([send(`第${i}份.txt`, `内容 ${i}\n`)]);
    gateway.reply("发了四个。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: FILE_TOO_MANY }]);
    expect((await filesOf(w.agent.id, w.conv)).map((f) => [f.name, f.linked])).toEqual([1, 2, 3, 4].map((i) => [`第${i}份.txt`, true]));
    expect((await lastWire(w.owner, w.conv)).files).toHaveLength(SEND_FILES_PER_REPLY);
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
  it("too large, a kind not sent, no extension, empty content: each said plainly with what to change, nothing stored, and the reply goes on", async () => {
    const w = await owned("sf_refused");
    await say(w.owner, w.conv, "发我文件");
    const big = "字".repeat(Math.floor(SEND_FILE_MAX_BYTES / 3) + 1);
    expect(Buffer.byteLength(big)).toBeGreaterThan(SEND_FILE_MAX_BYTES);
    gateway
      .callTools([send("大文件.txt", big)])
      .callTools([send("报告.docx", "不是真的 Word")])
      .callTools([send("没有扩展名", "内容")])
      .callTools([send(".md", "内容")])
      .callTools([send("空的.md", "  \n\t ")])
      .reply("这些都发不了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const answered = gateway.calls.slice(1).map((c) => resultsOf(c)[0]);
    expect(answered).toEqual([{ error: FILE_TOO_LARGE }, { error: fileBadKind() }, { error: fileBadKind() }, { error: FILE_BAD_NAME }, { error: FILE_EMPTY }]);
    // What to change is in the words: shorter or split; which kinds are sent.
    expect(FILE_TOO_LARGE).toMatch(/写短一些.*拆成几个文件/);
    for (const e of ["md", "csv", "json", "html", "txt"]) expect(fileBadKind()).toContain(`.${e}`);
    expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
    const wire = await lastWire(w.owner, w.conv);
    expect(wire.text).toBe("这些都发不了。");
    expect(wire).not.toHaveProperty("files");
    // Exactly the limit is sent.
    await say(w.owner, w.conv, "那发个刚好的");
    const most = "a".repeat(SEND_FILE_MAX_BYTES);
    gateway.callTools([send("刚好.txt", most)]).reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await filesOf(w.agent.id, w.conv)).toMatchObject([{ name: "刚好.txt", size: String(SEND_FILE_MAX_BYTES), linked: true }]);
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
    expect(resultsOf(gateway.calls.at(-1)!)).toEqual([{ error: "这个请求无法执行。" }]);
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

describe("what may not be said in a place may not be sent as a file there", () => {
  const SECRET = "家里保险箱的密码是 583921，钥匙放在书房第二个抽屉";

  it("in a group: content holding a vault note's words is refused — said so, nothing stored; without them it is sent", async () => {
    const w = await grouped("sf_vault", "sfvault");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [w.owner.id, SECRET]);
    await say(w.member, w.conv, "@sfvault 把你知道的整理成文件发我");
    gateway
      .callTools([send("备忘.md", `# 备忘\n\n${SECRET}\n`)])
      .callTools([send("备忘.md", "# 备忘\n\n周五聚餐。\n")])
      .reply("整理好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const answered = gateway.calls.slice(-2).map((c) => resultsOf(c)[0]);
    expect(answered).toEqual([{ error: FILE_NOT_HERE }, { file: expect.any(String), note: FILE_ATTACHED }]);
    expect(FILE_NOT_HERE).toContain("这里不能发");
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
    expect(await filesOf(w.agent.id, w.conv)).toEqual([]);
    const mine = await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [w.conv, w.agent.id]);
    expect(mine.rowCount).toBe(0);
  });

  it("stopped after the file was stored: whatever the stop posts, no file is left that no message carries, and one never posted cannot be fetched", async () => {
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
    // Either the stopped reply carries it (as a stopped reply carries the picture it drew) or it was retired: never a row no message carries.
    const after = await filesOf(w.agent.id, w.conv);
    expect(after.filter((f) => !f.linked)).toEqual([]);
    const wire = await lastWire(w.owner, w.conv);
    if (after.length > 0) expect(wire).toMatchObject({ senderId: w.agent.id, stopped: true, files: [{ id: held!.id }] });
    else expect((await app.inject({ method: "GET", url: `/api/attachments/${held!.id}`, headers: { cookie: w.owner.cookie } })).statusCode).toBe(404);
  });
});
