import { describe, expect, it } from "vitest";
import { lockAgent } from "../src/agents/store.ts";
import { RunNotRunning } from "../src/agents/runtime/port.ts";
import { isMissingBlob, type BlobStore } from "../src/attachments/blob.ts";
import { sweepPendingBlobs } from "../src/attachments/pending.ts";
import { sweepOrphans } from "../src/attachments/store.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { drawPicture, picturesOf, type DrawRequest } from "../src/images/pipeline.ts";
import { capture, closeOfRun, pictureRef, recordFor, retirePictures } from "../src/images/records.ts";
import type { Db, Tx } from "../src/db.ts";
import { insertMessage, wireMessageSchema, type MessageBody } from "../src/messages/model.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { GPS_MARK, jpegWithGps, plainPng } from "./helpers/images.ts";

/**
 * Pictures in chat — the original, kept for download (design 2026-12-07 "Original, kept for download"; migration 094). The vendor's
 * bytes exactly as received are stored in the picture's own storing step, through the pending-blob journal, named by the picture's
 * attachment row; whoever may fetch the picture may fetch them (`GET /api/pictures/:id/original`), and they live and die with it.
 * The vendor is a fake engine (no network).
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 1_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "100", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify(IMAGES) };
const { app, db } = useApp({ agentWorker: false, env: ENV });
const PROMPT = "一只淋雨的橘猫 SECRET-PROMPT-orig";

interface World {
  owner: Actor;
  agentId: string;
  conv: string;
  seq: number;
  runId: string;
}
let txn = 0;
/** An Agent of `owner`'s with a run `running` for the owner's message `text` in `conv` (its own conversation unless one is given). */
async function world(owner: Actor, agentId: string, conv: string, text = "画一只淋雨的橘猫"): Promise<World> {
  const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `io${++txn}` });
  if (sent.status !== 201) throw new Error(`send: ${sent.status} ${JSON.stringify(sent.json)}`);
  const seq = sent.json.message.seq as number;
  const runId = (await db.query<{ id: string }>("update agent_runs set status = 'running', started_at = now() where conversation_id = $1 and agent_id = $2 and status = 'queued' returning id", [conv, agentId])).rows[0]!.id;
  return { owner, agentId, conv, seq, runId };
}

let placed = 0;
/**
 * A picture of `agentId`'s in group `conv`, as the pipeline stores it and the post captures it (the WebP and the vendor's original in the
 * blob store, the row naming both, the reply carrying it, its record `captured`), written straight: the access rule is what is tested
 * here, the storing step is above. The attachment id and the reply's seq.
 */
async function placedPicture(conv: string, agentId: string, ownerId: string, vendor: Buffer): Promise<{ id: string; seq: number }> {
  const n = ++placed;
  const webp = await plainPng(8, 8);
  await app.deps.blobs.put(`att-io-shown-${n}`, webp);
  await app.deps.blobs.put(`att-io-orig-${n}`, vendor);
  return db.tx(async (t) => {
    await t.query("select 1 from conversations where id = $1 for update", [conv]);
    const { rows } = await t.query<{ id: string }>(
      `insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline, original_key, original_size, original_mime)
       values ($1, $2, $3, '图片.webp', $4, 'image/webp', true, $5, $6, 'image/png') returning id`,
      [conv, agentId, `att-io-shown-${n}`, webp.length, `att-io-orig-${n}`, vendor.length],
    );
    const id = rows[0]!.id;
    const m = await insertMessage(t, conv, agentId, "text", { text: "画好了", attachment: { id, name: "图片.webp", size: webp.length, inline: true, mime: "image/webp" } } as MessageBody, `io-placed-${n}`);
    await t.query("update attachments set message_id = $2 where id = $1", [id, m.id]);
    await t.query(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, state, model, price_version, reserved_micro, free_micro, attachment_id, stored_at, closed_at)
       values ($1, $2, $3, $4, $1, 'captured', 'm', '1', 1000000, 1000000, $5, now(), now())`,
      [ownerId, agentId, conv, Math.max(1, m.seq - 1), id],
    );
    return { id, seq: m.seq };
  });
}
async function ownWorld(name: string): Promise<World> {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  return world(owner, agent.id, agent.conversationId as string);
}

const engineOf = (bytes: Buffer): ImageEngine => ({ model: "gpt-image-test", generate: async () => ({ kind: "made", bytes }) });
function pictures(bytes: Buffer, blobs: BlobStore = app.deps.blobs) {
  const lines: Array<Record<string, unknown>> = [];
  const log = { info: (d: Record<string, unknown>) => void lines.push(d), warn: (d: Record<string, unknown>) => void lines.push(d), error: (d: Record<string, unknown>) => void lines.push(d) };
  const p = picturesOf(app.deps.config, { db, blobs, engine: engineOf(bytes), log });
  if (p === null) throw new Error("pictures: not ready");
  return { p, lines };
}
function request(w: World): DrawRequest {
  return {
    run: { id: w.runId, ownerId: w.owner.id, agentId: w.agentId, conversationId: w.conv },
    triggerSeq: w.seq,
    subject: "画一只淋雨的橘猫",
    prompt: PROMPT,
    until: null,
    signal: new AbortController().signal,
    locked: (fn) =>
      db.tx(async (t) => {
        await lockAgent(t, w.agentId, w.conv);
        const run = (await t.query<{ status: string; interrupted: string | null }>("select status, interrupted from agent_runs where id = $1 for update", [w.runId])).rows[0];
        if (run?.status !== "running") throw new RunNotRunning(w.runId, run?.status ?? null);
        return fn(t, { interrupted: run.interrupted });
      }),
  };
}

interface Row {
  id: string;
  blob_key: string;
  original_key: string | null;
  original_size: string | null;
  original_mime: string | null;
}
const rowOf = async (id: string): Promise<Row | undefined> =>
  (await db.query<Row>("select id, blob_key, original_key, original_size::text as original_size, original_mime from attachments where id = $1", [id])).rows[0];
const pending = async () => (await db.query<{ n: number }>("select count(*)::int as n from pending_blobs")).rows[0]!.n;
async function bytesOf(key: string): Promise<Buffer | null> {
  try {
    const chunks: Buffer[] = [];
    for await (const c of await app.deps.blobs.get(key)) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  } catch (err) {
    if (isMissingBlob(err)) return null;
    throw err;
  }
}

/** Draws `bytes` for `w` and posts it as the Agent's reply, captured, as the post does; the picture's attachment id and the reply's seq. */
async function drawnAndPosted(w: World, bytes: Buffer): Promise<{ id: string; seq: number }> {
  const out = await drawPicture(pictures(bytes).p, request(w));
  if (out.kind !== "made") throw new Error(`not made: ${out.kind}`);
  const seq = await db.tx(async (t) => {
    await t.query("select 1 from conversations where id = $1 for update", [w.conv]);
    const m = await insertMessage(t, w.conv, w.agentId, "text", { text: "画好了", attachment: pictureRef(out.attachment) } as MessageBody, w.runId);
    await capture(t, app.deps.config, out.recordId, m.id, new Date());
    return m.seq;
  });
  await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [w.runId]);
  return { id: out.attachment.id, seq };
}

const original = (who: Actor, id: string, method: "GET" | "HEAD" = "GET", headers: Record<string, string> = {}) =>
  app.inject({ method, url: `/api/pictures/${id}/original`, headers: { cookie: who.cookie, ...headers } });
const picture = (who: Actor, id: string) => app.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: who.cookie } });
const wireOf = async (who: Actor, conv: string, seq: number) =>
  (((await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages ?? []) as Array<{ seq: number; attachment?: Record<string, unknown> }>).find((m) => m.seq === seq);

describe("stored with the picture", () => {
  it("a lost connection while the original's transaction commits leaves its bytes available for download", async () => {
    const w = await ownWorld("io_committing");
    const vendor = await plainPng(64, 64);
    const { p } = pictures(vendor);
    let committing: Promise<unknown> | undefined;
    let calls = 0;
    const tx: Db["tx"] = async fn => {
      // The run's locks use request(w). The pipeline itself dispatches first, then names the original.
      if (++calls === 1) return db.tx(fn);
      let updated!: () => void;
      const ready = new Promise<void>(resolve => { updated = resolve; });
      committing = db.tx(async t => {
        await fn(t);
        updated();
        // Another connection can still see the attachment without an original until COMMIT.
        await new Promise(resolve => setTimeout(resolve, 300));
      });
      await Promise.race([ready, committing]);
      throw new Error("Connection terminated unexpectedly");
    };
    const out = await drawPicture({ ...p, db: { ...app.deps.db, tx } }, request(w));
    await committing;
    expect(committing).toBeDefined();
    if (out.kind !== "made") throw new Error("not made");
    const row = await rowOf(out.attachment.id);
    expect(row?.original_key).toBeTruthy();
    expect((await bytesOf(row!.original_key!))?.equals(vendor)).toBe(true);
    expect(await pending()).toBe(0);
  });

  it("the vendor's bytes exactly as received, its type read from them, named by the picture's row in the same step; nothing held after", async () => {
    const w = await ownWorld("io_made");
    const vendor = await jpegWithGps(2000, 1000);
    const { p, lines } = pictures(vendor);
    const out = await drawPicture(p, request(w));
    if (out.kind !== "made") throw new Error(`not made: ${out.kind}`);
    const row = (await rowOf(out.attachment.id))!;
    expect(row.original_key).toMatch(/^att-/);
    expect(row.original_key).not.toBe(row.blob_key);
    expect([row.original_size, row.original_mime]).toEqual([String(vendor.length), "image/jpeg"]);
    // Byte-identical: nothing added, nothing stripped (the vendor's own metadata too).
    const kept = (await bytesOf(row.original_key!))!;
    expect(kept.equals(vendor)).toBe(true);
    expect(kept.includes(GPS_MARK)).toBe(true);
    // The picture shown is still the clean WebP.
    expect((await bytesOf(row.blob_key))!.includes(GPS_MARK)).toBe(false);
    // The message body carries the picture's five fields only: the original is read from its row.
    expect(out.attachment).toEqual({ id: out.attachment.id, name: "图片.webp", size: out.attachment.size, inline: true, mime: "image/webp" });
    expect(await pending()).toBe(0);
    expect(JSON.stringify(lines)).not.toMatch(/SECRET-PROMPT|橘猫/);
  });

  it("keeps the picture alone when the remaining site space cannot also fit its original", async () => {
    const w = await ownWorld("io_quota");
    const vendor = await jpegWithGps(2000, 1000);
    const { p } = pictures(vendor);
    const config = { ...p.config, attachmentSiteQuotaBytes: vendor.length };
    const out = await drawPicture({ ...p, config }, request(w));
    expect(out.kind).toBe("made");
    if (out.kind !== "made") return;
    const row = (await rowOf(out.attachment.id))!;
    expect(row.original_size).toBeNull();
    expect(await pending()).toBe(0);
  });

  it("writing the original failing never fails the picture: stored and posted as before, no original, nothing held, nobody told", async () => {
    const w = await ownWorld("io_fail");
    const vendor = await plainPng(300, 200);
    // The original's write (the vendor's bytes) fails; the picture's goes through.
    const flaky: BlobStore = { ...app.deps.blobs, put: async (key, body) => (Buffer.isBuffer(body) && body.equals(vendor) ? Promise.reject(new Error("disk full")) : app.deps.blobs.put(key, body)), get: app.deps.blobs.get.bind(app.deps.blobs), delete: app.deps.blobs.delete.bind(app.deps.blobs) };
    const { p, lines } = pictures(vendor, flaky);
    const out = await drawPicture(p, request(w));
    expect(out.kind).toBe("made");
    if (out.kind !== "made") return;
    const row = (await rowOf(out.attachment.id))!;
    expect([row.original_key, row.original_size, row.original_mime]).toEqual([null, null, null]);
    expect(await pending()).toBe(0);
    expect(dropped(lines)).toEqual([expect.objectContaining({ step: "write", failure: "Error" })]);
    expect(JSON.stringify(lines)).not.toMatch(/SECRET-PROMPT|橘猫/);
  });
});

describe("the original's journal record gone before the row is written (swept after its deadline)", () => {
  it("the picture is stored without it, and its file is discarded: nothing unowned, nothing held", async () => {
    const w = await ownWorld("io_unheld");
    const vendor = await plainPng(64, 64);
    let originalKey = "";
    const sweptMeanwhile: BlobStore = {
      ...app.deps.blobs,
      put: async (key, body) => {
        const written = await app.deps.blobs.put(key, body);
        if (Buffer.isBuffer(body) && body.equals(vendor)) {
          originalKey = key;
          await db.query("delete from pending_blobs where key = $1", [key]);
        }
        return written;
      },
      get: app.deps.blobs.get.bind(app.deps.blobs),
      delete: app.deps.blobs.delete.bind(app.deps.blobs),
    };
    const out = await drawPicture(pictures(vendor, sweptMeanwhile).p, request(w));
    if (out.kind !== "made") throw new Error(`not made: ${out.kind}`);
    expect((await rowOf(out.attachment.id))?.original_key).toBeNull();
    expect(originalKey).toMatch(/^att-/);
    expect(await bytesOf(originalKey)).toBeNull();
    expect(await pending()).toBe(0);
  });
});

/** A database error as the server sends one (a deadlock), for a statement the test picks. */
const dbError = () => Object.assign(new Error("deadlock detected"), { code: "40P01" });
type When = (sql: string, params: unknown[] | undefined) => boolean;
function failingTx(t: Tx, when: When): Tx {
  return new Proxy(t, {
    get(target, prop) {
      if (prop === "query") return (sql: unknown, params?: unknown[]) => (typeof sql === "string" && when(sql, params) ? Promise.reject(dbError()) : (target.query as (s: unknown, p?: unknown[]) => Promise<unknown>)(sql, params));
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
/** `db` whose statements matching `onQuery` (outside a transaction) or `inTx` (inside one) fail as the database would. */
function failingDb(o: { onQuery?: When; inTx?: When }): Db {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "query") return (sql: string, params?: unknown[]) => (o.onQuery?.(sql, params) ? Promise.reject(dbError()) : target.query(sql, params));
      if (prop === "tx") return <T,>(fn: (t: Tx) => Promise<T>) => target.tx((t) => fn(o.inTx ? failingTx(t, o.inTx) : t));
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
/** `w`'s request, its locked transactions on `d`. */
function requestOn(w: World, d: Db, over: Partial<DrawRequest> = {}): DrawRequest {
  return {
    ...request(w),
    locked: (fn) =>
      d.tx(async (t) => {
        await lockAgent(t, w.agentId, w.conv);
        const run = (await t.query<{ status: string; interrupted: string | null }>("select status, interrupted from agent_runs where id = $1 for update", [w.runId])).rows[0];
        if (run?.status !== "running") throw new RunNotRunning(w.runId, run?.status ?? null);
        return fn(t, { interrupted: run.interrupted });
      }),
    ...over,
  };
}
/** The blob store, remembering the key the vendor's bytes are written under. */
function watching(vendor: Buffer, gate?: Promise<void>): { blobs: BlobStore; originalKey: () => string } {
  let key = "";
  const blobs: BlobStore = {
    ...app.deps.blobs,
    put: async (k, body) => {
      if (Buffer.isBuffer(body) && body.equals(vendor)) {
        key = k;
        if (gate) await gate;
      }
      return app.deps.blobs.put(k, body);
    },
    get: app.deps.blobs.get.bind(app.deps.blobs),
    delete: app.deps.blobs.delete.bind(app.deps.blobs),
  };
  return { blobs, originalKey: () => key };
}
const dropped = (lines: Array<Record<string, unknown>>) => lines.filter((l) => l.metric === "image_original_dropped");
async function until(check: () => Promise<boolean>, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

describe("the original never costs the picture (any failure on its side: the picture stored and posted without it)", () => {
  it("its journal record cannot be written (a database error): the picture is stored without it; one WARN with the step", async () => {
    const w = await ownWorld("io_hold_fails");
    const vendor = await plainPng(96, 64);
    const { blobs, originalKey } = watching(vendor);
    let holds = 0;
    // The picture's own hold goes first; the second hold (the original's) fails.
    const fdb = failingDb({ onQuery: (sql) => sql.startsWith("insert into pending_blobs") && ++holds === 2 });
    const { p, lines } = pictures(vendor, blobs);
    const out = await drawPicture({ ...p, db: fdb }, requestOn(w, fdb));
    if (out.kind !== "made") throw new Error(`not made: ${out.kind}`);
    expect(await recordFor(db, { agentId: w.agentId, conversationId: w.conv, triggerSeq: w.seq })).toMatchObject({ state: "stored", attachmentId: out.attachment.id });
    expect((await rowOf(out.attachment.id))?.original_key).toBeNull();
    // Never written without its hold.
    expect(originalKey()).toBe("");
    expect(await pending()).toBe(0);
    expect(dropped(lines)).toEqual([expect.objectContaining({ step: "hold", failure: "Error" })]);
  });

  it("releasing its journal record fails with a database error: the picture is stored without it, its file discarded, nothing held", async () => {
    const w = await ownWorld("io_release_fails");
    const vendor = await plainPng(96, 64, "#336699");
    const { blobs, originalKey } = watching(vendor);
    // (Once: the file is discarded in a transaction of its own, and its record with it.)
    let releases = 0;
    const fdb = failingDb({ inTx: (sql, params) => sql.startsWith("delete from pending_blobs") && params?.[0] === originalKey() && ++releases === 1 });
    const { p, lines } = pictures(vendor, blobs);
    const out = await drawPicture({ ...p, db: fdb }, requestOn(w, fdb));
    if (out.kind !== "made") throw new Error(`not made: ${out.kind}`);
    expect(await recordFor(db, { agentId: w.agentId, conversationId: w.conv, triggerSeq: w.seq })).toMatchObject({ state: "stored", attachmentId: out.attachment.id });
    expect((await rowOf(out.attachment.id))?.original_key).toBeNull();
    expect(originalKey()).toMatch(/^att-/);
    expect(await bytesOf(originalKey())).toBeNull();
    expect(await pending()).toBe(0);
    expect(dropped(lines)).toEqual([expect.objectContaining({ step: "name", failure: "Error" })]);
  });

  it("a slow original never holds the picture back: it is stored within the reply's remaining time, and the late original is discarded when its write returns", async () => {
    const w = await ownWorld("io_slow");
    const vendor = await plainPng(96, 64, "#996633");
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { blobs, originalKey } = watching(vendor, gate);
    const { p, lines } = pictures(vendor, blobs);
    // A short reply: two seconds left, of which a request needs one (no final words' margin, to keep the test short).
    const quick = { ...p, config: { ...p.config, images: { ...p.config.images, finalWordsMs: 0, minTimeMs: 1000 } } };
    const drawing = drawPicture(quick, { ...request(w), until: Date.now() + 2000 });
    // The picture is `stored` while its original is still being written: the picture's step never waits on it.
    const storedWhileWriting = await until(async () => (await recordFor(db, { agentId: w.agentId, conversationId: w.conv, triggerSeq: w.seq }))?.state === "stored", 1500);
    // And the tool answers within the reply's remaining time.
    const out = await Promise.race([drawing, new Promise<"held back">((r) => setTimeout(() => r("held back"), 5000))]);
    if (!storedWhileWriting || out === "held back" || out.kind !== "made") {
      open();
      throw new Error(`the picture waited on its original: ${storedWhileWriting ? "" : "not stored while it was written; "}${out === "held back" ? out : out.kind}`);
    }
    expect(await recordFor(db, { agentId: w.agentId, conversationId: w.conv, triggerSeq: w.seq })).toMatchObject({ state: "stored", attachmentId: out.attachment.id });
    expect((await rowOf(out.attachment.id))?.original_key).toBeNull();
    expect(dropped(lines)).toEqual([expect.objectContaining({ step: "late" })]);
    // The write returns late: its file is discarded, and nothing stays held.
    open();
    expect(await until(async () => (await pending()) === 0)).toBe(true);
    expect(await bytesOf(originalKey())).toBeNull();
    expect((await rowOf(out.attachment.id))?.original_key).toBeNull();
  });
});

describe("a reply aborted before its original is waited for (H2)", () => {
  it("the picture stored after its reply's stop is answered at once: its original is not waited for, whatever its write does", async () => {
    const w = await ownWorld("io_abort_first");
    const vendor = await plainPng(96, 64, "#669933");
    // The original's write never answers and ignores what it is handed; the picture's goes through.
    const silent: BlobStore = {
      ...app.deps.blobs,
      put: (key, body, call) => (Buffer.isBuffer(body) && body.equals(vendor) ? new Promise(() => {}) : app.deps.blobs.put(key, body, call)),
      get: app.deps.blobs.get.bind(app.deps.blobs),
      delete: app.deps.blobs.delete.bind(app.deps.blobs),
    };
    const { p, lines } = pictures(vendor, silent);
    const stop = new AbortController();
    const base = request(w);
    let calls = 0;
    // The stop lands while the picture's storing transaction runs (the second locked one): the picture is stored, the reply aborted.
    const locked: DrawRequest["locked"] = (fn) => base.locked((t, state) => (++calls === 2 && stop.abort(new Error("agent tool interrupted: stop")), fn(t, state)));
    const started = Date.now();
    const out = await Promise.race([drawPicture(p, { ...base, signal: stop.signal, locked }), new Promise<"held back">((r) => setTimeout(() => r("held back"), 3000))]);
    if (out === "held back" || out.kind !== "made") throw new Error(`the stopped reply waited on its original: ${out === "held back" ? out : out.kind}`);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await recordFor(db, { agentId: w.agentId, conversationId: w.conv, triggerSeq: w.seq })).toMatchObject({ state: "stored", attachmentId: out.attachment.id });
    expect((await rowOf(out.attachment.id))?.original_key).toBeNull();
    expect(dropped(lines)).toEqual([expect.objectContaining({ step: "late" })]);
    // Its write never answered: its hold is the pending-blob sweep's.
    expect(await pending()).toBe(1);
  });
});

describe("the wire and the download", () => {
  it("the owner's reply carries `original: {size, type}`; the download is byte-identical, an attachment with the type's extension, nosniff, no-store; HEAD the same without a body; ranges as the neighbouring route", async () => {
    const w = await ownWorld("io_wire");
    const vendor = await plainPng(320, 240);
    const { id, seq } = await drawnAndPosted(w, vendor);
    const wire = await wireOf(w.owner, w.conv, seq);
    expect(wire?.attachment).toMatchObject({ id, inline: true, mime: "image/webp", original: { size: vendor.length, type: "image/png" } });
    expect(wireMessageSchema.safeParse(wire).success).toBe(true);

    const got = await original(w.owner, id);
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.equals(vendor)).toBe(true);
    expect(got.headers["content-type"]).toBe("image/png");
    expect(got.headers["content-length"]).toBe(String(vendor.length));
    expect(got.headers["content-disposition"]).toMatch(/^attachment; filename="file\.png"; filename\*=UTF-8''/);
    expect(decodeURIComponent(String(got.headers["content-disposition"]).split("''")[1]!)).toMatch(/\.png$/);
    expect(got.headers["x-content-type-options"]).toBe("nosniff");
    const neighbour = await picture(w.owner, id);
    expect(got.headers["cache-control"]).toBe(neighbour.headers["cache-control"]);
    expect(got.headers["content-security-policy"]).toBe(neighbour.headers["content-security-policy"]);

    const head = await original(w.owner, id, "HEAD");
    expect(head.statusCode).toBe(200);
    expect(head.rawPayload.length).toBe(0);
    expect(head.headers["content-length"]).toBe(String(vendor.length));
    expect(head.headers["content-disposition"]).toBe(got.headers["content-disposition"]);

    const part = await original(w.owner, id, "GET", { range: "bytes=0-9" });
    expect(part.statusCode).toBe(206);
    expect(part.rawPayload.equals(vendor.subarray(0, 10))).toBe(true);
  });

  it("in a group: a member who joined before fetches it; a later joiner, a non-member, a removed member and a blocked viewer get exactly what the picture's own route gives them", async () => {
    const owner = await signUp(app, "io_g_owner");
    const early = await signUp(app, "io_g_early");
    const removed = await signUp(app, "io_g_removed");
    const blocker = await signUp(app, "io_g_blocker");
    const stranger = await signUp(app, "io_g_stranger");
    const late = await signUp(app, "io_g_late");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
    const g = await group(app, owner, "画", [early, removed, blocker]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBeLessThan(300);
    const vendor = await plainPng(200, 200, "#aa3355");
    const { id, seq } = await placedPicture(g, agent.id, owner.id, vendor);
    await befriend(app, owner, late);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: late.id })).status).toBeLessThan(300);
    expect((await api(app, owner, "DELETE", `/api/conversations/${g}/members/${removed.id}`)).status).toBe(200);
    expect((await api(app, blocker, "PUT", `/api/blocks/${owner.id}`)).status).toBe(200);

    // The member who was there: the wire says it, and the bytes are the vendor's.
    expect((await wireOf(early, g, seq))?.attachment).toMatchObject({ original: { size: vendor.length, type: "image/png" } });
    const fetched = await original(early, id);
    expect(fetched.statusCode).toBe(200);
    expect(fetched.rawPayload.equals(vendor)).toBe(true);
    // Everyone else: whatever the picture's own route answers them (one rule), and 404 means 404.
    for (const who of [late, stranger, removed, blocker, owner]) {
      const mine = await picture(who, id);
      const orig = await original(who, id);
      expect(orig.statusCode, who.id).toBe(mine.statusCode);
      if (mine.statusCode === 200) expect(orig.rawPayload.equals(vendor)).toBe(true);
    }
    expect((await original(stranger, id)).statusCode).toBe(404);
    expect((await original(removed, id)).statusCode).toBe(404);
    // A reader the reply is not shown to is never told of its original.
    expect(await wireOf(stranger, g, seq)).toBeUndefined();
  });

  it("a picture made before (no original): the wire has no `original`, and the download is the same 404 as an unknown id", async () => {
    const w = await ownWorld("io_older");
    const { id, seq } = await drawnAndPosted(w, await plainPng(64, 64));
    // As a picture stored before 094 is: no original.
    const key = (await rowOf(id))!.original_key!;
    await db.query("update attachments set original_key = null, original_size = null, original_mime = null where id = $1", [id]);
    await app.deps.blobs.delete(key);
    const wire = await wireOf(w.owner, w.conv, seq);
    expect(wire?.attachment).toBeDefined();
    expect(wire?.attachment).not.toHaveProperty("original");
    expect((await original(w.owner, id)).statusCode).toBe(404);
    expect((await original(w.owner, id, "HEAD")).statusCode).toBe(404);
    expect((await original(w.owner, "00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
    // And an upload (not a picture) has none either.
  });
});

describe("it lives and dies with the picture", () => {
  it("a discarded record's picture takes its original with it; nothing held after", async () => {
    const w = await ownWorld("io_discard");
    const out = await drawPicture(pictures(await plainPng(64, 64)).p, request(w));
    if (out.kind !== "made") throw new Error("not made");
    const row = (await rowOf(out.attachment.id))!;
    const ids = await db.tx((t) => closeOfRun(t, w.runId));
    expect(ids).toEqual([out.attachment.id]);
    await retirePictures({ db, blobs: app.deps.blobs }, ids, { error: () => {} });
    expect(await rowOf(out.attachment.id)).toBeUndefined();
    expect([await bytesOf(row.blob_key), await bytesOf(row.original_key!)]).toEqual([null, null]);
    expect(await pending()).toBe(0);
  });

  it("the orphan sweep takes both files of a picture nobody posted, and keeps both of one a stored record still names", async () => {
    const gone = await ownWorld("io_sweep_gone");
    const kept = await ownWorld("io_sweep_kept");
    const a = await drawPicture(pictures(await plainPng(64, 64)).p, request(gone));
    const b = await drawPicture(pictures(await plainPng(64, 64)).p, request(kept));
    if (a.kind !== "made" || b.kind !== "made") throw new Error("not made");
    const rowA = (await rowOf(a.attachment.id))!;
    const rowB = (await rowOf(b.attachment.id))!;
    // A's record is discarded (its retire did not run: left to the sweep); B's is still `stored`.
    await db.query("update image_generations set state = 'discarded', closed_at = now() where id = $1", [a.recordId]);
    await db.query("update attachments set created_at = now() - interval '2 hours' where id = any($1::uuid[])", [[a.attachment.id, b.attachment.id]]);
    await sweepOrphans({ db, blobs: app.deps.blobs }, 60, { error: () => {} }, { keepStoredPictures: true });
    expect(await rowOf(a.attachment.id)).toBeUndefined();
    expect([await bytesOf(rowA.blob_key), await bytesOf(rowA.original_key!)]).toEqual([null, null]);
    expect(await rowOf(b.attachment.id)).toBeDefined();
    expect((await bytesOf(rowB.original_key!))?.length).toBe(Number(rowB.original_size));
    expect(await pending()).toBe(0);
  });

  it("the pending-blob sweep never deletes an original an attachment names (only its stray record)", async () => {
    const w = await ownWorld("io_pending");
    const out = await drawPicture(pictures(await plainPng(64, 64)).p, request(w));
    if (out.kind !== "made") throw new Error("not made");
    const row = (await rowOf(out.attachment.id))!;
    await db.query("insert into pending_blobs (key, created_at) values ($1, now() - interval '1 day')", [row.original_key]);
    await sweepPendingBlobs({ db, blobs: app.deps.blobs }, 1000, { error: () => {} });
    expect((await bytesOf(row.original_key!))?.length).toBe(Number(row.original_size));
    expect(await pending()).toBe(0);
  });
});
