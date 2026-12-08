import { describe, expect, it } from "vitest";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import type { Built, QueueClamp } from "../../src/errands/basis.ts";
import { runEnded, takeTargetReport } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { queueTurn } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { MICRO_PER_POINT } from "../../src/accounts/store.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * Slice A, task A4 (docs/design/2026-12-08-external-errands-and-agent-talk.md D1, F4; depends on U2 — a ONE-page final only here): Y's
 * final — B's external Agent reporting to B on another owner's errand — is planned, offered and posted as any report of an external run,
 * and admitted as the in-site Y's final is: under B's one number AND A's share of it (`askerAdmissible` `{kind: "report"}`). Refused for
 * the share, it ends `failed no_quota` with its refusal recorded (`no_summary_b`), never ending the errand again; it is never offered.
 */
const base = hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } });
const { app, db } = useApp({ ...base, agentWorker: false });

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function world(): ExternalHub {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db });
  const config = {
    ...app.deps.config,
    errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
  } as Config;
  const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {}, routeChecks: async () => ({ outcome: "done", consults: false }) };
  const { conversations, reads, blobs } = app.deps;
  const port = createAgentPort({ db, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands, built: LIFTED });
  return new ExternalHub({ db, config, port, log: quiet });
}

type Fake = Session & { frames: Array<Record<string, any>> };
async function socketOf(c: string): Promise<Fake> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [c],
  );
  const s: Fake = { connectionId: c, ownerId: rows[0]!.owner_id, generation: Number(rows[0]!.generation), socketSeq: Number(rows[0]!.seq), frames: [], send: (f) => void s.frames.push(f), close: () => {} };
  return s;
}
const say = (s: string, who: string, text: string, txn: string | null = null) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

let n = 0;
const tag = () => `${++n}p${Math.floor(Math.random() * 1e6)}`;

/**
 * A cross-owner thread whose external Y (B's Claude Code on a key) answered once and settled it (route `done`): Y's final owed — its
 * run queued. The socket the answer was posted on; Y's answer run and Y's final run.
 */
async function finalDue(): Promise<{ a: Actor; b: Actor; y: string; s: string; errandId: string; hub: ExternalHub; sock: Fake; answer: string; final: string }> {
  const k = tag();
  const a = await signUp(app, `epa${k}`);
  const b = await signUp(app, `epb${k}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = e.s!;
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [e.y]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, capabilities) values ($1, 'connector', 'laptop', 'pk', $2::jsonb) returning id", [
    b.id,
    JSON.stringify({ slots: 2, key: true }),
  ]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    e.y,
    c.rows[0]!.id,
  ]);
  await say(s, e.x, "你好，我主人想约你主人周末吃饭。", `errand:${e.errand.id}:opening`);
  await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, thread_seq = 1, next_side = 'target' where id = $1", [e.errand.id]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "target", "answer", LIFT20);
  });
  if (q === "deferred") throw new Error("answer not queued");
  const hub = world();
  const sock = await socketOf(c.rows[0]!.id);
  hub.attach(sock);
  await hub.ready(sock);
  const offer = sock.frames.find((f) => f.type === "run.offer" && f.runId === q.run.id)!;
  await hub.accept(sock, { offerId: offer.offerId });
  await hub.result(sock, { offerId: offer.offerId }, "好的，那就周六中午，到时见。", false, { seen: "key", costUsd: 0.001 });
  expect((await db.query<{ state: string }>("select state from errands where id = $1", [e.errand.id])).rows[0]!.state).toBe("done");
  let final = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and errand_id = $2 and errand_report = 'final' and status = 'queued'", [e.y, e.errand.id])).rows[0]?.id;
  if (final === undefined) {
    const taken = await db.tx(async (t) => {
      await lockConversation(t, s);
      return takeTargetReport(t, { agentId: e.y, conversationId: s }, LIFT20);
    });
    final = taken?.run.id;
  }
  expect(final, "Y's final queued").toBeDefined();
  return { a, b, y: e.y, s, errandId: e.errand.id, hub, sock, answer: q.run.id, final: final! };
}

const runOf = async (id: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where id = $1", [id])).rows[0]!;

describe("Y's final as an external target (A4)", () => {
  it("with room in A's share: offered as a key launch with its budget, posted, the report written", async () => {
    const f = await finalDue();
    await f.hub.offerQueued(f.sock.connectionId);
    const offer = f.sock.frames.find((x) => x.type === "run.offer" && x.runId === f.final);
    expect(offer).toMatchObject({ billing: "key" });
    expect(offer!.budgetUsd).toBeGreaterThan(0);
    await f.hub.accept(f.sock, { offerId: offer!.offerId });
    await f.hub.result(f.sock, { offerId: offer!.offerId }, "转述：对方约了周六中午。", false, { seen: "key", costUsd: 0.002 });
    expect(await runOf(f.final)).toMatchObject({ status: "done" });
    expect((await db.query("select 1 from errand_reports where errand_id = $1 and side = 'target' and kind = 'final'", [f.errandId])).rowCount).toBe(1);
  });

  it("A's share of B's number spent today: never offered — `failed no_quota`, its refusal recorded for B, the errand left as it was", async () => {
    const f = await finalDue();
    // A's errands have used more than the share (⌊300 × 0.5⌋ = 150 points) of B's others' points today: Y's answer reported 160.
    await db.query("update agent_runs set external_cost_micro = $2 where id = $1", [f.answer, (160n * MICRO_PER_POINT).toString()]);
    await f.hub.offerQueued(f.sock.connectionId);
    expect(f.sock.frames.some((x) => x.type === "run.offer" && x.runId === f.final)).toBe(false);
    expect(await runOf(f.final)).toMatchObject({ status: "failed", error: "no_quota" });
    expect((await db.query<{ state: string }>("select state from errands where id = $1", [f.errandId])).rows[0]!.state).toBe("done");
    expect((await db.query("select 1 from errand_owed where errand_id = $1 and side = 'target' and kind = 'final' and refused_at is not null", [f.errandId])).rowCount).toBe(1);
  });
});
