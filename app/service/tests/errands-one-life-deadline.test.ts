import { describe, expect, test } from "vitest";
import { pastLifetime } from "../src/errands/engine.ts";
import { readErrand } from "../src/errands/store.ts";
import { oneLife } from "./errands-one-life-harness.ts";

/**
 * A person card has one life, R-deadline (docs/design/2026-12-08-person-card-one-life.md §1, §10 task 1): `personDeadline(e)` =
 * `coalesce(person_last_at, opened_at)` + `ERRANDS.lifetimeHours` — 72 hours from the LAST update. `errands.person_last_at` (097) is written
 * by person-thread.ts `tagMessage` alone, so every message of the thread moves it; every reader goes through engine.ts `pastLifetime` or
 * its SQL twin (store.ts `fuseBlockedSql`, sweep.ts `fuseHours`, A's card `expiresAt`, S's `errand.expiresAt`). An Agent errand's
 * `person_last_at` is always null (its suites are unchanged). Synthetic data.
 */
const h = oneLife({ tag: "oldl" });
const { w, db } = { w: h.w, db: h.w.db };
const HOUR = 3_600_000;

const lastAt = async (id: string) => (await db.query<{ at: Date | null }>("select person_last_at as at from errands where id = $1", [id])).rows[0]!.at;
const tagged = async (id: string) => (await db.query<{ at: Date }>("select max(created_at) as at from messages where errand_reply_of = $1", [id])).rows[0]!.at;

describe("R-deadline: 72 hours from the card's last update", () => {
  test("the opening's post writes person_last_at (the tagged opening's time); A's card and A's and P's sync say expiresAt = last update + lifetime", async () => {
    const { id, s } = await h.openCard();
    const at = await lastAt(id);
    expect(at).not.toBeNull();
    expect(at!.getTime()).toBe((await tagged(id)).getTime());
    const expires = at!.getTime() + h.lifetimeMs();
    expect(Date.parse((await h.cardOf(id)).expiresAt as string)).toBe(expires);
    expect(Date.parse((await h.syncOf(w.a, s))!.expiresAt as string)).toBe(expires);
    expect(Date.parse((await h.syncOf(w.zhou, s))!.expiresAt as string)).toBe(expires);
  });

  test("a reply at hour 71 moves the deadline: person_last_at is the reply's time, expiresAt a whole lifetime ahead on both wires", async () => {
    const { id, s } = await h.openCard();
    await h.age(id, 71 * HOUR);
    const before = Date.parse((await h.cardOf(id)).expiresAt as string);
    expect(before - Date.now()).toBeLessThan(2 * HOUR);
    await h.reply(id, s, "周六可以，几点？");
    const at = await lastAt(id);
    expect(at!.getTime()).toBe((await tagged(id)).getTime());
    expect(Date.now() - at!.getTime()).toBeLessThan(60_000);
    const after = Date.parse((await h.cardOf(id)).expiresAt as string);
    expect(after).toBe(at!.getTime() + h.lifetimeMs());
    expect(Date.parse((await h.syncOf(w.zhou, s))!.expiresAt as string)).toBe(after);
  });

  test("review #5: X's step post moves the deadline AND pushes the card — its version rises, so A's card, banner and S's errand carry the new expiresAt", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    // (P's reply an hour ago: X's answer, now, moves the deadline by that hour.)
    await db.query("update errands set person_last_at = person_last_at - interval '1 hour' where id = $1", [id]);
    await db.query("update messages set created_at = created_at - interval '1 hour' where errand_reply_of = $1", [id]);
    const before = await h.cardOf(id);
    expect(await h.runWith("上午九点，山脚见。")).toBe(true);
    expect((await h.xPosts(s)).at(-1)?.text).toBe("上午九点，山脚见。");
    const after = await h.cardOf(id);
    const at = await lastAt(id);
    expect(Date.parse(after.expiresAt as string)).toBe(at!.getTime() + h.lifetimeMs());
    expect(Date.parse(after.expiresAt as string)).toBeGreaterThan(Date.parse(before.expiresAt as string));
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    expect(Date.parse((await h.syncOf(w.zhou, s))!.expiresAt as string)).toBe(at!.getTime() + h.lifetimeMs());
  });

  test("opened 100 hours ago, last update 30 hours ago: still open to P's reply (admitted, 201), and X's step is queued (not fuse-blocked)", async () => {
    const { id, s } = await h.openCard();
    await h.age(id, 100 * HOUR);
    await db.query("update errands set person_last_at = now() - interval '30 hours' where id = $1", [id]);
    await h.reply(id, s, "抱歉才看到，周六可以");
    expect((await h.errandRow(id)).state).toBe("open");
    expect(await h.queuedOf(id)).toEqual([expect.objectContaining({ step: "step", status: "queued" })]);
  });

  test("pastLifetime reads the last update first, the opening otherwise (an Agent errand: lastAt null)", async () => {
    const now = Date.now();
    const old = new Date(now - 100 * HOUR);
    expect(pastLifetime({ openedAt: old, lastAt: new Date(now - 10 * HOUR) }, 72, now)).toBe(false);
    expect(pastLifetime({ openedAt: old, lastAt: new Date(now - 73 * HOUR) }, 72, now)).toBe(true);
    expect(pastLifetime({ openedAt: old, lastAt: null }, 72, now)).toBe(true);
    expect(pastLifetime({ openedAt: new Date(now - HOUR), lastAt: null }, 72, now)).toBe(false);
    const { id } = await h.openCard();
    expect((await readErrand(db, id))!.lastAt).toEqual(await lastAt(id));
  });

  test("the sweep leaves a card opened long ago but updated recently; it closes one whose last update is past the lifetime", async () => {
    const fresh = await h.openCard();
    await h.age(fresh.id, 100 * HOUR);
    await db.query("update errands set person_last_at = now() - interval '5 hours' where id = $1", [fresh.id]);
    await h.sweepNow();
    expect((await h.errandRow(fresh.id)).state).toBe("open");
    await db.query("update errands set person_last_at = now() - interval '73 hours' where id = $1", [fresh.id]);
    await h.sweepNow();
    expect((await h.errandRow(fresh.id)).state).not.toBe("open");
  });
});
