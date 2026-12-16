import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { heldLookFile, hideLook, listHeldLooks, listLookReports, releaseLook, reportedLookFile } from "../src/agents/look-moderation.ts";
import { signalLookAccess } from "../src/agents/look-signal.ts";
import { takeDownLook } from "../src/agents/look-store.ts";
import { lockAgent } from "../src/agents/store.ts";
import { disableAgent, enableAgent } from "../src/social/reports.ts";
import type { Db, Tx } from "../src/db.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { closeAllSockets, connect, type Push } from "./helpers/ws.ts";

/**
 * The operator's moderation of looks, task L6 (design docs/design/2026-12-07-agent-look.md §5): `look:list [--open|--held]`,
 * `look:save <report> <dir>`, `look:hide <report>`, `look:release <agent>`. A takedown removes the reported revision only (a
 * replacement survives), purges its files and text, and holds the Agent: later uploads are `private` (its owner alone sees them) until
 * released. The CLI is another process: the server hears of a takedown or a release through the database (`pg_notify`) and pushes
 * as it does for the owner's own changes — `lookRevision` 0 to whoever may no longer see it. Logs carry ids and outcome codes only; the
 * operator alone reads the note and the file's reference, never a conversation.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-lookmod-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const blobs = fsBlobStore(dir);
const lines: string[] = [];
const { app, db } = useApp({ blobs, env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, agentWorker: false, logStream: { write: (line) => void lines.push(line) } });
afterEach(closeAllSockets);

const log = { error: () => {} };
let n = 0;
const tag = () => `${++n}${Math.random().toString(36).slice(2, 5)}`;

async function upload(owner: Actor, agentId: string): Promise<{ revision: number; state: string }> {
  const res = await app.inject({ method: "PUT", url: `/api/agents/${agentId}/look`, headers: { cookie: owner.cookie, "content-type": "image/png" }, payload: await plainPng(20 + n, 30) });
  expect(res.statusCode).toBe(200);
  return (JSON.parse(res.body) as { look: { revision: number; state: string } }).look;
}

async function seat(conv: string, principalId: string): Promise<void> {
  await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'speaker', seq from conversations where id = $1", [conv, principalId]);
}

/** An owner, an Agent seated in a group with `co` and `other`, and its full handle. No look yet. */
async function world() {
  const t = tag();
  const owner = await signUp(app, `lmo${t}`);
  const co = await signUp(app, `lmc${t}`);
  const other = await signUp(app, `lmx${t}`);
  const name = `lmy${t}`;
  const agent = (await mustCreateAgent(app, owner, { handle: name })) as { id: string };
  const g = await group(app, owner, "look moderation", [co, other]);
  await seat(g, agent.id);
  return { owner, co, other, agent, handle: `${owner.handle}.${name}` };
}

const report = async (who: Actor, agentId: string, revision: number, note?: string): Promise<string> => {
  const res = await api(app, who, "POST", `/api/agents/${agentId}/look/report`, { revision, ...(note === undefined ? {} : { note }) });
  expect(res.status).toBe(201);
  return res.json.id as string;
};
const look = async (agentId: string) =>
  (await db.query<{ revision: number; state: string; full_key: string | null; card_key: string | null; description: string; held: boolean }>(
    "select revision, state, full_key, card_key, description, held from agent_looks where agent_id = $1",
    [agentId],
  )).rows[0]!;
const outcomes = async (agentId: string) =>
  (await db.query<{ id: string; revision: number; outcome: string | null }>("select id, revision, outcome from look_reports where agent_id = $1 order by created_at, id", [agentId])).rows;
const fetchCard = async (who: Actor, agentId: string, rev: number) =>
  (await app.inject({ method: "GET", url: `/api/agents/${agentId}/look/card?rev=${rev}`, headers: { cookie: who.cookie } })).statusCode;
const onDisk = (key: string) => existsSync(path.join(dir, key));
const deps = { db, blobs };

describe("look:hide — one revision, the reported one", () => {
  it("hide of revision 3 leaves revision 4 alone: nothing hidden, no hold, the report closed `superseded`", async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) await upload(w.owner, w.agent.id);
    const id = await report(w.co, w.agent.id, 3);
    const four = await upload(w.owner, w.agent.id);
    expect(four).toMatchObject({ revision: 4, state: "shown" });
    const before = await look(w.agent.id);
    const r = await hideLook(deps, id.slice(0, 8), log);
    expect(r).toEqual({ superseded: { reportId: id, agentId: w.agent.id, revision: 3, current: 4, closed: 1 } });
    expect(await look(w.agent.id)).toEqual(before);
    expect([onDisk(before.full_key!), onDisk(before.card_key!)]).toEqual([true, true]);
    expect(await outcomes(w.agent.id)).toEqual([{ id, revision: 3, outcome: "superseded" }]);
    expect(await fetchCard(w.co, w.agent.id, 4)).toBe(200);
    // A new upload is shown: no hold was set.
    expect((await upload(w.owner, w.agent.id)).state).toBe("shown");
  });

  it("hide of the current revision: the files and the text purged, the next revision with no picture, held; every open report of that revision closed `hidden`, others untouched", async () => {
    const w = await world();
    await upload(w.owner, w.agent.id);
    const old = await report(w.co, w.agent.id, 1, "older picture");
    const { revision } = await upload(w.owner, w.agent.id);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { lookDescription: "DESC_CANARY 银色短发", lookRevision: revision })).status).toBe(200);
    const a = await report(w.co, w.agent.id, revision, "NOTE_CANARY one");
    const b = await report(w.other, w.agent.id, revision);
    const shown = await look(w.agent.id);
    expect(shown.description).toContain("DESC_CANARY");

    const r = await hideLook(deps, a, log);
    expect(r).toEqual({ hidden: { reportId: a, agentId: w.agent.id, revision, closed: 2 } });
    expect(await look(w.agent.id)).toEqual({ revision: revision + 1, state: "none", full_key: null, card_key: null, description: "", held: true });
    // Deleted after commit, and not left held.
    expect([onDisk(shown.full_key!), onDisk(shown.card_key!)]).toEqual([false, false]);
    expect((await db.query("select key from pending_blobs where key = any($1::text[])", [[shown.full_key, shown.card_key]])).rowCount).toBe(0);
    expect(await outcomes(w.agent.id)).toEqual([
      { id: old, revision: 1, outcome: null },
      { id: a, revision, outcome: "hidden" },
      { id: b, revision, outcome: "hidden" },
    ]);
    // Others: the old address is gone; the owner's view says held, no picture.
    expect(await fetchCard(w.co, w.agent.id, revision)).toBe(404);
    expect((await api(app, w.owner, "GET", `/api/agents/${w.agent.id}`)).json.look).toEqual({ revision: revision + 1, state: "none", description: "", source: null, job: "idle", held: true, writer: false });
    // The same report again, or the other one of that revision: closed already.
    expect(await hideLook(deps, a, log)).toEqual({ refused: "already" });
    expect(await hideLook(deps, b, log)).toEqual({ refused: "already" });
  });

  it("refusals: a prefix too short, no such report, more than one", async () => {
    expect(await hideLook(deps, "abc", log)).toEqual({ refused: "short" });
    expect(await hideLook(deps, "00000000-0000", log)).toEqual({ refused: "not_found" });
    expect(await hideLook(deps, "zzzzzzzzzz", log)).toEqual({ refused: "short" });
  });
});

describe("held: later uploads are private until look:release", () => {
  it("after a hide, the owner's new upload is private — invisible to others, not reportable — and shown once released; release again says it was not held", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    await hideLook(deps, await report(w.co, w.agent.id, revision), log);

    const held = await upload(w.owner, w.agent.id);
    expect(held).toMatchObject({ revision: revision + 2, state: "private", held: true });
    expect(await fetchCard(w.co, w.agent.id, held.revision)).toBe(404);
    expect(await fetchCard(w.owner, w.agent.id, held.revision)).toBe(200);
    expect((await api(app, w.co, "POST", `/api/agents/${w.agent.id}/look/report`, { revision: held.revision })).status).toBe(404);
    // The card of the Agent, as the co-member reads it: no look for them.
    const card = await api(app, w.co, "GET", `/api/principals/agent-card/${w.agent.id}`);
    if (card.status === 200) expect(card.json.lookRevision ?? 0).toBe(0);

    expect(await releaseLook(db, w.handle, held.revision)).toEqual({ agentId: w.agent.id, wasHeld: true, shown: true });
    expect(await look(w.agent.id)).toMatchObject({ revision: held.revision, state: "shown", held: false });
    expect(await fetchCard(w.co, w.agent.id, held.revision)).toBe(200);
    expect((await upload(w.owner, w.agent.id)).state).toBe("shown");
    expect(await releaseLook(db, w.handle, held.revision + 1)).toEqual({ agentId: w.agent.id, wasHeld: false, shown: false });
    expect(await releaseLook(db, `${w.owner.handle}.nobody`, 1)).toBeNull();
  });

  it("release with no picture uploaded since: the hold lifts, nothing is shown", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    await hideLook(deps, await report(w.co, w.agent.id, revision), log);
    expect(await releaseLook(db, w.handle, revision + 1)).toEqual({ agentId: w.agent.id, wasHeld: true, shown: false });
    expect(await look(w.agent.id)).toMatchObject({ state: "none", held: false });
    expect((await api(app, w.owner, "GET", `/api/agents/${w.agent.id}`)).json.look).toBeNull();
  });

  // Review "LOOK-4 rest" (2026-12-07): the release names the revision the operator looked at (`look:list --held`, `look:save --held`);
  // an upload since then is not shown unseen.
  it("release names the revision reviewed: another one current now (uploaded since) is refused, nothing changes; the reviewed one is shown", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    await hideLook(deps, await report(w.co, w.agent.id, revision), log);
    const reviewed = await upload(w.owner, w.agent.id);
    const since = await upload(w.owner, w.agent.id);
    expect(await releaseLook(db, w.handle, reviewed.revision)).toEqual({ agentId: w.agent.id, refused: "look_changed", current: since.revision });
    expect(await look(w.agent.id)).toMatchObject({ revision: since.revision, state: "private", held: true });
    expect(await fetchCard(w.co, w.agent.id, since.revision)).toBe(404);
    expect(await releaseLook(db, w.handle, since.revision)).toEqual({ agentId: w.agent.id, wasHeld: true, shown: true });
    expect(await fetchCard(w.co, w.agent.id, since.revision)).toBe(200);
  });

  // Review LOOK-25: a held Agent deleted since has nothing left to release (its look is gone, its handle no longer names it).
  it("a held Agent that was deleted is no longer listed as held", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    await hideLook(deps, await report(w.co, w.agent.id, revision), log);
    expect((await listHeldLooks(db)).map((h) => h.agentId)).toContain(w.agent.id);
    expect((await api(app, w.owner, "DELETE", `/api/agents/${w.agent.id}`)).status).toBe(200);
    expect((await listHeldLooks(db)).map((h) => h.agentId)).not.toContain(w.agent.id);
  });
});

describe("races between a takedown and a report, or two takedowns", () => {
  /** `db` whose transactions, their work done, wait for `gate` before they commit; `atCommit` settles when one is there. */
  function gatedAtCommit(): { db: Db; atCommit: Promise<void>; release: () => void } {
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const atCommit = new Promise<void>((r) => (reached = r));
    const gated = {
      ...db,
      tx: ((fn: (t: Tx) => Promise<unknown>) =>
        db.tx(async (t) => {
          const out = await fn(t);
          reached();
          await gate;
          return out;
        })) as Db["tx"],
    } as Db;
    return { db: gated, atCommit, release };
  }

  // Review LOOK-13: a report of the revision a takedown is removing waits for it, then finds that revision gone — no report is left open
  // on a revision already hidden.
  it("a report of the revision being hidden waits for the takedown, then is 404; no open report is left on that revision", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    const id = await report(w.co, w.agent.id, revision);
    const g = gatedAtCommit();
    const hiding = hideLook({ db: g.db, blobs }, id, log);
    await g.atCommit;
    const late = api(app, w.other, "POST", `/api/agents/${w.agent.id}/look/report`, { revision });
    const early = await Promise.race([late.then((r) => r.status), new Promise<"waiting">((r) => setTimeout(() => r("waiting"), 1000))]);
    g.release();
    expect(await hiding).toMatchObject({ hidden: { reportId: id, revision, closed: 1 } });
    expect([early, (await late).status]).toEqual(["waiting", 404]);
    expect((await outcomes(w.agent.id)).filter((o) => o.outcome === null)).toEqual([]);
  });

  // Review LOOK-14: each takedown reads its report, then takes the Agent and the look, and only then locks its report — so two operators
  // hiding two reports of one revision at once never hold one report each while waiting on the other's.
  it("two takedowns of two reports of one revision, each having read its report before the other goes on: one hides it, the other finds it closed", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    const [a, b] = [await report(w.co, w.agent.id, revision), await report(w.other, w.agent.id, revision)];
    let there = 0;
    let open!: () => void;
    const both = new Promise<void>((r) => (open = r));
    const barrier = {
      ...db,
      tx: ((fn: (t: Tx) => Promise<unknown>) =>
        db.tx((t) => {
          let n = 0;
          const query = t.query.bind(t) as (...args: unknown[]) => Promise<unknown>;
          const held = new Proxy(t, {
            get: (target, prop) =>
              prop === "query"
                ? async (...args: unknown[]) => {
                    // Before each one's second statement: both have read (or, as before, locked) their report.
                    if (++n === 2) {
                      if (++there === 2) open();
                      await both;
                    }
                    return query(...args);
                  }
                : Reflect.get(target, prop),
          });
          return fn(held);
        })) as Db["tx"],
    } as Db;
    const done = await Promise.all([hideLook({ db: barrier, blobs }, a, log), hideLook({ db: barrier, blobs }, b, log)]);
    const hidden = done.find((d) => "hidden" in d);
    expect(hidden).toMatchObject({ hidden: { revision, closed: 2 } });
    expect(done.filter((d) => "refused" in d)).toEqual([{ refused: "already" }]);
    expect((await outcomes(w.agent.id)).map((o) => o.outcome)).toEqual(["hidden", "hidden"]);
  });
});

describe("pushes: the takedown and the release reach the server from another process", () => {
  // Review finding 2 (2026-12-07): a 0 only withdraws what that recipient could see before. The held uploads are private: a co-member
  // hears nothing of them; a co-member blocked by the owner, who could never see the look, hears nothing at all.
  it("a hide pushes lookRevision 0 to a viewer and `agent` to the owner; held uploads tell the viewer nothing; the release pushes the revision they may now see; a blocked co-member hears nothing of any of it", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [w.other.id, w.owner.id]);
    const [so, sc, sx] = [await connect(app, w.owner), await connect(app, w.co), await connect(app, w.other)];
    const isLook = (e: Push) => e.type === "principal" && (e as unknown as { id: string }).id === w.agent.id && "lookRevision" in e;
    const id = await report(w.co, w.agent.id, revision);
    /** Everything pushed to `s` before now has arrived once its pong has. */
    const settled = async (s: typeof sc) => {
      await app.realtime.idle();
      const at = s.events.length;
      s.send(JSON.stringify({ type: "ping" }));
      await s.next((e) => e.type === "pong", { from: at });
    };

    let from = { o: so.events.length, c: sc.events.length };
    await hideLook(deps, id, log);
    expect(await sc.next(isLook, { from: from.c })).toMatchObject({ type: "principal", id: w.agent.id, lookRevision: 0 });
    expect(await so.next((e) => e.type === "agent" && (e as unknown as { id: string }).id === w.agent.id, { from: from.o })).toEqual({ type: "agent", id: w.agent.id });

    from = { o: so.events.length, c: sc.events.length };
    await upload(w.owner, w.agent.id);
    const held = await upload(w.owner, w.agent.id);
    expect(await so.next((e) => isLook(e) && (e as unknown as { lookRevision: number }).lookRevision === held.revision, { from: from.o })).toBeTruthy();
    await settled(sc);
    expect(sc.events.slice(from.c).filter(isLook)).toEqual([]);

    from = { o: so.events.length, c: sc.events.length };
    await releaseLook(db, w.handle, held.revision);
    expect(await sc.next(isLook, { from: from.c })).toMatchObject({ lookRevision: held.revision });
    expect(await so.next((e) => e.type === "agent" && (e as unknown as { id: string }).id === w.agent.id, { from: from.o })).toEqual({ type: "agent", id: w.agent.id });
    await settled(sx);
    expect(sx.events.filter(isLook)).toEqual([]);
  });

  it("a block between reading the audience and announcing a change withdraws only the known look", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    const sc = await connect(app, w.co);
    expect(await fetchCard(w.co, w.agent.id, revision)).toBe(200);
    const before = await app.realtime.lookAudience(db, w.agent.id);
    expect(before.get(w.co.id)).toBe(revision);
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [w.owner.id, w.co.id]);
    const from = sc.events.length;
    await app.realtime.pushLookChanged(w.agent.id, before);
    const event = await sc.next((e) => e.type === "principal" && "lookRevision" in e, { from });
    expect(Object.keys(event).sort()).toEqual(["id", "lookRevision", "type"]);
    expect(event).toMatchObject({ id: w.agent.id, lookRevision: 0 });
  });

  it("catching up an opener blocked since the read withdraws the look without the current handle or avatar version", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    const sc = await connect(app, w.co);
    expect(await fetchCard(w.co, w.agent.id, revision)).toBe(200);
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [w.owner.id, w.co.id]);
    const from = sc.events.length;
    await app.realtime.pushLookToOpeners([w.agent.id]);
    const event = await sc.next((e) => e.type === "principal" && "lookRevision" in e, { from });
    expect(Object.keys(event).sort()).toEqual(["id", "lookRevision", "type"]);
    expect(event).toMatchObject({ id: w.agent.id, lookRevision: 0 });
  });

  // Review LOOK-10: a notification sent while the service was not listening is never delivered; once it listens again, whoever was
  // served a look while connected is told the revision they may see now (`Hub.pushLookToOpeners`, the listener's `onRelisten`).
  it("a takedown the service did not hear: made up for once it listens again — whoever opened the look is told 0, a co-member who never opened it hears nothing", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    const [sc, sx] = [await connect(app, w.co), await connect(app, w.other)];
    const isLook = (e: Push) => e.type === "principal" && (e as unknown as { id: string }).id === w.agent.id && "lookRevision" in e;
    expect(await fetchCard(w.co, w.agent.id, revision)).toBe(200);
    // The takedown with no signal: as the command line's while the service's listening connection was down.
    await db.tx(async (t) => {
      await lockAgent(t, w.agent.id);
      expect(await takeDownLook(t, w.agent.id, revision)).toMatchObject({ was: "shown" });
    });
    const from = { c: sc.events.length, x: sx.events.length };
    await app.realtime.pushLookToOpeners();
    expect(await sc.next(isLook, { from: from.c })).toMatchObject({ type: "principal", id: w.agent.id, lookRevision: 0 });
    await app.realtime.idle();
    const at = sx.events.length;
    sx.send(JSON.stringify({ type: "ping" }));
    await sx.next((e) => e.type === "pong", { from: at });
    expect(sx.events.slice(from.x).filter(isLook)).toEqual([]);
  });

  // Review LOOK-9: the operator disabling (or enabling) the Agent leaves its look as it was but changes who may see it; the disable's
  // transaction says so (`signalLookAccess`), and whoever opened the look is told the revision they may see now.
  it("an access signal (the Agent disabled, then enabled, by another process): whoever opened the look is told 0, then the revision again", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    const sc = await connect(app, w.co);
    const isLook = (e: Push) => e.type === "principal" && (e as unknown as { id: string }).id === w.agent.id && "lookRevision" in e;
    expect(await fetchCard(w.co, w.agent.id, revision)).toBe(200);
    for (const [disabled, seen] of [["now()", 0], ["null", revision]] as const) {
      const from = sc.events.length;
      await db.tx(async (t) => {
        await t.query(`update agents set disabled_at = ${disabled} where principal_id = $1`, [w.agent.id]);
        await signalLookAccess(t, w.agent.id);
      });
      expect(await sc.next(isLook, { from })).toMatchObject({ lookRevision: seen });
    }
  });

  it("the operator's own disable and enable (agent:disable, agent:enable, the back office's) tell whoever opened the look: 0, then the revision again", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    const sc = await connect(app, w.co);
    const isLook = (e: Push) => e.type === "principal" && (e as unknown as { id: string }).id === w.agent.id && "lookRevision" in e;
    expect(await fetchCard(w.co, w.agent.id, revision)).toBe(200);
    let from = sc.events.length;
    expect(await db.tx((t) => disableAgent(t, w.handle))).toMatchObject({ agentId: w.agent.id });
    expect(await sc.next(isLook, { from })).toMatchObject({ lookRevision: 0 });
    from = sc.events.length;
    expect(await db.tx((t) => enableAgent(t, w.handle))).toEqual({ agentId: w.agent.id });
    expect(await sc.next(isLook, { from })).toMatchObject({ lookRevision: revision });
  });
});

describe("look:list and look:save (in-process)", () => {
  it("the list: each report with its note, the revision reported and the current one, and the file's reference while it is current; --open; --held", async () => {
    const w = await world();
    await upload(w.owner, w.agent.id);
    const a = await report(w.co, w.agent.id, 1, "第一张");
    const two = await upload(w.owner, w.agent.id);
    const b = await report(w.co, w.agent.id, 2);
    const current = await look(w.agent.id);
    const mine = (await listLookReports(db, { open: false })).filter((r) => r.agentId === w.agent.id);
    expect(mine).toEqual([
      expect.objectContaining({ id: a, agentHandle: w.handle, revision: 1, currentRevision: two.revision, currentState: "shown", fileKey: null, note: "第一张", reporterId: w.co.id, outcome: null }),
      expect.objectContaining({ id: b, revision: 2, fileKey: current.full_key, note: "", outcome: null }),
    ]);
    await hideLook(deps, a, log);
    expect((await listLookReports(db, { open: true })).filter((r) => r.agentId === w.agent.id).map((r) => r.id)).toEqual([b]);
    expect((await listHeldLooks(db)).filter((h) => h.agentId === w.agent.id)).toEqual([]);
    await hideLook(deps, b, log);
    expect((await listHeldLooks(db)).filter((h) => h.agentId === w.agent.id)).toEqual([{ agentId: w.agent.id, agentHandle: w.handle, revision: 3, state: "none" }]);
  });

  it("save: the reported revision's full file while it is current; afterwards refused", async () => {
    const w = await world();
    await upload(w.owner, w.agent.id);
    const id = await report(w.co, w.agent.id, 1);
    const r = await reportedLookFile(db, id.slice(0, 10));
    expect(r).toEqual({ reportId: id, agentId: w.agent.id, revision: 1, key: (await look(w.agent.id)).full_key });
    await upload(w.owner, w.agent.id);
    expect(await reportedLookFile(db, id)).toEqual({ refused: "not_current" });
    expect(await reportedLookFile(db, "1234")).toEqual({ refused: "short" });
  });

  // Review finding 4, its small part (2026-12-07): before look:release the operator can look at what it would show — the held Agent's
  // current private picture.
  it("save --held: the held Agent's current private picture (its full file); refused while not held, held with no picture, or no such Agent", async () => {
    const w = await world();
    const { revision } = await upload(w.owner, w.agent.id);
    expect(await heldLookFile(db, w.handle)).toEqual({ refused: "not_held" });
    await hideLook(deps, await report(w.co, w.agent.id, revision), log);
    expect(await heldLookFile(db, w.handle)).toEqual({ refused: "no_picture" });
    await upload(w.owner, w.agent.id);
    const held = await upload(w.owner, w.agent.id);
    expect(held).toMatchObject({ state: "private" });
    expect(await heldLookFile(db, w.handle)).toEqual({ agentId: w.agent.id, revision: held.revision, key: (await look(w.agent.id)).full_key });
    expect(await heldLookFile(db, `${w.owner.handle}.nobody`)).toEqual({ refused: "no_agent" });
    await releaseLook(db, w.handle, held.revision);
    expect(await heldLookFile(db, w.handle)).toEqual({ refused: "not_held" });
  });
});

const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cwd = fileURLToPath(new URL("..", import.meta.url));
async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = {
    ...process.env,
    DATABASE_URL: testDatabaseUrl(),
    APP_ORIGIN: "http://localhost:5173",
    AUTH_SECRET: "test-secret-test-secret-test-secret-0000",
    PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000",
    BLOB_DIR: dir,
    ...SITE_ENV,
  };
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [tsx, "src/cli.ts", ...args], { cwd, env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}
const TIMEOUT = 120_000;

describe("the commands (cli.ts)", () => {
  it(
    "look:list shows the operator the note and the file's reference; look:save writes the file; look:hide and look:release print ids and outcomes only; the service's log has neither note nor file name",
    async () => {
      lines.length = 0;
      const w = await world();
      const { revision } = await upload(w.owner, w.agent.id);
      const NOTE = "NOTE_CANARY\t换行\n之后";
      const id = await report(w.co, w.agent.id, revision, NOTE);
      const { full_key: key, card_key: card } = await look(w.agent.id);
      const sc = await connect(app, w.co);

      const listed = await cli("look:list", "--open");
      expect(listed.code).toBe(0);
      const row = listed.stdout.split("\n").find((l) => l.startsWith(id.slice(0, 8)))!;
      expect(row).toBeDefined();
      // The note as one quoted field (its tab and line break escaped), the file's reference, the Agent's handle, the revision.
      expect(row).toContain(JSON.stringify(NOTE));
      expect(row).toContain(key!);
      expect(row).toContain(w.handle);
      expect(row.split("\t")).toHaveLength(listed.stdout.split("\n")[0]!.split("\t").length);

      const out = mkdtempSync(path.join(tmpdir(), "af-lookmod-save-"));
      try {
        const saved = await cli("look:save", id.slice(0, 8), out);
        expect([saved.code, saved.stderr]).toEqual([0, ""]);
        const files = readdirSync(out);
        expect(files).toHaveLength(1);
        expect(readFileSync(path.join(out, files[0]!)).equals(readFileSync(path.join(dir, key!)))).toBe(true);
        // Never over a file already there.
        expect((await cli("look:save", id.slice(0, 8), out)).code).not.toBe(0);
      } finally {
        rmSync(out, { recursive: true, force: true });
      }

      const from = sc.events.length;
      const hidden = await cli("look:hide", id.slice(0, 8));
      expect([hidden.code, hidden.stderr]).toEqual([0, ""]);
      expect(hidden.stdout).toContain(w.agent.id.slice(0, 8));
      for (const text of [hidden.stdout]) {
        expect(text).not.toContain("NOTE_CANARY");
        expect(text).not.toContain(key!);
        expect(text).not.toContain(card!);
      }
      expect([onDisk(key!), onDisk(card!)]).toEqual([false, false]);
      // The server heard it from the other process: the viewer's push.
      const isLook = (e: Push) => e.type === "principal" && (e as unknown as { id: string }).id === w.agent.id && "lookRevision" in e;
      expect(await sc.next(isLook, { from })).toMatchObject({ lookRevision: 0 });
      expect((await cli("look:hide", id.slice(0, 8))).stderr).toContain("closed already");

      const heldList = await cli("look:list", "--held");
      expect(heldList.stdout).toContain(w.handle);
      expect((await cli("look:save", id.slice(0, 8), dir)).code).not.toBe(0);

      // Before releasing, the operator saves what the release would show: the held Agent's current private picture (finding 4).
      const heldOut = mkdtempSync(path.join(tmpdir(), "af-lookmod-held-"));
      let reviewed = 0;
      try {
        expect((await cli("look:save", "--held", w.handle, heldOut)).code).not.toBe(0); // held, no picture yet
        const privately = await upload(w.owner, w.agent.id);
        expect(privately.state).toBe("private");
        reviewed = privately.revision;
        const saved = await cli("look:save", "--held", w.handle, heldOut);
        expect([saved.code, saved.stderr]).toEqual([0, ""]);
        const files = readdirSync(heldOut);
        expect(files).toHaveLength(1);
        expect(readFileSync(path.join(heldOut, files[0]!)).equals(readFileSync(path.join(dir, (await look(w.agent.id)).full_key!)))).toBe(true);
        // Never over a file already there; a handle that is not held is refused.
        expect((await cli("look:save", "--held", w.handle, heldOut)).code).not.toBe(0);
        expect((await cli("look:save", "--held", `${w.owner.handle}.nobody`, heldOut)).code).not.toBe(0);
        expect(readdirSync(heldOut)).toHaveLength(1);
      } finally {
        rmSync(heldOut, { recursive: true, force: true });
      }

      // The release names the revision reviewed (LOOK-4 rest): none, or another, is refused and changes nothing.
      expect((await cli("look:release", w.handle)).code).not.toBe(0);
      const stale = await cli("look:release", w.handle, String(reviewed - 1));
      expect([stale.code !== 0, stale.stderr.includes(`revision ${reviewed}`)]).toEqual([true, true]);
      expect((await look(w.agent.id)).held).toBe(true);
      const released = await cli("look:release", w.handle, String(reviewed));
      expect([released.code, released.stderr]).toEqual([0, ""]);
      expect(released.stdout).toContain(w.agent.id.slice(0, 8));
      expect((await look(w.agent.id)).held).toBe(false);
      expect((await cli("look:release", `${w.owner.handle}.nobody`, "1")).code).not.toBe(0);
      expect((await cli("look:hide")).code).not.toBe(0);

      await app.realtime.idle();
      const logged = lines.join("\n");
      expect(logged).not.toContain("NOTE_CANARY");
      expect(logged).not.toContain(key!);
      expect(logged).not.toContain(card!);
    },
    TIMEOUT,
  );
});
