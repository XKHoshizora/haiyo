import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExternalSeam, ExternalStanding, WaitingNotice, WithExternal } from "../../src/agents/external/authority.ts";
import { createWaitingSeam, leaveWaiting, releaseWaiting, startPendingIn, storeNotices, WAITING_COPY, waitingForEnvelope, type StoredNotice } from "../../src/agents/external/waiting.ts";
import { mentionsAtSend } from "../../src/agents/mentions.ts";
import { triggerFromAgent } from "../../src/agents/runs.ts";
import { lockAgent } from "../../src/agents/store.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { holdAgentThenAccount, waitersBehind } from "../helpers/locks.ts";
import { grant } from "../helpers/metering.ts";
import { createApnsClient, type ApnsClient } from "../../src/push/apns.ts";
import { PUSH_BODY, pushPayload } from "../../src/push/notify.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { fakeApns, unbadged, type FakeApns } from "../helpers/apns.ts";
import { seedErrand, setOwed } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * External Agents, tasks S4 and S4R — the owner's 留言 routes (agents/external/routes.ts; README "External Agents' 留言") and the owner's
 * push (push/notify.ts `waitingLeft`), through the app: what the owner reads (the waiting calls, grouped when read), what a press naming
 * calls answers and does, the refusals, the deadlines and races across two connections, and the APNs request the fake receives.
 *
 * The standing is S1's expression over an in-memory map (a JSON literal), and NOTHING is injected into any row: the routes read it with
 * their own owner query (`readOwnedAgent` with the seam's `standingSql`), and a release reads it under the Agent's lock. The seam is
 * installed on the app's config only around the calls that use it (`withSeam`), so every other route runs as it does today.
 */

const fake: { apns?: FakeApns } = {};
let real: ApnsClient | null = null;
const apns: ApnsClient = { send: (n) => real!.send(n), close: async (grace) => real?.close(grace) };
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false, apns });
const PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** S1's `agent_runs.offered_at` (081 on its branch), which the one writer reads: added for this file when it is not there, and taken back. */
let added = false;
beforeAll(async () => {
  fake.apns = await fakeApns();
  real = createApnsClient({ teamId: "ABCDE12345", keyId: "KEY1234567", keyPem: PEM, topic: "org.haiyo.app", origins: { production: fake.apns.url, sandbox: fake.apns.url }, retryDelaysMs: [5, 10] });
  const there = await app.deps.db.query("select 1 from information_schema.columns where table_name = 'agent_runs' and column_name = 'offered_at'");
  if (there.rowCount === 0) {
    await app.deps.db.query("alter table agent_runs add column offered_at timestamptz");
    added = true;
  }
});
afterAll(async () => {
  if (added) await app.deps.db.query("alter table agent_runs drop column if exists offered_at");
  await real?.close();
  await fake.apns?.close();
});
beforeEach(() => {
  fake.apns!.reset();
  app.push.flush();
});

const standings = new Map<string, ExternalStanding>();
const standingSql = (id: string): string => `(('${JSON.stringify(Object.fromEntries(standings))}'::jsonb) -> ((${id})::text))`;
const pushed: StoredNotice[] = [];
const seam: ExternalSeam = createWaitingSeam(standingSql, { push: { waitingLeft: (n) => void pushed.push(n) }, log: { warn: () => {} } as never, db });
/** `fn` with the seam installed on the app's config (S1/S8's wiring stand-in), taken off after. */
async function withSeam<T>(fn: () => Promise<T>): Promise<T> {
  (app.deps.config as WithExternal).external = seam;
  try {
    return await fn();
  } finally {
    delete (app.deps.config as WithExternal).external;
  }
}
const standing = (over: Partial<ExternalStanding> = {}): ExternalStanding => ({ hosted: false, billing: "subscription", billingSeen: "subscription", form: "full", bound: true, ...over });

let n = 0;
async function world() {
  const tag = `${++n}${Math.floor(Math.random() * 1e6)}`;
  const [owner, mia, ned] = [await signUp(app, `wro${tag}`), await signUp(app, `wrm${tag}`), await signUp(app, `wrn${tag}`)];
  await db.query("update principals set display_name = $2 where id = $1", [owner.id, "主人乙"]);
  await db.query("update principals set display_name = $2 where id = $1", [mia.id, "米娅"]);
  const g = await group(app, owner, "外接的群", [mia, ned]);
  const x = (await mustCreateAgent(app, owner, { handle: `wrx${tag}`, name: "外接助手", model: { source: "site", id: "fast" } })) as { id: string; conversationId: string };
  await db.query("update agents set model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [x.id]);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: x.id })).status).toBe(201);
  standings.set(x.id, standing());
  return { owner, mia, ned, g, x };
}
type World = Awaited<ReturnType<typeof world>>;

/**
 * `who` writes in the group and the call is kept as a 留言 for X (committed), as runs.ts hands it over: its seq, id, the notices due — and,
 * unless `store` is false, the notice then decided and stored in its own transaction after that commit (`storeNotices`, T4).
 */
async function leave(w: World, text = "帮我查一下\n第二行", who: Actor = w.mia, store = true): Promise<{ seq: number; id: string; due: WaitingNotice[]; notice: StoredNotice | null }> {
  const kept = await db.tx(async (t) => {
    const seq = (await insertMessage(t, w.g, who.id, "text", { text }, null)).seq;
    const r = await leaveWaiting(
      t,
      { agent: { id: w.x.id, ownerId: w.owner.id }, conversationId: w.g, seqs: [seq], caller: { id: who.id, lane: "others" }, triggeredBy: "human", askers: [who.id], errand: null, converted: false },
      { warn: () => {} } as never,
    );
    const id = (await t.query<{ id: string }>("select id from external_waiting where agent_id = $1 and seq = $2", [w.x.id, seq])).rows[0]!.id;
    return { seq, id, due: r.outcome === "kept" ? r.notices : [] };
  });
  const stored = store ? await db.tx((t) => storeNotices(t, kept.due)) : [];
  return { ...kept, notice: stored[0] ?? null };
}
type Group = { sender: { id: string; displayName: string } | null; firstLine: string | null; conversation: { id: string; title: string | null }; calls: Array<{ id: string; seq: number; text: string | null; retry: boolean }> };
type ListReply = { form: string | null; releasable: boolean; formLine: string | null; notice: string | null; groups: Group[] };
type Results = { calls: Array<{ id: string; outcome: string; runId: string | null }> };
const list = (who: Actor, agentId: string) => withSeam(() => api<ListReply>(app, who, "GET", `/api/agents/${agentId}/waiting`));
const post = (who: Actor, agentId: string, what: "release" | "dismiss", calls: string[]) => withSeam(() => api<Results>(app, who, "POST", `/api/agents/${agentId}/waiting/${what}`, { calls }));
const stateOf = async (id: string) => (await db.query<{ state: string }>("select state from external_waiting where id = $1", [id])).rows[0]!.state;

describe("the owner's 留言 list", () => {
  it("lists X's waiting calls grouped as read — sender, where, first line, each call's id; the Agent's notice; anyone else and an unknown id get the 404 of a thing that does not exist; an in-site Agent has none", async () => {
    const w = await world();
    const a = await leave(w);
    const b = await leave(w, "再问一句");
    const got = await list(w.owner, w.x.id);
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({
      form: "full",
      releasable: true,
      formLine: null,
      notice: "米娅 在「外接的群」里找 你的 外接助手",
      groups: [{ sender: { id: w.mia.id, displayName: "米娅" }, firstLine: "再问一句", conversation: { id: w.g, title: "外接的群" }, calls: [{ id: a.id, seq: a.seq, retry: false }, { id: b.id, seq: b.seq }] }],
    });
    expect((await list(w.mia, w.x.id)).status).toBe(404);
    expect((await list(w.owner, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    const z = (await mustCreateAgent(app, w.owner, { handle: `wrz${n}${Math.floor(Math.random() * 1e6)}` })) as { id: string };
    expect((await list(w.owner, z.id)).json).toEqual({ form: null, releasable: false, formLine: null, notice: null, groups: [] });
  });

  it("what waits still waits once its owner cleared the chat it was said in, without the words they cleared; the Agent is given them whole", async () => {
    const w = await world();
    const [a, b] = [await leave(w), await leave(w, "再问一句")];
    const clear = async (seq: number) => expect((await api(app, w.owner, "PUT", `/api/conversations/${w.g}/cleared`, { seq })).status).toBe(200);
    const shown = async () => {
      const { groups } = (await list(w.owner, w.x.id)).json;
      return groups.map((g) => [g.sender?.id, g.firstLine, g.calls.map((c) => [c.id, c.text])]);
    };
    await clear(a.seq);
    expect(await shown()).toEqual([[w.mia.id, "再问一句", [[a.id, null], [b.id, "再问一句"]]]]);
    await clear(b.seq);
    expect(await shown()).toEqual([[w.mia.id, null, [[a.id, null], [b.id, null]]]]);
    expect((await waitingForEnvelope(db, w.x.id)).map((g) => g.calls.map((c) => c.text))).toEqual([["帮我查一下\n第二行", "再问一句"]]);
    expect((await post(w.owner, w.x.id, "release", [a.id])).json.calls[0]!.outcome).toBe("queued");
  });

  it("仅主人: the page carries the 仅主人 line and offers no release; the release route itself refuses 409 owner_only (also for an empty list); 忽略 works", async () => {
    const w = await world();
    const { id } = await leave(w);
    standings.set(w.x.id, standing({ form: "owner_only" }));
    const got = await list(w.owner, w.x.id);
    // The Agent by its name, never 「它」 (review #32; the web's EXTERNAL_COPY.ownerOnly says the same).
    expect(got.json).toMatchObject({ form: "owner_only", releasable: false, formLine: "暂时只回复主人：还没能确认 外接助手 不会读到你电脑上的私人设置。" });
    expect(got.json.formLine).toBe(WAITING_COPY.ownerOnly("外接助手"));
    expect(got.json.formLine).not.toContain("它");
    for (const calls of [[id], []]) {
      const r = await post(w.owner, w.x.id, "release", calls);
      expect([r.status, (r.json as unknown as { error: string }).error]).toEqual([409, "owner_only"]);
    }
    expect(await stateOf(id)).toBe("waiting");
    expect((await post(w.owner, w.x.id, "dismiss", [id])).json).toEqual({ calls: [{ id, outcome: "dismissed", runId: null }] });
    expect((await list(w.owner, w.x.id)).json.groups).toEqual([]);
  });
});

describe("让它处理 through the route", () => {
  it("releases the calls named: 200 queued with its run, which asks them by the owner's release rows; someone else gets 404 and nothing changes; again: gone", async () => {
    const w = await world();
    const { seq, id } = await leave(w);
    expect((await post(w.mia, w.x.id, "release", [id])).status).toBe(404);
    const r = await post(w.owner, w.x.id, "release", [id]);
    expect(r.status).toBe(200);
    const runId = r.json.calls[0]!.runId!;
    expect(r.json.calls).toEqual([{ id, outcome: "queued", runId }]);
    expect((await db.query("select seq::int, kind, authorised_by as by, rev from external_run_asks where run_id = $1", [runId])).rows).toEqual([{ seq, kind: "owner_release", by: w.owner.id, rev: null }]);
    expect((await db.query("select status, caller_id as caller, lane from agent_runs where id = $1", [runId])).rows).toEqual([{ status: "queued", caller: w.mia.id, lane: "others" }]);
    expect((await post(w.owner, w.x.id, "release", [id])).json.calls[0]!.outcome).toBe("gone");
  });

  it("A PRESS MAY NAME ANY NUMBER OF CALLS (review Important 4, R6): the far fuse is an admission rule, never a press validation — a release and a dismissal naming 250 ids answer 200, each id as it is", async () => {
    const w = await world();
    const [a, b] = [await leave(w, "一"), await leave(w, "二")];
    const strangers = Array.from({ length: 248 }, () => randomUUID());
    const r = await post(w.owner, w.x.id, "release", [a.id, ...strangers]);
    expect(r.status).toBe(200);
    expect(r.json.calls.map((c) => c.outcome)).toEqual(["queued", ...strangers.map(() => "gone")]);
    const d = await post(w.owner, w.x.id, "dismiss", [...strangers, b.id]);
    expect(d.status).toBe(200);
    expect(d.json.calls.at(-1)).toEqual({ id: b.id, outcome: "dismissed", runId: null });
  });

  it("not connected: 409 agent_offline; a malformed body: 400; paused: 409 agent_paused — the call still waits", async () => {
    const w = await world();
    const { id } = await leave(w);
    standings.set(w.x.id, standing({ bound: false }));
    const r = await post(w.owner, w.x.id, "release", [id]);
    expect([r.status, (r.json as unknown as { error: string }).error]).toEqual([409, "agent_offline"]);
    expect((await withSeam(() => api(app, w.owner, "POST", `/api/agents/${w.x.id}/waiting/release`, { calls: ["not-an-id"] }))).status).toBe(400);
    expect((await withSeam(() => api(app, w.owner, "POST", `/api/agents/${w.x.id}/waiting/release`, { items: [{ id, revision: 1 }] }))).status).toBe(400);
    standings.set(w.x.id, standing());
    await db.query("update agents set paused = true where principal_id = $1", [w.x.id]);
    const paused = await post(w.owner, w.x.id, "release", [id]);
    expect([paused.status, (paused.json as unknown as { error: string }).error]).toEqual([409, "agent_paused"]);
    expect(await stateOf(id)).toBe("waiting");
  });
});

describe("IN-SITE AGENTS ARE UNTOUCHED (re-review 1 #2, re-review 2 #2)", () => {
  /** Every statement sent to the database while `fn` runs, and its result. */
  async function recorded<T>(fn: () => Promise<T>): Promise<{ texts: string[]; out: T }> {
    const texts: string[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string } | undefined;
      const text = typeof q === "string" ? q : q?.text;
      if (typeof text === "string") texts.push(text);
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      return { out: await fn(), texts };
    } finally {
      pg.Client.prototype.query = original;
    }
  }

  it("a release, a dismissal and the list addressed to a PAUSED in-site Agent answer as before — the same statements and row locks with the seam absent and installed, but for the ONE owner query carrying the standing column; none touches a 留言 table", async () => {
    const w = await world();
    const { id } = await leave(w);
    const z = (await mustCreateAgent(app, w.owner, { handle: `wrq${n}${Math.floor(Math.random() * 1e6)}` })) as { id: string };
    await db.query("update agents set paused = true where principal_id = $1", [z.id]);
    const column = `, ${standingSql("p.id")} as external`;
    const stranger = randomUUID();
    const calls: Array<[string, () => Promise<{ status: number; json: unknown }>, ListReply | null]> = [
      ["release", () => api<Results>(app, w.owner, "POST", `/api/agents/${z.id}/waiting/release`, { calls: [id, stranger] }), null],
      ["dismiss", () => api<Results>(app, w.owner, "POST", `/api/agents/${z.id}/waiting/dismiss`, { calls: [id] }), null],
      ["list", () => api<ListReply>(app, w.owner, "GET", `/api/agents/${z.id}/waiting`), { form: null, releasable: false, formLine: null, notice: null, groups: [] }],
    ];
    for (const [what, call, answer] of calls) {
      await call(); // warm (sessions, limits): the two compared calls start alike
      const absent = await recorded(call);
      const installed = await recorded(() => withSeam(call));
      expect([what, absent.out.status, installed.out.status]).toEqual([what, 200, 200]);
      expect(installed.out.json).toEqual(absent.out.json);
      if (answer !== null) expect(installed.out.json).toEqual(answer);
      else expect((installed.out.json as Results).calls.every((c) => c.outcome === "gone")).toBe(true);
      const differing = installed.texts.filter((s, i) => s !== absent.texts[i]);
      expect([what, installed.texts.length, differing.length]).toEqual([what, absent.texts.length, 1]);
      expect(installed.texts.map((s) => s.replace(column, ""))).toEqual(absent.texts);
      const locks = (texts: string[]) => texts.filter((s) => /for update|for share|for key share|for no key update/i.test(s));
      expect(locks(installed.texts)).toEqual(locks(absent.texts));
      expect(installed.texts.some((s) => /external_waiting|external_release/.test(s))).toBe(false);
    }
    expect(await stateOf(id)).toBe("waiting");
  });
});

describe("deadlines and races across two connections", () => {
  /** Connection A holds call `id`'s row for `ms`; resolves `locked` once it holds it. */
  const hold = (id: string, ms: number, locked: () => void) =>
    db.tx(async (a) => {
      await a.query("select 1 from external_waiting where id = $1 for update", [id]);
      locked();
      await new Promise((r) => setTimeout(r, ms));
    });
  /**
   * The test's clock: waiting call `id` re-kept, under the same id, as if it had arrived (7 days − 1 second) ago — 101 derives its expiry
   * from that arrival. No path of S4 moves a call's arrival or expiry and 101 refuses any update of either (R8): the row is deleted and
   * born again instead, the only way the table allows.
   */
  const lapseSoon = (id: string) => {
    const cols = "id, agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, errand_id, errand_step, errand_report, errand_turn, errand_revision";
    return db.query(
      `with gone as (delete from external_waiting where id = $1 and state = 'waiting' returning *)
       insert into external_waiting (${cols}, arrived_at) select ${cols}, clock_timestamp() + interval '1 second' - interval '7 days' from gone`,
      [id],
    );
  };
  const lapsing = async (w: World) => {
    const call = await leave(w);
    await lapseSoon(call.id);
    return call;
  };
  const press = (w: World, ids: string[]) => withSeam(() => db.tx((t) => releaseWaiting(t, w.owner.id, { id: w.x.id, external: standing() }, seam, ids, "release")));

  it("A CALL EXPIRING WHILE A PRESS WAITS ON A LOCK: a press begun before the call's expiry, waiting for its row past it, releases nothing — the call expires, no run", async () => {
    const w = await world();
    const { id } = await lapsing(w);
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const a = hold(id, 2500, locked);
    await holding;
    const [, out] = await Promise.all([a, press(w, [id])]);
    expect(out).toEqual({ calls: [{ id, outcome: "expired", runId: null }], queued: [] });
    expect((await db.query("select state, expired_why as why from external_waiting where id = $1", [id])).rows).toEqual([{ state: "expired", why: "days" }]);
    expect((await db.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2", [w.x.id, w.g])).rowCount).toBe(0);
  });

  it("THE CLOCK IS READ AFTER EVERY LOCK (re-review 2 #5): a press of an errand's call whose ERRAND row is held past the call's expiry releases nothing — no marker update can wait after the decision", async () => {
    const w = await world();
    const y = (await mustCreateAgent(app, w.mia, { handle: `wry${n}${Math.floor(Math.random() * 1e6)}` })).id as string;
    const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "done", x: w.x.id, y });
    await db.query("update errands set listening_until = now() + interval '1 hour' where id = $1", [e.errand.id]);
    await setOwed(db, e.errand.id, "initiator", "late");
    const id = await db.tx(async (t) => {
      const seq = (await insertMessage(t, e.s!, y, "text", { text: "补充一句" }, null)).seq;
      const errand = { id: e.errand.id, step: "report" as const, report: "late" as const, turn: null, revision: e.errand.revision };
      await leaveWaiting(
        t,
        { agent: { id: w.x.id, ownerId: w.owner.id }, conversationId: e.s!, seqs: [seq], caller: { id: w.owner.id, lane: "own" }, triggeredBy: "agent", askers: [w.owner.id], errand, converted: true },
        { warn: () => {} } as never,
      );
      return (await t.query<{ id: string }>("select id from external_waiting where agent_id = $1 and seq = $2", [w.x.id, seq])).rows[0]!.id;
    });
    await lapseSoon(id);
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const a = db.tx(async (t) => {
      await t.query("select 1 from errands where id = $1 for update", [e.errand.id]);
      locked();
      await new Promise((r) => setTimeout(r, 2500));
    });
    await holding;
    const [, out] = await Promise.all([a, press(w, [id])]);
    expect(out).toEqual({ calls: [{ id, outcome: "expired", runId: null }], queued: [] });
    expect((await db.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2", [w.x.id, e.s!])).rowCount).toBe(0);
  });

  it("THE CLOCK IS READ AFTER EVERY LOCK, FOREIGN KEYS TOO (review Important 1, R5): an avatar update holding the OWNER's principal row past the call's expiry — the press waits for it BEFORE reading the clock, and releases nothing: the call expires, no run, no release recorded", async () => {
    const w = await world();
    const { id } = await lapsing(w);
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const a = db.tx(async (t) => {
      await t.query("select avatar_key from principals where id = $1 for update", [w.owner.id]);
      locked();
      await new Promise((r) => setTimeout(r, 2500));
      await t.query("update principals set avatar_version = avatar_version + 1 where id = $1", [w.owner.id]);
    });
    await holding;
    const [, out] = await Promise.all([a, press(w, [id])]);
    expect(out).toEqual({ calls: [{ id, outcome: "expired", runId: null }], queued: [] });
    expect((await db.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2", [w.x.id, w.g])).rowCount).toBe(0);
    expect((await db.query("select 1 from external_releases where agent_id = $1", [w.x.id])).rowCount).toBe(0);
  });

  it("THE PENDING START READS ITS ERRAND AFTER ITS LOCK (review Important 1, R5): a released errand call waits for X's run there; that run ends while the errand's row is held by its ending — the start waits for it, then finds the errand no longer listening: the call expires, no run", async () => {
    const w = await world();
    const y = (await mustCreateAgent(app, w.mia, { handle: `wrp${n}${Math.floor(Math.random() * 1e6)}` })).id as string;
    const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "done", x: w.x.id, y });
    await db.query("update errands set listening_until = now() + interval '1 hour' where id = $1", [e.errand.id]);
    await setOwed(db, e.errand.id, "initiator", "late");
    const id = await db.tx(async (t) => {
      const seq = (await insertMessage(t, e.s!, y, "text", { text: "补充一句" }, null)).seq;
      const errand = { id: e.errand.id, step: "report" as const, report: "late" as const, turn: null, revision: e.errand.revision };
      await leaveWaiting(
        t,
        { agent: { id: w.x.id, ownerId: w.owner.id }, conversationId: e.s!, seqs: [seq], caller: { id: w.owner.id, lane: "own" }, triggeredBy: "agent", askers: [w.owner.id], errand, converted: true },
        { warn: () => {} } as never,
      );
      return (await t.query<{ id: string }>("select id from external_waiting where agent_id = $1 and seq = $2", [w.x.id, seq])).rows[0]!.id;
    });
    const busy = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane) values ('reply', $1, $2, $3, 'queued', 1, 'human', $3, 'own') returning id`,
        [e.s!, w.x.id, w.owner.id],
      )
    ).rows[0]!.id;
    expect((await press(w, [id])).calls).toEqual([{ id, outcome: "pending", runId: null }]);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [busy]);
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const a = db.tx(async (t) => {
      await t.query("select 1 from errands where id = $1 for update", [e.errand.id]);
      await t.query("update errands set listening_until = now() - interval '1 second' where id = $1", [e.errand.id]);
      locked();
      await new Promise((r) => setTimeout(r, 2500));
    });
    await holding;
    const [, made] = await Promise.all([
      a,
      db.tx(async (t) => {
        await lockConversation(t, e.s!);
        return startPendingIn(t, w.x.id, e.s!, seam);
      }),
    ]);
    expect(made).toBeNull();
    expect((await db.query("select state, expired_why as why from external_waiting where id = $1", [id])).rows).toEqual([{ state: "expired", why: "errand" }]);
    expect((await db.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and id <> $3", [w.x.id, e.s!, busy])).rowCount).toBe(0);
  });

  it("a failure to store a notice logs only the event even if the database repeats what someone wrote", async () => {
    const w = await world();
    const { due } = await leave(w, "1");
    const warnings: unknown[] = [];
    const broken = createWaitingSeam(standingSql, {
      push: app.push,
      log: { warn: (fields: unknown) => void warnings.push(fields) } as never,
      db: { ...db, tx: async () => { throw new Error("1"); } },
    });
    await broken.pushAfterCommit(due);
    expect(warnings.length === 1 && Object.keys(warnings[0] as object).join() === "metric").toBe(true);
  });

  it("NOTICES ARE SERIALISED PER AGENT (review Important 5, R7; after commit since T4): the notices due of two hand-overs of the same sender's calls in TWO places, decided in their own transactions racing on two connections — the second waits on the Agent's row for the first's notice and stores none: ONE notice", async () => {
    const w = await world();
    const g2 = await group(app, w.owner, "另一个群", [w.mia, w.ned]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${g2}/members`, { principalId: w.x.id })).status).toBe(201);
    const one = await db.tx(async (t) => {
      const seq = (await insertMessage(t, g2, w.mia.id, "text", { text: "一" }, null)).seq;
      const r = await leaveWaiting(
        t,
        { agent: { id: w.x.id, ownerId: w.owner.id }, conversationId: g2, seqs: [seq], caller: { id: w.mia.id, lane: "others" }, triggeredBy: "human", askers: [w.mia.id], errand: null, converted: true },
        { warn: () => {} } as never,
      );
      return r.outcome === "kept" ? r.notices : [];
    });
    const two = await leave(w, "二", w.mia, false);
    expect([one.length, two.due.length, (await db.query("select 1 from external_waiting_notices where agent_id = $1", [w.x.id])).rowCount]).toEqual([1, 1, 0]);
    let first!: () => void;
    const noticed = new Promise<void>((r) => (first = r));
    const a = db.tx(async (t) => {
      const stored = await storeNotices(t, one);
      first();
      await new Promise((r) => setTimeout(r, 1500));
      return stored;
    });
    await noticed;
    const [storedOne, storedTwo] = await Promise.all([a, db.tx((t) => storeNotices(t, two.due))]);
    expect([storedOne.length, storedTwo]).toEqual([1, []]);
    expect((await db.query("select 1 from external_waiting_notices where agent_id = $1", [w.x.id])).rowCount).toBe(1);
  });

  it("T4, re-review 2 #5 (ONE LOCK ORDER): an in-site Agent's relay calls X in a group (a 留言) while a person's mention elsewhere holds X's row and then asks for X's owner's account — the relay never asks for X's row under the accounts it holds (the owner's notice is decided after its commit): both commit, no deadlock; the notice is stored once, after", async () => {
    const w = await world();
    await grant(db, w.owner.id, 1_000_000n);
    await grant(db, w.mia.id, 1_000_000n);
    const z = (await mustCreateAgent(app, w.mia, { handle: `wrz${++n}${Math.floor(Math.random() * 1e6)}`, name: "小Z", model: { source: "site", id: "fast" } })) as { id: string };
    expect((await api(app, w.mia, "POST", `/api/conversations/${w.g}/members`, { principalId: z.id })).status).toBe(201);
    const handle = (await db.query<{ handle: string }>("select handle from principals where id = $1", [w.x.id])).rows[0]!.handle;
    // The mention elsewhere: X's row (as `lockAgent` takes it), then — released — X's owner's account (as `reachAgents` takes it).
    const { pid: holder, release, done: mention } = holdAgentThenAccount(db, w.x.id, w.owner.id);
    const pid = await holder;
    const relayed = withSeam(() =>
      db.tx(async (t) => {
        const text = `@${handle} 帮忙转告一下`;
        const msg = await insertMessage(t, w.g, z.id, "text", { text }, null, await mentionsAtSend(t, { id: w.g, type: "group" }, text));
        return triggerFromAgent(t, w.g, msg, await lockAgent(t, z.id, w.g, standingSql), null, { ...app.deps.config, external: seam }, [w.mia.id]);
      }),
    );
    // Either the relay commits on its own, or it waits behind the mention (the order broken): which, before the mention goes on.
    const first = await Promise.race([relayed.then(() => "committed", () => "failed"), waitersBehind(db, pid, 1).then((b) => (b ? "waits for X's row" : "neither"))]);
    release();
    const settled = await Promise.allSettled([mention, relayed]);
    expect([first, settled.map((s) => (s.status === "rejected" ? String((s.reason as { code?: string }).code ?? s.reason) : "ok"))]).toEqual(["committed", ["ok", "ok"]]);
    expect((await db.query("select state from external_waiting where agent_id = $1", [w.x.id])).rows).toEqual([{ state: "waiting" }]);
    // Nothing of the notice was decided in the relay's transaction; after its commit, its own transaction stores it.
    expect((await db.query("select 1 from external_waiting_notices where agent_id = $1", [w.x.id])).rowCount).toBe(0);
    const due = (settled[1] as PromiseFulfilledResult<Awaited<typeof relayed>>).value.waiting ?? [];
    await seam.pushAfterCommit(due);
    expect((await db.query("select text from external_waiting_notices where agent_id = $1", [w.x.id])).rows).toEqual([{ text: "米娅 在「外接的群」里找 你的 外接助手" }]);
  });

  it("a call arriving while an earlier call's row is held neither waits for it nor renews it: it is a row of its own, and the earlier expires on its own clock", async () => {
    const w = await world();
    const first = await lapsing(w);
    const was = (await db.query<{ e: string }>("select expires_at::text as e from external_waiting where id = $1", [first.id])).rows[0]!.e;
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const a = hold(first.id, 2500, locked);
    await holding;
    const started = Date.now();
    const second = await leave(w, "又来了");
    expect(Date.now() - started).toBeLessThan(2000);
    await a;
    const rows = (await db.query<{ id: string; e: string }>("select id, expires_at::text as e from external_waiting where agent_id = $1 order by arrived_at", [w.x.id])).rows;
    expect(rows.map((r) => r.id)).toEqual([first.id, second.id]);
    expect(rows[0]!.e).toBe(was);
  });

  it("TWO PRESSES RACING over overlapping lists ({a, b} and {b, c}): each call is released exactly once and asked by exactly one run; the later press finds b gone, and c — the pair's run still active — pending", async () => {
    const w = await world();
    const [a, b, c] = [await leave(w, "一"), await leave(w, "二"), await leave(w, "三")];
    let pressed!: () => void;
    const first = new Promise<void>((r) => (pressed = r));
    const one = withSeam(() =>
      db.tx(async (t) => {
        const out = await releaseWaiting(t, w.owner.id, { id: w.x.id, external: standing() }, seam, [a.id, b.id], "release");
        pressed();
        await new Promise((r) => setTimeout(r, 1500));
        return out;
      }),
    );
    await first;
    const [outOne, outTwo] = await Promise.all([one, press(w, [b.id, c.id])]);
    expect(outOne.calls.map((x) => x.outcome)).toEqual(["queued", "queued"]);
    expect(outTwo.calls.map((x) => [x.id, x.outcome])).toEqual([
      [b.id, "gone"],
      [c.id, "pending"],
    ]);
    const asked = (await db.query<{ seq: number }>("select k.seq::int as seq from external_run_asks k join agent_runs r on r.id = k.run_id where r.agent_id = $1 order by k.seq", [w.x.id])).rows;
    expect(asked.map((r) => r.seq)).toEqual([a.seq, b.seq]);
    expect((await db.query("select state from external_waiting where agent_id = $1 order by seq", [w.x.id])).rows.map((r) => r.state)).toEqual(["released", "released", "released"]);
    expect((await db.query("select count(*)::int as n from external_releases where agent_id = $1", [w.x.id])).rows[0]!.n).toBe(2);
  });
});

describe("the owner's push (push/notify.ts `waitingLeft`): of the Agent's inbox", () => {
  const phone = async (who: Actor): Promise<string> => {
    const token = randomBytes(32).toString("hex");
    expect((await api(app, who, "POST", "/api/push/devices", { token, env: "production" })).status).toBe(200);
    return token;
  };

  it("the stored notice due a push reaches the owner's phone once, content-free (no sender, group, Agent or text), opening the Agent's own conversation; the sender's phone gets nothing", async () => {
    const w = await world();
    const owners = await phone(w.owner);
    expect((await api(app, w.owner, "PATCH", "/api/me", { notificationDetail: "none" })).status).toBe(200);
    await phone(w.mia);
    const { due } = await leave(w, "CanaryText", w.mia, false);
    expect(due).toEqual([{ ownerId: w.owner.id, agentId: w.x.id, conversationId: w.g, senderId: w.mia.id }]);
    // After the send's commit, the seam decides and stores the notice in its own transaction, then pushes it.
    await createWaitingSeam(standingSql, { push: app.push, log: { warn: () => {} } as never, db }).pushAfterCommit(due);
    expect((await db.query("select 1 from external_waiting_notices where agent_id = $1", [w.x.id])).rowCount).toBe(1);
    await app.push.idle();
    const requests = fake.apns!.requests;
    expect(requests.map((r) => r.path.replace("/3/device/", ""))).toEqual([owners]);
    expect(JSON.parse(unbadged(requests[0]!.body))).toEqual(JSON.parse(pushPayload(w.x.conversationId)));
    expect(JSON.parse(requests[0]!.body).aps.alert.body).toBe(PUSH_BODY);
    expect(requests[0]!.headers["apns-collapse-id"]).toBe(w.x.conversationId);
    const everything = JSON.stringify(requests[0]);
    for (const canary of ["CanaryText", "米娅", "外接助手", "外接的群", w.mia.id, w.g]) expect([canary, everything.includes(canary)]).toEqual([canary, false]);
    expect(app.push.flush()).toMatchObject({ sent: 1 });
  });

  it("A NOTICE NEVER LOSES ITS TARGET (review 1 #4, re-review 1 #6, re-review 2 #6): a call after the quiet window is noticed; before its push goes out the owner releases the FIRST call — the push still reaches the owner (a call waits) and the list shows the notice", async () => {
    const w = await world();
    const owners = await phone(w.owner);
    const first = await leave(w, "第一句");
    await db.query("update external_waiting_notices set created_at = created_at - interval '11 minutes' where agent_id = $1", [w.x.id]);
    const { notice } = await leave(w, "第二句");
    expect(notice).not.toBeNull();
    expect((await post(w.owner, w.x.id, "release", [first.id])).json.calls[0]!.outcome).toBe("queued");
    expect((await list(w.owner, w.x.id)).json).toMatchObject({ notice: "米娅 在「外接的群」里找 你的 外接助手", groups: [{ firstLine: "第二句" }] });
    fake.apns!.reset();
    app.push.waitingLeft(notice!);
    await app.push.idle();
    expect(fake.apns!.requests.map((r) => r.path.replace("/3/device/", ""))).toEqual([owners]);
    app.push.flush();
  });

  it("the owner's preview shows the notice or just the caller and a muted inbox never rings", async () => {
    const w = await world();
    await phone(w.owner);
    const { notice } = await leave(w);
    for (const detail of ["full", "sender"]) {
      expect((await api(app, w.owner, "PATCH", "/api/me", { notificationDetail: detail })).status).toBe(200);
      app.push.waitingLeft(notice!);
      await app.push.idle();
      expect(fake.apns!.requests.length).toBe(1);
      const alert = JSON.parse(fake.apns!.requests[0]!.body).aps.alert;
      expect(alert.title === "米娅" && alert.body.includes("外接的群") === (detail === "full")).toBe(true);
      expect(alert.body.includes("外接助手") === (detail === "full")).toBe(true);
      fake.apns!.reset();
    }
    expect((await api(app, w.owner, "PUT", `/api/conversations/${w.x.conversationId}/mute`, { muted: true })).status).toBe(200);
    app.push.waitingLeft(notice!);
    await app.push.idle();
    expect(fake.apns!.requests.length).toBe(0);
  });

  it("a call to the Agent in a group the owner muted leaves a notice without ringing the owner's phone", async () => {
    const w = await world();
    await phone(w.owner);
    expect((await api(app, w.owner, "PUT", `/api/conversations/${w.g}/mute`, { muted: true })).status).toBe(200);
    const { notice } = await leave(w);
    expect(notice !== null).toBe(true);
    app.push.waitingLeft(notice!);
    await app.push.idle();
    expect(fake.apns!.requests.length).toBe(0);

    // A second group reaches the very same inbox. A waiting call in the quiet group must not
    // silence the other group's caller, just as that caller must not make the quiet group ring.
    const g = await group(app, w.owner, randomUUID(), [w.mia, w.ned]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: w.x.id })).status).toBe(201);
    const other = await leave({ ...w, g }, undefined, w.ned);
    app.push.waitingLeft(other.notice!);
    await app.push.idle();
    expect(fake.apns!.requests.length).toBe(1);
  });

  it("muting the group while the first attempt waits for an answer stops the retry of its notice", async () => {
    const w = await world();
    await phone(w.owner);
    const { notice } = await leave(w);
    let answer!: (a: { status: number }) => void;
    fake.apns!.answer({ hold: new Promise((resolve) => (answer = resolve)) });
    app.push.waitingLeft(notice!);
    await fake.apns!.waitFor(1);
    try {
      expect((await api(app, w.owner, "PUT", `/api/conversations/${w.g}/mute`, { muted: true })).status).toBe(200);
    } finally {
      answer({ status: 500 });
    }
    await app.push.idle();
    expect(fake.apns!.requests.length).toBe(1);
  });

  it("nothing of the Agent waiting any more (ignored before the push went out) pushes nothing", async () => {
    const w = await world();
    await phone(w.owner);
    const { id, notice } = await leave(w);
    await post(w.owner, w.x.id, "dismiss", [id]);
    app.push.waitingLeft(notice!);
    await app.push.idle();
    expect(fake.apns!.requests).toEqual([]);
  });
});
