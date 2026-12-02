import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import type { ExternalProfile } from "../../src/agents/external/profile.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { BlobStore } from "../../src/attachments/blob.ts";
import type { Config } from "../../src/config.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { MULTIPART, multipart } from "../helpers/multipart.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S2, carried K1 (S1 re-review 2, C2): an external run's plan — its attachments read — is obtainable ONLY with its
 * admission. The loaded candidate stays private to the admission step (the port has no public way to a plan that was not admitted), and
 * what the hub offers is made in the admission's own transaction (`prepareExternalRun`'s `offer`), so a caller blocked while the
 * attachments load — committed on another connection — never appears in what is offered.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==", "base64");
/** A profile shown images, so the plan READS the attachment's bytes (`buildContext`). */
const SEEING: ExternalProfile = { contextTokens: 64_000, vision: true, pdf: true, call: { maxOutputTokens: 4_000 } };

let n = 0;
const person = (): Promise<Actor> => signUp(app, `expo${++n}x${Math.floor(Math.random() * 1e6)}`);

function port(blobs: BlobStore = app.deps.blobs): DbAgentPort {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config: Config = { ...app.deps.config, external: seam } as Config;
  const { conversations, reads } = app.deps;
  return createAgentPort({ db: app.deps.db, config, blobs, realtime: app.realtime, conversations, reads, log: quiet });
}

describe("K1: no plan without its admission", () => {
  it("the port offers no public way to an external run's plan that was not admitted", () => {
    const surface = Object.getOwnPropertyNames(DbAgentPort.prototype);
    expect(surface).toContain("prepareExternalRun");
    expect(surface).not.toContain("planRun");
  });

  it("a caller blocked (on another connection) while the attachments load never appears in what is offered — offered in the admission's own transaction", async () => {
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "楼里的群", [mia, ned]);
    const made = (await mustCreateAgent(app, owner)) as { id: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [made.id, c.rows[0]!.id]);
    // Mia's photo and words, then Ned's words, in the group.
    const uploaded = await app.inject({
      method: "POST",
      url: `/api/conversations/${g}/attachments`,
      headers: { cookie: mia.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "mia-photo.png", type: "image/png", data: PNG }]),
    });
    expect(uploaded.statusCode).toBe(201);
    const m = await api(app, mia, "POST", `/api/conversations/${g}/messages`, { attachmentId: uploaded.json().id, clientTxn: `expo-m-${n}` });
    expect(m.status).toBe(201);
    const nd = await api(app, ned, "POST", `/api/conversations/${g}/messages`, { text: "NED-WORDS 我也问", clientTxn: `expo-n-${n}` });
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

    // The blob store holds its first read until mia is blocked, committed on another connection (the owner's request).
    let started!: () => void;
    const reading = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = app.deps.blobs;
    let reads = 0;
    const blobs: BlobStore = {
      ...real,
      get: async (key, range) => {
        reads += 1;
        if (reads === 1) {
          started();
          await gate;
        }
        return real.get(key, range);
      },
    };
    const p = port(blobs);
    const offered: Array<{ callSeqs: string[] }> = [];
    const preparing = p.prepareExternalRun(run, SEEING, undefined, async (t) => {
      const r = await t.query<{ calls: string[] }>("select call_seqs::text[] as calls from agent_runs where id = $1", [run.id]);
      offered.push({ callSeqs: r.rows[0]!.calls });
      return "offered";
    });
    await reading;
    expect((await api(app, owner, "PUT", `/api/blocks/${mia.id}`)).status).toBe(200);
    release();
    const out = await preparing;
    if (!out.prepared) throw new Error(`not prepared: ${JSON.stringify(out)}`);
    // What was offered — and the plan it was offered with — is the one made for Ned's call alone.
    expect(out.offered).toBe("offered");
    expect(offered).toEqual([{ callSeqs: [String(seqs[1])] }]);
    expect(out.plan.admit.basis.calls).toBe(String(seqs[1]));
    expect(reads).toBeGreaterThanOrEqual(1);
  });
});
