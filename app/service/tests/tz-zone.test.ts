import { describe, expect, it } from "vitest";
import { ianaZone, personZone, personZones, TIME_ZONE_HEADER, UNKNOWN_ZONE } from "../src/accounts/zone.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * A person's time zone (task TZ; the owner's decision of 2026-12-07: the system keeps time in UTC, every person sees and hears THEIR
 * local time): the web sends its IANA zone (`X-Time-Zone`, `Intl.DateTimeFormat().resolvedOptions().timeZone`) on the calls a signed-in
 * client makes at start and at each (re)connection — `GET /api/me`, `GET /api/sync` —; it is stored on the account (migration 093,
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
});
