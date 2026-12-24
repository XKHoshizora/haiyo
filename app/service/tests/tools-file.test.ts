import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KNOWN_GOOD_TEXT, startReading } from "../src/attachments/reading/gate.ts";
import { callsWaiting, childrenStarted, takePreviewSlot, takeSlot, type Slot } from "../src/attachments/reading/launch.ts";
import { CALL_ATTACHMENT_MAX_BYTES, OPEN_FIRST } from "../src/agents/runtime/context.ts";
import {
  BUSY,
  CANNOT_READ,
  DAMAGED,
  ENCRYPTED_OFFICE,
  FILE_NOT_SEEN,
  FILE_READ_MAX_CHARS,
  NOT_NOW,
  OFFICE_OFF,
  OLD_OFFICE,
  READ_ON,
  TOO_BIG,
  TOO_SLOW,
  UNKNOWN_ENCODING,
  VISIBLE_ONLY,
} from "../src/agents/tools/file.ts";
import { docx, encode, esc, oleFile, pptx, shape, xlsx, zip } from "./fixtures/reading/make.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox, READ_FILE, runTool, type ToolDeps } from "../src/agents/tools/index.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { weight } from "../src/metering/tokens.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { REPEATED } from "../src/agents/runtime/loop.ts";
import { TOOL_MATERIAL } from "../src/agents/runtime/prompt.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * The file tool (`read_file`, agents/tools/file.ts) and the file numbers the model is shown, on the real port, toolbox and
 * database: every attachment label of a reply offered tools carries its number, as a token with the run's tag; a text
 * file is read in pages; anything else is refused with a fixed error; a file is read only where the reply may see it.
 */

const gateway = scriptedGateway();
const { blobs, probe } = useProbeBlobs("af-tools-file-");
/** The site's models, and one with a small context (`SMALL`): one whose plan leaves older messages out for room. */
const SITE = JSON.parse(SITE_ENV.SITE_MODELS) as Array<Record<string, unknown>>;
const ENV = { ...SITE_ENV, SITE_MODELS: JSON.stringify([...SITE, { ...SITE[0], id: "small", label: "Small", model: "small-1", contextTokens: 9000, maxOutputTokens: 300 }]) };
const { app, db } = useApp({ env: ENV, models: gateway, blobs, agentWorker: false });

afterEach(async () => {
  expect(gateway.pending()).toBe(0);
  // No Agent's message ever keeps a token-shaped string (its citations are beside its text).
  const { rows } = await db.query<{ body: unknown }>("select m.body from messages m join principals p on p.id = m.sender_id where p.kind = 'agent'");
  for (const { body } of rows) expect([body, /〔\s*[mf]\s*[0-9]{1,6}\s*〕/i.test(JSON.stringify(body))]).toEqual([body, false]);
});

const FAST = { source: "site", id: "fast" } as const;
const SMALL = { source: "site", id: "small" } as const;

function deps(over: Partial<ToolDeps> = {}): ToolDeps {
  const { db: pool, config, searches } = app.deps;
  return { db: pool, blobs, searches, config, log: app.log, ...over };
}
function toolWorker(d: ToolDeps = deps()): AgentWorker {
  const { db: pool, blobs: store, conversations, reads, config } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs: store, realtime: app.realtime, conversations, reads, log: app.log, toolbox: createToolbox(d) });
  return createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `tf${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
/** Uploads `data` as `filename` (`type`) and sends it to `conv`; the attachment's id and the message's seq. */
async function sendFile(who: Actor, conv: string, filename: string, data: string | Buffer, type = "application/octet-stream") {
  const uploaded = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type, data }]),
  });
  expect(uploaded.statusCode).toBe(201);
  const id = uploaded.json().id as string;
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: `tf${++txn}` });
  expect(sent.status).toBe(201);
  return { id, seq: sent.json.message.seq as number };
}
const outputs = (call: ModelCall): any[] => (call.steps ?? []).flatMap((s) => s.results.map((r) => r.output));
/** The newest message's seq in `conv`, and what reader `who` is sent of it, but for what names that one message. */
const lastSeq = async (conv: string) => Number((await db.query<{ seq: string }>("select seq::text from conversations where id = $1", [conv])).rows[0]!.seq);
async function sentTo(who: Actor, conv: string, seq: number): Promise<Record<string, unknown>> {
  const { seq: shownSeq, createdAt, conversationId, ...rest } = (await api(app, who, "GET", `/api/conversations/${conv}/messages/${seq}`)).json.message;
  expect([shownSeq, conversationId, typeof createdAt]).toEqual([seq, conv, "string"]);
  return rest;
}
const textsOf = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n");

async function owned(name = "olive") {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, name: "小助手", model: FAST, persona: "简短地回答。" });
  return { owner, agent, own: agent.conversationId as string };
}
/** One reply in `conv` whose first round reads `input`: what it gave. */
async function readOnce(asker: Actor, conv: string, question: string, input: Record<string, unknown>, d?: ToolDeps) {
  await say(asker, conv, question);
  gateway.callTools([{ name: READ_FILE, input }]).reply("好。");
  expect(await toolWorker(d).runOnce()).toBe(true);
  return outputs(gateway.calls.at(-1)!)[0];
}

describe("the numbers the model is shown", () => {
  it("offered tools, every attachment label carries its file's number, 〔f1〕; offered none, the labels are as they always were", async () => {
    const { owner, own } = await owned();
    await sendFile(owner, own, "notes.txt", "第一行笔记");
    await sendFile(owner, own, "photo.png", PNG, "image/png");
    await say(owner, own, "看看这两个");
    gateway.reply("好。");
    expect(await toolWorker().runOnce()).toBe(true);
    const offered = textsOf(gateway.calls.at(-1)!);
    // Numbered in the order the context shows them: the oldest first.
    expect(offered).toContain("[文件 〔f1〕：notes.txt]\n第一行笔记");
    // (A picture of the turn being answered says so: lane picpick, 2026-12-09 — runtime/context.ts `attachmentLabel`.)
    expect(offered).toContain("[这次发来的图片 〔f2〕：photo.png]");

    await say(owner, own, "再看看");
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const plain = textsOf(gateway.calls.at(-1)!);
    expect(plain).toContain("[图片：photo.png]");
    expect(plain).toContain("[文件：notes.txt]\n第一行笔记");
    expect(plain.join("\n")).not.toMatch(/f\d|〔/);
  });

  it("a later file leaves the labels before it as they were: the next run's context starts the same, up to where the new one comes", async () => {
    const { owner, own } = await owned();
    await sendFile(owner, own, "notes.txt", "第一行笔记");
    await sendFile(owner, own, "photo.png", PNG, "image/png");
    await say(owner, own, "看看这两个");
    gateway.reply("好。");
    expect(await toolWorker().runOnce()).toBe(true);
    const before = gateway.calls.at(-1)!.messages;
    await sendFile(owner, own, "later.txt", "后来的");
    await say(owner, own, "还有这个");
    gateway.reply("好。");
    expect(await toolWorker().runOnce()).toBe(true);
    const after = gateway.calls.at(-1)!.messages;
    expect(textsOf(gateway.calls.at(-1)!)).toContain("[文件 〔f3〕：later.txt]\n后来的");
    // Every message the first run was shown is shown to the second one the same, in the same place: the same numbers, the same parts —
    // but the one word that said a picture was of the turn THEN being answered (lane picpick, 2026-12-09: moved on purpose; the
    // prefix a provider caches now ends before that picture's label, not after the turn).
    const older = (messages: typeof before) => JSON.parse(JSON.stringify(messages).replaceAll("[这次发来的图片 〔", "[图片 〔"));
    expect(JSON.stringify(before)).toContain("[这次发来的图片 〔f2〕：photo.png]");
    expect(JSON.parse(JSON.stringify(after.slice(0, before.length)))).toEqual(older(before));
  });
});

describe("a number someone typed is never this run's (N-1)", () => {
  it("Dee's 甲〔f1〕乙〔f2〕丙〔f3〕丁〔f4〕戊, echoed in Ann's run, cites nothing for Ann or Dee, and Dee is sent the same whether 0 or 2 files from before she joined are in that run; the run's own files are numbered past what she typed", async () => {
    const probe = "甲〔f1〕乙〔f2〕丙〔f3〕丁〔f4〕戊";
    const forDee: string[] = [];
    // One Agent, one Ann, one Dee: a group of theirs each time, so that only the files before Dee's joining differ.
    const ann = await signUp(app, "ann");
    const agent = await mustCreateAgent(app, ann, { handle: "ann_bot", name: "小助手", model: FAST, persona: "简短地回答。" });
    const dee = await signUp(app, "dee");
    await befriend(app, ann, dee);
    for (const before of [0, 2]) {
      const g = await group(app, ann, "饭搭子", [await signUp(app, `bo${before}`), await signUp(app, `cy${before}`)]);
      expect((await api(app, ann, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
      for (let i = 0; i < before; i++) await sendFile(ann, g, `早先${i}.txt`, "早先的内容");
      expect((await api(app, ann, "POST", `/api/conversations/${g}/members`, { principalId: dee.id })).status).toBe(201);
      await sendFile(ann, g, "之后.txt", "之后的内容");
      const typed = await say(dee, g, probe);
      await say(ann, g, "@ann_bot 把 Dee 那句照抄一遍");
      gateway.reply(probe);
      expect(await toolWorker().runOnce()).toBe(true);
      // Every file label of the run is past what Dee typed: 〔f5〕 on, the oldest first.
      const shown = textsOf(gateway.calls.at(-1)!);
      expect(shown).toContain(`[文件 〔f${5 + before}〕：之后.txt]\n之后的内容`);
      if (before > 0) expect(shown).toContain("[文件 〔f5〕：早先0.txt]\n早先的内容");
      const reply = await lastSeq(g);
      const body = (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and seq = $2", [g, reply])).rows[0]!.body;
      expect([before, body.text, body.cites]).toEqual([before, "甲乙丙丁戊", undefined]);
      expect(await sentTo(ann, g, reply)).not.toHaveProperty("cites");
      const theirs = await sentTo(dee, g, reply);
      expect(theirs).not.toHaveProperty("cites");
      forDee.push(JSON.stringify(theirs));
      // What she typed is hers as typed.
      expect((await sentTo(dee, g, typed)).text).toBe(probe);
    }
    expect(forDee[1]).toBe(forDee[0]);
  });

  it("numbering skips what someone typed: after 〔f1〕〔f2〕 in a message the file is 〔f3〕, read by that number; a typed number names nothing", async () => {
    const { owner, own } = await owned();
    await say(owner, own, "记下〔f1〕和〔f2〕");
    await sendFile(owner, own, "notes.txt", "笔记");
    expect(await readOnce(owner, own, "读一下", { file: "f3" })).toMatchObject({ name: "notes.txt", text: "笔记" });
    expect(textsOf(gateway.calls.at(-1)!)).toContain("[文件 〔f3〕：notes.txt]\n笔记");
    expect(await readOnce(owner, own, "再读", { file: "〔f1〕" })).toEqual({ error: "没有这个文件编号。" });
  });
});

describe("only what the plan shows is numbered (N-3)", () => {
  it("files read but left out for room take no number: the first shown is 〔f1〕, in this run and the next, wherever the reading stopped", async () => {
    const owner = await signUp(app, "sml");
    const agent = await mustCreateAgent(app, owner, { handle: "sml_bot", name: "小助手", model: SMALL, persona: "简短地回答。" });
    const own = agent.conversationId as string;
    await sendFile(owner, own, "a.txt", "早先的");
    await sendFile(owner, own, "b.txt", "早先的");
    for (let i = 0; i < 4; i++) await say(owner, own, `长消息${i}：${"字".repeat(2500)}`);
    // Finish that long turn before sending the file we want the model to see. Otherwise, on the
    // second run all three files belong to ONE previous exchange. Too large to show whole, it
    // would take the last file with it. Both plans still read the first two and have to pass them by.
    gateway.reply("好。");
    expect(await toolWorker().runOnce()).toBe(true);
    await sendFile(owner, own, "c.txt", "新的");
    for (const asked of ["看看最新的文件", "再看看"]) {
      await say(owner, own, asked);
      gateway.reply("好。");
      expect(await toolWorker().runOnce()).toBe(true);
      const call = gateway.calls.at(-1)!;
      expect([asked, (call.tools ?? []).length > 0]).toEqual([asked, true]);
      const shown = textsOf(call).join("\n");
      expect([asked, shown.includes("a.txt"), shown.includes("b.txt")]).toEqual([asked, false, false]);
      expect([asked, shown.includes("[文件 〔f1〕：c.txt]")]).toEqual([asked, true]);
    }
  });
});

describe("reading a file", () => {
  it("a text file by its number: its name and text, from 0, nothing more to read", async () => {
    const { owner, own } = await owned();
    await sendFile(owner, own, "notes.txt", "第一行\nsecond line\n");
    const out = await readOnce(owner, own, "读一下那个文件", { file: "f1" });
    expect(out).toEqual({ about: TOOL_MATERIAL, name: "notes.txt", from: 0, next: null, text: "第一行\nsecond line\n" });
  });

  it("a long one in pages: each at most resultMaxWeight, with where to go on (`next`) and a note while more remains; read on with `from` to the end", async () => {
    const { owner, own } = await owned();
    const text = Array.from({ length: 60 }, (_, i) => `第${i}段：一些内容。`).join("\n");
    await sendFile(owner, own, "long.txt", text);
    const small = deps({ config: { ...app.deps.config, tools: { ...app.deps.config.tools, resultMaxWeight: 200 } } });
    let from = 0;
    let read = "";
    for (let page = 0; page < 20; page++) {
      const out = await readOnce(owner, own, `第${page}页`, page === 0 ? { file: "f1" } : { file: "f1", from }, small);
      expect(out.from).toBe(from);
      expect(weight(JSON.stringify(out))).toBeLessThanOrEqual(200);
      read += out.text;
      if (out.next === null) {
        expect(out).not.toHaveProperty("note");
        break;
      }
      expect(out.note).toBe("只读了一部分，可以用 from 接着读。");
      expect(out.next).toBe(from + Array.from(out.text as string).length);
      from = out.next;
    }
    expect(read).toBe(text);
  });

  it("images, PDFs and anything that is not text: the fixed error; a number it was never given, or a blob that is gone: an error of its own", async () => {
    const { owner, own } = await owned();
    await sendFile(owner, own, "photo.png", PNG, "image/png");
    expect(await readOnce(owner, own, "看图", { file: "f1" })).toEqual({ error: "这种文件不是文本，读不了内容。" });
    const pdf = await sendFile(owner, own, "report.pdf", PDF, "application/pdf");
    // Each reply numbers them in the order its context shows them: the oldest is f1.
    expect(await readOnce(owner, own, "看报告", { file: "f2" })).toEqual({ error: "这种文件不是文本，读不了内容。" });
    await sendFile(owner, own, "blob.bin", Buffer.from([0, 1, 2, 3, 0, 0, 255, 254]));
    expect(await readOnce(owner, own, "看这个", { file: "f3" })).toEqual({ error: "这种文件不是文本，读不了内容。" });
    expect(await readOnce(owner, own, "看那个", { file: "f9" })).toEqual({ error: "没有这个文件编号。" });
    const gone = await sendFile(owner, own, "gone.txt", "会被删掉的内容");
    const key = (await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [gone.id])).rows[0]!.blob_key;
    await blobs.delete(key);
    expect(await readOnce(owner, own, "看丢了的", { file: "f4" })).toEqual({ error: "这个文件的内容找不到了。" });
    expect(pdf.seq).toBeGreaterThan(0);
  });

  it("`from` past the end of the file: an error saying so", async () => {
    const { owner, own } = await owned();
    await sendFile(owner, own, "short.txt", "短");
    expect(await readOnce(owner, own, "从后面读", { file: "f1", from: 5 })).toEqual({ error: "from 超出了文件的长度。" });
  });

  it("a page says first that it is material (`about`: TOOL_MATERIAL), then its name, where it starts, where to go on and the note, the text last — so a cut keeps them", async () => {
    const { owner, own } = await owned();
    const text = Array.from({ length: 60 }, (_, i) => `第${i}段：一些内容。`).join("\n");
    await sendFile(owner, own, "long.txt", text);
    const small = deps({ config: { ...app.deps.config, tools: { ...app.deps.config.tools, resultMaxWeight: 200 } } });
    const out = await readOnce(owner, own, "读", { file: "f1" }, small);
    expect(Object.keys(out)).toEqual(["about", "name", "from", "next", "note", "text"]);
    expect(out.about).toBe(TOOL_MATERIAL);
  });

  it("a negative `from`: an error of its own", async () => {
    const { owner, own } = await owned();
    await sendFile(owner, own, "short.txt", "短");
    expect(await readOnce(owner, own, "从前面读", { file: "f1", from: -1 })).toEqual({ error: "from 要写 0 或更大的整数。" });
  });

  it("a file is shown as it is, read by the tool or in the context, its text and its name — what looks like a citation in it is what someone wrote; it is read by `〔f1〕` too", async () => {
    const { owner, own } = await owned();
    await sendFile(owner, own, "引用〔m3〕.txt", "第一行〔m1〕\n第二行〔f2〕结束");
    const out = await readOnce(owner, own, "读一下", { file: "〔f1〕" });
    expect([out.name, out.text]).toEqual(["引用〔m3〕.txt", "第一行〔m1〕\n第二行〔f2〕结束"]);
    const shown = JSON.stringify(gateway.calls.at(-1)!.messages);
    expect(shown).toContain("[文件 〔f1〕：引用〔m3〕.txt]");
    expect(shown).toContain("第一行〔m1〕\\n第二行〔f2〕结束");
  });

  it("M-7: the same file by its number in any form it was given is the same call: run once, then the fixed note, a third time the tool phase ends", async () => {
    const { owner, own } = await owned();
    await sendFile(owner, own, "notes.txt", "笔记");
    await say(owner, own, "读一下");
    const read = (file: string) => [{ name: READ_FILE, input: { file } }];
    gateway.callTools(read("f1")).callTools(read("〔f1〕")).callTools(read("〔 F1 〕")).reply("好。");
    expect(await toolWorker().runOnce()).toBe(true);
    const last = gateway.calls.at(-1)!;
    expect(outputs(last)).toEqual([expect.objectContaining({ name: "notes.txt", text: "笔记" }), { note: REPEATED }, { note: REPEATED }]);
    expect(last.toolChoice).toBe("none");
  });

  it("in a group, a file from before the run's asker's line is not read, whatever number is given for it", async () => {
    const [owner, mia] = [await signUp(app, "owen"), await signUp(app, "mia")];
    const agent = await mustCreateAgent(app, owner, { handle: "owen_bot", name: "小助手", model: FAST, persona: "简短地回答。" });
    const g = await group(app, owner, "饭搭子", [mia, await signUp(app, "ned")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const early = await sendFile(mia, g, "early.txt", "早先的文件内容");
    const sam = await signUp(app, "sam");
    await befriend(app, owner, sam);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: sam.id })).status).toBe(201);
    await say(sam, g, "@owen_bot 早先那个文件写了什么？");
    const run = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and conversation_id = $2", [agent.id, g])).rows[0]!.id;
    const refs = new RunRefs();
    const ref = refs.file(early.id, { conversationId: g, seq: early.seq });
    const heardTo = Number((await db.query<{ seq: string }>("select seq::text from conversations where id = $1", [g])).rows[0]!.seq);
    const scope = { id: run, agentId: agent.id, ownerId: owner.id, conversationId: g, place: "group" as const, refs, heardTo, mark: null };
    const out = await runTool(deps(), scope, { id: "c1", name: READ_FILE, input: { file: ref } }, new AbortController().signal);
    expect(out.output).toEqual({ error: "这个文件现在看不到了。" });
    // A file sent after the line (and within what the reply heard) is read.
    const later = await sendFile(mia, g, "later.txt", "后来的文件内容");
    const after = refs.file(later.id, { conversationId: g, seq: later.seq });
    const heardNow = Number((await db.query<{ seq: string }>("select seq::text from conversations where id = $1", [g])).rows[0]!.seq);
    const read = await runTool(deps(), { ...scope, heardTo: heardNow }, { id: "c2", name: READ_FILE, input: { file: after } }, new AbortController().signal);
    expect(read.output).toEqual({ about: TOOL_MATERIAL, name: "later.txt", from: 0, next: null, text: "后来的文件内容" });
  });
});

// --- Word, Excel, PowerPoint and old encodings (design 2026-12-09, T6) ---------------------------------------------------

const para = (t: string) => `<w:p><w:r><w:t xml:space="preserve">${esc(t)}</w:t></w:r></w:p>`;
const REPORT = docx(para("季度报告") + para("收入增长了百分之十二。"));
/** One read of `file` by `input`, in `own`, with the tool called directly (as tools-scope.test.ts does): its outcome. */
async function readDirect(agentId: string, ownerId: string, own: string, id: string, seq: number, input: Record<string, unknown> = {}, d: ToolDeps = deps(), extra: Record<string, unknown> = {}) {
  const refs = new RunRefs();
  const ref = refs.file(id, { conversationId: own, seq });
  const scope = { id: randomUUID(), agentId, ownerId, conversationId: own, place: "own" as const, refs, heardTo: await lastSeq(own), mark: null, ...extra };
  return runTool(d, scope, { id: "c", name: READ_FILE, input: { file: ref, ...input } }, new AbortController().signal);
}

describe("reading off (no start-up check has passed in this process)", () => {
  it("B6: a .docx or an old Office file is said plainly not to be readable here (the description names Word); anything else not text as before; no child starts", async () => {
    const { owner, own, agent } = await owned("offa");
    const doc = await sendFile(owner, own, "报告.docx", REPORT);
    const old = await sendFile(owner, own, "旧.doc", oleFile([]));
    const binary = await sendFile(owner, own, "blob.bin", Buffer.from([7, 0, 0, 0, 9, 0xff, 0xfe, 0, 1, 2]));
    const before = childrenStarted();
    expect(await readOnce(owner, own, "读报告", { file: "f1" })).toEqual({ error: OFFICE_OFF });
    const read = async (f: { id: string; seq: number }) => (await readDirect(agent.id as string, owner.id, own, f.id, f.seq)).output;
    expect(await read(old)).toEqual({ error: OFFICE_OFF });
    expect(await read(binary)).toEqual({ error: CANNOT_READ });
    expect(await read(doc)).toEqual({ error: OFFICE_OFF });
    expect(childrenStarted()).toBe(before);
  });
});

describe("reading on (READING_UNBOUNDED, as tests may)", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "af-tools-file-reading-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  /** Reading on with the real child — or with `script` in its place, the start-up check answered for it. */
  const turnOn = async (script?: string) =>
    expect(
      await startReading({
        env: { READING_UNBOUNDED: "1" },
        log: app.log,
        ...(script === undefined ? {} : { script, run: async () => ({ how: "answered" as const, header: { ok: true, end: true }, body: Buffer.from(KNOWN_GOOD_TEXT) }) }),
      }),
    ).toBe(true);
  const fake = (name: string, code: string) => {
    const folder = path.join(scratch, "a", "b");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, name), code);
    return path.join(folder, name);
  };
  beforeAll(() => turnOn());

  it("a .docx by its number: its visible text in pages; the first page says only visible text was read; the pages join into the whole", async () => {
    const { owner, own } = await owned("rdpages");
    const lines = Array.from({ length: 40 }, (_, i) => `第${i}段：一些内容。`);
    await sendFile(owner, own, "长报告.docx", docx(lines.map(para).join("")));
    const small = deps({ config: { ...app.deps.config, tools: { ...app.deps.config.tools, resultMaxWeight: 200 } } });
    let from = 0;
    let read = "";
    for (let page = 0; page < 30; page++) {
      const out = await readOnce(owner, own, `第${page}页`, page === 0 ? { file: "f1" } : { file: "f1", from }, small);
      expect(Object.keys(out)).toEqual(out.next === null && page > 0 ? ["about", "name", "from", "next", "text"] : ["about", "name", "from", "next", "note", "text"]);
      expect(weight(JSON.stringify(out))).toBeLessThanOrEqual(200);
      expect(out.name).toBe("长报告.docx");
      if (page === 0) expect(out.note).toBe(VISIBLE_ONLY + READ_ON);
      else if (out.next !== null) expect(out.note).toBe(READ_ON);
      read += out.text;
      if (out.next === null) break;
      from = out.next;
    }
    expect(read).toBe(lines.map((l) => `${l}\n`).join(""));
    // A short one: one page, its note only that it is the visible text.
    const { owner: o2, own: own2 } = await owned("rdshort");
    await sendFile(o2, own2, "报告.docx", REPORT);
    expect(await readOnce(o2, own2, "读", { file: "f1" })).toEqual({ about: TOOL_MATERIAL, name: "报告.docx", from: 0, next: null, note: VISIBLE_ONLY, text: "季度报告\n收入增长了百分之十二。\n" });
  });

  it("an .xlsx and a .pptx by their numbers", async () => {
    const { owner, own } = await owned("rdxp");
    await sendFile(owner, own, "表.xlsx", xlsx({ shared: ["名称", "数量"], sheets: [{ name: "表一", xml: '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="B2"><v>3</v></c></row></sheetData>' }] }));
    await sendFile(owner, own, "片.pptx", pptx([shape(["标题", "要点"])]));
    expect((await readOnce(owner, own, "读表", { file: "f1" })).text).toBe("## 表一\n1\t名称\t数量\n2\t\t3\n");
    expect((await readOnce(owner, own, "读片", { file: "f2" })).text).toBe("## 第 1 页\n标题\n要点\n");
  });

  it("a UTF-8 file starts no child; GBK text is read through one; ASCII then GBK keeps its positions where read_file switches to the child", async () => {
    const { owner, own } = await owned("rdenc");
    await sendFile(owner, own, "notes.txt", "第一行\nsecond line\n");
    const gbk = "春节期间，很多人会回家和家人团聚。这个问题我们下周再讨论，先把方案写清楚。图书馆周末开放时间延长到晚上九点。";
    await sendFile(owner, own, "旧.txt", encode(gbk, "gb18030"));
    const head = "Report 2026. ".repeat(4000);
    await sendFile(owner, own, "混合.txt", Buffer.concat([Buffer.from(head, "utf8"), encode(gbk.repeat(3), "gb18030")]));
    const before = childrenStarted();
    expect((await readOnce(owner, own, "读笔记", { file: "f1" })).text).toBe("第一行\nsecond line\n");
    expect(childrenStarted()).toBe(before);
    expect((await readOnce(owner, own, "读旧的", { file: "f2" })).text).toBe(gbk);
    expect(childrenStarted()).toBe(before + 1);
    // Its start, all ASCII within what the first page reads, is read as UTF-8 by read_file itself; a page that reaches the GBK bytes
    // goes through the child, and its characters are where they were.
    const first = await readOnce(owner, own, "读混合", { file: "f3" });
    expect(childrenStarted()).toBe(before + 1);
    expect(first.text).toBe(head.slice(0, first.next));
    const whole = [...(head + gbk.repeat(3))];
    const at = head.length - 10;
    const later = await readOnce(owner, own, "接着读", { file: "f3", from: at });
    expect(childrenStarted()).toBe(before + 2);
    expect(later.text).toBe(whole.slice(at, later.next ?? whole.length).join(""));
    expect(later.next).toBeNull();
  });

  it("each refusal is one plain fact, the same sentence every time; the ones the stored bytes decide start no child", async () => {
    const { owner, own, agent } = await owned("rdfacts");
    const big = await sendFile(owner, own, "大.docx", REPORT);
    await db.query("update attachments set size = $2 where id = $1", [big.id, CALL_ATTACHMENT_MAX_BYTES + 1]);
    const old = await sendFile(owner, own, "旧.doc", Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600, 1)]));
    const broken = await sendFile(owner, own, "坏.docx", Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.alloc(600, 7)]));
    const locked = await sendFile(owner, own, "锁.docx", zip([{ name: "word/document.xml", data: "<w:document/>", encrypted: true }]));
    const latin = await sendFile(owner, own, "法文.txt", Buffer.from("Café crème brûlée à la française, naïve façade. ".repeat(20), "latin1"));
    const archive = await sendFile(owner, own, "包.zip", zip([{ name: "readme.txt", data: "hello" }]));
    const binary = await sendFile(owner, own, "blob.bin", Buffer.from([7, 0, 0, 0, 9, 0xff, 0xfe, 0, 1, 2]));
    const read = async (f: { id: string; seq: number }) => (await readDirect(agent.id as string, owner.id, own, f.id, f.seq)).output;

    let before = childrenStarted();
    const gets = (key: string) => probe.gets.filter((k) => k === key).length;
    const bigKey = (await db.query<{ k: string }>("select blob_key as k from attachments where id = $1", [big.id])).rows[0]!.k;
    const afterUpload = gets(bigKey);
    expect(await read(big)).toEqual({ error: TOO_BIG });
    expect(gets(bigKey) - afterUpload).toBe(1); // The tool reads only the first bytes.
    expect(await read(old)).toEqual({ error: OLD_OFFICE });
    expect(childrenStarted()).toBe(before);
    expect(await read(broken)).toEqual({ error: DAMAGED });
    expect(await read(locked)).toEqual({ error: DAMAGED });
    expect(await read(latin)).toEqual({ error: UNKNOWN_ENCODING });
    expect(await read(archive)).toEqual({ error: CANNOT_READ });
    expect(await read(binary)).toEqual({ error: CANNOT_READ });
    expect(childrenStarted()).toBe(before + 5);

    // Busy: one child running and four calls waiting — the next is answered at once, with no child.
    const doc = await sendFile(owner, own, "报告.docx", REPORT);
    const held: Slot[] = [(await takeSlot(new AbortController().signal))!];
    const waiting = [1, 2, 3, 4].map(() => takeSlot(new AbortController().signal));
    before = childrenStarted();
    expect(await read(doc)).toEqual({ error: BUSY });
    expect(childrenStarted()).toBe(before);
    held[0]!.release();
    for (const w of waiting) (await w)!.release();

    // Could not be read right now: the blob store failing on the second read (the whole file), or a child that dies.
    const docKey = (await db.query<{ k: string }>("select blob_key as k from attachments where id = $1", [doc.id])).rows[0]!.k;
    let seen = 0;
    probe.beforeGet = (key) => {
      if (key === docKey && ++seen === 2) throw Object.assign(new Error("simulated outage"), { code: "EIO" });
    };
    expect(await read(doc)).toEqual({ error: NOT_NOW });
    probe.beforeGet = undefined;
    await turnOn(fake("dies.mjs", "process.exit(3);"));
    expect(await read(doc)).toEqual({ error: NOT_NOW });
    // A child that says what no child of ours says: not trusted.
    await turnOn(fake("odd.mjs", 'process.stdout.write(JSON.stringify({ ok: false, code: "elsewhere" }) + "\\n", () => process.exit(0));'));
    expect(await read(doc)).toEqual({ error: NOT_NOW });
    await turnOn(fake("bidi.mjs", 'process.stdout.write(JSON.stringify({ ok: true, kind: "docx", end: true }) + "\\n" + "a\\u202eb", () => process.exit(0));'));
    expect(await read(doc)).toEqual({ error: NOT_NOW });
    await turnOn();
    // And the next call reads it: nothing was kept of the failures.
    expect((await read(doc)) as { text: string }).toMatchObject({ text: "季度报告\n收入增长了百分之十二。\n" });
  }, 60_000);

  it("a 1 GiB text file (T3): only its first 4 MB are read, whatever page is asked", async () => {
    const { owner, own, agent } = await owned("rdhuge");
    const sentence = encode("春节期间，很多人会回家和家人团聚。这个问题我们下周再讨论，先把方案写清楚。", "gb18030");
    const f = await sendFile(owner, own, "大.txt", sentence);
    await db.query("update attachments set size = $2 where id = $1", [f.id, 1024 * 1024 * 1024]);
    // A store that makes the 1 GiB up as it is read, counting what was read.
    let pulled = 0;
    const huge: typeof blobs = {
      ...blobs,
      get: async () =>
        Readable.from(
          (function* () {
            const block = Buffer.concat(Array.from({ length: Math.ceil(65_536 / sentence.length) }, () => sentence)).subarray(0, 65_536 - (65_536 % sentence.length));
            for (let sent = 0; sent < 1024 * 1024 * 1024; sent += block.length) {
              pulled += block.length;
              yield block;
            }
          })(),
          { highWaterMark: 1 },
        ),
    };
    for (const from of [0, 900_000]) {
      pulled = 0;
      const out = (await readDirect(agent.id as string, owner.id, own, f.id, f.seq, { from }, deps({ blobs: huge }))).output as { text: string; next: number };
      if (from === 0) expect(out.text.startsWith("春节期间")).toBe(true);
      expect(out.text.length).toBeGreaterThan(0);
      expect(out.next).toBeGreaterThan(from);
      // Today's read (its first chunk: not UTF-8) and the text job's 4 MB, each stopped a chunk or two past what it asked.
      expect(pulled).toBeLessThanOrEqual(FILE_READ_MAX_CHARS * 4 + 5 * 65_536);
    }
  }, 60_000);

  it("a child that does not finish in 15 s: took too long", async () => {
    const { owner, own, agent } = await owned("rdslow");
    const doc = await sendFile(owner, own, "报告.docx", REPORT);
    await turnOn(fake("hang.mjs", "process.stdin.resume(); setInterval(() => {}, 1000);"));
    try {
      const t0 = Date.now();
      expect((await readDirect(agent.id as string, owner.id, own, doc.id, doc.seq)).output).toEqual({ error: TOO_SLOW });
      expect(Date.now() - t0).toBeLessThan(20_000);
    } finally {
      await turnOn();
    }
  }, 40_000);

  it("read_file waits for a preview it stopped to release the slot and then reads the document", async () => {
    const { owner, own, agent } = await owned("rdpriority");
    const doc = await sendFile(owner, own, "报告.docx", REPORT);
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const preview = (await takePreviewSlot(new AbortController().signal, stop))!;
    const before = childrenStarted();
    const call = readDirect(agent.id as string, owner.id, own, doc.id, doc.seq);
    try {
      await stopped;
      expect(childrenStarted()).toBe(before);
      expect(await takePreviewSlot(new AbortController().signal, () => {})).toBeNull();
    } finally {
      preview.release();
    }
    expect((await call).output).toMatchObject({ text: "季度报告\n收入增长了百分之十二。\n" });
  });

  it("access lost while the call waited for the child: FILE_NOT_SEEN, and no child starts", async () => {
    const { owner, own, agent } = await owned("rdlost");
    const doc = await sendFile(owner, own, "报告.docx", REPORT);
    const held = (await takeSlot(new AbortController().signal))!;
    const before = childrenStarted();
    const call = readDirect(agent.id as string, owner.id, own, doc.id, doc.seq);
    for (let k = 0; k < 200 && callsWaiting() === 0; k++) await new Promise((r) => setTimeout(r, 25));
    expect(callsWaiting()).toBe(1);
    // The file's message goes (as a recall takes it away): the Agent cannot see the file any more.
    await db.query("update attachments set message_id = null where id = $1", [doc.id]);
    held.release();
    expect((await call).output).toEqual({ error: FILE_NOT_SEEN });
    expect(childrenStarted()).toBe(before);
  });

  it("B1: an asker who left and joined again while the call waited for the child: the line is read afresh — FILE_NOT_SEEN, and no child starts", async () => {
    const [owner, mia] = [await signUp(app, "owb1"), await signUp(app, "mib1")];
    const agent = await mustCreateAgent(app, owner, { handle: "owb1_bot", name: "小助手", model: FAST, persona: "简短地回答。" });
    const sam = await signUp(app, "sab1");
    await befriend(app, owner, sam);
    const g = await group(app, owner, "饭搭子", [mia, sam]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const doc = await sendFile(mia, g, "报告.docx", REPORT);
    await say(sam, g, "@owb1_bot 那个报告写了什么？");
    const run = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and conversation_id = $2", [agent.id, g])).rows[0]!.id;
    const refs = new RunRefs();
    const ref = refs.file(doc.id, { conversationId: g, seq: doc.seq });
    const scope = { id: run, agentId: agent.id, ownerId: owner.id, conversationId: g, place: "group" as const, refs, heardTo: await lastSeq(g), mark: null };
    const held = (await takeSlot(new AbortController().signal))!;
    const before = childrenStarted();
    const call = runTool(deps(), scope, { id: "c", name: READ_FILE, input: { file: ref } }, new AbortController().signal);
    for (let k = 0; k < 200 && callsWaiting() === 0; k++) await new Promise((r) => setTimeout(r, 25));
    expect(callsWaiting()).toBe(1);
    // While it waits, the asker leaves and is added back: their membership now begins after the file.
    expect((await api(app, sam, "DELETE", `/api/conversations/${g}/members/${sam.id}`)).status).toBe(200);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: sam.id })).status).toBe(201);
    held.release();
    expect((await call).output).toEqual({ error: FILE_NOT_SEEN });
    expect(childrenStarted()).toBe(before);
  });

  it("B7: an encrypted Word, Excel or PowerPoint file (the old container holding an EncryptedPackage, or under a modern name) is said to be encrypted; an old one is old", async () => {
    const { owner, own, agent } = await owned("rdlock");
    const read = async (name: string, data: Buffer) => {
      const f = await sendFile(owner, own, name, data);
      return (await readDirect(agent.id as string, owner.id, own, f.id, f.seq)).output;
    };
    const before = childrenStarted();
    expect(await read("合同", oleFile(["EncryptionInfo", "EncryptedPackage"]))).toEqual({ error: ENCRYPTED_OFFICE });
    expect(await read("合同.docx", oleFile(["EncryptionInfo", "EncryptedPackage"]))).toEqual({ error: ENCRYPTED_OFFICE });
    expect(await read("表.xlsx", oleFile([]))).toEqual({ error: ENCRYPTED_OFFICE });
    expect(await read("旧.doc", oleFile(["WordDocument", "1Table"]))).toEqual({ error: OLD_OFFICE });
    expect(childrenStarted()).toBe(before);
  });

  it("a page the 1,000,000-character bound stopped credits total: null; a page at the text's end credits the whole", async () => {
    const { owner, own, agent } = await owned("rdcredit");
    const long = await sendFile(owner, own, "很长.docx", docx(Array.from({ length: 1001 }, (_, i) => para(`${i}`.padEnd(1000, "a"))).join("")));
    const out = await readDirect(agent.id as string, owner.id, own, long.id, long.seq, { from: FILE_READ_MAX_CHARS - 50 }, deps(), { creditsFiles: true });
    expect(out.output).toMatchObject({ from: FILE_READ_MAX_CHARS - 50, next: FILE_READ_MAX_CHARS, note: READ_ON });
    expect(out.credit).toEqual({ id: long.id, from: FILE_READ_MAX_CHARS - 50, to: FILE_READ_MAX_CHARS, total: null });
    const short = await sendFile(owner, own, "报告.docx", REPORT);
    const whole = await readDirect(agent.id as string, owner.id, own, short.id, short.seq, {}, deps(), { creditsFiles: true });
    expect(whole.credit).toEqual({ id: short.id, from: 0, to: 17, total: 17 });
  }, 60_000);

  it("a .docx in the context is labelled by its name and the tool that opens it, its text not shown, and no child starts for it", async () => {
    const { owner, own } = await owned("rdctx");
    await sendFile(owner, own, "报告.docx", REPORT);
    await say(owner, own, "看看");
    const before = childrenStarted();
    gateway.reply("好。");
    expect(await toolWorker().runOnce()).toBe(true);
    const shown = textsOf(gateway.calls.at(-1)!);
    expect(shown).toContain(`[文件 〔f1〕：报告.docx]${OPEN_FIRST}`);
    expect(shown.join("\n")).not.toContain("季度报告");
    expect(childrenStarted()).toBe(before);
  });

  it("no hidden canary in a log line or a row; the file's text in no log line", async () => {
    const { owner, own, agent } = await owned("rdcanary");
    const file = docx(
      para("看得见的句子") +
        '<w:p><w:del w:id="1" w:author="x"><w:r><w:delText>CANARY_DELETED</w:delText></w:r></w:del><w:r><w:rPr><w:vanish/></w:rPr><w:t>CANARY_HIDDEN</w:t></w:r></w:p>',
      [{ name: "word/comments.xml", data: `<w:comments><w:comment w:id="0">${para("CANARY_COMMENT")}</w:comment></w:comments>` }],
    );
    const doc = await sendFile(owner, own, "报告.docx", file);
    const lines: string[] = [];
    const record = (...a: unknown[]) => void lines.push(JSON.stringify(a));
    const quiet = deps({ log: { info: record, warn: record, error: record } as never });
    const out = await readDirect(agent.id as string, owner.id, own, doc.id, doc.seq, {}, quiet);
    expect((out.output as { text: string }).text).toBe("看得见的句子\n\n");
    expect(lines.length).toBeGreaterThan(0); // one line per child: its attachment, code and time
    expect(lines.join("\n")).not.toMatch(/CANARY|看得见/);
    // Then a whole reply reading it through the worker, whose rows are what the service keeps.
    await say(owner, own, "读一下报告");
    gateway.callTools([{ name: READ_FILE, input: { file: "f1" } }]).reply("读完了。");
    expect(await toolWorker(quiet).runOnce()).toBe(true);
    const { rows: tables } = await db.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'");
    for (const { t } of tables) {
      const { rows } = await db.query<{ n: string }>(`select count(*) as n from "${t}" r where r::text like '%CANARY%'`);
      expect([t, Number(rows[0]!.n)]).toEqual([t, 0]);
    }
    expect(lines.join("\n")).not.toMatch(/CANARY|看得见/);
  });
});

describe("who reaches the reading child", () => {
  it("only read_file, send_file, uploads and the start-up check import the reader", () => {
    const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const importers = files(src)
      .filter((f) => f.endsWith(".ts") && !f.includes(`${path.sep}attachments${path.sep}reading${path.sep}`))
      // `preview.ts` cuts the opening out of a text its caller already holds: whoever writes a file may use it, and it starts no child.
      .filter((f) => /from "(?:[^"]*attachments\/|\.\/)reading\/(?!preview\.ts")/.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(src, f).split(path.sep).join("/"));
    expect(importers.sort()).toEqual(["agents/tools/file.ts", "agents/tools/send-file.ts", "attachments/routes.ts", "server.ts"]);
    // send_file: for a table somebody sent (design 2026-12-24), by the one way that asks again who may read it, and nothing else of the reader.
    const sending = readFileSync(path.join(src, "agents", "tools", "send-file.ts"), "utf8");
    expect(sending.match(/^import .* from "[^"]*reading\/(?!preview\.ts").*$/gm)).toEqual(['import { readTable } from "../../attachments/reading/page.ts";']);
    expect(sending.match(/readTable\(/g)).toEqual(["readTable("]);
    expect(sending).toMatch(/recheck: \(\) => visibleFile\(deps, scope, attachmentId\)/);
    const preview = readFileSync(path.join(src, "attachments", "reading", "preview.ts"), "utf8");
    expect(preview.match(/^import .* from "\.\/.*$/gm)).toEqual(['import type { ReadKind } from "./launch.ts";']);
    // B6: the shipped entry point (package.json `start`: dist/server.js) runs the start-up check once, and imports nothing else of reading.
    const server = readFileSync(path.join(src, "server.ts"), "utf8");
    expect(server.match(/from "[^"]*attachments\/reading\/[^"]*"/g)).toEqual(['from "./attachments/reading/gate.ts"']);
    expect(server).toMatch(/import \{ startReading \} from "\.\/attachments\/reading\/gate\.ts";/);
    expect(server.match(/startReading\(/g)).toEqual(["startReading("]);
    expect(server).toMatch(/startReading\(\{ log: app\.log \}\)/);
  });
});
