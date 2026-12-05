import { afterEach, describe, expect, it } from "vitest";
import { insertMessage, type AttachmentCoverage, type AttachmentRef } from "../src/messages/model.ts";
import { acknowledgementTxn, coverageOf } from "../src/messages/read.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect, type TestSocket } from "./helpers/ws.ts";

/**
 * The asker's quiet line (design 2026-12-01 §6.4, S4): a reply's run keeps, per current-turn album, what its model was shown of each
 * file (`agent_runs.attachment_coverage`, written by T2; set here by SQL). What anyone READS of it is a projection, made per reader in
 * `toWireForReaders` (HTTP, sync and the live push alike): on the run's final reply, for reader R, ONE summary of every file message of
 * R's the record names — that R can still see, as R can see the reply — when a file of them was not shown: `{n, shown, truncated,
 * reasons}`, summed over those messages (the owner's rule, T4 part 2: the line is quiet and there is one of it). Nobody else gets the
 * key; seqs, ids, names and sizes never.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false });

afterEach(async () => {
  await closeAllSockets();
});

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `cov${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
const file = (k: number): AttachmentRef => ({ id: `0d000000-0000-4000-8000-0000000000${String(k).padStart(2, "0")}`, name: `f${k}.pdf`, size: 10, inline: false, mime: "application/pdf" });
/** An album of `n` files sent by `who` (stored straight: no writer exists in step 0). */
const album = async (who: Actor, conv: string, n: number): Promise<number> => {
  const files = Array.from({ length: n }, (_, k) => file(k + 1)) as unknown as [AttachmentRef, AttachmentRef];
  return (await db.tx((t) => insertMessage(t, conv, who.id, "file", { text: "这些是什么？", attachments: files }, `alb${++txn}`))).seq;
};
/** A record of `seq` (sent by `senderId`) whose files are `states` (`shown`, `truncated`, or a reason: omitted for it). */
const entry = (seq: number, senderId: string, states: string[]): AttachmentCoverage[number] =>
  ({
    seq,
    senderId,
    n: states.length,
    items: states.map((s, k) => (s === "shown" || s === "truncated" ? { i: k + 1, id: file(k + 1).id, state: s } : { i: k + 1, id: file(k + 1).id, state: "omitted", reason: s })),
  }) as AttachmentCoverage[number];

/**
 * owen's group with mia and ned; owen's Agent `cov_bot` is in it. Everyone has a socket open. `ask` (mia's mention) queues a reply,
 * which is claimed and begun; `post` stores `record` on its run first, then posts the reply (as T2's finalising transaction will).
 */
async function world() {
  const [owen, mia, ned] = [await signUp(app, "owen"), await signUp(app, "mia"), await signUp(app, "ned")];
  const g = await group(app, owen, "周末读书会", [mia, ned]);
  const bot = (await mustCreateAgent(app, owen, { handle: "cov_bot", name: "小盖", model: { source: "site", id: "fast" }, persona: "你是小盖。" })) as { id: string };
  expect((await api(app, owen, "POST", `/api/conversations/${g}/members`, { principalId: bot.id })).status).toBe(201);
  const sockets = new Map<Actor, TestSocket>();
  for (const who of [owen, mia, ned]) sockets.set(who, await connect(app, who));
  /** mia's mention queues a reply; it is claimed and begun. */
  const ask = async () => {
    const asked = await api(app, mia, "POST", `/api/conversations/${g}/messages`, { text: "@cov_bot 帮我看看", clientTxn: `cov${++txn}` });
    expect([asked.status, asked.json.message.refused, asked.json.message.mentions]).toEqual([201, undefined, [{ id: bot.id, start: 0, length: 8 }]]);
    const ticket = (await app.agentPort.claimNext())!;
    const prepared = await app.agentPort.begin(ticket);
    if ("status" in prepared) throw new Error(`begin ended the run: ${JSON.stringify(prepared)}`);
    return ticket;
  };
  /** Stores `record` on the run, posts its reply, and returns the reply's seq once every socket has it. */
  const post = async (ticket: { id: string }, record: unknown): Promise<number> => {
    await db.query("update agent_runs set attachment_coverage = $2::jsonb where id = $1", [ticket.id, JSON.stringify(record)]);
    expect(await app.agentPort.post(ticket as never, { text: "看过了。", reasoning: "", stopped: false, truncated: false })).toBe("posted");
    const seq = Number((await db.query<{ seq: string }>("select seq from messages where client_txn = $1", [ticket.id])).rows[0]!.seq);
    const marker = await say(owen, g, "好");
    for (const s of sockets.values()) await s.waitFor((e) => e.type === "message" && e.message.conversationId === g && e.message.seq === marker);
    return seq;
  };
  return { owen, mia, ned, g, bot, sockets, ask, post };
}
type World = Awaited<ReturnType<typeof world>>;

/** What `who` reads of reply `seq`'s coverage on every path: the single route, the history page, /api/sync and every live push of it. */
async function readsOf(w: World, who: Actor, seq: number): Promise<Array<[string, unknown]>> {
  // The message must be there on every path: an absent key is only read off a message that was read.
  const has = (m: any) => {
    expect(m?.seq).toBe(seq);
    return "coverage" in m ? m.coverage : "absent";
  };
  const out: Array<[string, unknown]> = [];
  out.push(["single", has((await api(app, who, "GET", `/api/conversations/${w.g}/messages/${seq}`)).json.message)]);
  out.push(["history", has((await api(app, who, "GET", `/api/conversations/${w.g}/messages`)).json.messages.find((m: any) => m.seq === seq))]);
  out.push(["sync", has((await api(app, who, "GET", "/api/sync")).json.messages.find((m: any) => m.conversationId === w.g && m.seq === seq))]);
  const frames = w.sockets.get(who)!.events.filter((e) => e.type === "message" && e.message.conversationId === w.g && e.message.seq === seq);
  expect(frames.length).toBeGreaterThan(0);
  for (const f of frames) out.push(["push", has(f.message)]);
  return out;
}

describe("coverageOf, the projection of the kept entries", () => {
  it("ONE summary of all of them: n is every file of every kept message (an all-shown one too), the states and reasons summed; counts add up to n", () => {
    const mia = "0e000000-0000-4000-8000-000000000001";
    expect(coverageOf([entry(7, mia, ["truncated", "shown", "truncated"]), entry(9, mia, ["shown", "shown"]), entry(11, mia, ["image_size", "images_max", "image_size"]), entry(12, mia, ["budget"])])).toEqual({
      n: 9,
      shown: 3,
      truncated: 2,
      reasons: { image_size: 2, images_max: 1, budget: 1 },
    });
    // Only cut: no reason.
    expect(coverageOf([entry(7, mia, ["truncated", "shown"])])).toEqual({ n: 2, shown: 1, truncated: 1, reasons: {} });
  });

  it("everything shown, nothing kept, or nothing that parses: none (null); a malformed entry is left out of the sum; one message named twice counts once", () => {
    const mia = "0e000000-0000-4000-8000-000000000001";
    const none = [coverageOf(null), coverageOf({}), coverageOf([]), coverageOf([null, 3, "x"]), coverageOf([entry(9, mia, ["shown", "shown"]), entry(10, mia, ["shown"])])];
    expect(none).toEqual([null, null, null, null, null]);
    expect(coverageOf([entry(7, mia, ["budget", "shown"]), { seq: 8, senderId: mia, n: 2, items: [] }, entry(7, mia, ["budget", "shown"])])).toEqual({
      n: 2,
      shown: 1,
      truncated: 0,
      reasons: { budget: 1 },
    });
  });
});

describe("a reply's coverage: the album's sender's alone", () => {
  it("the asker reads ONE summary of all her albums the reply covers — counts only, reasons by count — on every path; the Agent's owner and a bystander get no key", async () => {
    const w = await world();
    const ticket = await w.ask();
    const a = await album(w.mia, w.g, 3);
    const b = await album(w.mia, w.g, 4);
    const all = await album(w.mia, w.g, 2);
    const reply = await w.post(ticket, [
      entry(a, w.mia.id, ["shown", "budget", "truncated"]),
      entry(b, w.mia.id, ["pdf_size", "pdf_size", "read_failed", "shown"]),
      entry(all, w.mia.id, ["shown", "shown"]),
    ]);
    // 3 + 4 + 2 files; the all-shown album counts in n and in shown.
    const want = { n: 9, shown: 4, truncated: 1, reasons: { budget: 1, pdf_size: 2, read_failed: 1 } };
    const hers = await readsOf(w, w.mia, reply);
    expect(hers.map(([path]) => path).slice(0, 4)).toEqual(["single", "history", "sync", "push"]);
    expect(hers).toEqual(hers.map(([path]) => [path, want]));
    for (const who of [w.owen, w.ned]) {
      const got = await readsOf(w, who, reply);
      expect([who.handle, got]).toEqual([who.handle, got.map(([path]) => [path, "absent"])]);
    }
    // Ids, names and sizes never.
    const text = JSON.stringify((await api(app, w.mia, "GET", `/api/conversations/${w.g}/messages/${reply}`)).json.message);
    for (const s of [file(1).id, "f2.pdf", '"senderId":"' + w.mia.id + '","n"', "items", `"seq":${a},`, `"seq":${b},`]) expect([s, text.includes(s)]).toEqual([s, false]);
  });

  it("two askers' albums in one record: each reads only their own; every file shown: no key at all", async () => {
    const w = await world();
    const ticket = await w.ask();
    const hers = await album(w.mia, w.g, 2);
    const his = await album(w.ned, w.g, 3);
    const reply = await w.post(ticket, [entry(hers, w.mia.id, ["shown", "no_vision"]), entry(his, w.ned.id, ["shown", "shown", "shown"])]);
    const one = async (who: Actor) => (await api(app, who, "GET", `/api/conversations/${w.g}/messages/${reply}`)).json.message;
    expect((await one(w.mia)).coverage).toEqual({ n: 2, shown: 1, truncated: 0, reasons: { no_vision: 1 } });
    expect("coverage" in (await one(w.ned))).toBe(false);
    expect("coverage" in (await one(w.owen))).toBe(false);
  });

  it("the acknowledgement of the same run carries none, on every path", async () => {
    const w = await world();
    const ticket = await w.ask();
    const a = await album(w.mia, w.g, 2);
    expect(await app.agentPort.acknowledge(ticket as never, { text: "我先看看。", reasoning: "" })).toBe("posted");
    const reply = await w.post(ticket, [entry(a, w.mia.id, ["budget", "shown"])]);
    const ack = Number((await db.query<{ seq: string }>("select seq from messages where client_txn = $1", [acknowledgementTxn(ticket.id)])).rows[0]!.seq);
    const read = async (seq: number) => (await api(app, w.mia, "GET", `/api/conversations/${w.g}/messages/${seq}`)).json.message;
    expect((await read(reply)).coverage).toEqual({ n: 2, shown: 1, truncated: 0, reasons: { budget: 1 } });
    expect((await read(ack)).ack).toBe(true);
    const got = await readsOf(w, w.mia, ack);
    expect(got.map(([path]) => path).slice(0, 4)).toEqual(["single", "history", "sync", "push"]);
    expect(got).toEqual(got.map(([path]) => [path, "absent"]));
  });

  // The owner's ruling: the quiet line also when a SINGLE file was not looked at. T0's schemas admit n = 1 since T4 (the merge); nothing
  // else of the projection is album-only (the SQL asks for a file message of the reader's, of any count).
  it("a single file not looked at: its sender reads the line on every path, nobody else does", async () => {
    const w = await world();
    const ticket = await w.ask();
    const one = (await db.tx((t) => insertMessage(t, w.g, w.mia.id, "file", { text: "这个呢？", attachment: file(1) }, `one${++txn}`))).seq;
    const reply = await w.post(ticket, [entry(one, w.mia.id, ["budget"])]);
    for (const who of [w.owen, w.ned]) {
      const got = await readsOf(w, who, reply);
      expect([who.handle, got]).toEqual([who.handle, got.map(([path]) => [path, "absent"])]);
    }
    const hers = await readsOf(w, w.mia, reply);
    expect(hers).toEqual(hers.map(([path]) => [path, { n: 1, shown: 0, truncated: 0, reasons: { budget: 1 } }]));
  });

  // The owner's rule (T4 part 2): one line per reply, never one per file. Many single files and an album, summed into one.
  it("many single files and an album behind one reply: ONE summary for their sender, on every path", async () => {
    const w = await world();
    const ticket = await w.ask();
    const a = await album(w.mia, w.g, 3);
    const singles: number[] = [];
    for (let k = 0; k < 12; k++) singles.push((await db.tx((t) => insertMessage(t, w.g, w.mia.id, "file", { attachment: file(k + 1) }, `one${++txn}`))).seq);
    const reply = await w.post(ticket, [
      entry(a, w.mia.id, ["shown", "no_pdf", "truncated"]),
      ...singles.map((s, k) => entry(s, w.mia.id, [k < 10 ? "budget" : k === 10 ? "pdf_size" : "shown"])),
    ]);
    const hers = await readsOf(w, w.mia, reply);
    expect(hers.map(([path]) => path).slice(0, 4)).toEqual(["single", "history", "sync", "push"]);
    expect(hers).toEqual(hers.map(([path]) => [path, { n: 15, shown: 2, truncated: 1, reasons: { no_pdf: 1, budget: 10, pdf_size: 1 } }]));
  });

  it("an asker who left and was added again after her album reads the reply but not the album: no key", async () => {
    const w = await world();
    const ticket = await w.ask();
    const a = await album(w.mia, w.g, 2);
    expect((await api(app, w.mia, "DELETE", `/api/conversations/${w.g}/members/${w.mia.id}`)).status).toBe(200);
    expect((await api(app, w.owen, "POST", `/api/conversations/${w.g}/members`, { principalId: w.mia.id })).status).toBe(201);
    w.sockets.set(w.mia, await connect(app, w.mia));
    const reply = await w.post(ticket, [entry(a, w.mia.id, ["budget", "shown"])]);
    const got = await readsOf(w, w.mia, reply);
    expect(got).toEqual(got.map(([path]) => [path, "absent"]));
  });

  it("a record naming a message that is not her file message, or that is malformed, gives no key and no failure", async () => {
    const w = await world();
    const ticket = await w.ask();
    const text = await say(w.mia, w.g, "只是一句话");
    const a = await album(w.mia, w.g, 2);
    const reply = await w.post(ticket, [
      entry(text, w.mia.id, ["budget", "shown"]),
      { seq: a, senderId: w.mia.id, n: 2, items: [{ i: 1, id: file(1).id, state: "omitted" }] },
      { seq: "x", senderId: w.mia.id },
      "nonsense",
    ]);
    const res = await api(app, w.mia, "GET", `/api/conversations/${w.g}/messages/${reply}`);
    expect([res.status, "coverage" in res.json.message]).toEqual([200, false]);
    await db.query("update agent_runs set attachment_coverage = $2::jsonb where id = $1", [ticket.id, JSON.stringify({ not: "an array" })]);
    const again = await api(app, w.mia, "GET", `/api/conversations/${w.g}/messages`);
    expect([again.status, "coverage" in again.json.messages.find((m: any) => m.seq === reply)]).toEqual([200, false]);
  });
});
