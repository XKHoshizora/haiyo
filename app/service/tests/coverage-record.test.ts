import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { queueRun } from "../src/agents/runs.ts";
import { ALBUM_NOTE, ContextPlan } from "../src/agents/runtime/context.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { albumFileSpec, fileSpec, NO_SUCH_FILE, READ_FILE } from "../src/agents/tools/file.ts";
import { attachmentCoverageSchema, storedFilesProblem } from "../src/messages/model.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, PNG } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { wave } from "./helpers/audio.ts";
import { pick } from "./helpers/catalog.ts";
import type { ModelCall } from "../src/models/gateway.ts";

/**
 * What a run records of the files it was asked about (design 2026-12-01 §6.3-6.4; T2): `agent_runs.attachment_coverage`, one entry
 * per current-turn message with files — written with the run's admission, from the context build — and finalised in the
 * transaction that posts the final reply, with what `read_file` reached in this run. Step 0: albums are made in place (no writer
 * exists yet), as T0's shape stores them.
 */

const model = {
  id: "eyes",
  label: "eyes",
  tier: "free",
  protocol: "anthropic",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "RECORD_TEST_KEY",
  model: "eyes-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 0,
  maxOutputTokens: 4096,
  contextTokens: 1_000_000,
  vision: true,
  pdf: true,
  reasoning: [],
};
const ENV = {
  RECORD_TEST_KEY: "not-a-real-key",
  SITE_MODELS: JSON.stringify([
    model,
    { ...model, id: "blind", model: "blind-1", vision: false, pdf: false },
    { ...model, id: "tiny", model: "tiny-1", contextTokens: 6000, maxOutputTokens: 200 },
    { ...model, id: "listens", protocol: "gemini", model: pick("a model that listens", (e) => e.audioIn === true).id },
  ]),
};
const gateway = scriptedGateway();
const store = useProbeBlobs("af-record-");
const { app, db } = useApp({ env: ENV, models: gateway, blobs: store.blobs, agentWorker: false, tools: true });

afterEach(() => {
  expect(gateway.pending()).toBe(0);
});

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
/** An album, made as context-album.test.ts makes one: sent as its first file, then stored as T0's `attachments`, the rest linked. */
async function sendAlbum(who: Actor, conv: string, files: Array<[string, Buffer | string]>, caption?: string) {
  const ids: string[] = [];
  for (const [name, data] of files) ids.push(await upload(who, conv, name, data));
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: ids[0], ...(caption === undefined ? {} : { text: caption }), clientTxn: `cr${++txn}` });
  expect(sent.status).toBe(201);
  const seq = sent.json.message.seq as number;
  const rows = await db.query<{ id: string; name: string; size: number; inline: boolean; mime: string }>(
    "select id::text as id, name, size::int as size, inline, mime from attachments where id = any($1::uuid[])",
    [ids],
  );
  const body = { ...(caption === undefined ? {} : { text: caption }), attachments: ids.map((id) => rows.rows.find((r) => r.id === id)!) };
  // Only a body T0 may store: an album of 2 to 10 well-formed files (`storedFilesProblem`).
  expect(storedFilesProblem(body)).toBe(null);
  await db.query("update messages set body = $3::jsonb where conversation_id = $1 and seq = $2", [conv, seq, JSON.stringify(body)]);
  await db.query("update attachments set message_id = (select id from messages where conversation_id = $1 and seq = $2) where id = any($3::uuid[])", [conv, seq, ids]);
  return { ids, seq };
}
/**
 * read_file's description as a request about no album is sent it: since design 2026-12-09 it names Word, Excel and PPT, and CSV since 2026-12-24
 * (a model that did not find it there told people it could not read theirs), in exactly the 288 bytes of 40fd7def's (`BEFORE_ALBUMS`), so what a request reserves and holds for its tools has not moved.
 */
const PLAIN_WORDING =
  "读对话里一个文件的文字，用文件编号（文件名前的那个，或查找结果里 file 的 ref，照抄；只写 f1 这样的编号也行）。Word、Excel、CSV 和 PPT 能读，图片和 PDF 不用它读。一次读一部分：没读完会给 next，用 from 接着读。";
/** read_file's description at 40fd7def, before albums. */
const BEFORE_ALBUMS =
  "读对话里一个文本文件的内容，用文件编号（对话里文件名前面的那个，或查找结果里 file 的 ref，原样照抄；只写 f1 这样的编号也行）。图片和 PDF 读不了。一次读一部分：还有没读的时候会给出 next，用 from 接着读。";
const recordOf = async (conv: string) =>
  (await db.query<{ c: unknown }>("select attachment_coverage as c from agent_runs where id = $1", [await latestRunId(db, conv)])).rows[0]!.c;
/** Every statement `fn` makes, its white space folded. */
async function statements(fn: () => Promise<unknown>): Promise<string[]> {
  const texts: string[] = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text?: string } | undefined;
    const text = typeof q === "string" ? q : q?.text;
    if (typeof text === "string") texts.push(text.replace(/\s+/g, " "));
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    await fn();
  } finally {
    pg.Client.prototype.query = original;
  }
  return texts;
}
/** `n` more lines of `who`'s in `conv`, written straight into the table (more than the send limit allows): `kind` text, or file (`file`). */
async function lines(conv: string, who: Actor, n: number, file = false): Promise<void> {
  await db.query(
    `with c as (update conversations set seq = seq + $3 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body)
     select $1, c.seq - $3 + k, $2, $4,
            case when $4 = 'file' then jsonb_build_object('attachment', jsonb_build_object('id', gen_random_uuid()::text, 'name', 'x' || k || '.txt', 'size', 1, 'inline', false))
                 else jsonb_build_object('text', repeat('长', 40) || k) end
       from c, generate_series(1, $3::int) k`,
    [conv, who.id, n, file ? "file" : "text"],
  );
}

/**
 * Every file message of `who`'s in `conv` made a call of the queued reply, as a queued reply absorbs each call (runs.ts `foldInto`: its
 * `call_seqs`) — for rows written straight into the table, which no trigger saw (T4 part 3, item 2: only calls are recorded).
 */
async function foldFiles(conv: string, who: Actor): Promise<void> {
  const folded = await db.query(
    `update agent_runs r set call_seqs = array(select distinct s from unnest(coalesce(r.call_seqs, array[r.covers_seq]) || array(
         select m.seq from messages m where m.conversation_id = r.conversation_id and m.sender_id = $2 and m.kind = 'file')) as x (s) order by s)
      where r.conversation_id = $1 and r.status = 'queued'`,
    [conv, who.id],
  );
  expect(folded.rowCount).toBe(1);
}

describe("the coverage record", () => {
  it("is written with the run: one entry per current-turn album, every file's state in the sender's order, a skipped one with its reason", async () => {
    const { owner, conv } = await owned("rec");
    const { ids, seq } = await sendAlbum(owner, conv, [["a.png", PNG], ["b.bin", Buffer.from([0, 1, 2, 0xff, 0])], ["c.txt", "丙"]], "看看");
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const record = await recordOf(conv);
    expect(record).toEqual([
      {
        seq,
        senderId: owner.id,
        n: 3,
        items: [
          { i: 1, id: ids[0], state: "shown" },
          { i: 2, id: ids[1], state: "omitted", reason: "not_text" },
          { i: 3, id: ids[2], state: "shown" },
        ],
      },
    ]);
    expect(attachmentCoverageSchema.safeParse(record).success).toBe(true);
  });

  it("a run about no file records nothing (the column stays null, as on every run before albums)", async () => {
    const { owner, conv } = await owned("recnone");
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "你好", clientTxn: `cr${++txn}` })).status).toBe(201);
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await recordOf(conv)).toBe(null);
  });

  it("a single file not looked at gets its entry in the plan's record", () => {
    const plan = new ContextPlan([{ role: "user", text: "", attachments: [{ id: "x", name: "x.png", image: true }], source: { seq: 3, senderId: "u" } }], 100_000);
    plan.omit(0, 0, "no_vision");
    expect(plan.coverage()).toEqual([{ seq: 3, senderId: "u", n: 1, items: [{ i: 1, id: "x", state: "omitted", reason: "no_vision" }] }]);
  });

  // T0's stored-record schema takes n = 1 since the step-0 integration (T4): the owner's ruling, a single file's line too.
  it("a legacy single-file message (today's route, unchanged) that the model could not see is stored with its run", async () => {
    const { owner, conv } = await owned("recone", "blind");
    const id = await upload(owner, conv, "a.png", PNG);
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: `cr${++txn}` });
    expect(sent.status).toBe(201);
    gateway.reply("看不到。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await recordOf(conv)).toEqual([{ seq: sent.json.message.seq, senderId: owner.id, n: 1, items: [{ i: 1, id, state: "omitted", reason: "no_vision" }] }]);
  });

  it("is written by the admission's own statement: a run about an album makes exactly the statements a run about one file makes", async () => {
    // A model that cannot see: no image is looked up or read, so the two runs differ only in what they record.
    const one = await owned("recstone", "blind");
    const id = await upload(one.owner, one.conv, "a.png", PNG);
    expect((await api(app, one.owner, "POST", `/api/conversations/${one.conv}/messages`, { attachmentId: id, clientTxn: `cr${++txn}` })).status).toBe(201);
    gateway.reply("看不到。");
    const legacy = await statements(() => app.agentWorker.runOnce());
    const two = await owned("recsttwo", "blind");
    await sendAlbum(two.owner, two.conv, [["a.png", PNG], ["b.png", PNG]]);
    gateway.reply("看不到。");
    const album = await statements(() => app.agentWorker.runOnce());
    expect(await recordOf(two.conv)).not.toBe(null);
    expect(album.length).toBe(legacy.length);
  });

  it("in a group, records only the messages that called the Agent: an album someone posted beside the call is shown, not recorded", async () => {
    const [v, m, n] = [await signUp(app, "recgv"), await signUp(app, "recgm"), await signUp(app, "recgn")];
    const g = await group(app, v, "记录群", [m, n]);
    const agent = await mustCreateAgent(app, v, { handle: "recg_bot", model: { source: "site", id: "eyes" }, persona: "简短。", memory: false });
    expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await sendAlbum(m, g, [["m1.txt", "米"], ["m2.txt", "面"]], "随便发发");
    const called = await sendAlbum(n, g, [["n1.txt", "牛"], ["n2.bin", Buffer.from([0, 1, 2, 0xff, 0])]], "@recg_bot 看看这两个");
    gateway.reply("看了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await recordOf(g)).toEqual([
      {
        seq: called.seq,
        senderId: n.id,
        n: 2,
        items: [
          { i: 1, id: called.ids[0], state: "shown" },
          { i: 2, id: called.ids[1], state: "omitted", reason: "not_text" },
        ],
      },
    ]);
  });

  it("an album of the current turn that was never read (the newer messages alone are past the budget) is recorded as the budget's", async () => {
    const { owner, conv } = await owned("recunread", "tiny");
    const { ids, seq } = await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], "先看这两个");
    // Two hundred more lines of the owner's in the same turn (written straight into the table: more than the send limit allows), each
    // heavier than the tiny model's budget leaves room for many of.
    await db.query(
      `with c as (update conversations set seq = seq + 200 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body)
       select $1, c.seq - 200 + k, $2, 'text', jsonb_build_object('text', repeat('长', 40) || k) from c, generate_series(1, 200) k`,
      [conv, owner.id],
    );
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "好了，回答吧", clientTxn: `cr${++txn}` })).status).toBe(201);
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await recordOf(conv)).toEqual([
      {
        seq,
        senderId: owner.id,
        n: 2,
        items: [
          { i: 1, id: ids[0], state: "omitted", reason: "budget" },
          { i: 2, id: ids[1], state: "omitted", reason: "budget" },
        ],
      },
    ]);
  });

  // T4 part 3, item 2 (review finding 2): in the Agent's own conversation with replyMode "mention", an owner's message that does not call it
  // is shown but not addressed — the record (and so the line) names only the messages the run accepted as calls (`call_seqs`).
  it("an Agent that answers only when called: a file its owner sent without calling it is not recorded, read or unread; a called one is", async () => {
    const mentionOnly = async (name: string, modelId: string) => {
      const owner = await signUp(app, name);
      const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, model: { source: "site", id: modelId }, persona: "简短。", memory: false, replyMode: "mention" });
      return { owner, conv: agent.conversationId as string, call: `@${name}_bot` };
    };
    const runs = async (conv: string) => (await db.query<{ n: number }>("select count(*)::int as n from agent_runs where conversation_id = $1", [conv])).rows[0]!.n;
    // Shown: a binary file sent without a call (no run), then a call — the file is in the context, not shown as content, not addressed.
    {
      const { owner, conv, call } = await mentionOnly("recmo", "eyes");
      const id = await upload(owner, conv, "b.bin", Buffer.from([0, 1, 2, 0xff, 0]));
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: `cr${++txn}` })).status).toBe(201);
      expect(await runs(conv)).toBe(0);
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: `${call} 看看刚才那个`, clientTxn: `cr${++txn}` })).status).toBe(201);
      const before = gateway.calls.length;
      gateway.reply("看不了。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(JSON.stringify(gateway.calls[before]!.messages)).toContain("b.bin");
      expect(await recordOf(conv)).toBe(null);
      const reply = (await db.query<{ seq: string }>("select seq::text as seq from messages where client_txn = $1", [await latestRunId(db, conv)])).rows[0]!.seq;
      const read = await api(app, owner, "GET", `/api/conversations/${conv}/messages/${reply}`);
      expect([read.status, "coverage" in read.json.message]).toEqual([200, false]);
      // A file sent WITH a call (its caption calls the Agent) is recorded for its sender.
      const called = await upload(owner, conv, "c.bin", Buffer.from([0, 1, 2, 0xff, 0]));
      const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { attachmentId: called, text: `${call} 这个呢`, clientTxn: `cr${++txn}` });
      expect(sent.status).toBe(201);
      gateway.reply("也看不了。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(await recordOf(conv)).toEqual([{ seq: sent.json.message.seq, senderId: owner.id, n: 1, items: [{ i: 1, id: called, state: "omitted", reason: "not_text" }] }]);
    }
    // Unread: an album sent without a call, then more of the turn than the budget reads, then a call — never read, never addressed.
    {
      const { owner, conv, call } = await mentionOnly("recmou", "tiny");
      await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], "先放这儿");
      expect(await runs(conv)).toBe(0);
      await lines(conv, owner, 200);
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: `${call} 好了`, clientTxn: `cr${++txn}` })).status).toBe(201);
      gateway.reply("好。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(await recordOf(conv)).toBe(null);
    }
  });

  // T4 part 3, item 4 (review finding 4): an errand's notice or report the Agent authored is no reply — the unread files the run was
  // addressed are fetched by their seqs, never bounded by the Agent's latest message.
  it("an addressed album behind an errand notice or report of the Agent's and 200 long lines is still recorded as the budget's", async () => {
    for (const [name, kind, body] of [
      ["recnotice", "system", { event: "errand_line", text: "（托办进展）" }],
      ["recreport", "text", { text: "对方回话了。", report: true }],
    ] as const) {
      const { owner, agent, conv } = await owned(name, "tiny");
      const { ids, seq } = await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], "先看这两个");
      // The Agent's own message after it, written as errands/deliver.ts writes one (sender the Agent; a notice's kind, or a report's body).
      await db.query(
        `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
         insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, $3, $4::jsonb from c`,
        [conv, agent.id, kind, JSON.stringify(body)],
      );
      await lines(conv, owner, 200);
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "好了，回答吧", clientTxn: `cr${++txn}` })).status).toBe(201);
      gateway.reply("好。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect([name, await recordOf(conv)]).toEqual([
        name,
        [{ seq, senderId: owner.id, n: 2, items: [{ i: 1, id: ids[0], state: "omitted", reason: "budget" }, { i: 2, id: ids[1], state: "omitted", reason: "budget" }] }],
      ]);
    }
  });

  it("an unread album behind more than 200 unread file messages of the same turn is still recorded (nothing is cut at a count)", async () => {
    const { owner, conv } = await owned("recdeep", "tiny");
    const { ids, seq } = await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], "最早的两个");
    // 201 single-file messages after it, then 200 heavy lines: the reading stops at the lines; every file message is older.
    await lines(conv, owner, 201, true);
    await lines(conv, owner, 200);
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "好了，回答吧", clientTxn: `cr${++txn}` })).status).toBe(201);
    // Each file message a call of the reply, as sent ones would be.
    await foldFiles(conv, owner);
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // The album, and (since T0's schema takes n = 1, T4) each of the 201 single files after it, every file the budget's.
    const record = (await recordOf(conv)) as Array<{ seq: number; n: number; items: Array<{ state: string; reason?: string }> }>;
    expect(record[0]).toEqual({ seq, senderId: owner.id, n: 2, items: [{ i: 1, id: ids[0], state: "omitted", reason: "budget" }, { i: 2, id: ids[1], state: "omitted", reason: "budget" }] });
    expect(record.slice(1).map((e) => e.seq)).toEqual(Array.from({ length: 201 }, (_, k) => seq + 1 + k));
    expect(record.slice(1).every((e) => e.n === 1 && e.items[0]!.state === "omitted" && e.items[0]!.reason === "budget")).toBe(true);
    // …and what the asker reads under the reply is ONE summary of all 203 files, not 202 entries (the owner's rule, T4 part 2).
    const reply = (await db.query<{ seq: string }>("select seq::text as seq from messages where client_txn = $1", [await latestRunId(db, conv)])).rows[0]!.seq;
    const read = await api(app, owner, "GET", `/api/conversations/${conv}/messages/${reply}`);
    expect([read.status, read.json.message.coverage]).toEqual([200, { n: 203, shown: 0, truncated: 0, reasons: { budget: 203 } }]);
  });

  // T4 part 4, item B (rereview): the files of the run's addressed calls are its assignment's (`call_seqs`, the same for every attempt),
  // never bounded by an Agent message among what is read — a failed attempt's acknowledgement included.
  it("a retry after an acknowledgement then a failure records the same files as the attempt did — an addressed single file older than the first 200 rows included — and its reply says the same line", async () => {
    const { owner, conv } = await owned("recackretry", "tiny");
    const id = await upload(owner, conv, "old.bin", Buffer.from([0, 1, 2, 0xff, 0]));
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: `cr${++txn}` });
    expect(sent.status).toBe(201);
    const seq = sent.json.message.seq as number;
    await lines(conv, owner, 200);
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "好了，回答吧", clientTxn: `cr${++txn}` })).status).toBe(201);
    const expected = [{ seq, senderId: owner.id, n: 1, items: [{ i: 1, id, state: "omitted", reason: "budget" }] }];
    // Attempt 1: it says something before a tool call (posted at once: the acknowledgement), then its next round fails.
    gateway.callTools([{ name: "current_time", input: {} }], { text: "我看一下。" }).fail("provider_unavailable", { status: 502 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const failed = await latestRunId(db, conv);
    expect((await db.query<{ status: string }>("select status from agent_runs where id = $1", [failed])).rows[0]!.status).toBe("failed");
    expect(await recordOf(conv)).toEqual(expected);
    const ack = await db.query<{ body: { ack?: boolean } }>("select m.body from messages m join agents a on a.principal_id = m.sender_id where m.conversation_id = $1", [conv]);
    expect(ack.rows.map((r) => r.body.ack)).toEqual([true]);
    // The retry: the acknowledgement stands and is read with the turn; the assignment is the same, and so is the record.
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: failed })).status).toBe(201);
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await latestRunId(db, conv)).not.toBe(failed);
    expect(await recordOf(conv)).toEqual(expected);
    const reply = (await db.query<{ seq: string }>("select seq::text as seq from messages where client_txn = $1", [await latestRunId(db, conv)])).rows[0]!.seq;
    const read = await api(app, owner, "GET", `/api/conversations/${conv}/messages/${reply}`);
    expect([read.status, read.json.message.coverage]).toEqual([200, { n: 1, shown: 0, truncated: 0, reasons: { budget: 1 } }]);
  });

  it("a late reply of the Agent's on the first page, to a message before what is kept, does not stop the second page recovering the turn's unread albums", async () => {
    const { owner, conv } = await owned("reclate", "tiny");
    // The Agent's reply to the owner's first line…
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "第一句", clientTxn: `cr${++txn}` })).status).toBe(201);
    gateway.reply("早。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const reply = (await db.query<{ id: string }>("select m.id::text as id from messages m join agents a on a.principal_id = m.sender_id where m.conversation_id = $1", [conv])).rows[0]!.id;
    // …then the turn: 201 albums (written straight into the table), 200 heavy lines, 198 light ones…
    const first = (await db.query<{ seq: string }>("select seq::text as seq from conversations where id = $1", [conv])).rows[0]!.seq;
    await db.query(
      `with c as (update conversations set seq = seq + 201 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body)
       select $1, c.seq - 201 + k, $2, 'file',
              jsonb_build_object('attachments', jsonb_build_array(
                jsonb_build_object('id', gen_random_uuid()::text, 'name', 'a' || k || '.txt', 'size', 1, 'inline', false),
                jsonb_build_object('id', gen_random_uuid()::text, 'name', 'b' || k || '.txt', 'size', 1, 'inline', false)))
         from c, generate_series(1, 201) k`,
      [conv, owner.id],
    );
    await lines(conv, owner, 200);
    await db.query(
      `with c as (update conversations set seq = seq + 198 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body)
       select $1, c.seq - 198 + k, $2, 'text', jsonb_build_object('text', '嗯') from c, generate_series(1, 198) k`,
      [conv, owner.id],
    );
    // …and the reply, posted late: it lands on the first page, still answering the first line, before everything kept.
    await db.query("with c as (update conversations set seq = seq + 1 where id = $1 returning seq) update messages set seq = (select seq from c) where id = $2", [conv, reply]);
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "好了，回答吧", clientTxn: `cr${++txn}` })).status).toBe(201);
    await foldFiles(conv, owner);
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // Every album of the turn, none of which was read, is recorded as the budget's (zero at 6c198909, 200 at 40fd7def).
    const record = (await recordOf(conv)) as Array<{ seq: number; n: number; items: Array<{ state: string; reason?: string }> }>;
    expect(record.map((e) => e.seq)).toEqual(Array.from({ length: 201 }, (_, k) => Number(first) + 1 + k));
    expect(record.every((e) => e.n === 2 && e.items.every((i) => i.state === "omitted" && i.reason === "budget"))).toBe(true);
  });

  it("a long turn the budget stops reading makes the statements of 40fd7def: no statement more than a short one, with an unread album or without", async () => {
    const run = async (name: string, setup: (owner: Actor, conv: string) => Promise<void>) => {
      const { owner, conv } = await owned(name, "tiny");
      await setup(owner, conv);
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "好了，回答吧", clientTxn: `cr${++txn}` })).status).toBe(201);
      gateway.reply("好。");
      const made = await statements(() => app.agentWorker.runOnce());
      return { made, record: await recordOf(conv) };
    };
    // A short text turn: everything is read in one page, as before albums.
    const short = await run("recshort", async (owner, conv) => lines(conv, owner, 3));
    // A long text turn: one page of 200, then the reading stops at the budget with more left.
    const long = await run("reclong", async (owner, conv) => lines(conv, owner, 400));
    // The same with an album the reading never reaches.
    const album = await run("reclongalbum", async (owner, conv) => {
      await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]]);
      await lines(conv, owner, 400);
    });
    expect(short.record).toBe(null);
    expect(long.record).toBe(null);
    expect(album.record).not.toBe(null);
    expect(long.made.length).toBe(short.made.length);
    expect(album.made.length).toBe(short.made.length);
  });

  it("a reply nobody asked for, and its owner's retry of one, answer no call: the album it was decided on is recorded for nobody", async () => {
    const [v, m, n] = [await signUp(app, "recpv"), await signUp(app, "recpm"), await signUp(app, "recpn")];
    const g = await group(app, v, "主动群", [m, n]);
    const agent = await mustCreateAgent(app, v, { handle: "recp_bot", model: { source: "site", id: "eyes" }, persona: "简短。", memory: false });
    // Proactive (set in place: this suite configures no judgement model, which only decides when such a reply is made).
    await db.query("update agents set proactive = true where principal_id = $1", [agent.id]);
    expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    // Nobody calls the Agent: the album is posted to the group.
    const seed = await sendAlbum(m, g, [["m1.txt", "米"], ["m2.bin", Buffer.from([0, 1, 2, 0xff, 0])]], "今晚吃什么");
    expect(await app.agentWorker.runOnce()).toBe(false);
    for (const caller of [{ id: null, lane: "proactive" as const }, { id: v.id, lane: "own" as const }]) {
      await db.tx(async (t) => {
        await lockConversation(t, g);
        await queueRun(t, { id: agent.id, ownerId: v.id }, g, seed.seq, "human", caller, [m.id], [seed.seq], seed.seq);
      });
      gateway.reply("我觉得吃面。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      const row = (await db.query<{ status: string; error: string | null; origin: string | null }>("select status, error, origin_seq::text as origin from agent_runs where id = $1", [await latestRunId(db, g)])).rows[0]!;
      expect(row).toEqual({ status: "done", error: null, origin: String(seed.seq) });
      // Shown the album as before, but no line is owed to its sender.
      expect(await recordOf(g)).toBe(null);
    }
  });

  it("the same for a single file (n = 1, T4): a proactive reply and its owner's retry record nobody; a call by the file itself records its sender", async () => {
    const [v, m, n] = [await signUp(app, "recp1v"), await signUp(app, "recp1m"), await signUp(app, "recp1n")];
    const g = await group(app, v, "主动群一", [m, n]);
    const agent = await mustCreateAgent(app, v, { handle: "recp1_bot", model: { source: "site", id: "eyes" }, persona: "简短。", memory: false });
    await db.query("update agents set proactive = true where principal_id = $1", [agent.id]);
    expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const id = await upload(m, g, "m.bin", Buffer.from([0, 1, 2, 0xff, 0]));
    const sent = await api(app, m, "POST", `/api/conversations/${g}/messages`, { attachmentId: id, text: "今晚吃什么", clientTxn: `cr${++txn}` });
    expect(sent.status).toBe(201);
    const seq = sent.json.message.seq as number;
    expect(await app.agentWorker.runOnce()).toBe(false);
    for (const caller of [{ id: null, lane: "proactive" as const }, { id: v.id, lane: "own" as const }]) {
      await db.tx(async (t) => {
        await lockConversation(t, g);
        await queueRun(t, { id: agent.id, ownerId: v.id }, g, seq, "human", caller, [m.id], [seq], seq);
      });
      gateway.reply("我觉得吃面。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(await recordOf(g)).toBe(null);
    }
    // The control: the same kind of file, sent as a call, is recorded for its sender.
    const id2 = await upload(n, g, "n.bin", Buffer.from([0, 1, 2, 0xff, 0]));
    const called = await api(app, n, "POST", `/api/conversations/${g}/messages`, { attachmentId: id2, text: "@recp1_bot 这是什么", clientTxn: `cr${++txn}` });
    expect(called.status).toBe(201);
    gateway.reply("看不了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await recordOf(g)).toEqual([{ seq: called.json.message.seq, senderId: n.id, n: 1, items: [{ i: 1, id: id2, state: "omitted", reason: "not_text" }] }]);
  });

  it("is finalised when the reply posts: read_file of a skipped text item to its end makes it shown, part of it truncated", async () => {
    const full = (c: string) => c.repeat(100_000);
    for (const [name, last, state] of [
      ["recend", "短文本", "shown"],
      ["recpart", "x".repeat(20_000), "truncated"],
    ] as const) {
      const { owner, conv } = await owned(name);
      const { ids } = await sendAlbum(owner, conv, [["a.txt", full("a")], ["b.txt", full("b")], ["c.txt", last]], "汇总");
      gateway.callTools([{ name: READ_FILE, input: { file: "f3" } }]).reply("好。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      const record = (await recordOf(conv)) as Array<{ items: unknown[] }>;
      expect(record[0]!.items).toEqual([
        { i: 1, id: ids[0], state: "shown" },
        { i: 2, id: ids[1], state: "shown" },
        state === "shown" ? { i: 3, id: ids[2], state: "shown" } : { i: 3, id: ids[2], state: "truncated", reason: "text_budget" },
      ]);
    }
  });

  // T4 part 3, item 3 (review finding 3): a page counts only once a model call that carried it was answered.
  it("a read whose round the upstream refused (422): the plain call answers without the page — the file stays as admitted, never looked at", async () => {
    const full = (c: string) => c.repeat(100_000);
    const { owner, conv } = await owned("rec422");
    const { ids } = await sendAlbum(owner, conv, [["a.txt", full("a")], ["b.txt", full("b")], ["c.txt", "短文本"]], "汇总");
    const before = gateway.calls.length;
    gateway.callTools([{ name: READ_FILE, input: { file: "f3" } }]).fail("provider_unavailable", { status: 422 }).reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // The read ran (round 2 carried it, refused), then the plain call: no steps, so no page.
    expect(gateway.calls.length - before).toBe(3);
    expect(gateway.calls[before + 1]!.steps?.length).toBe(1);
    expect(gateway.calls[before + 2]!.steps).toBeUndefined();
    const record = (await recordOf(conv)) as Array<{ items: unknown[] }>;
    expect(record[0]!.items[2]).toEqual({ i: 3, id: ids[2], state: "omitted", reason: "text_budget" });
  });

  it("only the final reply finalises it, never the acknowledgement posted after a read: with no final reply posted, the record stays as admitted", async () => {
    const full = (c: string) => c.repeat(100_000);
    const { owner, conv } = await owned("recack");
    const { ids } = await sendAlbum(owner, conv, [["a.txt", full("a")], ["b.txt", full("b")], ["c.txt", "短文本"]], "汇总");
    // Round 1 reads the skipped file to its end; round 2 says something before its call (posted at once: the acknowledgement); the
    // answer after it is empty, so no final reply is posted.
    gateway
      .callTools([{ name: READ_FILE, input: { file: "f3" } }])
      .callTools([{ name: "current_time", input: {} }], { text: "我再看一下时间。" })
      .reply("");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const texts = (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id <> $2 order by seq", [conv, owner.id])).rows.map((r) => r.text);
    expect(texts).toContain("我再看一下时间。");
    const record = (await recordOf(conv)) as Array<{ items: unknown[] }>;
    expect(record[0]!.items[2]).toEqual({ i: 3, id: ids[2], state: "omitted", reason: "text_budget" });

    // The same, with a final reply: the read is folded in when it posts.
    const again = await owned("recack2");
    const second = await sendAlbum(again.owner, again.conv, [["a.txt", full("a")], ["b.txt", full("b")], ["c.txt", "短文本"]], "汇总");
    gateway
      .callTools([{ name: READ_FILE, input: { file: "f3" } }])
      .callTools([{ name: "current_time", input: {} }], { text: "我再看一下时间。" })
      .reply("好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const finalised = (await recordOf(again.conv)) as Array<{ items: unknown[] }>;
    expect(finalised[0]!.items[2]).toEqual({ i: 3, id: second.ids[2], state: "shown" });
  });

  it("in the owner chat, a file whose id is not its own message's (a stale reference to a file the Agent may read elsewhere) gets no number: read_file cannot reach that file through it", async () => {
    const { owner, agent, conv } = await owned("recstale");
    // A file in a group the Agent is in: one it may read with its own conversation's read_file.
    const [m, n] = [await signUp(app, "recstalem"), await signUp(app, "recstalen")];
    const g = await group(app, owner, "别处", [m, n]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const elsewhere = await upload(m, g, "group.txt", "群里的另一份文件");
    expect((await api(app, m, "POST", `/api/conversations/${g}/messages`, { attachmentId: elsewhere, clientTxn: `cr${++txn}` })).status).toBe(201);
    // The owner's file message, today's route; then its body names the group's file (valid, readable, not this message's).
    const mine = await upload(owner, conv, "x.txt", "我自己的文件");
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { attachmentId: mine, clientTxn: `cr${++txn}` });
    expect(sent.status).toBe(201);
    const size = (await db.query<{ size: number }>("select size::int as size from attachments where id = $1", [elsewhere])).rows[0]!.size;
    await db.query("update messages set body = jsonb_set(body, '{attachment}', $3::jsonb) where conversation_id = $1 and seq = $2", [
      conv,
      sent.json.message.seq,
      JSON.stringify({ id: elsewhere, name: "x.txt", size, inline: false, mime: "text/plain" }),
    ]);
    const before = gateway.calls.length;
    gateway.callTools([{ name: READ_FILE, input: { file: "f1" } }]).reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // What read_file f1 returned: never the other file.
    const second = JSON.stringify(gateway.calls[before + 1]!.steps);
    expect(second).not.toContain("群里的另一份文件");
    expect(second).toContain(NO_SUCH_FILE);
    // Its label: by name, with no number (and its content not shown: it is not this message's file).
    const first = JSON.stringify(gateway.calls[before]!.messages);
    expect(first).toContain("[文件：x.txt]");
    expect(first).not.toContain("〔f1〕");
    expect(first).not.toContain("群里的另一份文件");
  });

  it("a reply offered tools carries the album's sentence also in the text it is sent when its upstream refuses them", async () => {
    const { owner, conv } = await owned("recfallback");
    await sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], "看看");
    const before = gateway.calls.length;
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls[before]!;
    expect(call.tools?.length ?? 0).toBeGreaterThan(0);
    expect(call.system).toContain(ALBUM_NOTE);
    expect(call.systemWithoutTools).toContain(ALBUM_NOTE);
    // The next reply is still shown the album (as history): both its texts carry the sentence too.
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "还有呢", clientTxn: `cr${++txn}` })).status).toBe(201);
    gateway.reply("没了。");
    const next = gateway.calls.length;
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls[next]!.systemWithoutTools).toBeDefined();
    expect(gateway.calls[next]!.systemWithoutTools).toContain(ALBUM_NOTE);
  });

  // T2 rereview 3, item B (fixed at T4 part 2): what was READ is not what is sent. An older album the budget drops leaves the request
  // as it was before albums: no sentence in either system text, read_file's wording for no album (`PLAIN_WORDING`).
  it("an older album the plan drops (behind a reply longer than the budget): the request is sent no album sentence and read_file's wording for no album", async () => {
    const { owner, conv } = await owned("recdropped", "tiny");
    await sendAlbum(owner, conv, [["旧甲.txt", "甲"], ["旧乙.txt", "乙"]], "旧的两个");
    // The Agent's reply to it: longer than the tiny model's whole context (7000 characters of 3 bytes, 7000 tokens; 6000 tokens).
    gateway.reply("长".repeat(7000));
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "你好", clientTxn: `cr${++txn}` })).status).toBe(201);
    const before = gateway.calls.length;
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls[before]!;
    // The album was on the page read (one page holds all three), but the plan renders only the newest message.
    const shown = JSON.stringify(call.messages);
    expect([shown.includes("你好"), shown.includes("旧甲.txt"), shown.includes("长长长")]).toEqual([true, false, false]);
    // Tools were offered (else nothing below is asked): read_file in its wording for no album; neither system text has the sentence.
    expect(call.tools?.length ?? 0).toBeGreaterThan(0);
    expect(call.tools!.find((t) => t.name === READ_FILE)!.description).toBe(PLAIN_WORDING);
    expect(call.system).not.toContain(ALBUM_NOTE);
    expect(call.systemWithoutTools).toBeDefined();
    expect(call.systemWithoutTools).not.toContain(ALBUM_NOTE);
  });

  it("read_file's description names Word, Excel and PPT (design 2026-12-09) in 40fd7def's 288 bytes; an album's wording (files[].ref) takes exactly its bytes", () => {
    expect(fileSpec.description).toBe(PLAIN_WORDING);
    expect(fileSpec.description).toContain("Word、Excel、CSV 和 PPT 能读");
    expect(Buffer.byteLength(PLAIN_WORDING, "utf8")).toBe(288);
    expect(Buffer.byteLength(BEFORE_ALBUMS, "utf8")).toBe(288);
    expect(albumFileSpec.description).toContain("file 或 files 的 ref");
    expect(albumFileSpec.description).toContain("Word、Excel、CSV 和 PPT 能读");
    expect({ ...albumFileSpec, description: PLAIN_WORDING }).toEqual(fileSpec);
    // The same bytes: a request reserves (its weight, ceil(bytes / 3), at the plan's ratio, decided before the context is read) and holds
    // (its bytes) exactly what it did before albums and before the Office wording, whichever wording it is sent.
    expect(Buffer.byteLength(albumFileSpec.description, "utf8")).toBe(288);
    const then = { ...fileSpec, description: BEFORE_ALBUMS };
    for (const ratio of [1, 1.2, 1.5, 2.37]) {
      expect(estimateTokens(JSON.stringify(albumFileSpec), ratio)).toBe(estimateTokens(JSON.stringify(fileSpec), ratio));
      expect(estimateTokens(JSON.stringify(fileSpec), ratio)).toBe(estimateTokens(JSON.stringify(then), ratio));
    }
  });

  it("a reply about no album is sent read_file's wording for no album, text for text; one about an album its wording, at the same reservation", async () => {
    const sentTools = async (name: string, send: (owner: Actor, conv: string) => Promise<unknown>) => {
      const { owner, conv } = await owned(name);
      await send(owner, conv);
      const before = gateway.calls.length;
      gateway.reply("好。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      return gateway.calls[before]!.tools!;
    };
    const plain = await sentTools("recreserve", async (owner, conv) =>
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "你好", clientTxn: `cr${++txn}` })).status).toBe(201),
    );
    const read = plain.find((t) => t.name === READ_FILE)!;
    expect(read.description).toBe(PLAIN_WORDING);
    const album = await sentTools("recreservealbum", (owner, conv) => sendAlbum(owner, conv, [["a.txt", "甲"], ["b.txt", "乙"]], "看看"));
    expect(album.find((t) => t.name === READ_FILE)!.description).toBe(albumFileSpec.description);
    // And the search names an album's files only then (T4 part 3, item 1): a request about no album is sent de3c6525's text.
    expect(album.find((t) => t.name === "search_messages")!.description).toContain("moreFiles");
    expect(plain.find((t) => t.name === "search_messages")!.description).not.toContain("moreFiles");
    // What the definitions reserve (`begin`: estimateTokens of them, at the plan's ratio) is the same for both, and 40fd7def's.
    const then = plain.map((t) => (t.name === READ_FILE ? { ...t, description: BEFORE_ALBUMS } : t));
    for (const ratio of [1, 1.5]) {
      expect(estimateTokens(JSON.stringify(plain), ratio)).toBe(estimateTokens(JSON.stringify(then), ratio));
      expect(estimateTokens(JSON.stringify(album), ratio)).toBe(estimateTokens(JSON.stringify(then), ratio));
    }
  });
});

describe("a recording the Agent was given with a posted answer", () => {
  const clips = (call: ModelCall) => call.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio"));
  const texts = (call: ModelCall) => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
  const delivered = "（你在收到它的那一轮听过这段录音；音频只随那一轮发送，这里只留文件名）";
  const send = async (who: Actor, conv: string, extra: Record<string, unknown>): Promise<number> => {
    const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { clientTxn: `cr${++txn}`, ...extra });
    expect(sent.status).toBe(201);
    return sent.json.message.seq as number;
  };

  it("a quote from far above brings it back as its label, never as its bytes again", async () => {
    const [owner, mia, ned] = [await signUp(app, "hqown"), await signUp(app, "hqmia"), await signUp(app, "hqned")];
    const g = await group(app, owner, "录音群", [mia, ned]);
    const agent = await mustCreateAgent(app, owner, { handle: "hq_bot", model: { source: "site", id: "listens" }, persona: "简短。", memory: false });
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const seq = await send(mia, g, { attachmentId: await upload(mia, g, "a.wav", wave(1)), text: "@hq_bot 听听" });
    gateway.reply("好");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(clips(gateway.calls.at(-1)!).length).toBe(1);
    // The recording and its answer fall out of the group's latest 80 messages.
    await db.query(
      `with c as (update conversations set seq = seq + 90 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body)
       select $1, c.seq - 90 + k, $2, 'text', jsonb_build_object('text', k::text) from c, generate_series(1, 90) k`,
      [g, mia.id],
    );
    await send(ned, g, { text: "@hq_bot 你还记得这段吗", replyToSeq: seq });
    gateway.reply("记得");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls.at(-1)!;
    expect(clips(call).length).toBe(0);
    expect(texts(call).some((s) => s.includes("a.wav") && s.endsWith(delivered))).toBe(true);
  });

  it("the same call answered again after a posted answer (what 重新生成 queues) reads the label, never the bytes", async () => {
    const { owner, agent, conv } = await owned("hqagain", "listens");
    const seq = await send(owner, conv, { attachmentId: await upload(owner, conv, "a.wav", wave(1)), text: "画一只猫" });
    gateway.reply("这张图创作失败。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(clips(gateway.calls.at(-1)!).length).toBe(1);
    // As runs.ts `redrawPicture` queues it: the owner's own message again, its answer after it left out of the turn.
    await db.tx(async (t) => {
      await lockConversation(t, conv);
      await queueRun(t, { id: agent.id, ownerId: owner.id }, conv, seq, "human", { id: owner.id, lane: "own" }, [owner.id], [seq]);
    });
    gateway.reply("画好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const again = gateway.calls.at(-1)!;
    expect(clips(again).length).toBe(0);
    expect(texts(again).some((s) => s.includes("a.wav") && s.endsWith(delivered))).toBe(true);
    const row = (await db.query("select attachment_coverage from agent_runs where conversation_id = $1 and purpose = 'reply' order by created_at desc limit 1", [conv])).rows[0];
    expect(row.attachment_coverage[0].items[0].state).toBe("shown");
  });

  it("in a group, the mention 重新生成 asks again brings back the recording sent beside it as its label, never its bytes", async () => {
    const [owner, mia, ned] = [await signUp(app, "hrown"), await signUp(app, "hrmia"), await signUp(app, "hrned")];
    const g = await group(app, owner, "录音群", [mia, ned]);
    const agent = await mustCreateAgent(app, owner, { handle: "hr_bot", model: { source: "site", id: "listens" }, persona: "简短。", memory: false });
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await send(mia, g, { attachmentId: await upload(mia, g, "a.wav", wave(1)) });
    const mention = await send(owner, g, { text: "@hr_bot 照这段画一张" });
    gateway.reply("这张图创作失败。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(clips(gateway.calls.at(-1)!).length).toBe(1);
    // As runs.ts `redrawPicture` queues it in a group: the owner's mention alone, its answer after it left out of the turn.
    await db.tx(async (t) => {
      await lockConversation(t, g);
      await queueRun(t, { id: agent.id, ownerId: owner.id }, g, mention, "human", { id: owner.id, lane: "own" }, [owner.id], [mention]);
    });
    gateway.reply("画好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const again = gateway.calls.at(-1)!;
    expect(clips(again).length).toBe(0);
    expect(texts(again).some((s) => s.includes("a.wav") && s.endsWith(delivered))).toBe(true);
  });

  it("a recording that was forwarded is heard in the reply to it, whether a note came with it or not", async () => {
    const { owner, conv } = await owned("hqfwd", "listens");
    const mia = await signUp(app, "hqfwd_mia");
    const { conversationId: chat } = await befriend(app, owner, mia);
    const { seq } = await sendAlbum(mia, chat, [["语音.wav", wave(1)], ["语音2.wav", wave(1)]]);
    for (const over of [{}, { note: "她说了什么？" }]) {
      const sent = await api(app, owner, "POST", `/api/conversations/${conv}/forwards`, { from: chat, seqs: [seq], clientTxn: `hqfwd${++txn}`, ...over });
      expect(sent.status, JSON.stringify(sent.json)).toBe(201);
      gateway.reply("她说周六去。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect([over, clips(gateway.calls.at(-1)!).length]).toEqual([over, 2]);
    }
  });

  it("a later round that has to drop the clip leaves the record that it was heard", async () => {
    const { owner, conv } = await owned("hqround", "listens");
    await send(owner, conv, { attachmentId: await upload(owner, conv, "a.wav", wave(1)) });
    gateway.callTools([{ name: "current_time", input: {} }]);
    const hold = gateway.hang();
    const running = app.agentWorker.runOnce();
    const second = await hold.reached;
    expect(clips(second).length).toBe(1);
    second.onAudioOmitted?.("audio_size");
    hold.release("好");
    await running;
    const row = (await db.query("select attachment_coverage from agent_runs where conversation_id = $1 and purpose = 'reply'", [conv])).rows[0];
    expect(row.attachment_coverage[0].items[0].state).toBe("shown");
    await send(owner, conv, { text: "2" });
    gateway.reply("ok");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(texts(gateway.calls.at(-1)!).some((s) => s.includes("a.wav") && s.endsWith(delivered))).toBe(true);
  });
});
