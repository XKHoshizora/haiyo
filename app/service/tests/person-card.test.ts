import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { eraseDue } from "../src/accounts/erase.ts";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * `GET /api/principals/person-card/:id` (docs/design/2027-01-02-friend-request-note-and-qr-card.md, 二): a person by their account's id,
 * which is what their QR code holds. The answer is the lookup's by account name, byte for byte, and whoever the lookup does not find is
 * not found here: one 404, whatever the reason. Nothing of it is Agent social's: this app runs with that switch off.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-person-card-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const blobs = fsBlobStore(dir);
const { app, db } = useApp({ blobs, env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, agentWorker: false });

const MISSING = "6a0d4c2e-1b3f-4a5e-9c7d-8e9f0a1b2c3d";
const card = (who: Actor | null, id: string) => api(app, who, "GET", `/api/principals/person-card/${id}`);
const lookup = (who: Actor, handle: string) => api(app, who, "GET", `/api/principals/lookup?handle=${handle}`);
const raw = (who: Actor, url: string) => app.inject({ method: "GET", url, headers: { cookie: who.cookie } });
const NOT_FOUND = { status: 404, json: { error: "not_found" } };

/** The statements one call sends to the database, on any connection. */
async function counted<T>(fn: () => Promise<T>): Promise<{ answer: T; queries: number }> {
  const spy = vi.spyOn(pg.Client.prototype, "query");
  try {
    const answer = await fn();
    return { answer, queries: spy.mock.calls.length };
  } finally {
    spy.mockRestore();
  }
}

describe("GET /api/principals/person-card/:id", () => {
  it("the person as the lookup by account name answers them, byte for byte; oneself too; however the id is cased", async () => {
    expect(app.deps.config.social.enabled).toBe(false);
    const [me, ann] = [await signUp(app, "pcme"), await signUp(app, "pcann")];
    for (const who of [ann, me]) {
      const [byId, byName] = [await raw(me, `/api/principals/person-card/${who.id}`), await raw(me, `/api/principals/lookup?handle=${who.handle}`)];
      expect([byId.statusCode, byId.body]).toEqual([200, byName.body]);
      expect(byId.json()).toMatchObject({ id: who.id, handle: who.handle });
    }
    expect(await card(me, ann.id.toUpperCase())).toEqual(await card(me, ann.id));
    expect((await card(null, ann.id)).status).toBe(401);
    expect((await api(app, me, "GET", `/api/principals/person-card/${ann.id}?x=1`)).status).toBe((await api(app, me, "GET", `/api/principals/lookup?handle=${ann.handle}&x=1`)).status);
  });

  it("follows a change of account name, which a printed code outlives; my own name for them comes with it, for me alone; a block changes nothing", async () => {
    const [me, ann, other] = [await signUp(app, "pdme"), await signUp(app, "pdann"), await signUp(app, "pdother")];
    expect((await api(app, me, "PUT", `/api/principals/${ann.id}/remark`, { remark: "隔壁的安" })).status).toBe(200);
    expect((await api(app, ann, "PATCH", "/api/me", { handle: "pdann_new" })).status).toBe(200);
    expect((await card(me, ann.id)).json).toMatchObject({ handle: "pdann_new", remark: "隔壁的安" });
    expect((await card(other, ann.id)).json).not.toHaveProperty("remark");
    for (const [blocker, blocked] of [[me, ann], [ann, other]] as const) expect((await api(app, blocker, "PUT", `/api/blocks/${blocked.id}`)).status).toBe(200);
    for (const who of [me, other]) expect(await card(who, ann.id)).toEqual(await lookup(who, "pdann_new"));
  });

  it("no such id, no id at all, an Agent's: one 404, in as many statements", async () => {
    const [me, ann] = [await signUp(app, "peme"), await signUp(app, "peann")];
    const theirs = (await mustCreateAgent(app, ann, { handle: "pebot" })) as { id: string };
    const mine = (await mustCreateAgent(app, me, { handle: "pemine" })) as { id: string };
    const missing = await counted(() => card(me, MISSING));
    expect(missing.answer).toEqual(NOT_FOUND);
    for (const id of [theirs.id, mine.id, "abc", "1", `${ann.id}x`, encodeURIComponent(`{${ann.id}}`), ann.handle, "x".repeat(150), "x".repeat(10_000), `${ann.id}/x`, "%00"]) {
      expect([id.slice(0, 40), await counted(() => card(me, id))]).toEqual([id.slice(0, 40), missing]);
    }
  });

  it("disabled, leaving, erased: not found, as by the account name; back when the account is", async () => {
    const [me, off, going] = [await signUp(app, "pfme"), await signUp(app, "pfoff"), await signUp(app, "pfgoing")];
    const missing = await counted(() => card(me, MISSING));
    const gone = async (who: Actor) => {
      expect(await counted(() => card(me, who.id))).toEqual(missing);
      expect(await lookup(me, who.handle)).toEqual(NOT_FOUND);
    };
    await db.query("update principals set disabled_at = now() where id = $1", [off.id]);
    await gone(off);
    await db.query("update principals set disabled_at = null where id = $1", [off.id]);
    expect((await card(me, off.id)).status).toBe(200);

    expect((await api(app, going, "POST", "/api/me/delete", { password: going.password })).status).toBe(200);
    await gone(going);
    // The 14 days over, and the sweep: the row stays as a tombstone, under a name of its own — found by neither.
    await db.query("update principals set deletion_requested_at = now() - make_interval(days => $2 + 1) where id = $1", [going.id, DELETION_GRACE_DAYS]);
    await eraseDue({ db, blobs, conversations: app.deps.conversations, log: app.log, config: app.deps.config });
    const left = (await db.query<{ handle: string; erased: boolean }>("select handle::text as handle, erased_at is not null as erased from principals where id = $1", [going.id])).rows[0]!;
    expect(left.erased).toBe(true);
    await gone(going);
    await gone({ ...going, handle: left.handle });
  });
});
