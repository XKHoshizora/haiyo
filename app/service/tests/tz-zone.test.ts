import type { FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { dateWords, ianaZone, noteTimeZone, personZone, personZones, TIME_ZONE_HEADER, UNKNOWN_ZONE } from "../src/accounts/zone.ts";
import { siteDay } from "../src/accounts/store.ts";
import { siteDateTime, siteWeekday } from "../src/agents/tools/clock.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * A person's time zone (task TZ; the owner's decision of 2026-12-07: the system keeps time in UTC, every person sees and hears THEIR
 * local time): the web sends its IANA zone (`X-Time-Zone`, `Intl.DateTimeFormat().resolvedOptions().timeZone`) on the calls a signed-in
 * client makes at start and at each (re)connection — `GET /api/me`, `GET /api/sync` —; it is stored on the account (migration 090,
 * `accounts.time_zone`) when it is a real IANA name and differs from what is stored (a traveller), never anything the person sets; an
 * invalid one changes nothing; none known reads `UTC`. Nothing logs a zone.
 */
const lines: string[] = [];
const { app, db } = useApp({ agentWorker: false, logStream: { write: (line) => void lines.push(line) } });

const call = (who: Actor, url: string, zone?: string) =>
  app.inject({ method: "GET", url, headers: { cookie: who.cookie, ...(zone === undefined ? {} : { [TIME_ZONE_HEADER]: zone }) } });
const stored = async (id: string) => (await db.query<{ time_zone: string | null }>("select time_zone from accounts where principal_id = $1", [id])).rows[0]?.time_zone ?? null;

describe("an IANA zone name", () => {
  it("is taken in its canonical spelling; anything else is no zone", () => {
    expect(ianaZone("Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(ianaZone("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(ianaZone("asia/tokyo")).toBe("Asia/Tokyo");
    expect(ianaZone("UTC")).toBe("UTC");
    for (const bad of ["", "Mars/Olympus", "Asia/Tokyo\n", " Asia/Tokyo", "Asia/Tokyo; drop", "x".repeat(65), "+09:00", 42, null, undefined, ["Asia/Tokyo"]]) {
      expect([bad, ianaZone(bad)]).toEqual([bad, null]);
    }
  });
});

describe("the dates of a whole conversation", () => {
  const messages = Array.from({ length: 60 }, (_, i) => new Date(Date.UTC(2026, 11, 20, 15, i * 7)));
  const written = (zone: string) => messages.flatMap((at) => [siteDateTime(at, zone), siteWeekday(at, zone), siteDay(at, zone), dateWords(at, zone)]);

  it("are written with a few formatters, not one made anew for each: making one holds everybody up longer than using it", () => {
    const made = vi.spyOn(Intl, "DateTimeFormat");
    try {
      written("Asia/Tokyo");
      const first = made.mock.calls.length;
      expect(first).toBeLessThan(10);
      written("Asia/Tokyo");
      expect(made.mock.calls.length).toBe(first);
    } finally {
      made.mockRestore();
    }
  });

  it("are each person's own, whoever's were written before", () => {
    expect(dateWords(messages[0]!, "Asia/Tokyo")).toBe("12月21日 00:00");
    expect(dateWords(messages[0]!, "America/Los_Angeles")).toBe("12月20日 07:00");
    expect(dateWords(messages[0]!, "Asia/Tokyo")).toBe("12月21日 00:00");
    expect(siteDay(messages[0]!, "Asia/Tokyo")).toBe("2026-12-21");
    expect(siteDay(messages[0]!, "America/Los_Angeles")).toBe("2026-12-20");
  });
});

describe("the zone a client carries", () => {
  it("absent: nothing stored and UTC read, with or without a settings row", async () => {
    const p = await signUp(app, "tz_none");
    expect((await call(p, "/api/me")).statusCode).toBe(200);
    expect(await stored(p.id)).toBeNull();
    expect(await personZone(db, p.id)).toBe(UNKNOWN_ZONE);
    expect(UNKNOWN_ZONE).toBe("UTC");
    await db.query("insert into accounts (principal_id) values ($1) on conflict do nothing", [p.id]);
    expect(await personZone(db, p.id)).toBe("UTC");
  });

  it("carried at start (GET /api/me), changed by a traveller (GET /api/sync too), an invalid one and none change nothing", async () => {
    const p = await signUp(app, "tz_trav");
    expect((await call(p, "/api/me", "Asia/Tokyo")).statusCode).toBe(200);
    expect(await stored(p.id)).toBe("Asia/Tokyo");
    expect(await personZone(db, p.id)).toBe("Asia/Tokyo");
    // The same zone again writes nothing (the row is not touched: its xmin stays).
    const before = (await db.query<{ x: string }>("select xmin::text as x from accounts where principal_id = $1", [p.id])).rows[0]!.x;
    await call(p, "/api/me", "Asia/Tokyo");
    expect((await db.query<{ x: string }>("select xmin::text as x from accounts where principal_id = $1", [p.id])).rows[0]!.x).toBe(before);
    // A traveller: the next connection's sync says Los Angeles.
    expect((await call(p, "/api/sync", "America/Los_Angeles")).statusCode).toBe(200);
    expect(await personZone(db, p.id)).toBe("America/Los_Angeles");
    // Invalid: answered as ever, nothing changed.
    for (const bad of ["Mars/Olympus", "", "x".repeat(200)]) {
      expect((await call(p, "/api/me", bad)).statusCode).toBe(200);
      expect(await personZone(db, p.id)).toBe("America/Los_Angeles");
    }
    // None: nothing changed either.
    await call(p, "/api/me");
    expect(await personZone(db, p.id)).toBe("America/Los_Angeles");
    // A spelling the browser gives in another case is stored canonical.
    await call(p, "/api/me", "europe/berlin");
    expect(await stored(p.id)).toBe("Europe/Berlin");
    // Other settings on the row are left as they are.
    expect((await db.query("select notification_detail, new_notes from accounts where principal_id = $1", [p.id])).rows).toEqual([{ notification_detail: "full", new_notes: "auto" }]);
  });

  it("only for the caller's own account; many at once (`personZones`), unknown ones UTC; no log line names a zone", async () => {
    const a = await signUp(app, "tz_a");
    const b = await signUp(app, "tz_b");
    await call(a, "/api/me", "Asia/Tokyo");
    await call(b, "/api/me", "America/Los_Angeles");
    const c = await signUp(app, "tz_c");
    const zones = await personZones(db, [a.id, b.id, c.id]);
    expect([zones.get(a.id), zones.get(b.id), zones.get(c.id)]).toEqual(["Asia/Tokyo", "America/Los_Angeles", "UTC"]);
    expect(lines.join("\n")).not.toMatch(/Asia\/Tokyo|America\/Los_Angeles|Europe\/Berlin|Mars\/Olympus/);
  });

  it("the same zone again takes no lock: a start is not held up by another transaction that holds the account row (a settlement's)", async () => {
    const p = await signUp(app, "tz_nolock");
    await call(p, "/api/me", "Asia/Tokyo");
    const said = (zone: string) => ({ headers: { [TIME_ZONE_HEADER]: zone } }) as unknown as FastifyRequest;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.tx(async (t) => {
      await t.query("select 1 from accounts where principal_id = $1 for update", [p.id]);
      locked();
      await held;
    });
    await isLocked;
    try {
      const noted = noteTimeZone(db, said("Asia/Tokyo"), p.id).then(() => "noted");
      expect(await Promise.race([noted, new Promise((r) => setTimeout(() => r("waited"), 2_000))])).toBe("noted");
    } finally {
      release();
      await holder;
    }
    // A changed zone is still written (after the holder), and a person with no settings row yet gets one with the zone.
    await noteTimeZone(db, said("America/Los_Angeles"), p.id);
    expect(await stored(p.id)).toBe("America/Los_Angeles");
    const fresh = await signUp(app, "tz_norow");
    await db.query("delete from accounts where principal_id = $1", [fresh.id]);
    await noteTimeZone(db, said("Europe/Berlin"), fresh.id);
    expect(await stored(fresh.id)).toBe("Europe/Berlin");
  });

  it("read inside a caller's transaction on a schema without the column (090's Down): UTC, and the transaction goes on", async () => {
    const p = await signUp(app, "tz_nocol");
    await call(p, "/api/me", "Asia/Tokyo");
    const ROLLBACK = new Error("rolled back on purpose");
    await expect(
      db.tx(async (t) => {
        // (DDL is transactional: the column is back once this rolls back.)
        await t.query("alter table accounts drop column time_zone");
        expect((await personZones(t, [p.id])).get(p.id)).toBe(UNKNOWN_ZONE);
        // The caller's next statement runs (a caught error would have left the transaction aborted: 25P02).
        expect((await t.query<{ one: number }>("select 1 as one")).rows).toEqual([{ one: 1 }]);
        throw ROLLBACK;
      }),
    ).rejects.toBe(ROLLBACK);
    expect(await personZone(db, p.id)).toBe("Asia/Tokyo");
  });
});
