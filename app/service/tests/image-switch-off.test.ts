import { describe, expect, it } from "vitest";
import { postAsAgent } from "../src/agents/conversation.ts";
import { readOwnedAgent } from "../src/agents/store.ts";
import { runSweep } from "../src/attachments/sweeper.ts";
import { ledgerRead, markDispatched, markStored, reserve, storeGenerated, type PictureRecord } from "../src/images/records.ts";
import { ledgerOn } from "../src/images/settings.ts";
import type { AttachmentRef } from "../src/messages/model.ts";
import { admit } from "../src/metering/admit.ts";
import { resolveModel } from "../src/models/resolve.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Pictures in chat with the switch OFF (`IMAGES` unset) after it had been on: what was drawn before is still the owner's history, and
 * what an earlier run left open is still cared for until reconciliation closes it — then the ledger is let go (IMG-16, IMG-8). The
 * records are made by the ledger's own functions, as a run with the switch on made them.
 */
const { app, db } = useApp({ agentWorker: false, env: { ...SITE_ENV, FREE_DAILY_POINTS: "10", SITE_TIMEZONE: "Asia/Shanghai" } });
const QUOTE = { pointsMicro: 6_000_000n, costMicroUsd: 6000n, model: "gpt-image-2.6-sunburst", priceVersion: "1" };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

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
  const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "画一只淋雨的橘猫", clientTxn: `iso${++txn}` });
  const runId = (await db.query<{ id: string }>("update agent_runs set status = 'running', started_at = now() where conversation_id = $1 and agent_id = $2 and status = 'queued' returning id", [conv, agent.id])).rows[0]!.id;
  return { owner, agentId: agent.id, conv, seq: sent.json.message.seq as number, runId };
}
async function reserved(w: World): Promise<PictureRecord> {
  const r = await db.tx((t) => reserve(t, app.deps.config, { ownerId: w.owner.id, agentId: w.agentId, conversationId: w.conv, runId: w.runId, triggerSeq: w.seq, subject: "画一只淋雨的橘猫", quote: QUOTE, fuseMicroUsd: 1_000_000n }, new Date()));
  if (!("record" in r)) throw new Error("not reserved");
  return r.record;
}
let key = 0;
async function stored(w: World, record: PictureRecord): Promise<AttachmentRef> {
  expect(await markDispatched(db, record.id)).toBe(true);
  const blobKey = `att-test-off-${++key}`;
  await db.query("insert into pending_blobs (key) values ($1)", [blobKey]);
  await app.deps.blobs.put(blobKey, PNG);
  return db.tx(async (t) => {
    const ref = await storeGenerated(t, { conversationId: w.conv, uploaderId: w.agentId, blobKey, name: "图片.webp", size: PNG.length, mime: "image/webp" }, app.deps.config.attachmentQuotaBytes);
    expect(await markStored(t, record.id, ref.id)).toBe(true);
    return ref;
  });
}

describe("after the switch went off", () => {
  it("a first picture chosen just before the switch went off still creates the Agent and leaves no drawing", async () => {
    const owner = await signUp(app, "first_off");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, lookPoints: "25" });
    expect(agent.firstLook).toBe("unavailable");
    expect((await api(app, owner, "GET", `/api/agents/${agent.id}?firstLook=1`)).json.firstLook).toBe("unavailable");
    expect((await db.query("select 1 from image_generations")).rowCount).toBe(0);
  });

  it("a reply still waits for a running picture's points until reconciliation lets the ledger go", async () => {
    const w = await world("off_admit");
    await reserved(w);
    app.agentPort.ledger = await ledgerRead(db, app.deps.config);
    expect(app.agentPort.ledger).toBe(true);
    expect(ledgerOn(app.deps.config)).toBe(false);
    const other = await mustCreateAgent(app, w.owner, { model: { source: "site", id: "fast" } });
    const row = await readOwnedAgent(db, w.owner.id, other.id);
    const resolved = (await resolveModel(db, app.deps.config, row!))!;
    const waiting = (await db.query<{ id: string }>("insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at) values ('reply', $1, $2, $3, 'running', now()) returning id", [other.conversationId, other.id, w.owner.id])).rows[0]!.id;
    // Ten points, six still promised. On a restart the new call needs the same five points and its output whatever the
    // switch now says. Once the old run ends without its picture the very same call fits again.
    const admitIt = () => db.tx((t) => admit(t, app.deps.config, w.owner.id, resolved, 5_000_000, new Date(), "reply", 0n, waiting));
    await expect(admitIt()).rejects.toMatchObject({ name: "HeldBack", behind: [w.runId] });
    await db.query("update agent_runs set status = 'failed', error = 'provider_unavailable', finished_at = now() where id = $1", [w.runId]);
    await app.staleRunSweep.run();
    expect(app.agentPort.ledger).toBe(false);
    expect(await admitIt()).toMatchObject({ chargeTo: "free" });
  });

  it("/api/usage still lists the days' pictures (IMG-16): what was charged for them is the owner's spending whatever the switch says now", async () => {
    expect(ledgerOn(app.deps.config)).toBe(false);
    const w = await world("iso_usage");
    const record = await reserved(w);
    const picture = await stored(w, record);
    const reply = { text: "画好了。", reasoning: "", stopped: false, truncated: false, refs: null };
    await db.tx((t) => postAsAgent(t, w.agentId, w.conv, w.runId, reply, null, app.deps.config, "reply", null, undefined, undefined, undefined, { recordId: record.id, attachment: picture, config: app.deps.config, now: () => new Date() }));
    const usage = await api(app, w.owner, "GET", "/api/usage");
    expect(usage.status).toBe(200);
    expect(usage.json.recentPictures).toEqual([{ agentId: w.agentId, pictures: 1, points: "6" }]);
  });

  it("the ledger a start found open is let go once reconciliation has closed it all (IMG-16) — not while a record of a running run is open", async () => {
    const w = await world("iso_ledger");
    await reserved(w);
    // A start found it open, so the port reads the ledger (app.ts) ...
    app.agentPort.ledger = true;
    expect(await ledgerRead(db, app.deps.config)).toBe(true);
    // ... while its run still runs, the sweep leaves it, and the ledger with it.
    await app.staleRunSweep.run();
    expect(app.agentPort.ledger).toBe(true);
    // Its run ended without it: the sweep's reconciliation closes it, and nothing is open any more.
    await db.query("update agent_runs set status = 'failed', error = 'provider_unavailable', finished_at = now() where id = $1", [w.runId]);
    await app.staleRunSweep.run();
    expect((await db.query("select state from image_generations where run_id = $1", [w.runId])).rows).toEqual([{ state: "void" }]);
    expect(await ledgerRead(db, app.deps.config)).toBe(false);
    expect(app.agentPort.ledger).toBe(false);
  });

  it("the attachment sweep run by hand (`attachments:sweep`) spares a picture a stored record still holds (IMG-8): it reads the ledger as the start does", async () => {
    const w = await world("iso_sweep");
    const picture = await stored(w, await reserved(w));
    await db.query("update attachments set created_at = now() - interval '3 hours' where id = $1", [picture.id]);
    const log = { error: () => {} };
    // (cli.ts: `keepStoredPictures: await ledgerRead(db, config)`.)
    expect(await runSweep({ db, blobs: app.deps.blobs }, app.deps.config, log, 60, { keepStoredPictures: await ledgerRead(db, app.deps.config) })).toMatchObject({ unsent: 0 });
    expect((await db.query("select 1 from attachments where id = $1", [picture.id])).rowCount).toBe(1);
  });
});
