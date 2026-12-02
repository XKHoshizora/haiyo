import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalSeam, ExternalStanding, WaitingNotice, WithExternal } from "../../src/agents/external/authority.ts";
import { createWaitingSeam, leaveWaiting, releaseWaiting, WAITING_COPY } from "../../src/agents/external/waiting.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { createApnsClient, type ApnsClient } from "../../src/push/apns.ts";
import { PUSH_BODY, pushPayload } from "../../src/push/notify.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { fakeApns, type FakeApns } from "../helpers/apns.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * External Agents, task S4 — the owner's 留言 routes (agents/external/routes.ts; README "External Agents' 留言") and the owner's push
 * (push/notify.ts `waitingLeft`), through the app: what the owner reads, what a release and a dismissal answer and do, the refusals,
 * and the APNs request the fake receives. The standing is S1's expression over an in-memory map (a JSON literal); the seam is installed
 * on the app's config only around the calls that use it (`withSeam`), so every other route of the app runs as it does today.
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

/**
 * S1's standings: in the seam's expression, and on the Agent's row as read (`readOwnedAgent`) and locked (`lockAgent`) — a mock of both
 * attaches them while the seam is installed (S1 selects the standing in the one SELECT both share).
 */
const h = vi.hoisted(() => ({ standings: new Map<string, unknown>(), on: false }));
vi.mock("../../src/agents/store.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/agents/store.ts")>();
  return {
    ...real,
    lockAgent: async (...args: Parameters<typeof real.lockAgent>) => {
      const row = await real.lockAgent(...args);
      return h.on ? { ...row, external: h.standings.get(row.id) ?? null } : row;
    },
    readOwnedAgent: async (...args: Parameters<typeof real.readOwnedAgent>) => {
      const row = await real.readOwnedAgent(...args);
      return h.on && row !== null ? { ...row, external: h.standings.get(row.id) ?? null } : row;
    },
  };
});
const standings = h.standings;
const standingSql = (id: string): string => `(('${JSON.stringify(Object.fromEntries(standings))}'::jsonb) -> ((${id})::text))`;
const pushed: WaitingNotice[] = [];
const seam: ExternalSeam = createWaitingSeam(standingSql, { push: { waitingLeft: (n) => void pushed.push(n) }, log: { warn: () => {} } as never });
/** `fn` with the seam installed on the app's config (S1/S8's wiring stand-in), taken off after. */
async function withSeam<T>(fn: () => Promise<T>): Promise<T> {
  (app.deps.config as WithExternal).external = seam;
  h.on = true;
  try {
    return await fn();
  } finally {
    h.on = false;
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
  return { owner, mia, g, x };
}
type World = Awaited<ReturnType<typeof world>>;

/** mia writes in the group and her call is kept as a 留言 for X (committed), as runs.ts hands it over. */
async function leave(w: World, text = "帮我查一下\n第二行"): Promise<{ seq: number; notice: WaitingNotice | null }> {
  return db.tx(async (t) => {
    const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text }, null)).seq;
    const r = await leaveWaiting(
      t,
      { agent: { id: w.x.id, ownerId: w.owner.id }, conversationId: w.g, seqs: [seq], caller: { id: w.mia.id, lane: "others" }, triggeredBy: "human", askers: [w.mia.id], errand: null, converted: false },
      { warn: () => {} } as never,
    );
    return { seq, notice: r.outcome === "kept" ? r.notice : null };
  });
}
type ListReply = { form: string | null; releasable: boolean; formLine: string | null; items: Array<{ id: string; revision: number; state: string; sender: { id: string; displayName: string } | null; firstLine: string; notice: string | null; conversation: { id: string; title: string | null } }> };
const list = (who: Actor, agentId: string) => withSeam(() => api<ListReply>(app, who, "GET", `/api/agents/${agentId}/waiting`));
const post = (who: Actor, agentId: string, what: "release" | "dismiss", items: Array<{ id: string; revision: number }>) =>
  withSeam(() => api<{ items: Array<{ id: string; outcome: string; runId: string | null }> }>(app, who, "POST", `/api/agents/${agentId}/waiting/${what}`, { items }));

describe("the owner's 留言 list", () => {
  it("lists X's open items for its owner — sender, where, first line, revision, the stored notice; anyone else and an unknown id get the 404 of a thing that does not exist; an in-site Agent has none", async () => {
    const w = await world();
    await leave(w);
    const got = await list(w.owner, w.x.id);
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({
      form: "full",
      releasable: true,
      formLine: null,
      items: [{ revision: 1, state: "open", sender: { id: w.mia.id, displayName: "米娅" }, firstLine: "帮我查一下", notice: "米娅 在「外接的群」里找 你的 外接助手", conversation: { id: w.g, title: "外接的群" } }],
    });
    expect((await list(w.mia, w.x.id)).status).toBe(404);
    expect((await list(w.owner, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    const z = (await mustCreateAgent(app, w.owner, { handle: `wrz${n}${Math.floor(Math.random() * 1e6)}` })) as { id: string };
    expect((await list(w.owner, z.id)).json).toEqual({ form: null, releasable: false, formLine: null, items: [] });
  });

  it("仅主人: the page carries the 仅主人 line and offers no release; the release route itself refuses 409 owner_only (also for an empty list); 忽略 works", async () => {
    const w = await world();
    const { seq } = await leave(w);
    standings.set(w.x.id, standing({ form: "owner_only" }));
    const got = await list(w.owner, w.x.id);
    expect(got.json).toMatchObject({ form: "owner_only", releasable: false, formLine: WAITING_COPY.ownerOnly });
    const item = got.json.items[0]!;
    for (const items of [[{ id: item.id, revision: 1 }], []]) {
      const r = await post(w.owner, w.x.id, "release", items);
      expect([r.status, (r.json as unknown as { error: string }).error]).toEqual([409, "owner_only"]);
    }
    expect((await db.query("select state from external_waiting where id = $1", [item.id])).rows).toEqual([{ state: "open" }]);
    const dismissed = await post(w.owner, w.x.id, "dismiss", [{ id: item.id, revision: 1 }]);
    expect(dismissed.json).toEqual({ items: [{ id: item.id, outcome: "dismissed", runId: null }] });
    expect((await list(w.owner, w.x.id)).json.items).toEqual([]);
    expect(seq).toBeGreaterThan(0);
  });
});

describe("让它处理 through the route", () => {
  it("releases the item shown: 200 queued with its run, which asks the call by the owner's release row; someone else gets 404 and nothing changes; again: gone", async () => {
    const w = await world();
    const { seq } = await leave(w);
    const item = (await list(w.owner, w.x.id)).json.items[0]!;
    expect((await post(w.mia, w.x.id, "release", [{ id: item.id, revision: 1 }])).status).toBe(404);
    const r = await post(w.owner, w.x.id, "release", [{ id: item.id, revision: 1 }]);
    expect(r.status).toBe(200);
    const runId = r.json.items[0]!.runId!;
    expect(r.json.items).toEqual([{ id: item.id, outcome: "queued", runId }]);
    expect(
      (await db.query("select seq::int, kind, authorised_by as by, rev from external_run_asks where run_id = $1", [runId])).rows,
    ).toEqual([{ seq, kind: "owner_release", by: w.owner.id, rev: 1 }]);
    expect((await db.query("select status, caller_id as caller, lane from agent_runs where id = $1", [runId])).rows).toEqual([{ status: "queued", caller: w.mia.id, lane: "others" }]);
    expect((await post(w.owner, w.x.id, "release", [{ id: item.id, revision: 1 }])).json.items[0]!.outcome).toBe("gone");
  });

  it("not connected: 409 agent_offline; a malformed body: 400", async () => {
    const w = await world();
    await leave(w);
    const item = (await list(w.owner, w.x.id)).json.items[0]!;
    standings.set(w.x.id, standing({ bound: false }));
    const r = await post(w.owner, w.x.id, "release", [{ id: item.id, revision: 1 }]);
    expect([r.status, (r.json as unknown as { error: string }).error]).toEqual([409, "agent_offline"]);
    expect((await withSeam(() => api(app, w.owner, "POST", `/api/agents/${w.x.id}/waiting/release`, { items: [{ id: item.id, revision: 0 }] }))).status).toBe(400);
    standings.set(w.x.id, standing());
    await db.query("update agents set paused = true where principal_id = $1", [w.x.id]);
    const paused = await post(w.owner, w.x.id, "release", [{ id: item.id, revision: 1 }]);
    expect([paused.status, (paused.json as unknown as { error: string }).error]).toEqual([409, "agent_paused"]);
    expect((await db.query("select state from external_waiting where id = $1", [item.id])).rows).toEqual([{ state: "open" }]);
  });
});

describe("IN-SITE AGENTS ARE UNTOUCHED by the release route", () => {
  /** Every statement sent to the database while `fn` runs (ids masked), and its result. */
  async function recorded<T>(fn: () => Promise<T>): Promise<{ texts: string[]; out: T }> {
    const texts: string[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string } | undefined;
      const text = typeof q === "string" ? q : q?.text;
      if (typeof text === "string") texts.push(text.replace(/s+/g, " ").trim());
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      return { out: await fn(), texts };
    } finally {
      pg.Client.prototype.query = original;
    }
  }

  it("a release addressed to a PAUSED in-site Agent answers 200, every item gone — the same statements, text for text and as many row locks, with the seam absent and installed; none touches a 留言 table or the Agent's row lock", async () => {
    const w = await world();
    await leave(w);
    const item = (await list(w.owner, w.x.id)).json.items[0]!;
    const z = (await mustCreateAgent(app, w.owner, { handle: `wrq${n}${Math.floor(Math.random() * 1e6)}` })) as { id: string };
    await db.query("update agents set paused = true where principal_id = $1", [z.id]);
    const body = { items: [{ id: item.id, revision: 1 }, { id: randomUUID(), revision: 1 }] };
    const press = () => api<{ items: Array<{ id: string; outcome: string }> }>(app, w.owner, "POST", `/api/agents/${z.id}/waiting/release`, body);
    await press(); // warm (sessions, limits): the two compared presses start alike
    const absent = await recorded(press);
    const installed = await recorded(() => withSeam(press));
    const gone = { items: body.items.map((i) => ({ id: i.id, outcome: "gone", runId: null })) };
    expect([absent.out.status, absent.out.json]).toEqual([200, gone]);
    expect([installed.out.status, installed.out.json]).toEqual([200, gone]);
    expect(installed.texts).toEqual(absent.texts);
    expect(installed.texts.filter((s) => /for update|for share|for key share/i.test(s))).toEqual(absent.texts.filter((s) => /for update|for share|for key share/i.test(s)));
    expect(installed.texts.some((s) => s.includes("external_waiting") || s.includes("external_release"))).toBe(false);
    // The list too: the same statements and the same answer.
    const read = () => api<ListReply>(app, w.owner, "GET", `/api/agents/${z.id}/waiting`);
    await read();
    const listAbsent = await recorded(read);
    const listInstalled = await recorded(() => withSeam(read));
    expect(listInstalled.out.json).toEqual({ form: null, releasable: false, formLine: null, items: [] });
    expect(listAbsent.out.json).toEqual(listInstalled.out.json);
    expect(listInstalled.texts).toEqual(listAbsent.texts);
    // X's item, addressed to Z, untouched.
    expect((await db.query("select state from external_waiting where id = $1", [item.id])).rows).toEqual([{ state: "open" }]);
  });
});

describe("deadlines are read by the clock AFTER the locks are held (two connections)", () => {
  /** Connection A holds item `itemId`'s row for `ms`; resolves `locked` once it holds it. */
  const hold = (itemId: string, ms: number, locked: () => void) =>
    db.tx(async (a) => {
      await a.query("select 1 from external_waiting where id = $1 for update", [itemId]);
      locked();
      await new Promise((r) => setTimeout(r, ms));
    });
  /** X's one item, set to lapse one second from now. */
  const lapsingItem = async (w: World): Promise<string> => {
    await leave(w);
    const id = (await db.query<{ id: string }>("select id from external_waiting where agent_id = $1", [w.x.id])).rows[0]!.id;
    await db.query("update external_waiting set expires_at = clock_timestamp() + interval '1 second' where id = $1", [id]);
    return id;
  };
  const itemsOfX = async (w: World) =>
    (
      await db.query<{ id: string; state: string; why: string | null; calls: number[] }>(
        `select w.id, w.state, w.expired_why as why, array(select c.seq::int from external_waiting_calls c where c.item_id = w.id order by c.seq) as calls
           from external_waiting w where w.agent_id = $1 order by w.created_at, w.id`,
        [w.x.id],
      )
    ).rows;

  it("a call that began before the item's expiry and waited for its lock past it does NOT renew it: the item expires, the call opens a new item", async () => {
    const w = await world();
    const first = await lapsingItem(w);
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const a = hold(first, 2500, locked);
    await holding;
    // B's transaction starts now, before the expiry, and waits for A's lock until after it.
    const b = db.tx(async (t) => {
      const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "又来了" }, null)).seq;
      await leaveWaiting(
        t,
        { agent: { id: w.x.id, ownerId: w.owner.id }, conversationId: w.g, seqs: [seq], caller: { id: w.mia.id, lane: "others" }, triggeredBy: "human", askers: [w.mia.id], errand: null, converted: false },
        { warn: () => {} } as never,
      );
      return seq;
    });
    const [, seq] = await Promise.all([a, b]);
    const items = await itemsOfX(w);
    expect(items.map((i) => [i.id === first, i.state, i.why])).toEqual([
      [true, "expired", "days"],
      [false, "open", null],
    ]);
    expect(items[1]!.calls).toEqual([seq]);
  });

  it("a release that began before the item's expiry and waited for its lock past it releases nothing: the item expires, no run is made", async () => {
    const w = await world();
    const first = await lapsingItem(w);
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const a = hold(first, 2500, locked);
    await holding;
    const b = withSeam(() => db.tx((t) => releaseWaiting(t, w.owner.id, { id: w.x.id, external: standing() }, seam, [{ id: first, revision: 1 }], "release")));
    const [, out] = await Promise.all([a, b]);
    expect(out).toEqual({ items: [{ id: first, outcome: "expired", runId: null }], queued: [] });
    expect((await itemsOfX(w)).map((i) => [i.state, i.why])).toEqual([["expired", "days"]]);
    expect((await db.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2", [w.x.id, w.g])).rowCount).toBe(0);
  });
});

describe("the owner's push (push/notify.ts `waitingLeft`)", () => {
  const phone = async (who: Actor): Promise<string> => {
    const token = randomBytes(32).toString("hex");
    expect((await api(app, who, "POST", "/api/push/devices", { token, env: "production" })).status).toBe(200);
    return token;
  };

  it("the stored notice due a push reaches the owner's phone once, content-free (no sender, group, Agent or text), opening the Agent's own conversation; the sender's phone gets nothing", async () => {
    const w = await world();
    const owners = await phone(w.owner);
    await phone(w.mia);
    const { notice } = await leave(w, "CanaryText");
    expect(notice).not.toBeNull();
    // The seam's after-commit hook, wired to the app's notifier.
    createWaitingSeam(standingSql, { push: app.push, log: { warn: () => {} } as never }).pushAfterCommit([notice!]);
    await app.push.idle();
    const requests = fake.apns!.requests;
    expect(requests.map((r) => r.path.replace("/3/device/", ""))).toEqual([owners]);
    expect(JSON.parse(requests[0]!.body)).toEqual(JSON.parse(pushPayload(w.x.conversationId)));
    expect(JSON.parse(requests[0]!.body).aps.alert.body).toBe(PUSH_BODY);
    expect(requests[0]!.headers["apns-collapse-id"]).toBe(w.x.conversationId);
    const everything = JSON.stringify(requests[0]);
    for (const canary of ["CanaryText", "米娅", "外接助手", "外接的群", w.mia.id, w.g]) expect([canary, everything.includes(canary)]).toEqual([canary, false]);
    expect(app.push.flush()).toMatchObject({ sent: 1 });
  });

  it("a SPLIT never retires an alert not yet sent: a call's notice whose item is released at an older revision before the push goes out is carried to the item its call moved to — pushed, and that item shows it", async () => {
    const w = await world();
    const owners = await phone(w.owner);
    await leave(w, "第一句");
    const item = (await list(w.owner, w.x.id)).json.items[0]!;
    // A call after the sender's quiet window: noticed again, its push due after commit.
    await db.query("update external_waiting_notices set created_at = created_at - interval '11 minutes' where item_id = $1", [item.id]);
    const { notice } = await leave(w, "第二句");
    expect(notice).toEqual({ ownerId: w.owner.id, agentId: w.x.id, itemId: item.id });
    // Before it goes out, the owner releases what they saw (revision 1): the first call is claimed, the second leaves for a new item.
    expect((await post(w.owner, w.x.id, "release", [{ id: item.id, revision: 1 }])).json.items[0]!.outcome).toBe("queued");
    const split = (await list(w.owner, w.x.id)).json.items.find((i) => i.state === "open")!;
    expect(split).toMatchObject({ firstLine: "第二句", notice: "米娅 在「外接的群」里找 你的 外接助手" });
    fake.apns!.reset();
    app.push.waitingLeft(notice!);
    await app.push.idle();
    expect(fake.apns!.requests.map((r) => r.path.replace("/3/device/", ""))).toEqual([owners]);
    app.push.flush();
  });

  it("an item no longer waiting (ignored before the push went out) pushes nothing", async () => {
    const w = await world();
    await phone(w.owner);
    const { notice } = await leave(w);
    const item = (await list(w.owner, w.x.id)).json.items[0]!;
    await post(w.owner, w.x.id, "dismiss", [{ id: item.id, revision: 1 }]);
    app.push.waitingLeft(notice!);
    await app.push.idle();
    expect(fake.apns!.requests).toEqual([]);
  });
});
