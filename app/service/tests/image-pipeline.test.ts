import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { lockAgent } from "../src/agents/store.ts";
import { RunNotRunning } from "../src/agents/runtime/port.ts";
import type { BlobStore } from "../src/attachments/blob.ts";
import { sweepPendingBlobs } from "../src/attachments/pending.ts";
import { createBreaker } from "../src/images/breaker.ts";
import type { ImageEngine, ImageOutcome } from "../src/images/engine.ts";
import { IMAGE_SETTLE_MS, STORE_AFTER_ABORT_MS } from "../src/config.ts";
import { drawPicture, picturesOf, PICTURE_NAME, type DrawRequest, type Pictures } from "../src/images/pipeline.ts";
import { capture, recordFor } from "../src/images/records.ts";
import { insertMessage, type MessageBody } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { GPS_MARK, jpegWithGps, plainPng, pngClaiming, twoFrameGif } from "./helpers/images.ts";

/**
 * Pictures in chat, T3 — the pipeline (design 2026-12-07 §5, §8, §9): from a prompt to a `stored` picture, around the ledger (T2) and
 * the engine. The vendor is a FAKE engine here (no network): each test says what it answers and counts how often it was asked.
 * A picture is reserved before the one request, re-encoded (one clean still, no metadata), written through the pending-blob journal,
 * and stored with its unlinked attachment row under the run's locks; every other ending closes the record and leaves nothing behind.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "10", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify(IMAGES) };
const { app, db } = useApp({ agentWorker: false, env: ENV });
const PROMPT = "一只淋雨的橘猫 SECRET-PROMPT-zq7";

interface World {
  owner: Actor;
  agentId: string;
  conv: string;
  seq: number;
  runId: string;
}
let txn = 0;
async function world(name: string): Promise<World> {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const conv = agent.conversationId as string;
  const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "画一只淋雨的橘猫", clientTxn: `ip${++txn}` });
  const runId = (await db.query<{ id: string }>("update agent_runs set status = 'running', started_at = now() where conversation_id = $1 and agent_id = $2 and status = 'queued' returning id", [conv, agent.id])).rows[0]!.id;
  return { owner, agentId: agent.id, conv, seq: sent.json.message.seq as number, runId };
}

/** A fake engine: answers with `answer` and counts its calls; what each call was given. */
function fakeEngine(answer: ImageOutcome | (() => ImageOutcome | Promise<ImageOutcome>)) {
  const calls: Array<{ prompt: string; timeoutMs: number; safetyId: string }> = [];
  const engine: ImageEngine = {
    model: "gpt-image-2.6-sunburst",
    async generate(prompt, o) {
      calls.push({ prompt, timeoutMs: o.timeoutMs, safetyId: o.safetyId });
      return typeof answer === "function" ? answer() : answer;
    },
  };
  return { engine, calls };
}

function pictures(engine: ImageEngine, over: Partial<Pictures> = {}): { p: Pictures; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  const log = { info: (d: Record<string, unknown>) => void lines.push(d), warn: (d: Record<string, unknown>) => void lines.push(d), error: (d: Record<string, unknown>) => void lines.push(d) };
  const made = picturesOf(app.deps.config, { db, blobs: app.deps.blobs, engine, log });
  if (made === null) throw new Error("pictures: not ready");
  return { p: { ...made, ...over }, lines };
}

/** The request of `w`'s run, its transactions under the run's locks as the port takes them (the conversation, the Agent, the run). */
function request(w: World, over: Partial<DrawRequest> = {}): DrawRequest {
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
    ...over,
  };
}
const recordOf = (w: World) => recordFor(db, { agentId: w.agentId, conversationId: w.conv, triggerSeq: w.seq });
const pending = async () => (await db.query<{ n: number }>("select count(*)::int as n from pending_blobs")).rows[0]!.n;
const attachmentsOf = async (w: World) => (await db.query("select id, uploader_id, name, mime, inline, message_id, size::int as size, blob_key from attachments where conversation_id = $1", [w.conv])).rows;
async function bytesOf(key: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of await app.deps.blobs.get(key)) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

describe("readiness", () => {
  it("with no price set there is no pipeline at all: the feature refuses to draw", () => {
    const engine = fakeEngine({ kind: "unknown", reason: "timeout" }).engine;
    const deps = { db, blobs: app.deps.blobs, engine, log: { info() {}, warn() {}, error() {} } };
    const unset = { ...app.deps.config, images: { ...app.deps.config.images, model: { ...app.deps.config.images.model, pointsMicro: null } } };
    expect(picturesOf(unset, deps)).toBeNull();
    expect(picturesOf({ ...app.deps.config, images: { ...app.deps.config.images, enabled: false } }, deps)).toBeNull();
    expect(picturesOf(app.deps.config, deps)).not.toBeNull();
  });
});

describe("a picture made", () => {
  it("is asked for once, re-encoded as one clean WebP still (no metadata, long side at most 1536), written through the journal and stored unlinked as the Agent's; the fuse counts it", async () => {
    const w = await world("ip_made");
    const { engine, calls } = fakeEngine({ kind: "made", bytes: await jpegWithGps(3000, 1500), usage: { inputTokens: 10, outputTokens: 200, totalTokens: 210 } });
    const { p, lines } = pictures(engine);
    const out = await drawPicture(p, request(w));
    if (out.kind !== "made") throw new Error(`not made: ${out.kind}`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toBe(PROMPT);
    // The request is given the configured limit, kept under the worker's tool timer by the final words' margin.
    expect(calls[0]!.timeoutMs).toBe(Math.min(app.deps.config.images.timeoutMs, app.deps.config.agentRunTimeoutMs - app.deps.config.images.finalWordsMs));
    // The safety identifier is an opaque hash: never the owner's id.
    expect(calls[0]!.safetyId).toMatch(/^[0-9a-f]{32}$/);
    expect(calls[0]!.safetyId).not.toContain(w.owner.id.replaceAll("-", "").slice(0, 12));
    const record = await recordOf(w);
    expect(record).toMatchObject({ id: out.recordId, state: "stored", attachmentId: out.attachment.id, reservedMicro: 6_000_000n });
    // The vendor's own output-token count is kept on the record (what the price is measured from).
    expect((await db.query("select output_tokens from image_generations where id = $1", [out.recordId])).rows).toEqual([{ output_tokens: 200 }]);
    const rows = await attachmentsOf(w);
    expect(rows).toEqual([{ id: out.attachment.id, uploader_id: w.agentId, name: PICTURE_NAME, mime: "image/webp", inline: true, message_id: null, size: out.attachment.size, blob_key: expect.stringMatching(/^att-/) }]);
    expect(out.attachment).toEqual({ id: rows[0].id, name: PICTURE_NAME, size: rows[0].size, inline: true, mime: "image/webp" });
    const stored = await bytesOf(rows[0].blob_key);
    const meta = await sharp(stored).metadata();
    expect([meta.format, Math.max(meta.width ?? 0, meta.height ?? 0)]).toEqual(["webp", 1536]);
    expect(meta.exif).toBeUndefined();
    expect(stored.includes(GPS_MARK)).toBe(false);
    expect(await pending()).toBe(0);
    expect((await db.query("select dispatched, spent_micro_usd::text as spent from image_days")).rows).toEqual([{ dispatched: 1, spent: "6000" }]);
    // Logged: counts and classes only.
    expect(JSON.stringify(lines)).not.toMatch(/zq7|橘猫/);
  });

  it("an animated answer is stored as its first frame only", async () => {
    const w = await world("ip_gif");
    const out = await drawPicture(pictures(fakeEngine({ kind: "made", bytes: await twoFrameGif() }).engine).p, request(w));
    if (out.kind !== "made") throw new Error("not made");
    const meta = await sharp(await bytesOf((await attachmentsOf(w))[0].blob_key)).metadata();
    expect([meta.format, meta.pages ?? 1]).toEqual(["webp", 1]);
  });

  it("the same message asked again meets its record: nothing more is reserved, and the vendor is never asked twice", async () => {
    const w = await world("ip_again");
    const { engine, calls } = fakeEngine({ kind: "made", bytes: await plainPng(64, 64) });
    const { p } = pictures(engine);
    const first = await drawPicture(p, request(w));
    const again = await drawPicture(p, request(w, { prompt: "另一个描述" }));
    expect(first.kind).toBe("made");
    expect(again).toMatchObject({ kind: "exists", record: { state: "stored" } });
    expect(calls).toHaveLength(1);
    expect((await db.query("select count(*)::int as n from image_generations")).rows[0].n).toBe(1);
    expect(await attachmentsOf(w)).toHaveLength(1);
  });
});

describe("progress, for an engine that reports it", () => {
  it("each report goes to the run's live signal as it comes — rising, within 0..0.99 (never 1 before the picture is stored); a late, lower or broken one is dropped; nothing after the call", async () => {
    const w = await world("ip_progress");
    let late: ((p: number) => void) | undefined;
    const bytes = await plainPng(16, 16);
    // (A report every 300 ms: each is past the pause between two said.) The pipeline's clock is the test's alone: the reports' times.
    const start = Date.now();
    let offset = 0;
    const now = () => new Date(start + offset);
    const engine: ImageEngine = {
      model: "gpt-image-2.6-sunburst",
      async generate(_prompt, o) {
        for (const p of [0.25, 0.5, 0.4, Number.NaN, 0.75, 1.2]) {
          o.onProgress?.(p);
          offset += 300;
        }
        late = o.onProgress;
        return { kind: "made", bytes };
      },
    };
    const said: number[] = [];
    const out = await drawPicture(pictures(engine, { now }).p, request(w, { progress: (p) => said.push(p) }));
    expect(out.kind).toBe("made");
    late?.(0.9);
    expect(said).toEqual([0.25, 0.5, 0.75, 0.99]);
  });

  it("a chatty engine is heard at most every 250 ms and on a rise of 1 % or more: its pushes stay few (the last before the end need not be said)", async () => {
    const w = await world("ip_progress_chatty");
    const bytes = await plainPng(16, 16);
    // One clock, the reports' own: the pipeline paces by it and the test measures the pauses by it. (With this process's clock added in,
    // the real milliseconds a busy machine spends between two reports counted toward the pause, and a report 245 ms after the last said
    // was said.)
    const start = Date.now();
    let offset = 0;
    const now = () => new Date(start + offset);
    const engine: ImageEngine = {
      model: "gpt-image-2.6-sunburst",
      async generate(_prompt, o) {
        // A burst in one instant, then 2 000 reports 5 ms apart, rising by 0.05 % each (10 s in all).
        for (let i = 0; i < 100; i += 1) o.onProgress?.(0.001 * i);
        for (let i = 1; i <= 2000; i += 1) {
          offset += 5;
          o.onProgress?.(0.1 + i * 0.0005);
        }
        return { kind: "made", bytes };
      },
    };
    const said: Array<{ p: number; at: number }> = [];
    const out = await drawPicture(pictures(engine, { now }).p, request(w, { progress: (p) => said.push({ p, at: offset }) }));
    expect(out.kind).toBe("made");
    expect(said[0]).toEqual({ p: 0, at: 0 });
    expect(said.length).toBeLessThanOrEqual(1 + 10_000 / 250);
    for (let i = 1; i < said.length; i += 1) {
      expect(said[i]!.at - said[i - 1]!.at).toBeGreaterThanOrEqual(250);
      expect(said[i]!.p - said[i - 1]!.p).toBeGreaterThanOrEqual(0.01 - 1e-9);
    }
    expect(said.at(-1)!.p).toBeLessThanOrEqual(0.99);
  });

  it("today's engine reports nothing, and a request with nowhere to send reports offers the engine none", async () => {
    const w = await world("ip_progress_none");
    const offered: boolean[] = [];
    const bytes = await plainPng(16, 16);
    const engine: ImageEngine = {
      model: "gpt-image-2.6-sunburst",
      async generate(_prompt, o) {
        offered.push(typeof o.onProgress === "function");
        return { kind: "made", bytes };
      },
    };
    await drawPicture(pictures(engine).p, request(w));
    expect(offered).toEqual([false]);
  });
});

describe("no picture: the record is closed, the reservation released, nothing left behind", () => {
  it("a picture the service cannot decode (40 MP and more, or not a picture) is `failed`", async () => {
    for (const [name, bytes] of [["big", pngClaiming(8000, 6000)], ["junk", Buffer.from("not a picture at all")]] as const) {
      const w = await world(`ip_bad_${name}`);
      const out = await drawPicture(pictures(fakeEngine({ kind: "made", bytes }).engine).p, request(w));
      expect(out).toEqual({ kind: "unavailable" });
      expect(await recordOf(w)).toMatchObject({ state: "failed", attachmentId: null });
      expect(await attachmentsOf(w)).toEqual([]);
      expect(await pending()).toBe(0);
    }
  });

  it("the vendor's refusal is `refused` with its category; an error `failed`; no answer `unknown` — each said to the caller, none stored or charged", async () => {
    const cases: Array<[ImageOutcome, Record<string, unknown>, string]> = [
      [{ kind: "refused", category: "sexual" }, { kind: "refused", category: "sexual" }, "refused"],
      [{ kind: "failed", reason: "busy", http: 429 }, { kind: "unavailable" }, "failed"],
      [{ kind: "unknown", reason: "timeout" }, { kind: "not_made" }, "unknown"],
      [{ kind: "unknown", reason: "network" }, { kind: "not_made" }, "unknown"],
    ];
    for (const [answer, said, state] of cases) {
      const w = await world(`ip_none_${state}_${"reason" in answer ? answer.reason : "x"}`);
      expect(await drawPicture(pictures(fakeEngine(answer).engine).p, request(w))).toEqual(said);
      expect(await recordOf(w)).toMatchObject({ state, refusalClass: state === "refused" ? "sexual" : null, attachmentId: null });
      expect(await attachmentsOf(w)).toEqual([]);
      expect(await pending()).toBe(0);
      expect((await db.query("select 1 from free_usage where owner_id = $1", [w.owner.id])).rowCount).toBe(0);
    }
  });

  it("a picture that cannot fit on the site fails the tool and releases both files", async () => {
    const w = await world("ip_quota");
    const { p } = pictures(fakeEngine({ kind: "made", bytes: await plainPng(64, 64) }).engine);
    const config = { ...p.config, attachmentSiteQuotaBytes: 1 };
    const keys = new Set<string>();
    const blobs: BlobStore = {
      ...p.blobs,
      async put(key, body, call) {
        const written = await p.blobs.put(key, body, call);
        keys.add(key);
        return written;
      },
    };
    expect(await drawPicture({ ...p, config, blobs }, request(w))).toEqual({ kind: "unavailable" });
    expect(await recordOf(w)).toMatchObject({ state: "failed", attachmentId: null });
    expect(await attachmentsOf(w)).toHaveLength(0);
    await vi.waitFor(async () => expect(await pending()).toBe(0), { timeout: 5000 });
    expect(keys.size).toBe(2);
    for (const key of keys) await expect(bytesOf(key)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("the blob store failing leaves no row and no held blob; the record is `failed`", async () => {
    const w = await world("ip_blob");
    const broken: BlobStore = { ...app.deps.blobs, put: async () => Promise.reject(new Error("disk full")), get: app.deps.blobs.get.bind(app.deps.blobs), delete: app.deps.blobs.delete.bind(app.deps.blobs) };
    const { p } = pictures(fakeEngine({ kind: "made", bytes: await plainPng(64, 64) }).engine);
    expect(await drawPicture({ ...p, blobs: broken }, request(w))).toEqual({ kind: "unavailable" });
    expect(await recordOf(w)).toMatchObject({ state: "failed" });
    expect(await attachmentsOf(w)).toEqual([]);
    // The original's failed write is discarded beside the call, and nothing waits for that (pipeline.ts `dropOriginal`): its hold is
    // waited for here rather than read at once (a busy machine answered first: the cloud run of 2026-12-16).
    await vi.waitFor(async () => expect(await pending()).toBe(0), { timeout: 5000, interval: 50 });
  });

  it("the run ended, or was interrupted, while the vendor worked: the picture is not stored and its file is discarded", async () => {
    for (const how of ["ended", "interrupted"] as const) {
      const w = await world(`ip_gone_${how}`);
      const { engine } = fakeEngine(async () => {
        await db.query(how === "ended" ? "update agent_runs set status = 'failed', error = 'busy', finished_at = now() where id = $1" : "update agent_runs set interrupted = 'agent_paused' where id = $1", [w.runId]);
        return { kind: "made", bytes: await plainPng(64, 64) };
      });
      expect(await drawPicture(pictures(engine).p, request(w))).toEqual({ kind: "not_made" });
      expect(await recordOf(w)).toMatchObject({ state: "unknown", attachmentId: null });
      expect(await attachmentsOf(w)).toEqual([]);
      // The vendor's original is discarded once its own write has returned, and nothing waits for that (pipeline.ts `dropOriginal`):
      // the call may answer first, so its hold is waited for here rather than read at once.
      await vi.waitFor(async () => expect(await pending()).toBe(0), { timeout: 5000, interval: 50 });
    }
  });

  it("a connection lost while COMMIT is in flight cannot delete the file of a picture that commits", async () => {
    const w = await world("ip_committing");
    const { p } = pictures(fakeEngine({ kind: "made", bytes: await plainPng(64, 64) }).engine);
    const base = request(w);
    let calls = 0;
    let committing: Promise<unknown> | undefined;
    const locked: DrawRequest["locked"] = async fn => {
      if (++calls !== 2) return base.locked(fn);
      // The client hears the connection break after the update, while another
      // connection's ordinary read can still see the old dispatched row.
      let updated!: () => void;
      const ready = new Promise<void>(resolve => { updated = resolve; });
      committing = base.locked(async (t, state) => {
        const ref = await fn(t, state);
        updated();
        await new Promise(resolve => setTimeout(resolve, 300));
        return ref;
      });
      await Promise.race([ready, committing]);
      throw new Error("Connection terminated unexpectedly");
    };
    const result = await drawPicture(p, { ...base, locked });
    await committing;
    expect((await recordOf(w))?.state).toBe("stored");
    expect(result.kind).toBe("made");
    const [file] = await attachmentsOf(w);
    expect((await bytesOf(file.blob_key)).length).toBe(file.size);
  });

  it("the storing transaction committed but its answer was lost (the connection dropped at COMMIT): the files are NOT deleted under the stored record — nor once recovery has already posted it (`captured`) — the picture is the one made", async () => {
    for (const meanwhile of ["stored", "captured"] as const) {
      const w = await world(`ip_lost_ack_${meanwhile}`);
      const { p } = pictures(fakeEngine({ kind: "made", bytes: await plainPng(64, 64) }).engine);
      const base = request(w);
      let calls = 0;
      const lostAck: DrawRequest["locked"] = async (fn) => {
        const out = await base.locked(fn);
        // The second transaction is the store: it committed, and the caller hears an error instead of its answer.
        if (++calls === 2) {
          if (meanwhile === "captured") {
            // Before the writer reads it back, shutdown recovery posts the picture and charges for it (the record moves on).
            const stored = (await recordOf(w))!;
            await db.tx(async (t) => {
              await t.query("select 1 from conversations where id = $1 for update", [w.conv]);
              const m = await insertMessage(t, w.conv, w.agentId, "text", { text: "画好了", attachment: { id: stored.attachmentId!, name: PICTURE_NAME, size: 1, inline: true, mime: "image/webp" } } as MessageBody, `recovered-${w.runId}`);
              await capture(t, app.deps.config, stored.id, m.id, new Date());
            });
          }
          throw Object.assign(new Error("Connection terminated unexpectedly"), { code: undefined });
        }
        return out;
      };
      const out = await drawPicture(p, { ...base, locked: lostAck });
      const record = await recordOf(w);
      expect(record).toMatchObject({ state: meanwhile });
      const rows = await attachmentsOf(w);
      expect(rows).toHaveLength(1);
      // Its bytes are still there: a later post (or recovery) that charges for it delivers a real picture — and the original it names.
      expect((await bytesOf(rows[0].blob_key)).length).toBe(rows[0].size);
      const orig = (await db.query<{ original_key: string | null; original_size: string | null }>("select original_key, original_size::text as original_size from attachments where id = $1", [rows[0].id])).rows[0]!;
      expect(orig.original_key).toMatch(/^att-/);
      expect((await bytesOf(orig.original_key!)).length).toBe(Number(orig.original_size));
      expect(await pending()).toBe(0);
      expect(out).toEqual({ kind: "made", recordId: record!.id, attachment: { id: rows[0].id, name: PICTURE_NAME, size: rows[0].size, inline: true, mime: "image/webp" } });
    }
  });
});

describe("a blob store that does not answer holds the call no longer than its own deadline or the reply's abort (H1)", () => {
  /** A store whose writes never answer and ignore what they are handed (a half-open connection): the signal each write was given. */
  function stalled(): { blobs: BlobStore; signals: AbortSignal[] } {
    const signals: AbortSignal[] = [];
    const blobs: BlobStore = {
      put: (_key, _body, call) => {
        if (call?.signal) signals.push(call.signal);
        return new Promise(() => {});
      },
      get: app.deps.blobs.get.bind(app.deps.blobs),
      delete: app.deps.blobs.delete.bind(app.deps.blobs),
    };
    return { blobs, signals };
  }
  /** A reply with `ms` left (and a margin of 500 ms for its final words): the tool's own deadline is `until`. */
  const short = (p: Pictures): Pictures => ({ ...p, config: { ...p.config, images: { ...p.config.images, finalWordsMs: 500, minTimeMs: 1000 } } });

  it("nobody aborts: at the tool's deadline the write is given up — the record `unknown`, nothing stored or charged, the writes' holds left to the sweep — and the deadline reached the store", async () => {
    const w = await world("ip_stall_deadline");
    const { blobs, signals } = stalled();
    const { p, lines } = pictures(fakeEngine({ kind: "made", bytes: await plainPng(64, 64) }).engine);
    const started = Date.now();
    const out = await drawPicture({ ...short(p), blobs }, request(w, { until: Date.now() + 2500 }));
    const took = Date.now() - started;
    expect(out).toEqual({ kind: "not_made" });
    expect(took).toBeGreaterThanOrEqual(2000);
    expect(took).toBeLessThan(5000);
    // The picture's write and its original's were each handed the step's signal, and both were cut by it.
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(await recordOf(w)).toMatchObject({ state: "unknown", attachmentId: null });
    expect(await attachmentsOf(w)).toEqual([]);
    expect((await db.query("select 1 from free_usage where owner_id = $1", [w.owner.id])).rowCount).toBe(0);
    expect(lines.filter((l) => l.metric === "image_store_late")).toEqual([expect.objectContaining({ by: "deadline" })]);
    // The write's outcome is not known (it may still land): nothing is deleted under it — the pending-blob sweep takes both keys.
    expect(await pending()).toBe(2);
    expect(await sweepPendingBlobs({ db, blobs: app.deps.blobs }, 0, { error: () => {} })).toBe(2);
    expect(await pending()).toBe(0);
    expect(JSON.stringify(lines)).not.toMatch(/zq7|橘猫/);
  });

  it("after the reply's abort (its owner's stop, the service closing) a write that does not answer is given STORE_AFTER_ABORT_MS more, then cut: `unknown`, nothing stored or charged", async () => {
    const w = await world("ip_stall_abort");
    const { blobs, signals } = stalled();
    const stop = new AbortController();
    const { p, lines } = pictures(fakeEngine({ kind: "made", bytes: await plainPng(64, 64) }).engine);
    let abortedAt = 0;
    const watched: BlobStore = { ...blobs, put: (key, body, call) => (setTimeout(() => ((abortedAt = Date.now()), stop.abort(new Error("agent tool interrupted: stop"))), 50), blobs.put(key, body, call)) };
    const out = await drawPicture({ ...p, blobs: watched }, request(w, { signal: stop.signal }));
    expect(out).toEqual({ kind: "not_made" });
    const after = Date.now() - abortedAt;
    expect(after).toBeGreaterThanOrEqual(STORE_AFTER_ABORT_MS - 50);
    // Settled, its note included, inside the worker's wait for a call it abandoned.
    expect(after).toBeLessThan(IMAGE_SETTLE_MS);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(await recordOf(w)).toMatchObject({ state: "unknown", attachmentId: null });
    expect(await attachmentsOf(w)).toEqual([]);
    expect((await db.query("select 1 from free_usage where owner_id = $1", [w.owner.id])).rowCount).toBe(0);
    expect(lines.filter((l) => l.metric === "image_store_late")).toEqual([expect.objectContaining({ by: "abort" })]);
  });

  it("an abort that lands while the picture's bytes are being written does not cut a store that answers within the bound: the picture is stored (IMG-2)", async () => {
    const w = await world("ip_abort_in_write");
    const stop = new AbortController();
    const { p } = pictures(fakeEngine({ kind: "made", bytes: await plainPng(64, 64) }).engine);
    const real = app.deps.blobs;
    // The reply is aborted 50 ms into the picture's write, which answers 400 ms in, ignoring what it was handed.
    const slow: BlobStore = {
      put: async (key, body) => {
        setTimeout(() => stop.abort(new Error("agent tool interrupted: stop")), 50);
        await new Promise((r) => setTimeout(r, 400));
        return real.put(key, body);
      },
      get: real.get.bind(real),
      delete: real.delete.bind(real),
    };
    const out = await drawPicture({ ...p, blobs: slow }, request(w, { signal: stop.signal }));
    expect(out.kind).toBe("made");
    expect(await recordOf(w)).toMatchObject({ state: "stored" });
    expect(await attachmentsOf(w)).toHaveLength(1);
  });

  it("an abort that lands while the picture is being re-encoded does not throw its bytes away: the picture is stored (IMG-2)", async () => {
    const w = await world("ip_abort_in_reencode");
    const stop = new AbortController();
    const bytes = await jpegWithGps(3000, 1500);
    // The abort is a macrotask queued as the vendor answers: it lands once the answer is taken, while the re-encode (off the thread) works.
    const { p } = pictures(fakeEngine(() => (setTimeout(() => stop.abort(new Error("agent tool interrupted: stop")), 0), { kind: "made", bytes })).engine);
    const out = await drawPicture(p, request(w, { signal: stop.signal }));
    expect(stop.signal.aborted).toBe(true);
    expect(out.kind).toBe("made");
    expect(await recordOf(w)).toMatchObject({ state: "stored" });
  });

  it("an abort that lands once the picture's bytes are in the store, while its storing transaction runs, still stores it (a picture is a reply by itself)", async () => {
    const w = await world("ip_abort_in_tx");
    const stop = new AbortController();
    const { p } = pictures(fakeEngine({ kind: "made", bytes: await plainPng(64, 64) }).engine);
    const base = request(w, { signal: stop.signal });
    let calls = 0;
    // The second locked transaction is the store: the reply is aborted inside it.
    const locked: DrawRequest["locked"] = (fn) => base.locked((t, state) => (++calls === 2 && stop.abort(new Error("agent tool interrupted: stop")), fn(t, state)));
    const out = await drawPicture(p, { ...base, locked });
    expect(out.kind).toBe("made");
    expect(await recordOf(w)).toMatchObject({ state: "stored" });
  });
});

describe("nothing is reserved and the vendor is not asked", () => {
  it("when nothing is left of the owner's points: the pots are said, no record is made (the message may be tried again)", async () => {
    const w = await world("ip_points");
    // (Today by the pipeline's clock, this process's — not the database host's, which runs ahead: a day apart around midnight.)
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, 10000000)", [w.owner.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    const { engine, calls } = fakeEngine({ kind: "made", bytes: await plainPng(8, 8) });
    expect(await drawPicture(pictures(engine).p, request(w))).toEqual({ kind: "no_points", freeLeftMicro: 0n, balanceMicro: 0n, quoteMicro: 6_000_000n });
    expect(calls).toHaveLength(0);
    expect(await recordOf(w)).toBeNull();
  });

  it("(not here) when something is left but less than the quote: the picture is drawn, reserved the last of the points (owner's ruling 2026-12-12)", async () => {
    const w = await world("ip_points_last");
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, 5000000)", [w.owner.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    const { engine, calls } = fakeEngine({ kind: "made", bytes: await plainPng(8, 8) });
    expect(await drawPicture(pictures(engine).p, request(w))).toMatchObject({ kind: "made" });
    expect(calls).toHaveLength(1);
    // 5 of the day's 10 left, the quote 6: reserved the 5.
    expect(await recordOf(w)).toMatchObject({ state: "stored", reservedMicro: 5_000_000n });
  });

  it("when the site's money fuse is used up", async () => {
    const w = await world("ip_fuse");
    await db.query("insert into image_days (day, dispatched, spent_micro_usd) values ($1::date, 166, 996000)", [siteDay(new Date(), app.deps.config.siteTimezone)]);
    const { engine, calls } = fakeEngine({ kind: "made", bytes: await plainPng(8, 8) });
    expect(await drawPicture(pictures(engine).p, request(w))).toEqual({ kind: "unavailable" });
    expect(calls).toHaveLength(0);
    expect(await recordOf(w)).toBeNull();
  });

  it("while the breaker is open — it opens on the vendor's errors, for everyone, with one WARN line", async () => {
    let now = 0;
    const breaker = createBreaker({ window: 5, share: 0.2, refusals: 100, refusalsWithinMs: 1000, openMs: 60_000 }, () => now);
    const { engine, calls } = fakeEngine({ kind: "failed", reason: "status", http: 500 });
    const { p, lines } = pictures(engine, { breaker });
    const first = await world("ip_breaker_1");
    const second = await world("ip_breaker_2");
    expect(await drawPicture(p, request(first))).toEqual({ kind: "unavailable" });
    expect(await drawPicture(p, request(second))).toEqual({ kind: "unavailable" });
    expect(calls).toHaveLength(2);
    expect(lines.filter((l) => l.metric === "image_breaker_open")).toHaveLength(1);
    const third = await world("ip_breaker_3");
    expect(await drawPicture(p, request(third))).toEqual({ kind: "unavailable" });
    expect(calls).toHaveLength(2);
    expect(await recordOf(third)).toBeNull();
    now += 60_000;
    expect(await drawPicture(p, request(third))).toEqual({ kind: "unavailable" });
    expect(calls).toHaveLength(3);
  });

  it("an answer the service cannot decode tells the breaker of a vendor error, never of a success (IMG-11): garbage keeps coming, the breaker opens", async () => {
    const breaker = createBreaker({ window: 5, share: 0.2, refusals: 100, refusalsWithinMs: 1000, openMs: 60_000 }, () => 0);
    const { engine, calls } = fakeEngine({ kind: "made", bytes: Buffer.from("not a picture at all") });
    const { p, lines } = pictures(engine, { breaker });
    expect(await drawPicture(p, request(await world("ip_junk_1")))).toEqual({ kind: "unavailable" });
    expect(await drawPicture(p, request(await world("ip_junk_2")))).toEqual({ kind: "unavailable" });
    expect(lines.filter((l) => l.metric === "image_breaker_open")).toHaveLength(1);
    const third = await world("ip_junk_3");
    expect(await drawPicture(p, request(third))).toEqual({ kind: "unavailable" });
    expect(calls).toHaveLength(2);
    expect(await recordOf(third)).toBeNull();
  });

  it("the breaker opening while the reservation waited for its locks (IMG-11): nothing is sent — the record ends `void`, the caller is told 暂时用不了, the fuse is untouched", async () => {
    let open = false;
    const breaker = { allows: () => !open, record: () => false };
    const w = await world("ip_breaker_wait");
    const { engine, calls } = fakeEngine({ kind: "made", bytes: await plainPng(8, 8) });
    const base = request(w);
    // (The breaker opens for everyone while this request's reservation holds its locks.)
    const locked: DrawRequest["locked"] = (fn) => base.locked((t, state) => ((open = true), fn(t, state)));
    expect(await drawPicture(pictures(engine, { breaker }).p, { ...base, locked })).toEqual({ kind: "unavailable" });
    expect(calls).toHaveLength(0);
    expect(await recordOf(w)).toMatchObject({ state: "void" });
    expect((await db.query("select count(*)::int as n from image_days")).rows[0].n).toBe(0);
  });

  it("when the reply has too little time left for a request; with enough, the request is cut at the reply's remaining time less its final words", async () => {
    const w = await world("ip_time");
    const { engine, calls } = fakeEngine({ kind: "made", bytes: await plainPng(8, 8) });
    const { p } = pictures(engine);
    const { finalWordsMs, minTimeMs } = app.deps.config.images;
    expect(await drawPicture(p, request(w, { until: Date.now() + finalWordsMs + minTimeMs - 2000 }))).toEqual({ kind: "not_made" });
    expect(calls).toHaveLength(0);
    expect(await recordOf(w)).toBeNull();
    const out = await drawPicture(p, request(w, { until: Date.now() + finalWordsMs + minTimeMs + 5000 }));
    expect(out.kind).toBe("made");
    expect(calls[0]!.timeoutMs).toBeGreaterThanOrEqual(minTimeMs);
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(minTimeMs + 5000);
  });

  it("when the reply was aborted before anything was sent", async () => {
    const w = await world("ip_aborted");
    const stop = new AbortController();
    stop.abort();
    const { engine, calls } = fakeEngine({ kind: "made", bytes: await plainPng(8, 8) });
    expect(await drawPicture(pictures(engine).p, request(w, { signal: stop.signal }))).toEqual({ kind: "not_made" });
    expect(calls).toHaveLength(0);
    expect(await recordOf(w)).toBeNull();
  });
});
