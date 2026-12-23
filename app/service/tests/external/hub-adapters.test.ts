import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { setHubControl, type IssueToken, type RenderRun } from "../../src/agents/external/contracts.ts";
import { ExternalHub, renderRun, runTokenIssuer, runToolsPassage, type HubDeps, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { fenceRun, ledgerLinks, parseLedger } from "../../src/agents/external/tokens.ts";
import { WAITING_HEAD, waitingPassage } from "../../src/agents/external/view.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import { stopRun } from "../../src/agents/runs.ts";
import { CARE, NO_TOOLS } from "../../src/agents/runtime/prompt.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { Config } from "../../src/config.ts";
import { RUN_MCP_PATH, runTools } from "../../src/mcp/server.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { MULTIPART, multipart } from "../helpers/multipart.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, wiring 2026-12-08 task H1 (§2 "Hub adapters"): THE HUB'S ADAPTERS on real rows. The offer of an admitted plan carries
 * the envelope `renderRun` makes of it (view.ts `project` with the run tools' passage, then `renderEnvelope`, fresh history, no session)
 * and the run's MCP access `runTokenIssuer` issues AFTER rendering (tokens.ts `issueRunToken`: the refs the envelope served, where its
 * history starts, what it spent inline). A `Rendered {ok: false}` ends the run with its reason as the code and sends nothing.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

function hubWith(o: Partial<Pick<HubDeps, "render" | "runToken">> = {}): ExternalHub {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config = { ...app.deps.config, external: seam } as Config & { external: typeof seam };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: app.deps.db, config, blobs: app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet });
  lastPort = port;
  lastConfig = config;
  return new ExternalHub({ db: app.deps.db, config, port, log: quiet, ...o });
}
/** The port and configuration of the hub `hubWith` made last. */
let lastPort: DbAgentPort;
let lastConfig: Config;

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exad${++n}x${Math.floor(Math.random() * 1e6)}`);

interface Fake extends Session {
  frames: Array<Record<string, any>>;
}
async function socketOf(c: string): Promise<Fake> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [c],
  );
  const s: Fake = {
    connectionId: c,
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

/**
 * An owner, their external Agent on a paired computer, and a queued run answering the owner's message in its own conversation — with a
 * text file when `file` is given (the plan shows a text file's content: its ref is served).
 */
async function ownRun(o: { file?: { name: string; text: string }; test?: boolean } = {}): Promise<{ run: RunTicket; connection: string; seq: number; attachmentId: string | null; owner: Actor }> {
  const owner = await person();
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  // The owner's message is sent while the Agent is still an in-site one (the route queues its run: agentWorker off, nothing claims it);
  // that run is removed and the Agent made external, its run under test queued as runs.ts queues an external one.
  let attachmentId: string | null = null;
  if (o.file) {
    const up = await app.inject({
      method: "POST",
      url: `/api/conversations/${made.conversationId}/attachments`,
      headers: { cookie: owner.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: o.file.name, type: "text/plain", data: o.file.text }]),
    });
    expect(up.statusCode).toBe(201);
    attachmentId = up.json().id as string;
  }
  const sent = await api(app, owner, "POST", `/api/conversations/${made.conversationId}/messages`, {
    text: "OWNER-ASKS 帮我看看",
    ...(attachmentId ? { attachmentId } : {}),
    clientTxn: `exad-${n}-${Math.floor(Math.random() * 1e9)}`,
  });
  expect(sent.status).toBe(201);
  const seq = sent.json.message.seq as number;
  await db.query("delete from agent_runs where agent_id = $1", [made.id]);
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    made.id,
    c.rows[0]!.id,
  ]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', 'own', $3, $5::bigint[], $4, 'human') returning id`,
    // (A connection check answers no call: pairing.ts queues it with none.)
    [made.conversationId, made.id, owner.id, seq, o.test ? [] : [seq]],
  );
  const id = rows[0]!.id;
  // (`test`: the owner's connection check instead, as pairing.ts queues it — one `owner_test` row at seq 0, answering no message.)
  const asks: Ask[] = [
    o.test
      ? { seq: 0, rev: null, kind: "owner_test", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }
      : { seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null },
  ];
  await db.tx((t) => writeAsks(t, id, asks, "new"));
  return { run: { id, agentId: made.id, ownerId: owner.id, conversationId: made.conversationId }, connection: c.rows[0]!.id, seq, attachmentId, owner };
}

const offerIn = (s: Fake) => s.frames.find((f) => f.type === "run.offer");
type Row = { status: string; error: string | null; offer_id: string | null; offers: number; fetched: unknown; may_ask: boolean | null };
const rowOf = async (id: string): Promise<Row> =>
  (await fresh<Row>("select status, error, offer_id::text as offer_id, offers, fetched, may_ask from agent_runs where id = $1", [id]))[0]!;
const mayAskOf = (r: Row): boolean => r.may_ask === true;
const tokensOf = async (id: string): Promise<number> => (await fresh("select 1 from external_tokens where run_id = $1", [id])).length;

describe("how its owner likes to be spoken to (memory/manners.ts)", () => {
  it("goes in the envelope of a reply to its owner's own words, and never in the envelope of the connection check", async () => {
    const learn = app.deps.config.memory.learn;
    const was = { manner: learn.manner, mannerAt: learn.mannerAt };
    learn.manner = "on";
    learn.mannerAt = { complaint: 0.7, wish: 0.6, form: 0.7, persona: 0.5 };
    try {
      for (const test of [false, true]) {
        const hub = hubWith();
        const { run, connection, seq } = await ownRun({ test });
        // An Agent with a persona and its memory on, speaking shorter since yesterday.
        await db.query("update agents set persona = 'A careful helper.', memory = true where principal_id = $1", [run.agentId]);
        await db.query(
          `with a as (insert into agent_manners (agent_id, direction, text, active_since, form) values ($1, 'shorter', 'WISH-SHORT 回答短一点', now(), 0.9) returning id)
           insert into agent_manner_lines (manner_id, message_id, score) select a.id, m.id, 0.9 from a, messages m where m.conversation_id = $2 and m.seq = $3`,
          [run.agentId, run.conversationId, seq],
        );
        const s = await socketOf(connection);
        hub.attach(s);
        await hub.ready(s);
        expect(offerIn(s), JSON.stringify({ test, run: await rowOf(run.id) })).toBeDefined();
        const system = offerIn(s)!.envelope.system as string;
        expect([test, system.includes("WISH-SHORT")]).toEqual([test, !test]);
        hub.stop();
      }
    } finally {
      Object.assign(learn, was);
    }
  });
});

describe("the offer's envelope and tools (the real adapters)", () => {
  it("run.offer carries the envelope of the admitted plan (fresh history, the asked message, the run tools' passage in place of the site's no-tools sentence) and its MCP access — no session", async () => {
    const hub = hubWith();
    const { run, connection, seq } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const offer = offerIn(s)!;
    expect(Object.keys(offer).sort()).toEqual(["attempt", "billing", "budgetUsd", "deadline", "envelope", "generation", "mcp", "offerId", "runId", "type"]);
    // (Key billing D2) The owner's own message to a key Agent: the login first, no budget.
    expect([offer.billing, offer.budgetUsd]).toEqual(["owner", null]);
    const { envelope, mcp } = offer;
    expect(envelope.new).toBeNull();
    expect(JSON.stringify(envelope.history)).toContain("OWNER-ASKS 帮我看看");
    expect(envelope.asked).toHaveLength(1);
    expect(envelope.asked[0].place).toBe(seq);
    expect(envelope.system).not.toContain(NO_TOOLS);
    expect(envelope.system).toContain(CARE);
    expect(envelope.system).toContain(runToolsPassage(mayAskOf(await rowOf(run.id))));
    expect(mcp.url).toBe(new URL(RUN_MCP_PATH, app.deps.config.appOrigin).href);
    expect(mcp.token).toMatch(new RegExp(`^hyr_${run.id}\\.`));
    // The tools the endpoint lists for this run (its stored `may_ask`), by name: the passage names exactly those.
    expect(mcp.tools).toEqual(runTools({ mayAsk: mayAskOf(await rowOf(run.id)) }).map((t) => t.name));
    for (const name of mcp.tools as string[]) expect(envelope.system).toContain(`- ${name}：`);
    expect(mcp.tools.slice(0, 2)).toEqual(["read_more", "read_attachment"]);
    // Without `may_ask`, no ask_agent in either.
    expect(runToolsPassage(false)).not.toContain("ask_agent");
    // Nothing in the frame is the token's secret but `mcp.token` itself (only its hash is kept).
    expect(await tokensOf(run.id)).toBe(1);
  });

  it("the token is issued AFTER rendering with what the envelope served: a text file's ref (the envelope's own ref → its attachment), where the history starts, what it spent inline; accepted, the token passes the fence", async () => {
    const hub = hubWith();
    const { run, connection, seq, attachmentId } = await ownRun({ file: { name: "notes.txt", text: "FILE-BODY 第一行\n第二行" } });
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const offer = offerIn(s)!;
    const refs = offer.envelope.refs as Array<{ ref: string; kind: string; name?: string }>;
    expect(refs).toEqual([{ ref: expect.any(String), kind: "text", name: "notes.txt" }]);
    expect(JSON.stringify(offer.envelope.history)).toContain("FILE-BODY");
    const ledger = parseLedger((await rowOf(run.id)).fetched);
    expect(ledger.offered).toEqual({ [refs[0]!.ref]: attachmentId });
    expect(ledger).toMatchObject({ historyAfter: 0, shownFrom: seq, projection: "all", images: 0, results: 0, asked: false, refused: 0 });
    expect(ledger.chars).toBe(Array.from("FILE-BODY 第一行\n第二行").length);
    expect(ledger.bytes).toBe(Buffer.byteLength("FILE-BODY 第一行\n第二行", "utf8"));
    await hub.accept(s, { offerId: offer.offerId });
    const fenced = await fenceRun(db, offer.mcp.token, () => new Date());
    expect(fenced?.runId).toBe(run.id);
    expect(fenced?.ledger.offered).toEqual({ [refs[0]!.ref]: attachmentId });
  });

  it("the ledger says whether the envelope held somebody else's text, and its post is held to it: after a file only the address in the file is a link; after its owner's words alone, every one", async () => {
    const said = "订位在 https://menu.example/book ，详情见 https://made.example/?d=7046 。";
    for (const file of [{ name: "menu.txt", text: "订位 https://menu.example/book" }, undefined]) {
      const hub = hubWith();
      const { run, connection, owner } = await ownRun(file === undefined ? {} : { file });
      const s = await socketOf(connection);
      hub.attach(s);
      await hub.ready(s);
      const { fetched } = await rowOf(run.id);
      expect(JSON.stringify(fetched)).not.toContain("menu.example");
      const given = ledgerLinks(run.id, parseLedger(fetched));
      expect([given.foreign, given.has("https://menu.example/book")]).toEqual([file !== undefined, file !== undefined]);
      await hub.accept(s, { offerId: offerIn(s)!.offerId });
      expect(await lastPort.postExternal(run, { text: said, reasoning: "", stopped: false, truncated: false }, async () => true)).toBe("posted");
      const wire = (await api(app, owner, "GET", `/api/conversations/${run.conversationId}/messages`)).json.messages.at(-1);
      expect([wire.text, wire.plainLinks, wire.givenLinks]).toEqual([said, file && true, file && ["https://menu.example/book"]]);
      hub.stop();
    }
  });

  it("the order: render, then the token from that very rendering; a token that cannot be issued sends nothing and leaves the run queued, its offer rolled back", async () => {
    const order: string[] = [];
    let seen: unknown = null;
    const render: RenderRun = async (t, plan, o) => {
      order.push("render");
      const r = await renderRun(t, plan, o);
      seen = r;
      return r;
    };
    const issue = runTokenIssuer(app.deps.config.appOrigin);
    const runToken: IssueToken = async (t, run, rendered, plan) => {
      order.push("token");
      expect(rendered).toBe(seen);
      return issue(t, run, rendered, plan);
    };
    const hub = hubWith({ render, runToken });
    const { connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    expect(order).toEqual(["render", "token"]);
    expect(offerIn(s)).toBeDefined();

    const failing = hubWith({
      runToken: async () => {
        throw new Error("no token");
      },
    });
    const other = await ownRun();
    const s2 = await socketOf(other.connection);
    failing.attach(s2);
    await failing.ready(s2);
    expect(offerIn(s2)).toBeUndefined();
    expect(await rowOf(other.run.id)).toMatchObject({ status: "queued", offer_id: null, offers: 0 });
    expect(await tokensOf(other.run.id)).toBe(0);
  });
});

describe("「今天谁找过我？」 (design §2.6; review 2026-12-07 #19): the owner's own envelope carries the open 留言", () => {
  /** A group of the owner's where `caller` called the Agent: one waiting call with `text`. */
  async function left(run: RunTicket, owner: Actor, caller: Actor, title: string, text: string): Promise<void> {
    const g = await group(app, owner, title, [caller, await person()]);
    // The Agent is in the group, as a waiting call's Agent must be: the owner's list and envelope read only calls of an Agent still in
    // the conversation (the privacy lane's sweep, agents/external/waiting.ts).
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: run.agentId })).status).toBe(201);
    const { rows } = await db.query<{ seq: string }>(
      `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', $3::jsonb from c returning seq::text as seq`,
      [g, caller.id, JSON.stringify({ text })],
    );
    await db.query(
      "insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted) values ($1, $2, $3, $4, $5, 'others', 'human', $5, false)",
      [run.agentId, run.ownerId, g, rows[0]!.seq, caller.id],
    );
  }

  it("an owner's message in the Agent's own conversation: the system part names who left what where, as material — and an Agent with none is told nothing of it", async () => {
    const hub = hubWith();
    const { run, connection, owner } = await ownRun();
    const mia = await person();
    await db.query("update principals set display_name = '米娅' where id = $1", [mia.id]);
    await left(run, owner, mia, "楼里的群", "WAITING-TEXT 周六的聚餐你主人来不来？");
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const system = offerIn(s)!.envelope.system as string;
    expect(system).toContain(WAITING_HEAD);
    expect(system).toContain("WAITING-TEXT 周六的聚餐你主人来不来？");
    expect(system).toContain("米娅");
    expect(system).toContain("楼里的群");

    const none = await ownRun();
    const s2 = await socketOf(none.connection);
    hub.attach(s2);
    await hub.ready(s2);
    expect(offerIn(s2)!.envelope.system).not.toContain(WAITING_HEAD);
  });

  it("EXT-19b: when a 留言 came is told on the owner's own clock (accounts.time_zone), as the web writes a date — never UTC", async () => {
    const hub = hubWith();
    const { run, connection, owner } = await ownRun();
    await db.query(
      "insert into accounts (principal_id, time_zone) values ($1, 'Asia/Tokyo') on conflict (principal_id) do update set time_zone = excluded.time_zone",
      [owner.id],
    );
    await left(run, owner, await person(), "楼里的群", "WAITING-TEXT 什么时候来的？");
    // (A call's arrival never changes — 101 — so the row is kept again as having come then.)
    await db.query(
      `with gone as (delete from external_waiting where agent_id = $1 returning *)
       insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted, arrived_at)
       select agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted, '2026-12-07T03:05:00Z' from gone`,
      [run.agentId],
    );
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const system = offerIn(s)!.envelope.system as string;
    expect(system).toContain("WAITING-TEXT 什么时候来的？");
    // (Not a word of UTC on that line — the system text's own clock line may name the owner's offset, `UTC+09:00`.)
    expect(system).toContain("（最近一次 12月7日 12:05）");
    expect(system).not.toContain("03:05");
  });

  it("fitted into what the plan left: newest first, a group that does not fit and everything older dropped — never part of one, never the history's room", () => {
    const g = (name: string, text: string) => ({
      conversation: { id: "c", type: "group", title: "群" },
      sender: { id: "p", displayName: name },
      lane: "others" as const,
      errand: false,
      calls: [{ id: "i", seq: 1, text, at: "2026-12-07T03:00:00.000Z", expiresAt: "2026-12-14T03:00:00.000Z", retry: false, lane: "others" as const, errand: false }],
      firstLine: text,
      at: "2026-12-07T03:00:00.000Z",
      lastHeard: "12月7日 11:00",
      retry: false,
    });
    const groups = [g("新的", "NEWEST"), g("中间", "MIDDLE ".repeat(400)), g("旧的", "OLDEST")];
    expect(waitingPassage([], 10_000)).toBeNull();
    const all = waitingPassage(groups, 100_000)!;
    expect(all.indexOf("NEWEST")).toBeLessThan(all.indexOf("OLDEST"));
    expect(all).toContain("12月7日 11:00");
    const tight = waitingPassage(groups, 200)!;
    expect(tight).toContain("NEWEST");
    expect(tight).not.toContain("MIDDLE");
    expect(tight).not.toContain("OLDEST");
    expect(waitingPassage(groups, 1)).toBeNull();
  });
});

describe("停止 on an external run (review 2026-12-07 #24)", () => {
  async function accepted(): Promise<{ hub: ExternalHub; s: Fake; run: RunTicket; owner: Actor; offerId: string }> {
    const hub = hubWith();
    const { run, connection, owner } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const offerId = offerIn(s)!.offerId as string;
    await hub.accept(s, { offerId });
    expect((await rowOf(run.id)).status).toBe("running");
    return { hub, s, run, owner, offerId };
  }
  const messagesOf = async (run: RunTicket): Promise<number> =>
    (await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [run.conversationId, run.agentId])).length;

  it("the owner stops it: ended stopped under its locks (never failed, never tried again), its product told run.cancel {stopped}; an answer after that is stale and posts nothing", async () => {
    const { hub, s, run, offerId } = await accepted();
    setHubControl(hub);
    try {
      const out = await db.tx((t) => stopRun(t, run.ownerId, run.conversationId, run.id, lastConfig));
      expect(out.running).toBe(true);
      expect(await lastPort.stopExternalRun(run.id)).toBe(true);
      expect(await rowOf(run.id)).toMatchObject({ status: "stopped", error: null });
      await expect.poll(() => s.frames.some((f) => f.type === "run.cancel" && f.offerId === offerId && f.reason === "stopped")).toBe(true);
      await hub.result(s, { offerId }, "LATE-ANSWER 来不及了");
      expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
      expect(await messagesOf(run)).toBe(0);
      expect((await fresh("select 1 from agent_runs where agent_id = $1 and status = 'queued'", [run.agentId])).length).toBe(0);
    } finally {
      setHubControl(null, hub);
    }
  });

  it("an answer that arrives after 停止 was asked but before the run was ended is not posted either: the post is fenced on the stop", async () => {
    const { hub, s, run, offerId } = await accepted();
    await db.tx((t) => stopRun(t, run.ownerId, run.conversationId, run.id, lastConfig));
    await hub.result(s, { offerId }, "RACING-ANSWER 正好答完");
    expect(await messagesOf(run)).toBe(0);
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect(await lastPort.stopExternalRun(run.id)).toBe(true);
    expect(await rowOf(run.id)).toMatchObject({ status: "stopped", error: null });
  });

  it("an in-site run is none of its business: null, nothing changed", async () => {
    hubWith();
    const owner = await person();
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    const id = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
         values ('reply', $1, $2, $3, 'queued', 'own', $3, '{}', 0, 'human') returning id`,
        [made.conversationId, made.id, owner.id],
      )
    ).rows[0]!.id;
    expect(await lastPort.stopExternalRun(id)).toBeNull();
    expect((await rowOf(id)).status).toBe("queued");
  });
});

describe("a Rendered failure", () => {
  it("ends the run with its reason as the code (failed too_large): no frame, no token, no offer written; it is offered again by nothing", async () => {
    let issued = 0;
    const hub = hubWith({
      render: () => ({ ok: false, reason: "too_large", bytes: 1 }),
      runToken: async () => {
        issued += 1;
        throw new Error("never");
      },
    });
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    expect(s.frames.map((f) => f.type)).toEqual(["ready"]);
    expect(issued).toBe(0);
    expect(await rowOf(run.id)).toMatchObject({ status: "failed", error: "too_large", offer_id: null, offers: 0 });
    expect(await tokensOf(run.id)).toBe(0);
    await hub.offerQueued(connection);
    expect(s.frames.map((f) => f.type)).toEqual(["ready"]);
  });

  it("asked_unseen and owner_words end it alike, each with its own reason", async () => {
    for (const reason of ["asked_unseen", "owner_words"] as const) {
      const hub = hubWith({ render: () => (reason === "asked_unseen" ? { ok: false, reason, seqs: [1] } : { ok: false, reason }) });
      const { run, connection } = await ownRun();
      const s = await socketOf(connection);
      hub.attach(s);
      await hub.ready(s);
      expect(offerIn(s)).toBeUndefined();
      expect(await rowOf(run.id)).toMatchObject({ status: "failed", error: reason });
    }
  });
});
