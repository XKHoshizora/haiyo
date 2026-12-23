import { describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { postAsAgent } from "../src/agents/conversation.ts";
import { readOwnedAgent } from "../src/agents/store.ts";
import { admit } from "../src/metering/admit.ts";
import { resolveModel } from "../src/models/resolve.ts";
import { recoverRuns } from "../src/agents/port-impl.ts";
import { generateImageTool, IMAGE_NOT_MADE_ASK } from "../src/agents/tools/image.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { picturesOf } from "../src/images/pipeline.ts";
import { sweepOrphans } from "../src/attachments/store.ts";
import { capture, closeRecord, closeOfRun, dispatch, markDispatched, markStored, openPictureParts, PictureNotStored, reconcile, recordFor, reserve, storeGenerated, type PictureRecord } from "../src/images/records.ts";
import { getMessage } from "../src/messages/read.ts";
import { room } from "../src/metering/pool.ts";
import { remindInSettlement } from "../src/metering/reminders.ts";
import { settle } from "../src/metering/settle.ts";
import { lockPots, readParts } from "../src/metering/wallet.ts";
import type { AttachmentRef } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { grant } from "./helpers/metering.ts";

/**
 * Pictures in chat, T2 — the ledger (design 2026-12-07 §5, §6): the durable record of one picture per owner message and its money.
 * A picture is reserved before it is requested (its own amount on the owner's pots, beside every running reply's hold), charged ONCE,
 * in the transaction that links it to the reply's message, and released on every other way it can end. No vendor is called here: the
 * states are driven by the ledger's own functions, as the pipeline (T3) and the tool (T4) will drive them.
 */
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "10", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 }) };
const { app, db } = useApp({ agentWorker: false, env: ENV });
const QUOTE = { pointsMicro: 6_000_000n, costMicroUsd: 6000n, model: "gpt-image-2.6-sunburst", priceVersion: "1" };
const FUSE = 1_000_000n;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const NOON = new Date("2026-12-07T04:00:00Z"); // 12:00 in Shanghai

interface World {
  owner: Actor;
  agentId: string;
  conv: string;
  /** The owner's message the picture is for. */
  seq: number;
  runId: string;
}

let txn = 0;
/** An owner, their Agent, a message of the owner's in the Agent's conversation, and a reply run of it that is `running`. */
async function world(name: string, anotherCall = false): Promise<World> {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const conv = agent.conversationId as string;
  const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "画一只淋雨的橘猫", clientTxn: `il${++txn}` });
  const seq = sent.json.message.seq as number;
  if (anotherCall) expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "followup", clientTxn: `il${++txn}` })).status).toBe(201);
  const runId = (await db.query<{ id: string }>("update agent_runs set status = 'running', started_at = now() where conversation_id = $1 and agent_id = $2 and status = 'queued' returning id", [conv, agent.id])).rows[0]!.id;
  return { owner, agentId: agent.id, conv, seq, runId };
}

const reserveFor = (w: World, now = NOON, quote = QUOTE) =>
  db.tx((t) => reserve(t, app.deps.config, { ownerId: w.owner.id, agentId: w.agentId, conversationId: w.conv, runId: w.runId, triggerSeq: w.seq, subject: "画一只淋雨的橘猫", quote, fuseMicroUsd: FUSE }, now));
const mustReserve = async (w: World, now = NOON): Promise<PictureRecord> => {
  const r = await reserveFor(w, now);
  if (!("record" in r)) throw new Error(`reserve: ${JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return r.record;
};
const stateOf = async (id: string) => (await db.query("select state, free_micro::text as free, balance_micro::text as balance, refusal_class, closed_at is not null as closed from image_generations where id = $1", [id])).rows[0];
const balanceOf = async (ownerId: string) => (await db.query<{ b: string }>("select coalesce((select balance_micro from accounts where principal_id = $1), 0)::text as b", [ownerId])).rows[0]!.b;
const freeUsed = async (ownerId: string) => (await db.query("select day::text, used_micro::text as used from free_usage where owner_id = $1 order by day", [ownerId])).rows;

let key = 0;
/** The picture's bytes put and its unlinked attachment row written as the pipeline stores them; the record is `stored`. */
async function store(w: World, record: PictureRecord): Promise<AttachmentRef> {
  expect(await markDispatched(db, record.id)).toBe(true);
  const blobKey = `att-test-ledger-${++key}`;
  await db.query("insert into pending_blobs (key) values ($1)", [blobKey]);
  await app.deps.blobs.put(blobKey, PNG);
  return db.tx(async (t) => {
    const ref = await storeGenerated(t, { conversationId: w.conv, uploaderId: w.agentId, blobKey, name: "图片.webp", size: PNG.length, mime: "image/webp" }, app.deps.config);
    expect(await markStored(t, record.id, ref.id)).toBe(true);
    return ref;
  });
}
const reply = (text: string) => ({ text, reasoning: "", stopped: false, truncated: false, refs: null });
const post = (w: World, text: string, picture: { recordId: string; attachment: AttachmentRef } | undefined, now = NOON) =>
  db.tx((t) => postAsAgent(t, w.agentId, w.conv, w.runId, reply(text), null, app.deps.config, "reply", null, undefined, undefined, picture ? { ...picture, config: app.deps.config, now: () => now } : undefined));

describe("reserve", () => {
  it("a drawing begun after a recall cannot put the request back into later context", async () => {
    // The second call keeps the run alive while the first one's drawing is being reserved.
    const w = await world("il_recall", true);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${w.seq}/recall`, {})).status).toBe(200);
    expect((await mustReserve(w)).subject).toBe("");
    expect((await db.query("select status from agent_runs where id = $1", [w.runId])).rows[0].status).toBe("running");
  });

  it("keeps the first 30 characters of what is drawn, whole ones, whoever hands it over: the column holds no length any more (176)", async () => {
    const w = await world("il_subject");
    const said = "🙂".repeat(29) + "猫狗鱼";
    const r = await db.tx((t) => reserve(t, app.deps.config, { ownerId: w.owner.id, agentId: w.agentId, conversationId: w.conv, runId: w.runId, triggerSeq: w.seq, subject: said, quote: QUOTE, fuseMicroUsd: FUSE }, NOON));
    expect(r).toMatchObject({ record: { subject: "🙂".repeat(29) + "猫" } });
  });

  it("holds the quote as its own promise on the owner's pots: counted by the pool while open, gone when it ends; one that finds less than its quote left holds the last of it; nothing written when nothing is left", async () => {
    const w = await world("il_reserve");
    const record = await mustReserve(w);
    expect(record).toMatchObject({ state: "reserved", reservedMicro: 6_000_000n, triggerSeq: w.seq, runId: w.runId, subject: "画一只淋雨的橘猫" });
    expect(await openPictureParts(db, w.owner.id)).toEqual([{ run: w.runId, cls: "AB", promised: 6_000_000n, over: 0n }]);
    // The pool reads it beside the runs' holds — only with the switch's flag; without it the statement is the one from before pictures.
    expect(await readParts(db, w.owner.id, null, true)).toEqual([{ run: w.runId, cls: "AB", promised: 6_000_000n, over: 0n }]);
    expect(await readParts(db, w.owner.id, null)).toEqual([]);
    const roomNow = () => db.tx(async (t) => room((await lockPots(t, app.deps.config, w.owner.id, NOON)).pots, await readParts(t, w.owner.id, null, true), "AB"));
    expect(await roomNow()).toBe(4_000_000n); // 10 free points, 6 promised

    // A second picture (another message) finds 4 left beside it, less than its quote: it holds those 4 (owner's ruling 2026-12-12: while
    // anything is left the next spend goes through), and nothing is left after it.
    const other = { ...w, seq: w.seq + 100 };
    const second = await reserveFor(other);
    if (!("record" in second)) throw new Error("the second picture was refused");
    expect(second.record).toMatchObject({ state: "reserved", reservedMicro: 4_000_000n, triggerSeq: w.seq + 100 });
    const open = await openPictureParts(db, w.owner.id);
    expect(open).toHaveLength(2);
    expect(open).toEqual(
      expect.arrayContaining([
        { run: w.runId, cls: "AB", promised: 6_000_000n, over: 0n },
        { run: w.runId, cls: "AB", promised: 4_000_000n, over: 0n },
      ]),
    );
    expect(await roomNow()).toBe(0n);
    // A third finds nothing left: refused, with the pots as they are, and nothing is written.
    const third = { ...w, seq: w.seq + 200 };
    expect(await reserveFor(third)).toEqual({ refused: "no_points", freeLeftMicro: 10_000_000n, balanceMicro: 0n });
    expect((await db.query("select count(*)::int as n from image_generations")).rows[0].n).toBe(2);
    // (The site's money fuse is not taken by a reservation: by its dispatch, on the day it is sent — IMG-7.)
    expect((await db.query("select dispatched, spent_micro_usd::text as spent from image_days")).rows).toEqual([]);

    // Ended without a picture: the promise is gone, and the third fits whole (the 6 freed).
    expect(await closeRecord(db, record.id, "void")).toBe(true);
    expect(await openPictureParts(db, w.owner.id)).toEqual([{ run: w.runId, cls: "AB", promised: 4_000_000n, over: 0n }]);
    const after = await reserveFor(third);
    expect("record" in after && after.record.reservedMicro).toBe(6_000_000n);
  });

  it("admission counts an open picture as its run's hold: a reply that does not fit beside it waits behind that run, and starts once the picture has ended", async () => {
    const w = await world("il_admit");
    const record = await mustReserve(w);
    const other = await mustCreateAgent(app, w.owner, { model: { source: "site", id: "fast" } });
    const row = await readOwnedAgent(db, w.owner.id, other.id);
    const resolved = (await resolveModel(db, app.deps.config, row!))!;
    const waiting = (await db.query<{ id: string }>("insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at) values ('reply', $1, $2, $3, 'running', now()) returning id", [other.conversationId, other.id, w.owner.id])).rows[0]!.id;
    // 5 000 000 input tokens at 1 micro-point each: 5 points and its output — more than the 4 points the picture leaves of the day's 10.
    const admitIt = () => db.tx((t) => admit(t, app.deps.config, w.owner.id, resolved, 5_000_000, NOON, "reply", 0n, waiting));
    await expect(admitIt()).rejects.toMatchObject({ name: "HeldBack", behind: [w.runId] });
    expect(await closeRecord(db, record.id, "void")).toBe(true);
    expect(await admitIt()).toMatchObject({ chargeTo: "free" });
  });

  it("one record per owner message: the same message cannot be reserved twice, whatever became of the first", async () => {
    const w = await world("il_once");
    await grant(db, w.owner.id, 20_000_000n);
    const first = await mustReserve(w);
    await expect(reserveFor(w)).rejects.toThrow(/image_generations_key/);
    expect(await recordFor(db, { agentId: w.agentId, conversationId: w.conv, triggerSeq: w.seq })).toMatchObject({ id: first.id, state: "reserved" });
    await closeRecord(db, first.id, "void");
    await expect(reserveFor(w)).rejects.toThrow(/image_generations_key/);
  });

  it("the site's money fuse refuses a picture that would pass the day's money, leaving nothing behind", async () => {
    const w = await world("il_fuse");
    const tight = (now: Date) =>
      db.tx((t) => reserve(t, app.deps.config, { ownerId: w.owner.id, agentId: w.agentId, conversationId: w.conv, runId: w.runId, triggerSeq: w.seq, subject: "", quote: QUOTE, fuseMicroUsd: 5000n }, now));
    expect(await tight(NOON)).toEqual({ refused: "site_fuse" });
    expect((await db.query("select count(*)::int as n from image_generations")).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int as n from image_days")).rows[0].n).toBe(0);
  });
});

describe("the site's money fuse is taken when the request leaves (IMG-7)", () => {
  it("a reservation spends nothing of it; the dispatch takes it on ITS site day — a request sent after midnight counts on the day it was sent", async () => {
    const w = await world("il_fuse_dispatch");
    const before = new Date("2026-12-07T15:59:00Z"); // 23:59 in Shanghai
    const after = new Date("2026-12-07T16:01:00Z"); // 00:01 the next day
    const record = await mustReserve(w, before);
    expect((await db.query("select count(*)::int as n from image_days")).rows[0].n).toBe(0);
    expect(await dispatch(db, record.id, { day: siteDay(after, "Asia/Shanghai"), estimate: QUOTE.costMicroUsd, fuse: FUSE })).toEqual({ at80: false });
    expect((await db.query("select day::text, dispatched, spent_micro_usd::text as spent from image_days")).rows).toEqual([{ day: "2026-12-08", dispatched: 1, spent: "6000" }]);
    expect(await stateOf(record.id)).toMatchObject({ state: "dispatched" });
  });

  it("a reservation that never leaves spends nothing of it; a dispatch the fuse no longer admits sends nothing and changes nothing; one of a record no longer reserved, neither", async () => {
    const w = await world("il_fuse_void");
    const record = await mustReserve(w);
    expect(await closeRecord(db, record.id, "void")).toBe(true);
    expect((await db.query("select count(*)::int as n from image_days")).rows[0].n).toBe(0);
    expect(await dispatch(db, record.id, { day: siteDay(NOON, "Asia/Shanghai"), estimate: QUOTE.costMicroUsd, fuse: FUSE })).toBe("gone");
    expect((await db.query("select count(*)::int as n from image_days")).rows[0].n).toBe(0);

    const v = await world("il_fuse_full");
    const full = await mustReserve(v);
    // Meanwhile other requests used the day's money up to less than one picture's estimate.
    await db.query("insert into image_days (day, dispatched, spent_micro_usd) values ($1::date, 166, 996000)", [siteDay(NOON, "Asia/Shanghai")]);
    expect(await dispatch(db, full.id, { day: siteDay(NOON, "Asia/Shanghai"), estimate: QUOTE.costMicroUsd, fuse: FUSE })).toBe("fuse");
    expect(await stateOf(full.id)).toMatchObject({ state: "reserved" });
    expect((await db.query("select dispatched, spent_micro_usd::text as spent from image_days")).rows).toEqual([{ dispatched: 166, spent: "996000" }]);
  });
});

describe("the states and their releases", () => {
  it("each ending without a picture releases the reservation and charges nothing; a transition from the wrong state does nothing", async () => {
    for (const [to, dispatched] of [["void", false], ["refused", true], ["failed", true], ["unknown", true]] as const) {
      const w = await world(`il_end_${to}`);
      const record = await mustReserve(w);
      if (dispatched) expect(await markDispatched(db, record.id)).toBe(true);
      // (A record that left for the vendor is never void; one that never left is never refused.)
      expect(await closeRecord(db, record.id, dispatched ? "void" : "refused")).toBe(false);
      expect(await closeRecord(db, record.id, to, to === "refused" ? { refusalClass: "sexual" } : {})).toBe(true);
      expect(await stateOf(record.id)).toEqual({ state: to, free: "0", balance: "0", refusal_class: to === "refused" ? "sexual" : null, closed: true });
      expect(await closeRecord(db, record.id, to)).toBe(false);
      expect(await markDispatched(db, record.id)).toBe(false);
      expect(await openPictureParts(db, w.owner.id)).toEqual([]);
      expect(await freeUsed(w.owner.id)).toEqual([]);
      expect(await balanceOf(w.owner.id)).toBe("0");
    }
  });

  it("the database refuses a charge on anything but a captured record, and a captured one that is not charged what was reserved", async () => {
    const w = await world("il_checks");
    const record = await mustReserve(w);
    await expect(db.query("update image_generations set free_micro = 1 where id = $1", [record.id])).rejects.toThrow(/image_generations_charge/);
    await expect(db.query("update image_generations set state = 'captured', closed_at = now() where id = $1", [record.id])).rejects.toThrow(/image_generations_charge/);
    await expect(db.query("update image_generations set state = 'captured', closed_at = now(), free_micro = 5999999 where id = $1", [record.id])).rejects.toThrow(/image_generations_charge/);
    await expect(db.query("update image_generations set state = 'void' where id = $1", [record.id])).rejects.toThrow(/image_generations_closed/);
    await expect(db.query("update image_generations set refusal_class = 'x' where id = $1", [record.id])).rejects.toThrow(/image_generations_refusal/);
  });
});

describe("capture: in the transaction that posts the reply", () => {
  it("links the picture to the message and charges the quote once — the allowance first, then the balance; a repeat of the post charges nothing", async () => {
    const w = await world("il_capture");
    await grant(db, w.owner.id, 3_000_000n);
    // 7 of the day's 10 free points are used already: 3 left, so the picture takes 3 of the allowance and 3 of the balance.
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, 7000000)", [w.owner.id, siteDay(NOON, "Asia/Shanghai")]);
    const record = await mustReserve(w);
    const picture = await store(w, record);
    const posted = await post(w, "画好了，一只淋雨的橘猫。", { recordId: record.id, attachment: picture });
    if (posted === null || "refused" in posted) throw new Error("not posted");
    expect(posted.message.kind).toBe("text");
    expect(posted.message.body).toMatchObject({ text: "画好了，一只淋雨的橘猫。", attachment: { id: picture.id, name: "图片.webp", inline: true, mime: "image/webp" } });
    expect((await db.query("select message_id::text from attachments where id = $1", [picture.id])).rows[0].message_id).toBe(posted.message.id);
    expect(await stateOf(record.id)).toEqual({ state: "captured", free: "3000000", balance: "3000000", refusal_class: null, closed: true });
    expect(await freeUsed(w.owner.id)).toEqual([{ day: siteDay(NOON, "Asia/Shanghai"), used: "10000000" }]);
    expect(await balanceOf(w.owner.id)).toBe("0");
    expect((await db.query("select delta_micro::text as delta, reason, note, usage_id from balance_ledger where owner_id = $1 and reason = 'usage'", [w.owner.id])).rows).toEqual([
      { delta: "-3000000", reason: "usage", note: `image:${record.id}`, usage_id: null },
    ]);
    expect(await openPictureParts(db, w.owner.id)).toEqual([]);
    // The owner reads the picture on the reply.
    expect((await getMessage(db, w.owner.id, w.conv, posted.message.seq, { siteModels: [] }))?.attachment?.id).toBe(picture.id);

    // The post made again (the same run): the stored message, nothing charged again.
    const again = await post(w, "画好了，一只淋雨的橘猫。", { recordId: record.id, attachment: picture });
    expect(again).toMatchObject({ duplicate: true });
    expect(await balanceOf(w.owner.id)).toBe("0");
    expect(await freeUsed(w.owner.id)).toEqual([{ day: siteDay(NOON, "Asia/Shanghai"), used: "10000000" }]);
    // And a capture called once more by hand is refused, changing nothing.
    await expect(db.tx((t) => capture(t, app.deps.config, record.id, posted.message.id, NOON))).rejects.toBeInstanceOf(PictureNotStored);
    expect(await balanceOf(w.owner.id)).toBe("0");
  });

  it("the last of the points (owner's ruling 2026-12-12): 2 of the allowance and 1 of the balance left, a picture of 6 is reserved the 3 and charged exactly those — both pots at 0, never below —; the next picture finds nothing and is refused, nothing written", async () => {
    const w = await world("il_last");
    await grant(db, w.owner.id, 1_000_000n);
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, 8000000)", [w.owner.id, siteDay(NOON, "Asia/Shanghai")]);
    const record = await mustReserve(w);
    expect(record).toMatchObject({ state: "reserved", reservedMicro: 3_000_000n });
    const picture = await store(w, record);
    const posted = await post(w, "画好了。", { recordId: record.id, attachment: picture });
    if (posted === null || "refused" in posted) throw new Error("not posted");
    expect(await stateOf(record.id)).toEqual({ state: "captured", free: "2000000", balance: "1000000", refusal_class: null, closed: true });
    expect(await freeUsed(w.owner.id)).toEqual([{ day: siteDay(NOON, "Asia/Shanghai"), used: "10000000" }]);
    expect(await balanceOf(w.owner.id)).toBe("0");
    expect((await db.query("select delta_micro::text as delta from balance_ledger where owner_id = $1 and reason = 'usage'", [w.owner.id])).rows).toEqual([{ delta: "-1000000" }]);
    // The next picture (another message): nothing left — refused with the pots as they are, no record.
    expect(await reserveFor({ ...w, seq: w.seq + 100 })).toEqual({ refused: "no_points", freeLeftMicro: 0n, balanceMicro: 0n });
    expect((await db.query("select count(*)::int as n from image_generations where owner_id = $1", [w.owner.id])).rows[0].n).toBe(1);
  });

  it("a picture alone is a reply: with no words at all the message is posted with the picture, and charged", async () => {
    const w = await world("il_alone");
    const record = await mustReserve(w);
    const picture = await store(w, record);
    const posted = await post(w, "", { recordId: record.id, attachment: picture });
    if (posted === null || "refused" in posted) throw new Error("not posted");
    expect(posted.message.body).toMatchObject({ text: "", attachment: { id: picture.id } });
    expect(await stateOf(record.id)).toMatchObject({ state: "captured", free: "6000000", balance: "0" });
    // Without a picture the same empty reply posts nothing, as ever.
    const v = await world("il_alone_none");
    expect(await post(v, "", undefined)).toBeNull();
  });

  it("reserved before midnight, its post waiting on the owner's account lock across midnight: the day AT CAPTURE pays, exactly once — the clock is read under the locks", async () => {
    const w = await world("il_midnight");
    const before = new Date("2026-12-07T15:59:00Z"); // 23:59 in Shanghai
    const after = new Date("2026-12-07T16:01:00Z"); // 00:01 the next day
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, 4000000)", [w.owner.id, siteDay(before, "Asia/Shanghai")]);
    const record = await mustReserve(w, before);
    const picture = await store(w, record);
    // Something else holds the owner's account row (a settlement, another post) while the clock still reads 23:59.
    let clock = before;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let holderPid!: (pid: number) => void;
    const pid = new Promise<number>((r) => (holderPid = r));
    const holder = db.tx(async (t) => {
      await t.query("select 1 from accounts where principal_id = $1 for update", [w.owner.id]);
      holderPid((await t.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid);
      await held;
    });
    const holding = await pid;
    const posting = db.tx((t) =>
      postAsAgent(t, w.agentId, w.conv, w.runId, reply("好了"), null, app.deps.config, "reply", null, undefined, undefined, { recordId: record.id, attachment: picture, config: app.deps.config, now: () => clock }),
    );
    // The post really waits on that lock (a backend blocked by the holder) ...
    for (let i = 0; ; i++) {
      if ((await db.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [holding])).rowCount !== 0) break;
      if (i > 200) throw new Error("the post never waited on the account lock");
      await new Promise((r) => setTimeout(r, 10));
    }
    // ... midnight passes while it waits, and the lock is let go.
    clock = after;
    release();
    await holder;
    await posting;
    expect(await freeUsed(w.owner.id)).toEqual([
      { day: "2026-12-07", used: "4000000" },
      { day: "2026-12-08", used: "6000000" },
    ]);
    expect(await stateOf(record.id)).toMatchObject({ state: "captured", free: "6000000", balance: "0" });
  });

  it("a charge the pots no longer cover goes on the balance, below zero, as a settlement's does — never a free picture", async () => {
    const w = await world("il_below");
    const record = await mustReserve(w);
    const picture = await store(w, record);
    // The day's allowance is used up meanwhile by something else.
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, 10000000)", [w.owner.id, siteDay(NOON, "Asia/Shanghai")]);
    await post(w, "好了", { recordId: record.id, attachment: picture });
    expect(await stateOf(record.id)).toMatchObject({ state: "captured", free: "0", balance: "6000000" });
    expect(await balanceOf(w.owner.id)).toBe("-6000000");
  });

  it("a post that is refused posts nothing and charges nothing; the run's end then discards the stored picture and releases it", async () => {
    const w = await world("il_refused");
    const record = await mustReserve(w);
    const picture = await store(w, record);
    expect((await api(app, w.owner, "POST", `/api/agents/${w.agentId}/pause`)).status).toBe(200);
    // (The pause interrupted the run; put it back to running to meet the post's own check of the Agent.)
    await db.query("update agent_runs set status = 'running', interrupted = null, finished_at = null, error = null where id = $1", [w.runId]);
    await expect(post(w, "好了", { recordId: record.id, attachment: picture })).rejects.toMatchObject({ code: "agent_paused" });
    expect(await stateOf(record.id)).toMatchObject({ state: "stored", free: "0", balance: "0" });
    expect(await db.tx((t) => closeOfRun(t, w.runId))).toEqual([picture.id]);
    expect(await stateOf(record.id)).toEqual({ state: "discarded", free: "0", balance: "0", refusal_class: null, closed: true });
    expect(await openPictureParts(db, w.owner.id)).toEqual([]);
    expect(await freeUsed(w.owner.id)).toEqual([]);
  });
});

describe("the sweep and a stored picture", () => {
  it("an unlinked picture a stored record still holds is not swept, however old; once the record is discarded it is", async () => {
    const w = await world("il_sweep");
    const record = await mustReserve(w);
    const picture = await store(w, record);
    await db.query("update attachments set created_at = now() - interval '3 hours' where id = $1", [picture.id]);
    const deps = { db, blobs: app.deps.blobs };
    expect(await sweepOrphans(deps, 60, undefined, { keepStoredPictures: true })).toBe(0);
    expect((await db.query("select 1 from attachments where id = $1", [picture.id])).rowCount).toBe(1);
    await db.tx((t) => closeOfRun(t, w.runId));
    expect(await sweepOrphans(deps, 60, undefined, { keepStoredPictures: true })).toBe(1);
    expect((await db.query("select 1 from attachments where id = $1", [picture.id])).rowCount).toBe(0);
    // The record keeps no attachment that is gone.
    expect((await db.query("select attachment_id from image_generations where id = $1", [record.id])).rows[0].attachment_id).toBeNull();
  });
});

describe("recovery and reconciliation", () => {
  it("a crash with the picture stored: the next start posts it as the run's reply (the picture alone), charges it once, and the run is done", async () => {
    const w = await world("il_crash_stored");
    const record = await mustReserve(w);
    const picture = await store(w, record);
    expect(await recoverRuns(db, app.deps.config, app.log)).toBe(1);
    const message = (await db.query("select kind, body, client_txn from messages where conversation_id = $1 and sender_id = $2", [w.conv, w.agentId])).rows;
    expect(message).toHaveLength(1);
    expect(message[0]).toMatchObject({ kind: "text", client_txn: w.runId, body: { text: "", attachment: { id: picture.id } } });
    expect(await stateOf(record.id)).toMatchObject({ state: "captured", free: "6000000", balance: "0" });
    expect((await db.query("select status, error from agent_runs where id = $1", [w.runId])).rows[0]).toEqual({ status: "done", error: null });
    // A second recovery finds nothing to do and charges nothing more.
    expect(await recoverRuns(db, app.deps.config, app.log)).toBe(0);
    expect(await freeUsed(w.owner.id)).toEqual([{ day: expect.any(String), used: "6000000" }]);
  });

  it("the picture start-up recovery posts is published as any message of the Agent's (IMG-15): what the phones' push and the sockets hang off", async () => {
    const w = await world("il_crash_published");
    const record = await mustReserve(w);
    const picture = await store(w, record);
    const published: Array<{ seq: number; attachment?: { id: string } }> = [];
    const off = app.deps.conversations.onMessages((messages) => void published.push(...messages.map((m) => ({ seq: m.seq, attachment: m.body.attachment as { id: string } | undefined }))));
    try {
      expect(await recoverRuns(db, app.deps.config, app.log, undefined, true, app.deps.blobs, app.deps.conversations)).toBe(1);
    } finally {
      off();
    }
    const posted = (await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and sender_id = $2", [w.conv, w.agentId])).rows;
    expect(published).toEqual([{ seq: Number(posted[0]!.seq), attachment: expect.objectContaining({ id: picture.id }) }]);
  });

  it("a recovery that waits for the owner's account lock across midnight charges the day AT CAPTURE (IMG-6r): the clock is read under the locks, as an ordinary post's", async () => {
    const w = await world("il_crash_midnight");
    const before = new Date("2026-12-07T15:59:00Z"); // 23:59 in Shanghai
    const after = new Date("2026-12-07T16:01:00Z"); // 00:01 the next day
    const record = await mustReserve(w, before);
    await store(w, record);
    let clock = before;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let holderPid!: (pid: number) => void;
    const pid = new Promise<number>((r) => (holderPid = r));
    const holder = db.tx(async (t) => {
      await t.query("select 1 from accounts where principal_id = $1 for update", [w.owner.id]);
      holderPid((await t.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid);
      await held;
    });
    const holding = await pid;
    const recovering = recoverRuns(db, app.deps.config, app.log, () => clock, true);
    for (let i = 0; ; i++) {
      if ((await db.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [holding])).rowCount !== 0) break;
      if (i > 200) throw new Error("the recovery never waited on the account lock");
      await new Promise((r) => setTimeout(r, 10));
    }
    clock = after;
    release();
    await holder;
    expect(await recovering).toBe(1);
    expect(await freeUsed(w.owner.id)).toEqual([{ day: "2026-12-08", used: "6000000" }]);
    expect(await stateOf(record.id)).toMatchObject({ state: "captured", free: "6000000", balance: "0" });
  });

  it("a crash with the picture stored, the Agent paused meanwhile: nothing is posted or charged, the picture is discarded and the reservation released", async () => {
    const w = await world("il_crash_paused");
    const record = await mustReserve(w);
    await store(w, record);
    await db.query("update agents set paused = true where principal_id = $1", [w.agentId]);
    expect(await recoverRuns(db, app.deps.config, app.log)).toBe(1);
    expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [w.conv, w.agentId])).rowCount).toBe(0);
    expect(await stateOf(record.id)).toMatchObject({ state: "discarded", free: "0", balance: "0" });
    expect(await openPictureParts(db, w.owner.id)).toEqual([]);
    expect(await freeUsed(w.owner.id)).toEqual([]);
  });

  it("a crash at reserved or dispatched: reconciliation makes it void or unknown and releases it; a record of a run still running is left alone", async () => {
    const reserved = await world("il_crash_reserved");
    const r1 = await mustReserve(reserved);
    const dispatched = await world("il_crash_dispatched");
    const r2 = await mustReserve(dispatched);
    await markDispatched(db, r2.id);
    const live = await world("il_live");
    const r3 = await mustReserve(live);
    // The first two runs ended (their process died and recovery ended them); the third is still running.
    await db.query("update agent_runs set status = 'failed', error = 'provider_unavailable', finished_at = now() where id = any($1::uuid[])", [[reserved.runId, dispatched.runId]]);
    expect(await reconcile({ db, blobs: app.deps.blobs }, app.log)).toEqual({ void: 1, unknown: 1, discarded: 0 });
    expect(await stateOf(r1.id)).toMatchObject({ state: "void", closed: true });
    expect(await stateOf(r2.id)).toMatchObject({ state: "unknown", closed: true });
    expect(await stateOf(r3.id)).toMatchObject({ state: "reserved", closed: false });
    expect(await openPictureParts(db, reserved.owner.id)).toEqual([]);
    expect(await reconcile({ db, blobs: app.deps.blobs }, app.log)).toEqual({ void: 0, unknown: 0, discarded: 0 });
  });

  it("a stored picture whose run ended without posting it is discarded by reconciliation, its file retired", async () => {
    const w = await world("il_orphan_stored");
    const record = await mustReserve(w);
    const picture = await store(w, record);
    await db.query("update agent_runs set status = 'failed', error = 'busy', finished_at = now() where id = $1", [w.runId]);
    expect(await reconcile({ db, blobs: app.deps.blobs }, app.log)).toEqual({ void: 0, unknown: 0, discarded: 1 });
    expect(await stateOf(record.id)).toMatchObject({ state: "discarded", free: "0", balance: "0" });
    expect((await db.query("select 1 from attachments where id = $1", [picture.id])).rowCount).toBe(0);
  });
});

describe("a picture by an Agent on its owner's own key", () => {
  // Its model costs its owner nothing, so its settlement read nothing of the pots and never said that a day runs low.
  it("is spent as any other points are: its owner is told at 80 % of the day's allowance, and when it takes the last of the balance", async () => {
    const own = async (name: string) => {
      const w = await world(name);
      await db.query("update agent_runs set source = 'provider', model = 'own-1', money_rule = 1 where id = $1", [w.runId]);
      return w;
    };
    const told = async (w: World) => (await db.query("select threshold from allowance_reminders where owner_id = $1", [w.owner.id])).rows;
    /** The reply ends: settled and, in the same transaction, the reminder its settlement calls for. */
    const end = (w: World) =>
      db.tx(async (t) => {
        const settled = await settle(t, app.deps.config, w.runId, { inputTokens: 900, outputTokens: 20 }, { inputChars: 0, outputChars: 0 }, "done", NOON, { log: app.log });
        await remindInSettlement(t, app.deps.config, w.owner.id, settled, NOON, w.agentId);
        return settled;
      });
    const drew = async (w: World) => {
      const record = await mustReserve(w);
      await post(w, "好了", { recordId: record.id, attachment: await store(w, record) });
    };
    // 2 of the day's 10 used, then the picture's 6: 80 %.
    const a = await own("il_key_warn");
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, 2000000)", [a.owner.id, siteDay(NOON, "Asia/Shanghai")]);
    await drew(a);
    expect(await end(a)).toMatchObject({ cls: null, balanceMicro: 0n, drawnMicro: 0n, after: { freeUsedMicro: 8_000_000n, balanceMicro: 0n } });
    expect(await told(a)).toEqual([{ threshold: "warn" }]);
    // 7 used, and a balance of 3: the picture takes the last of both.
    const b = await own("il_key_empty");
    await grant(db, b.owner.id, 3_000_000n);
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, 7000000)", [b.owner.id, siteDay(NOON, "Asia/Shanghai")]);
    await drew(b);
    expect(await end(b)).toMatchObject({ drawnMicro: 3_000_000n, after: { freeUsedMicro: 10_000_000n, balanceMicro: 0n } });
    expect(await told(b)).toEqual(expect.arrayContaining([{ threshold: "empty" }]));
    // A reply on the same key that drew nothing reads nothing of the pots and says nothing.
    const c = await own("il_key_none");
    expect(await end(c)).toMatchObject({ drawnMicro: 0n, after: null });
    expect(await told(c)).toEqual([]);
  });
});

describe("what a later call is told of a record another run left behind (PIC-REDRAW-NOTE)", () => {
  it("its picture stored, or its request still open: not made — and the 重新生成 button, which no card offers or can act on for it now, is not named", async () => {
    const pictures = picturesOf(app.deps.config, { db, blobs: app.deps.blobs, engine: { model: QUOTE.model, generate: () => Promise.reject(new Error("never asked")) }, log: { info() {}, warn() {}, error() {} } })!;
    for (const how of ["stored", "dispatched", "reserved"] as const) {
      const w = await world(`il_left_${how}`);
      const record = await mustReserve(w);
      if (how === "stored") await store(w, record);
      if (how === "dispatched") expect(await markDispatched(db, record.id)).toBe(true);
      const scope = {
        id: "00000000-0000-4000-8000-00000000bbbb",
        agentId: w.agentId,
        ownerId: w.owner.id,
        conversationId: w.conv,
        place: "own" as const,
        refs: new RunRefs({}, false),
        draw: { triggerSeq: w.seq, ownerText: "画一只淋雨的橘猫", until: null, locked: () => Promise.reject(new Error("never reached")), stored: () => {}, note: () => {} },
      };
      const out = await generateImageTool({ pictures, db }, scope, { prompt: "一只猫" }, new AbortController().signal);
      expect(out.output).toEqual({ error: IMAGE_NOT_MADE_ASK });
      expect(IMAGE_NOT_MADE_ASK).not.toContain("重新生成");
    }
  });
});

describe("what the owner is shown", () => {
  it("the reply's `via` says what the picture cost, to the owner alone; /api/usage lists the days' pictures", async () => {
    const w = await world("il_shown");
    const record = await mustReserve(w);
    const picture = await store(w, record);
    const posted = await post(w, "好了", { recordId: record.id, attachment: picture });
    if (posted === null || "refused" in posted) throw new Error("not posted");
    // Settled as a finished reply is (a usage record of the run), so `via` is there.
    await db.query("update agent_runs set source = 'site', model = 'fast', reasoning = 'none', charge_to = 'free' where id = $1", [w.runId]);
    await db.query("insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, cost_micro, free_micro, outcome) values ($1, $2, $3, 'reply', 'site', 'fast', 1000000, 1000000, 'done')", [w.owner.id, w.agentId, w.runId]);
    const wire = await getMessage(db, w.owner.id, w.conv, posted.message.seq, { siteModels: app.deps.config.siteModels });
    expect(wire?.via).toMatchObject({ points: "1", picture: { points: "6" } });
    const usage = await api(app, w.owner, "GET", "/api/usage");
    expect(usage.status).toBe(200);
    expect(usage.json.recentPictures).toEqual([{ agentId: w.agentId, pictures: 1, points: "6" }]);
    // Someone with nothing drawn has no such key.
    const other = await signUp(app, "il_shown_other");
    expect((await api(app, other, "GET", "/api/usage")).json.recentPictures).toBeUndefined();
  });
});
