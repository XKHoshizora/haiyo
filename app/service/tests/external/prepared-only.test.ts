import pg from "pg";
import { describe, expect, it } from "vitest";
import { asksOf, writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import type { ExternalProfile } from "../../src/agents/external/profile.ts";
import type { Envelope } from "../../src/agents/external/view.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { BlobStore } from "../../src/attachments/blob.ts";
import type { Config } from "../../src/config.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { MULTIPART, multipart } from "../helpers/multipart.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S2, carried K1 (S1 re-review 2, C2; fix round 1): an external run's plan — its attachments read — is obtainable
 * ONLY with its admission. The loaded candidate stays private to the admission step (the port has no public way to a plan that was not
 * admitted), and what the REAL `ExternalHub` offers is made in the admission's own transaction reusing admission's surviving asks — so a
 * caller blocked while attachments load never appears in the offered frame, its attachments or `call_seqs`, while the surviving caller IS
 * offered cleanly on that socket.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
/** Two distinct 1×1 PNGs (distinct bytes / base64) so the offered frame's attachment payloads can be told apart. */
const PNG_NED = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==", "base64");
const PNG_MIA = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
/** A profile shown images, so the plan READS the attachment's bytes (`buildContext`). */
const SEEING: ExternalProfile = { contextTokens: 64_000, vision: true, pdf: true, call: { maxOutputTokens: 4_000 } };

let n = 0;
const person = (): Promise<Actor> => signUp(app, `expo${++n}x${Math.floor(Math.random() * 1e6)}`);

interface FakeSession extends Session {
  frames: Array<Record<string, any>>;
}

async function socketOf(connectionId: string): Promise<FakeSession> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [connectionId],
  );
  const s: FakeSession = {
    connectionId,
    ownerId: rows[0]!.owner_id,
    generation: Number(rows[0]!.generation),
    socketSeq: Number(rows[0]!.seq),
    frames: [],
    send: (f) => void s.frames.push(f),
    close: () => {},
  };
  return s;
}

async function fresh<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

function hubWith(blobs: BlobStore = app.deps.blobs): { port: DbAgentPort; hub: ExternalHub } {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config = { ...app.deps.config, external: seam } as Config & { external: typeof seam };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: app.deps.db, config, blobs, realtime: app.realtime, conversations, reads, log: quiet });
  const hub = new ExternalHub({
    db: app.deps.db,
    config,
    port,
    log: quiet,
    // (Wiring H1: the hub's `render` is contracts.ts `RenderRun`.) What this test reads of the plan offered, as the envelope it is sent in.
    render: (_t, plan) => ({
      ok: true,
      envelope: {
        system: plan.system,
        messages: plan.messages,
        attachments: [...plan.loaded.attachments.values()].map((a) => a.name),
        basis: plan.admit.basis,
      } as unknown as Envelope,
      bytes: 0,
      served: new Map(),
      inline: { images: 0, chars: 0, bytes: 0 },
      demoted: 0,
    }),
  });
  return { port, hub };
}

async function uploadPhoto(actor: Actor, convId: string, filename: string, data: Buffer): Promise<{ id: string; blobKey: string }> {
  const uploaded = await app.inject({
    method: "POST",
    url: `/api/conversations/${convId}/attachments`,
    headers: { cookie: actor.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "image/png", data }]),
  });
  expect(uploaded.statusCode).toBe(201);
  const id = uploaded.json().id as string;
  const { rows } = await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [id]);
  return { id, blobKey: rows[0]!.blob_key };
}

describe("K1: no plan without its admission", () => {
  it("the port offers no public way to an external run's plan that was not admitted", () => {
    const surface = Object.getOwnPropertyNames(DbAgentPort.prototype);
    expect(surface).toContain("prepareExternalRun");
    expect(surface).not.toContain("planRun");
  });

  it("blocking one of two group callers while attachments load: the real hub offers ONLY the surviving caller's ask, frame and attachment (blocked caller's attachment absent)", async () => {
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "楼里的群", [mia, ned]);
    const made = (await mustCreateAgent(app, owner)) as { id: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    const connectionId = c.rows[0]!.id;
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
      made.id,
      connectionId,
    ]);
    // Ned sends his photo first, then Mia sends hers (so Mia's attachment is at covers_seq and loaded in attempt 1, then dropped past covers_seq once blocked).
    const nedPhoto = await uploadPhoto(ned, g, "ned-photo.png", PNG_NED);
    const nd = await api(app, ned, "POST", `/api/conversations/${g}/messages`, { attachmentId: nedPhoto.id, clientTxn: `expo-n-${n}` });
    expect(nd.status).toBe(201);
    const miaPhoto = await uploadPhoto(mia, g, "mia-photo.png", PNG_MIA);
    const m = await api(app, mia, "POST", `/api/conversations/${g}/messages`, { attachmentId: miaPhoto.id, clientTxn: `expo-m-${n}` });
    expect(m.status).toBe(201);
    const seqNed = nd.json.message.seq as number;
    const seqMia = m.json.message.seq as number;
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'others', $4, $5::bigint[], $6, 'human') returning id`,
      [g, made.id, owner.id, ned.id, [seqNed, seqMia], seqMia],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: g };
    const asks: Ask[] = [seqNed, seqMia].map((seq) => ({ seq, rev: null, kind: "key", authorisedBy: null, caller: { id: ned.id, lane: "others" }, via: "human", errand: null }));
    await db.tx((t) => writeAsks(t, run.id, asks, "new"));

    // Gate the blob store on reading Mia's photo until Mia is blocked on another connection.
    let started!: () => void;
    const reading = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = app.deps.blobs;
    let miaReads = 0;
    const blobs: BlobStore = {
      ...real,
      get: async (key, range) => {
        if (key === miaPhoto.blobKey) {
          miaReads += 1;
          if (miaReads === 1) {
            started();
            await gate;
          }
        }
        return real.get(key, range);
      },
    };
    const { hub } = hubWith(blobs);
    const s = await socketOf(connectionId);
    hub.attach(s);
    const offering = hub.offer(s, run, SEEING);
    await reading;
    expect((await api(app, owner, "PUT", `/api/blocks/${mia.id}`)).status).toBe(200);
    release();
    expect(await offering).toBe(true);
    expect(miaReads).toBe(1);
    // Exactly ONE real `run.offer` frame sent — for Ned's surviving call alone, with Ned's photo and NOTHING of Mia's photo.
    expect(s.frames).toHaveLength(1);
    const frame = s.frames[0]!;
    expect(frame).toMatchObject({ type: "run.offer", runId: run.id, attempt: 1, generation: s.generation });
    expect(frame.envelope.basis.calls).toBe(String(seqNed));
    expect(frame.envelope.attachments).toEqual(["ned-photo.png"]);
    const serialised = JSON.stringify(frame.envelope);
    expect(serialised).toContain("ned-photo.png");
    expect(serialised).not.toContain("mia-photo.png");
    expect(serialised).not.toContain(JSON.stringify(PNG_MIA));
    const images = frame.envelope.messages.flatMap((msg: { parts: Array<{ type: string; data?: Buffer }> }) =>
      msg.parts.filter((p) => p.type === "image").map((p) => Buffer.from(p.data!)),
    );
    expect(images).toEqual([PNG_NED]);
    // Persisted DB state: call_seqs holds ONLY surviving Ned, asksOf holds ONLY Ned, and blocked Mia became NO 留言.
    expect(await fresh<{ calls: string[]; offer_id: string | null }>("select call_seqs::text[] as calls, offer_id::text as offer_id from agent_runs where id = $1", [run.id])).toEqual([
      { calls: [String(seqNed)], offer_id: frame.offerId },
    ]);
    expect((await asksOf(db, [run.id])).get(run.id)?.map((a) => a.seq)).toEqual([seqNed]);
    expect((await fresh("select 1 from external_waiting where agent_id = $1 and seq = $2", [made.id, seqMia])).length).toBe(0);
  });

  it("blocking the earlier of two group callers (Mia first, Ned second): the real hub still offers Ned's surviving ask instead of restoring both asks", async () => {
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "楼里的群", [mia, ned]);
    const made = (await mustCreateAgent(app, owner)) as { id: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    const connectionId = c.rows[0]!.id;
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
      made.id,
      connectionId,
    ]);
    const miaPhoto = await uploadPhoto(mia, g, "mia-first.png", PNG_MIA);
    const m = await api(app, mia, "POST", `/api/conversations/${g}/messages`, { attachmentId: miaPhoto.id, clientTxn: `expo-mf-${n}` });
    expect(m.status).toBe(201);
    const nd = await api(app, ned, "POST", `/api/conversations/${g}/messages`, { text: "NED-WORDS 我也问", clientTxn: `expo-nf-${n}` });
    expect(nd.status).toBe(201);
    const seqs = [m.json.message.seq as number, nd.json.message.seq as number];
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'others', $4, $5::bigint[], $6, 'human') returning id`,
      [g, made.id, owner.id, mia.id, seqs, Math.max(...seqs)],
    );
    const run: RunTicket = { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: g };
    const asks: Ask[] = seqs.map((seq) => ({ seq, rev: null, kind: "key", authorisedBy: null, caller: { id: mia.id, lane: "others" }, via: "human", errand: null }));
    await db.tx((t) => writeAsks(t, run.id, asks, "new"));
    expect((await api(app, owner, "PUT", `/api/blocks/${mia.id}`)).status).toBe(200);

    const { hub } = hubWith();
    const s = await socketOf(connectionId);
    hub.attach(s);
    expect(await hub.offer(s, run, SEEING)).toBe(true);
    expect(s.frames).toHaveLength(1);
    const frame = s.frames[0]!;
    expect(frame).toMatchObject({ type: "run.offer", runId: run.id, attempt: 1, generation: s.generation });
    expect(frame.envelope.basis.calls).toBe(String(seqs[1]));
    expect(JSON.stringify(frame.envelope.messages)).toContain("NED-WORDS");
    expect(await fresh<{ calls: string[]; offer_id: string | null }>("select call_seqs::text[] as calls, offer_id::text as offer_id from agent_runs where id = $1", [run.id])).toEqual([
      { calls: [String(seqs[1])], offer_id: frame.offerId },
    ]);
    expect((await asksOf(db, [run.id])).get(run.id)?.map((a) => a.seq)).toEqual([seqs[1]]);
  });
});
