import { describe, expect, it } from "vitest";
import { albumText, insertMessage, isAlbumFiles, type AttachmentRef, type Mention } from "../src/messages/model.ts";
import { createToolbox, type RunScope } from "../src/agents/tools/index.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { SEARCH_MESSAGES } from "../src/agents/tools/search.ts";
import { hitOf, refOf } from "../src/agents/tools/elsewhere.ts";
import { searchRows } from "../src/messages/search.ts";
import { createWhisper, readableHits } from "../src/whispers/store.ts";
import { findDownloadable } from "../src/attachments/store.ts";
import { weight } from "../src/metering/tokens.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Several attachments in one message, step 0 (design 2026-12-01 §3, §4.4, §7.1, §10): the service's readers learn the album shape.
 * No writer exists yet, so each album here is stored straight through `insertMessage` (T0's helper) after its files were uploaded
 * through the real route, and linked to it by SQL as step 1's `linkAttachments` will. Every read goes through the real routes.
 */
const { app, db } = useApp({ agentWorker: false, config: SOCIAL_ON });

let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `mar${++txn}`, ...extra });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};

/** Uploads one file to `conv` as `who`; its row as a message body keeps it (mime included). */
async function upload(who: Actor, conv: string, filename: string, type: string, data: string | Buffer): Promise<AttachmentRef> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type, data }]),
  });
  expect(res.statusCode).toBe(201);
  const row = (await db.query<{ id: string; name: string; size: string; inline: boolean; mime: string }>("select id, name, size, inline, mime from attachments where id = $1", [res.json().id])).rows[0]!;
  return { id: row.id, name: row.name, size: Number(row.size), inline: row.inline, mime: row.mime };
}

/** A 1×1 PNG: sniffed as an image, shown inline. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** Ten files of mixed kinds uploaded by `who` to `conv`, in this order; the tenth is named `第十-zq3.txt`. */
async function tenMixed(who: Actor, conv: string): Promise<AttachmentRef[]> {
  const out: AttachmentRef[] = [];
  for (const [name, type, data] of [
    ["1.png", "image/png", PNG],
    ["2.pdf", "application/pdf", "%PDF-1.4 a"],
    ["3.csv", "text/csv", "a,b\n1,2"],
    ["4.png", "image/png", PNG],
    ["5.txt", "text/plain", "five"],
    ["6.pdf", "application/pdf", "%PDF-1.4 b"],
    ["7.png", "image/png", PNG],
    ["8.csv", "text/csv", "c,d\n3,4"],
    ["9.txt", "text/plain", "nine"],
    ["第十-zq3.txt", "text/plain", "ten"],
  ] as const)
    out.push(await upload(who, conv, name, type, data));
  return out;
}

/** Stores `files` (2 to 10) as an album of `who` in `conv` with `caption`, links their rows to it, and returns its seq. */
async function album(who: Actor, conv: string, files: AttachmentRef[], caption: string, extra: { replyToSeq?: number; mentions?: Mention[] } = {}): Promise<number> {
  if (!isAlbumFiles(files)) throw new Error("album: 2 to 10 files");
  const m = await db.tx(async (t) => {
    const stored = await insertMessage(
      t,
      conv,
      who.id,
      "file",
      { ...(caption ? { text: caption } : {}), ...(extra.replyToSeq ? { replyToSeq: extra.replyToSeq } : {}), attachments: files },
      `album${++txn}`,
      extra.mentions ? { mentions: extra.mentions, asksAgent: false } : null,
    );
    await t.query("update attachments set message_id = $1 where id = any($2::uuid[])", [stored.id, files.map((f) => f.id)]);
    return stored;
  });
  return m.seq;
}

/** mia's group with bob and cat (a group needs two members besides its creator). */
async function club(): Promise<{ mia: Actor; bob: Actor; cat: Actor; g: string }> {
  const [mia, bob, cat] = [await signUp(app, "mia"), await signUp(app, "bob"), await signUp(app, "cat")];
  return { mia, bob, cat, g: await group(app, mia, "读书会", [bob, cat]) };
}

describe("an Agent's search", () => {
  const toolbox = (resultMaxWeight = app.deps.config.tools.resultMaxWeight) =>
    createToolbox({ db: app.deps.db, blobs: app.deps.blobs, searches: app.deps.searches, config: { ...app.deps.config, tools: { ...app.deps.config.tools, enabled: true, resultMaxWeight } }, log: app.log });
  const searchIn = async (agentId: string, ownerId: string, conversationId: string, query: string, resultMaxWeight?: number) => {
    const scope: RunScope = { id: "00000000-0000-4000-8000-0000000000ab", agentId, ownerId, conversationId, place: "own", refs: new RunRefs({}, false), heardTo: 1_000_000, mark: null };
    const output = (await toolbox(resultMaxWeight).run(scope, { id: "c1", name: SEARCH_MESSAGES, input: { query } }, AbortSignal.timeout(10_000))).output as { results: any[] };
    return { output, scope };
  };
  const search = async (agentId: string, ownerId: string, conversationId: string, query: string) => (await searchIn(agentId, ownerId, conversationId, query)).output;

  it("a result too heavy for the tool's budget keeps its files whole, the matched one first: trailing files are counted in `moreFiles`, never cut into a string", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const names = [`${"报".repeat(88)}01.pdf`, `${"告".repeat(88)}-zq4.pdf`, `${"书".repeat(88)}03.pdf`];
    const files: AttachmentRef[] = names.map((name, k) => ({ id: `0b100000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false }));
    await album(owner, conv, files, "");
    const max = 250;
    const { output, scope } = await searchIn(agent.id, owner.id, conv, "zq4", max);
    expect(weight(JSON.stringify(output))).toBeLessThanOrEqual(max);
    const [r] = output.results;
    expect([r.files.map((f: any) => f.name), r.moreFiles]).toEqual([[names[1]], 2]);
    expect(r.files.map((f: any) => scope.refs.fileOf(f.ref))).toEqual([files[1]!.id]);
  });

  it("an album of ten mixed files, captionless: found by its tenth file's name, which leads; each listed number reads its own file", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const files = await tenMixed(owner, conv);
    const seq = await album(owner, conv, files, "");
    const { output, scope } = await searchIn(agent.id, owner.id, conv, "第十-zq3");
    expect(output.results.map((r) => [r.text, r.files.map((f: any) => f.name), r.moreFiles])).toEqual([["", [files[9]!.name, files[0]!.name, files[1]!.name], 7]]);
    expect(output.results[0].files.map((f: any) => scope.refs.fileOf(f.ref))).toEqual([files[9]!.id, files[0]!.id, files[1]!.id]);
    // And the person reads it whole, quoted with its count, found by both search routes by that name.
    const wire = (await api(app, owner, "GET", `/api/conversations/${conv}/messages/${seq}`)).json.message;
    expect([wire.caption, wire.text, wire.attachments, wire.attachment]).toEqual(["", "（共 10 个附件，刷新页面查看全部）", files, files[0]]);
    const q = await say(owner, conv, "这些", { replyToSeq: seq });
    expect((await api(app, owner, "GET", `/api/conversations/${conv}/messages/${q}`)).json.message.replyTo).toEqual({
      seq,
      visible: true,
      senderId: owner.id,
      text: "",
      kind: "file",
      attachmentName: files[0]!.name,
      attachmentCount: 10,
    });
    for (const url of [`/api/conversations/${conv}/search?q=${encodeURIComponent("第十-zq3")}`, `/api/search?q=${encodeURIComponent("第十-zq3")}`]) {
      expect([url, (await api(app, owner, "GET", url)).json.messages.map((m: any) => [m.seq, m.attachments.length])]).toEqual([url, [[seq, 10]]]);
    }
  });

  it("an album's result lists its files whose name holds the words first, at most 3, and how many more; a one-file message keeps `file`", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const names = ["a.png", "b.png", "c.png", "季度报告-zq8.pdf", "e.txt"];
    const files: AttachmentRef[] = names.map((name, k) => ({ id: `0b000000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false }));
    await album(owner, conv, files, "CAP-zq8 看看");
    const single = { id: "0b000000-0000-4000-8000-000000000009", name: "single-zq8.pdf", size: 1, inline: false };
    await db.tx((t) => insertMessage(t, conv, owner.id, "file", { text: "", attachment: single }, null));
    const byName = (await search(agent.id, owner.id, conv, "zq8")).results;
    expect(byName.map((r) => [r.text, r.file?.name ?? null, r.files?.map((f: any) => f.name) ?? null, r.moreFiles ?? null])).toEqual([
      ["", "single-zq8.pdf", null, null],
      ["CAP-zq8 看看", null, ["季度报告-zq8.pdf", "a.png", "b.png"], 2],
    ]);
    // Each listed file has a number of its own, the one-file message's file too; no two alike.
    const refs = [byName[0].file.ref, ...byName[1].files.map((f: any) => f.ref)];
    expect(new Set(refs).size).toBe(4);
    // By the caption alone: the files in the sender's order.
    const byCaption = (await search(agent.id, owner.id, conv, "CAP-zq8")).results;
    expect(byCaption.map((r) => [r.files.map((f: any) => f.name), r.moreFiles])).toEqual([[["a.png", "b.png", "c.png"], 2]]);
    // An album of two: both listed, no `moreFiles`.
    await album(owner, conv, files.slice(0, 2), "TWO-zq8");
    const two = (await search(agent.id, owner.id, conv, "TWO-zq8")).results;
    expect(two.map((r) => [r.files.map((f: any) => f.name), "moreFiles" in r, "file" in r])).toEqual([[["a.png", "b.png"], false, false]]);
  });

  // T4 part 3, item 6 (review minor 7): which files hold the words is what the statement matched (`matched_files`), as Elsewhere has it —
  // never JavaScript's case folding, for which ſ is s.
  it("the file the search matched leads, never one only JavaScript's folding finds (ſ for s)", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const names = ["ſales-zq9-1.txt", "ſales-zq9-2.txt", "ſales-zq9-3.txt", "sales-zq9.pdf"];
    const files: AttachmentRef[] = names.map((name, k) => ({ id: `0b200000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false }));
    await album(owner, conv, files, "");
    expect(/sales-zq9/iu.test("ſales-zq9-1.txt")).toBe(true);
    const { output, scope } = await searchIn(agent.id, owner.id, conv, "sales-zq9");
    expect(output.results.map((r) => [r.files.map((f: any) => f.name), r.moreFiles])).toEqual([[["sales-zq9.pdf", names[0], names[1]], 1]]);
    expect(scope.refs.fileOf(output.results[0].files[0].ref)).toBe(files[3]!.id);
  });

  it("of several files that hold a word, the one that holds most of them leads, before any is left out", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const names = ["東京.txt", "大阪.txt", "奈良.txt", "京都.txt"];
    await album(owner, agent.conversationId, names.map((name, k) => ({ id: `0b300000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false })), "");
    const { output } = await searchIn(agent.id, owner.id, agent.conversationId, "京都 txt");
    expect(output.results.map((r) => [r.files.map((f: any) => f.name), r.moreFiles])).toEqual([[["京都.txt", "東京.txt", "大阪.txt"], 1]]);
  });
});

describe("found elsewhere: a whisper's hit on an album", () => {
  it("a hit found by an album file's name keeps that file (by id, never its name) and its owner is shown the name, not the caption; a one-file message's hit is kept and shown as before", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const files: AttachmentRef[] = ["a.png", "预算-zq9.xlsx", "c.txt"].map((name, k) => ({ id: `0c000000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false }));
    const byName = await album(owner, conv, files, "这几个你看看");
    const byCaption = await album(owner, conv, files.slice(0, 2), "预算-zq9 的说明");
    const single = { id: "0c000000-0000-4000-8000-000000000009", name: "预算-zq9.pdf", size: 1, inline: false };
    const one = (await db.tx((t) => insertMessage(t, conv, owner.id, "file", { text: "老的一个文件", attachment: single }, null))).seq;
    const { rows } = await searchRows(app.deps, agent.id, { conversationIds: [conv], term: "预算-zq9", from: null, before: null, after: null, timeZone: "UTC", window: null, limit: 10 });
    const refs = new Map(rows.map((r) => [Number(r.seq), refOf(r, "预算-zq9")]));
    expect([refs.get(byName), refs.get(byCaption), refs.get(one)]).toEqual([
      { conversationId: conv, seq: byName, at: 0, file: files[1]!.id },
      { conversationId: conv, seq: byCaption, at: 0 },
      { conversationId: conv, seq: one, at: 0 },
    ]);
    const whisper = await db.tx((t) =>
      createWhisper(t, { conversationId: conv, ownerId: owner.id, agentId: agent.id, kind: "found_elsewhere", body: { text: "在别处查到了", actions: ["tell", "dismiss"], detail: { hits: [byName, byCaption, one].map((s) => refs.get(s)) } } }),
    );
    const shown = (await readableHits(db, [whisper!.id])).map((r) => hitOf(r, "UTC"));
    expect(shown.map((h) => h.text)).toEqual(["预算-zq9.xlsx", "预算-zq9 的说明", "老的一个文件"]);
    // Nothing of a name is kept in the whisper: only references.
    const stored = JSON.stringify((await db.query("select body from whispers where id = $1", [whisper!.id])).rows[0]!.body);
    expect(stored).not.toContain("预算");
  });

  it("a caption that holds the words only across a line break (which the search did not match) does not hide the file whose name holds them", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const files: AttachmentRef[] = ["a.png", "spring budget-zq5.pdf"].map((name, k) => ({ id: `0c100000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false }));
    const seq = await album(owner, conv, files, "spring\nbudget-zq5 看看");
    const term = "spring budget-zq5";
    const { rows } = await searchRows(app.deps, agent.id, { conversationIds: [conv], term, from: null, before: null, after: null, timeZone: "UTC", window: null, limit: 10 });
    expect(rows.map((r) => refOf(r, term))).toEqual([{ conversationId: conv, seq, at: 0, file: files[1]!.id }]);
  });

  it("the file that holds all the words is the one shown, not an earlier one that holds one of them", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const files: AttachmentRef[] = ["medical-budget.txt", "spring budget.txt"].map((name, k) => ({ id: `0c300000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false }));
    const seq = await album(owner, conv, files, "看看");
    for (const term of ["spring budget", "budget spring"]) {
      const { rows } = await searchRows(app.deps, agent.id, { conversationIds: [conv], term, from: null, before: null, after: null, timeZone: "UTC", window: null, everyWord: true, limit: 10 });
      expect([term, rows.map((r) => refOf(r, term))]).toEqual([term, [{ conversationId: conv, seq, at: 0, file: files[1]!.id }]]);
    }
  });

  it("what the search matched decides, never JavaScript's case folding: a caption that only looks like the words to JavaScript (ſ for s) does not hide the file the search matched (T4, T1 parked item 3)", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const files: AttachmentRef[] = ["a.png", "sales-zq4.pdf"].map((name, k) => ({ id: `0c200000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false }));
    const seq = await album(owner, conv, files, "ſales-zq4 看看");
    const term = "sales-zq4";
    // JavaScript's case-insensitive match folds ſ (U+017F) to s; PostgreSQL's ilike does not, so only the file's name matched.
    expect(/sales-zq4/iu.test("ſales-zq4")).toBe(true);
    const { rows } = await searchRows(app.deps, agent.id, { conversationIds: [conv], term, from: null, before: null, after: null, timeZone: "UTC", window: null, limit: 10 });
    expect(rows.map((r) => [r.text_matched, r.matched_files])).toEqual([[false, [files[1]!.id]]]);
    expect(rows.map((r) => refOf(r, term))).toEqual([{ conversationId: conv, seq, at: 0, file: files[1]!.id }]);
  });
});

describe("stored bodies no writer makes are read by T0's one rule (attachmentsOf / attachmentsSql), never failing a read", () => {
  /** Sets the stored body of `seq` in `conv` (no writer makes these shapes: `insertMessage` refuses some of them). */
  const setBody = (conv: string, seq: number, body: string) => db.query("update messages set body = $3::jsonb where conversation_id = $1 and seq = $2", [conv, seq, body]);
  const one = (who: Actor, g: string, seq: number) => api(app, who, "GET", `/api/conversations/${g}/messages/${seq}`);
  const page = (who: Actor, g: string) => api(app, who, "GET", `/api/conversations/${g}/messages`);

  it("a one-file body whose file is not well formed ({id, name} alone): the message is read, without a file, and a quote of it names none", async () => {
    const { mia, bob, g } = await club();
    const seq = (await db.tx((t) => insertMessage(t, g, mia.id, "file", { text: "旧的", attachment: { id: "0a000000-0000-4000-8000-000000000001", name: "半截.pdf" } as never }, null))).seq;
    const q = await say(bob, g, "这是什么？", { replyToSeq: seq });
    const got = await one(bob, g, seq);
    expect([got.status, got.json.message?.text, got.json.message && "attachment" in got.json.message]).toEqual([200, "旧的", false]);
    expect((await page(bob, g)).status).toBe(200);
    expect((await one(bob, g, q)).json.message.replyTo).toEqual({ seq, visible: true, senderId: mia.id, text: "旧的", kind: "file" });
  });

  it("a body that is not an object (JSON null): read as an empty message, in history and as a quote", async () => {
    const { mia, bob, g } = await club();
    const seq = await say(mia, g, "会被改坏");
    const q = await say(bob, g, "引用它", { replyToSeq: seq });
    await setBody(g, seq, "null");
    const history = await page(bob, g);
    expect([history.status, history.json.messages?.find((m: any) => m.seq === seq)?.text]).toEqual([200, ""]);
    expect((await one(bob, g, q)).json.message.replyTo).toEqual({ seq, visible: true, senderId: mia.id, text: "", kind: "text" });
  });

  it("a body with both `attachments` and `attachment`: `attachments` alone decides — on the wire, in a quote and in a whisper's hit", async () => {
    const owner = await signUp(app, "olga");
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const conv = agent.conversationId;
    const files: AttachmentRef[] = ["甲-zq6.txt", "乙.txt"].map((name, k) => ({ id: `0a100000-0000-4000-8000-00000000000${k}`, name, size: 1, inline: false }));
    const single: AttachmentRef = { id: "0a100000-0000-4000-8000-000000000009", name: "单个-zq6.txt", size: 1, inline: false };
    const seq = await album(owner, conv, files, "");
    const solo = await album(owner, conv, files, "");
    await setBody(conv, seq, JSON.stringify({ attachments: files, attachment: single }));
    // An `attachments` holding one file (not an album): that file, never the singular field.
    await setBody(conv, solo, JSON.stringify({ attachments: [files[1]], attachment: single }));
    const q = await say(owner, conv, "这个", { replyToSeq: seq });
    const q2 = await say(owner, conv, "那个", { replyToSeq: solo });
    const wire = (await one(owner, conv, seq)).json.message;
    expect([wire.attachment.name, wire.attachments.map((f: any) => f.name)]).toEqual(["甲-zq6.txt", ["甲-zq6.txt", "乙.txt"]]);
    expect((await one(owner, conv, solo)).json.message.attachment.name).toBe("乙.txt");
    expect((await one(owner, conv, q)).json.message.replyTo).toMatchObject({ attachmentName: "甲-zq6.txt", attachmentCount: 2 });
    expect((await one(owner, conv, q2)).json.message.replyTo.attachmentName).toBe("乙.txt");
    const whisper = await db.tx((t) =>
      createWhisper(t, { conversationId: conv, ownerId: owner.id, agentId: agent.id, kind: "found_elsewhere", body: { text: "在别处查到了", actions: ["tell", "dismiss"], detail: { hits: [{ conversationId: conv, seq: solo, at: 0 }] } } }),
    );
    expect((await readableHits(db, [whisper!.id])).map((r) => hitOf(r, "UTC").text)).toEqual(["乙.txt"]);
  });
});

describe("an album on the wire", () => {
  it("attachments in the sender's order, the caption alone, text = caption + hint, the first file as the compatibility field, mentions inside the caption", async () => {
    const { mia, bob, g } = await club();
    const files = [await upload(mia, g, "a.png", "image/png", PNG), await upload(mia, g, "合同.pdf", "application/pdf", "%PDF-1.4 x"), await upload(mia, g, "表.csv", "text/csv", "a,b\n1,2")];
    const caption = "@bob 这些都是什么文件？";
    const seq = await album(mia, g, files, caption, { mentions: [{ id: bob.id, start: 0, length: 4 }] });
    const want = {
      kind: "file",
      text: `${caption}（共 3 个附件，刷新页面查看全部）`,
      caption,
      attachment: files[0],
      attachments: files,
      mentions: [{ id: bob.id, start: 0, length: 4 }],
    };
    expect(want.text).toBe(albumText(caption, 3));
    for (const who of [mia, bob]) {
      const one = (await api(app, who, "GET", `/api/conversations/${g}/messages/${seq}`)).json.message;
      expect(one).toMatchObject(want);
      const page = (await api(app, who, "GET", `/api/conversations/${g}/messages`)).json.messages.find((m: any) => m.seq === seq);
      expect(page).toEqual(one);
      const synced = (await api(app, who, "GET", "/api/sync")).json.messages.find((m: any) => m.conversationId === g && m.seq === seq);
      expect(synced).toEqual(one);
    }
  });

  it("a captionless album: caption empty, text the hint alone", async () => {
    const { mia, bob, g } = await club();
    const files = [await upload(mia, g, "1.txt", "text/plain", "one"), await upload(mia, g, "2.txt", "text/plain", "two")];
    const seq = await album(mia, g, files, "");
    const one = (await api(app, bob, "GET", `/api/conversations/${g}/messages/${seq}`)).json.message;
    expect([one.caption, one.text, one.attachments.map((f: any) => f.name), one.attachment.name]).toEqual(["", "（共 2 个附件，刷新页面查看全部）", ["1.txt", "2.txt"], "1.txt"]);
  });

  it("a quote of an album: its caption, the first file's name and how many files; of a captionless one, an empty text", async () => {
    const { mia, bob, g } = await club();
    const files = [await upload(mia, g, "甲.txt", "text/plain", "1"), await upload(mia, g, "乙.txt", "text/plain", "2"), await upload(mia, g, "丙.txt", "text/plain", "3")];
    const withCaption = await album(mia, g, files.slice(0, 2), "看看这两个");
    const bare = await album(mia, g, [files[2]!, await upload(mia, g, "丁.txt", "text/plain", "4")], "");
    const q1 = await say(bob, g, "第一个是什么？", { replyToSeq: withCaption });
    const q2 = await say(bob, g, "这些呢？", { replyToSeq: bare });
    const quoteOf = async (seq: number) => (await api(app, mia, "GET", `/api/conversations/${g}/messages/${seq}`)).json.message.replyTo;
    expect(await quoteOf(q1)).toEqual({ seq: withCaption, visible: true, senderId: mia.id, text: "看看这两个", kind: "file", attachmentName: "甲.txt", attachmentCount: 2 });
    expect(await quoteOf(q2)).toEqual({ seq: bare, visible: true, senderId: mia.id, text: "", kind: "file", attachmentName: "丙.txt", attachmentCount: 2 });
  });

  it("both search routes find an album by its second file's name, and by its caption", async () => {
    const { mia, bob, g } = await club();
    const files = [await upload(mia, g, "封面.png", "image/png", PNG), await upload(mia, g, "季度报告-zq7.pdf", "application/pdf", "%PDF-1.4 y")];
    const seq = await album(mia, g, files, "CAPTION-zq7 请看");
    for (const q of ["报告-zq7", "caption-ZQ7"]) {
      const here = (await api(app, bob, "GET", `/api/conversations/${g}/search?q=${encodeURIComponent(q)}`)).json.messages;
      const all = (await api(app, bob, "GET", `/api/search?q=${encodeURIComponent(q)}`)).json.messages;
      expect([q, here.map((m: any) => [m.seq, m.caption, m.attachments.length]), all.map((m: any) => m.seq)]).toEqual([q, [[seq, "CAPTION-zq7 请看", 2]], [seq]]);
    }
  });

  it("every file of an album downloads for a member (both URLs, GET, HEAD, a range); a stranger, a member of another conversation and a late joiner get 404", async () => {
    const { mia, bob, g } = await club();
    const [sam, dan] = [await signUp(app, "sam"), await signUp(app, "dan")];
    const other = (await befriend(app, mia, sam)).conversationId;
    const files = [await upload(mia, g, "x.txt", "text/plain", "0123456789"), await upload(mia, g, "y.txt", "text/plain", "abcdefghij")];
    await album(mia, g, files, "两个");
    await say(mia, other, "别处的话");
    await befriend(app, mia, dan);
    expect((await api(app, mia, "POST", `/api/conversations/${g}/members`, { principalId: dan.id })).status).toBe(201);
    const get = (who: Actor, url: string, method: "GET" | "HEAD" = "GET", headers: Record<string, string> = {}) => app.inject({ method, url, headers: { cookie: who.cookie, ...headers } });
    for (const [f, bytes] of [
      [files[0]!, "0123456789"],
      [files[1]!, "abcdefghij"],
    ] as const) {
      for (const url of [`/api/attachments/${f.id}`, `/api/attachments/${f.id}/${encodeURIComponent(f.name)}`]) {
        expect([url, (await get(bob, url)).body]).toEqual([url, bytes]);
        expect([url, (await get(bob, url, "HEAD")).statusCode]).toEqual([url, 200]);
        const part = await get(bob, url, "GET", { range: "bytes=2-4" });
        expect([url, part.statusCode, part.body]).toEqual([url, 206, bytes.slice(2, 5)]);
        for (const who of [sam, dan]) expect([url, who.handle, (await get(who, url)).statusCode]).toEqual([url, who.handle, 404]);
      }
    }
    // bob leaves and is added again: the album is from before his new joining.
    expect((await api(app, bob, "DELETE", `/api/conversations/${g}/members/${bob.id}`)).status).toBe(200);
    expect((await get(bob, `/api/attachments/${files[1]!.id}`)).statusCode).toBe(404);
    expect((await api(app, mia, "POST", `/api/conversations/${g}/members`, { principalId: bob.id })).status).toBe(201);
    for (const f of files) expect([f.name, (await get(bob, `/api/attachments/${f.id}`)).statusCode]).toEqual([f.name, 404]);
  });

  it("a quote of an album the reader cannot see says nothing of it: no caption, no name, no count", async () => {
    const { mia, bob, g } = await club();
    const dan = await signUp(app, "dan");
    const files = [await upload(mia, g, "秘-1.txt", "text/plain", "1"), await upload(mia, g, "秘-2.txt", "text/plain", "2")];
    const seq = await album(mia, g, files, "只给早来的人");
    await befriend(app, mia, dan);
    expect((await api(app, mia, "POST", `/api/conversations/${g}/members`, { principalId: dan.id })).status).toBe(201);
    const q = await say(bob, g, "回一下", { replyToSeq: seq });
    const reply = (await api(app, dan, "GET", `/api/conversations/${g}/messages/${q}`)).json.message;
    expect(reply.replyTo).toEqual({ seq, visible: false });
    expect((await api(app, dan, "GET", `/api/conversations/${g}/messages/${seq}`)).status).toBe(404);
  });

  it("in a social conversation, every file of an album downloads by its scope: its members do, a stranger and the Agent's own-conversation tools do not", async () => {
    const owner = await signUp(app, "olga");
    const [vic, sam] = [await signUp(app, "vic"), await signUp(app, "sam")];
    const agent = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const social = await seedSocial(app, { owner, agentId: agent.id, visitor: vic });
    const files = [await upload(vic, social.conversationId, "s1.txt", "text/plain", "social-1"), await upload(vic, social.conversationId, "s2.txt", "text/plain", "social-2")];
    const seq = await album(vic, social.conversationId, files, "给你看两个");
    const get = (who: Actor, url: string) => app.inject({ method: "GET", url, headers: { cookie: who.cookie } });
    for (const [k, f] of files.entries()) {
      for (const who of [vic, owner]) expect([f.name, who.handle, (await get(who, `/api/attachments/${f.id}`)).body]).toEqual([f.name, who.handle, `social-${k + 1}`]);
      expect([f.name, (await get(sam, `/api/attachments/${f.id}`)).statusCode]).toEqual([f.name, 404]);
      // The Agent: within the social conversation (its reply there) yes; from its own conversation's tools (notSocial) no.
      expect([f.name, (await findDownloadable(db, agent.id, f.id, { conversationId: social.conversationId, after: 0, upTo: seq }, true))?.name]).toEqual([f.name, f.name]);
      expect([f.name, await findDownloadable(db, agent.id, f.id, null, true)]).toEqual([f.name, null]);
    }
  });
});
