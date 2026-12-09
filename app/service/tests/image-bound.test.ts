import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it } from "vitest";
import { s3BlobStore, type BlobStore } from "../src/attachments/blob.ts";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import { SHUTDOWN_GRACE_MS } from "../src/agents/runtime/worker.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { STORE_AFTER_ABORT_MS } from "../src/images/pipeline.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Pictures in chat — the bounds of a picture's storing step and of the reply's wait for it (H1), and the run whose picture cannot be
 * posted even by recovery (H4). On the real port, toolbox, worker and database, with the scripted chat model and a fake image engine;
 * the blob store is replaced where a test says so. Every ending is checked against the one money rule: the owner is charged exactly once
 * if and only if the picture is in the conversation.
 *
 * (Each test has a scripted gateway of its own: a reply stopped after its tool round leaves its gateway awaiting that round's answer.)
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "40", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify(IMAGES) };
const engine: ImageEngine = { model: "gpt-image-2.6-sunburst", generate: async () => ({ kind: "made", bytes: await plainPng(64, 48) }) };
let gateway: ScriptedGateway = scriptedGateway();
/** The app's gateway: always the current test's. */
const models = new Proxy({} as ScriptedGateway, {
  get: (_target, prop) => {
    const v = Reflect.get(gateway, prop, gateway) as unknown;
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(gateway) : v;
  },
});
const { app, db } = useApp({ env: ENV, models, agentWorker: false, tools: true, imageEngine: engine });

afterEach(() => {
  gateway = scriptedGateway();
});

const PROMPT = "一只在雨里的橘猫";
let txn = 0;
async function asked(name: string): Promise<{ owner: Actor; agentId: string; conv: string; seq: number }> {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短地回答。" });
  const conv = agent.conversationId as string;
  const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "画一只猫", clientTxn: `ib${++txn}` });
  expect(sent.status).toBe(201);
  return { owner, agentId: agent.id as string, conv, seq: sent.json.message.seq as number };
}
const fromAgent = async (owner: Actor, conv: string, agentId: string): Promise<any[]> =>
  (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: { senderId: string }) => m.senderId === agentId);
const records = async (conv: string) => (await db.query("select n, state, (free_micro + balance_micro)::text as charged from image_generations where conversation_id = $1 order by n", [conv])).rows;
const runOf = async (conv: string) => (await db.query("select status, error from agent_runs where conversation_id = $1 order by created_at desc limit 1", [conv])).rows[0];
/** What the owner has been charged for pictures, and how many of the Agent's messages carry one. */
const pictureCharges = async (ownerId: string) => (await db.query<{ total: string }>("select coalesce(sum(free_micro + balance_micro), 0)::text as total from image_generations where owner_id = $1", [ownerId])).rows[0]!.total;
const withPicture = async (owner: Actor, conv: string, agentId: string) => (await fromAgent(owner, conv, agentId)).filter((m) => m.attachment).length;
const draw = (text = "好的，我来画。") => gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: PROMPT } }], { text });
/** `promise`, or a rejection once `ms` have passed (a test that would otherwise hang says so). */
const within = <T,>(promise: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms))]);

describe("the S3 store hands its request the call's signal (H1: the abort reaches the write)", () => {
  /** An S3 client whose every request never answers until it is aborted: the requests it was given and whether each was aborted. */
  function silentS3(): { client: S3Client; requests: Array<{ method: string; aborted: () => boolean }> } {
    const requests: Array<{ method: string; aborted: () => boolean }> = [];
    const client = new S3Client({
      region: "r",
      endpoint: "http://s3.test",
      credentials: { accessKeyId: "k", secretAccessKey: "s" },
      maxAttempts: 1,
      requestHandler: {
        handle: (request: { method: string }, options?: { abortSignal?: AbortSignal }) =>
          new Promise((_, reject) => {
            const signal = options?.abortSignal;
            requests.push({ method: request.method, aborted: () => signal?.aborted === true });
            signal?.addEventListener("abort", () => reject(Object.assign(new Error("Request aborted"), { name: "AbortError" })), { once: true });
          }),
      } as never,
    });
    return { client, requests };
  }
  const cfg = { endpoint: "http://s3.test", region: "r", bucket: "bkt", accessKeyId: "k", secretAccessKey: "s" };

  it("a PUT and a DELETE to a store that never answers end when their signal aborts, and the request itself is cut", async () => {
    const { client, requests } = silentS3();
    const store: BlobStore = s3BlobStore(cfg, client);
    for (const call of [(s: AbortSignal) => store.put("att-bound", Buffer.from("12345"), { signal: s }), (s: AbortSignal) => store.delete("att-bound", { signal: s })]) {
      const stop = new AbortController();
      const running = (call(stop.signal) as Promise<unknown>).then(
        () => "answered",
        () => "cut",
      );
      await new Promise((r) => setTimeout(r, 50));
      stop.abort(new Error("cut"));
      expect(await within(running, 2000, "the store's call")).toBe("cut");
    }
    expect(requests.map((r) => [r.method, r.aborted()])).toEqual([
      ["PUT", true],
      ["DELETE", true],
    ]);
  });
});

describe("a reply carrying a picture whose post fails (H4)", () => {
  const freeUsed = async (ownerId: string) => (await db.query<{ used: string }>("select coalesce(sum(used_micro), 0)::text as used from free_usage where owner_id = $1", [ownerId])).rows[0]!.used;

  it("for a reason that repeats in recovery too: the run ends busy (as the post's failure ended it before) — the picture discarded, nothing posted, nothing charged — and a later recovery changes nothing", async () => {
    const { owner, agentId, conv } = await asked("ib_post_refused");
    draw();
    gateway.reply("画好了。");
    // Every message of the Agent's that carries a file is refused by the database: the reply's post, and recovery's post of the picture alone.
    await db.query("create or replace function ib_refuse_picture() returns trigger language plpgsql as $$ begin raise exception 'refused by the test'; end $$");
    await db.query(`create trigger ib_refuse_picture before insert on messages for each row when (new.sender_id = '${agentId}'::uuid and new.body ? 'attachment') execute function ib_refuse_picture()`);
    try {
      await app.agentWorker.runOnce();
    } finally {
      await db.query("drop trigger if exists ib_refuse_picture on messages");
      await db.query("drop function if exists ib_refuse_picture()");
    }
    expect(await runOf(conv)).toEqual({ status: "failed", error: "busy" });
    expect(await records(conv)).toEqual([{ n: 1, state: "discarded", charged: "0" }]);
    expect((await fromAgent(owner, conv, agentId)).map((m) => [m.text, Boolean(m.attachment)])).toEqual([["好的，我来画。", false]]);
    expect(await pictureCharges(owner.id)).toBe("0");
    // Nothing of the reply is charged either (our failure), and the discarded picture's file is gone.
    expect(await freeUsed(owner.id)).toBe("0");
    expect((await db.query("select count(*)::int as n from attachments where conversation_id = $1", [conv])).rows[0].n).toBe(0);
    // A later recovery (the stale-run sweep's, the next start's) finds nothing to do.
    expect(await app.agentPort.releaseRun(await latestRunId(db, conv))).toBe(false);
    expect(await records(conv)).toEqual([{ n: 1, state: "discarded", charged: "0" }]);
  });

  it("for a passing reason that fails its release too: the run is left to the next recovery, which posts the picture alone — once, charged once", async () => {
    const { owner, agentId, conv } = await asked("ib_release_retried");
    draw();
    gateway.reply("画好了。");
    const port = app.agentPort;
    const lost = () => Promise.reject(new Error("Connection terminated unexpectedly"));
    port.post = lost;
    port.release = lost;
    try {
      await app.agentWorker.runOnce();
    } finally {
      delete (port as { post?: unknown }).post;
      delete (port as { release?: unknown }).release;
    }
    expect(await runOf(conv)).toEqual({ status: "running", error: null });
    expect(await records(conv)).toEqual([{ n: 1, state: "stored", charged: "0" }]);
    // The next recovery: the picture posted alone and captured; a second one finds the run ended and posts nothing more.
    const runId = await latestRunId(db, conv);
    expect(await port.releaseRun(runId)).toBe(true);
    expect(await port.releaseRun(runId)).toBe(false);
    expect(await runOf(conv)).toEqual({ status: "done", error: null });
    expect(await records(conv)).toEqual([{ n: 1, state: "captured", charged: "6000000" }]);
    expect(await pictureCharges(owner.id)).toBe("6000000");
    expect(await withPicture(owner, conv, agentId)).toBe(1);
    // The picture's 6 points and nothing of the reply's own words (recovery forgives them).
    expect(await freeUsed(owner.id)).toBe("6000000");
  });

  /** The reply's post and its release both lost: the run left `running` with its picture `stored`, for recovery. */
  async function leftForRecovery(name: string) {
    const { owner, agentId, conv } = await asked(name);
    draw();
    gateway.reply("画好了。");
    const port = app.agentPort;
    const lost = () => Promise.reject(new Error("Connection terminated unexpectedly"));
    port.post = lost;
    port.release = lost;
    try {
      await app.agentWorker.runOnce();
    } finally {
      delete (port as { post?: unknown }).post;
      delete (port as { release?: unknown }).release;
    }
    expect(await records(conv)).toEqual([{ n: 1, state: "stored", charged: "0" }]);
    return { owner, agentId, conv, runId: await latestRunId(db, conv) };
  }
  /** Every message of `agentId`'s that carries a file meets `code` from the database — the first `times` of them (a sequence: not rolled back). */
  async function refusing(agentId: string, code: string, times: number) {
    await db.query("create sequence if not exists ib_refusals");
    await db.query("select setval('ib_refusals', 1, false)");
    await db.query(`create or replace function ib_refuse_code() returns trigger language plpgsql as $$ begin if nextval('ib_refusals') <= ${times} then raise exception 'refused by the test' using errcode = '${code}'; end if; return new; end $$`);
    await db.query(`create trigger ib_refuse_code before insert on messages for each row when (new.sender_id = '${agentId}'::uuid and new.body ? 'attachment') execute function ib_refuse_code()`);
    return async () => {
      await db.query("drop trigger if exists ib_refuse_code on messages");
      await db.query("drop function if exists ib_refuse_code()");
    };
  }

  for (const [code, what] of [
    ["40P01", "a deadlock"],
    ["40001", "a serialization failure"],
  ] as const) {
    it(`recovery's post of the picture alone meeting ${what} once is tried again in place: the picture posted, charged once, the run done (H-C)`, async () => {
      const { owner, agentId, conv, runId } = await leftForRecovery(`ib_retry_${code}`);
      const done = await refusing(agentId, code, 1);
      try {
        expect(await app.agentPort.releaseRun(runId)).toBe(true);
      } finally {
        await done();
      }
      expect(await runOf(conv)).toEqual({ status: "done", error: null });
      expect(await records(conv)).toEqual([{ n: 1, state: "captured", charged: "6000000" }]);
      expect(await pictureCharges(owner.id)).toBe("6000000");
      expect(await withPicture(owner, conv, agentId)).toBe(1);
    });
  }

  it("recovery's post meeting a deadlock again on its second try is not rethrown: the run ends busy, nothing charged (H-C)", async () => {
    const { owner, agentId, conv, runId } = await leftForRecovery("ib_retry_twice");
    const done = await refusing(agentId, "40P01", 2);
    try {
      expect(await app.agentPort.releaseRun(runId)).toBe(true);
    } finally {
      await done();
    }
    expect(await runOf(conv)).toEqual({ status: "failed", error: "busy" });
    expect(await records(conv)).toEqual([{ n: 1, state: "discarded", charged: "0" }]);
    expect(await pictureCharges(owner.id)).toBe("0");
    expect(await withPicture(owner, conv, agentId)).toBe(0);
  });
});

describe("a picture call the reply leaves after the grace (H-A)", () => {
  it("its owner's stop, the call never settling: the stopped reply shows the owner the failed card (not made, nothing charged)", async () => {
    const { owner, agentId, conv, seq } = await asked("ib_left");
    draw();
    const pictures = app.deps.pictures!;
    const real = pictures.engine;
    let asking!: () => void;
    const asked_ = new Promise<void>((r) => (asking = r));
    // A vendor request that ignores its abort and never answers.
    pictures.engine = { model: real.model, generate: () => (asking(), new Promise(() => {})) };
    try {
      const running = app.agentWorker.runOnce();
      await within(asked_, 5000, "the vendor's request");
      app.agentPort.stopAsked(await latestRunId(db, conv));
      await within(running, SHUTDOWN_GRACE_MS + 3000, "the stopped reply");
    } finally {
      pictures.engine = real;
    }
    expect(await runOf(conv)).toEqual({ status: "stopped", error: null });
    const said = await fromAgent(owner, conv, agentId);
    expect(said.map((m) => [m.text, Boolean(m.attachment), m.stopped === true])).toEqual([
      ["好的，我来画。", false, false],
      ["", false, true],
    ]);
    expect(said[1]).toMatchObject({ pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: seq });
    expect(await records(conv)).toEqual([{ n: 1, state: "unknown", charged: "0" }]);
    expect(await pictureCharges(owner.id)).toBe("0");
  });
});

describe("a reply whose picture's bytes go to a store that never answers (H1)", () => {
  it("its owner's stop reaches the write within the worker's grace: the run ends stopped with the failed card (not made, nothing charged), and 重新生成 draws it — charged once", async () => {
    const { owner, agentId, conv, seq } = await asked("ib_stop_stalled");
    draw();
    const pictures = app.deps.pictures!;
    const real = pictures.blobs;
    let writing!: () => void;
    const reached = new Promise<void>((r) => (writing = r));
    // Never answers, whatever it is handed (a half-open connection).
    pictures.blobs = { put: () => (writing(), new Promise(() => {})), get: real.get.bind(real), delete: real.delete.bind(real) };
    const port = app.agentPort;
    try {
      const running = app.agentWorker.runOnce();
      await within(reached, 5000, "the picture's write");
      port.stopAsked(await latestRunId(db, conv));
      // The write is given part of the grace after the stop (images/pipeline.ts STORE_AFTER_ABORT_MS), then the call settles with its note.
      const stoppedAt = Date.now();
      await within(running, SHUTDOWN_GRACE_MS + 2000, "the stopped reply");
      expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(STORE_AFTER_ABORT_MS - 50);
    } finally {
      pictures.blobs = real;
    }
    expect(await runOf(conv)).toEqual({ status: "stopped", error: null });
    const said = await fromAgent(owner, conv, agentId);
    expect(said.map((m) => [m.text, Boolean(m.attachment), m.stopped === true])).toEqual([
      ["好的，我来画。", false, false],
      ["", false, true],
    ]);
    expect(said[1]).toMatchObject({ pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: seq });
    expect(await records(conv)).toEqual([{ n: 1, state: "unknown", charged: "0" }]);
    expect(await pictureCharges(owner.id)).toBe("0");

    // 重新生成 on that card: the next attempt is drawn and charged once — and only it.
    gateway = scriptedGateway();
    const pressed = await api(app, owner, "POST", `/api/conversations/${conv}/pictures/redraw`, { seq: said[1].seq });
    expect(pressed.status).toBe(201);
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: PROMPT } }]).reply("画好了。");
    await app.agentWorker.runOnce();
    expect(await records(conv)).toEqual([
      { n: 1, state: "unknown", charged: "0" },
      { n: 2, state: "captured", charged: "6000000" },
    ]);
    expect(await pictureCharges(owner.id)).toBe("6000000");
    expect(await withPicture(owner, conv, agentId)).toBe(1);
  });
});
