import { afterEach, describe, expect, it } from "vitest";
import { deviceOf } from "../src/accounts/devices.ts";
import { api, cookieHeaderFrom, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/** 「登录的设备」 (src/accounts/devices.ts): where a person is signed in, and ending all of it but the device they are on. */
const { app, db } = useApp({ agentWorker: false });
afterEach(() => closeAllSockets());

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 HaiyoApp/0.1.0";

interface Device {
  id: string;
  current: boolean;
  system: string | null;
  browser: string | null;
  app: boolean;
  inUse: boolean;
  lastUsedAt: string;
}
const list = async (who: { cookie: string }) => (await api<{ devices: Device[] }>(app, who, "GET", "/api/me/devices")).json.devices;
/** `who` signed in on another device. */
async function signInOn(who: Actor, userAgent: string): Promise<Actor> {
  const res = await app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { "user-agent": userAgent }, payload: { email: who.email, password: who.password } });
  expect(res.statusCode).toBe(200);
  return { ...who, cookie: cookieHeaderFrom(res.headers["set-cookie"]) };
}
const idOf = async (who: { cookie: string }) => (await list(who)).find((d) => d.current)!.id;
const signedIn = async (who: { cookie: string }) => (await api(app, who, "GET", "/api/me")).status === 200;

describe("what a User-Agent says", () => {
  it.each([
    ["Chrome on Windows", CHROME, { system: "windows", browser: "chrome", app: false }],
    ["Edge on Windows", `${CHROME} Edg/143.0.0.0`, { system: "windows", browser: "edge", app: false }],
    ["Safari on a Mac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15", { system: "mac", browser: "safari", app: false }],
    ["Firefox on Linux", "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0", { system: "linux", browser: "firefox", app: false }],
    ["Chrome on Android", "Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36", { system: "android", browser: "chrome", app: false }],
    ["the app on an iPhone", PHONE, { system: "iphone", app: true }],
    ["the app on an iPad, which calls itself a Mac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) HaiyoApp/0.1.0", { system: "ipad", app: true }],
    ["something else", "curl/8.11.0", { system: null, browser: null, app: false }],
    ["nothing", null, { system: null, browser: null, app: false }],
  ])("%s", (_name, userAgent, said) => {
    expect(deviceOf(userAgent)).toMatchObject(said);
  });
});

describe("GET /api/me/devices", () => {
  it("lists my own devices, this one first, then those in use, then by when they were last used; never a token, an address or the User-Agent", async () => {
    const a = await signUp(app, "lister");
    const phone = await signInOn(a, PHONE);
    const desk = await signInOn(a, CHROME);
    const old = await signInOn(a, "curl/8.11.0");
    await signUp(app, "somebody_else");
    const [phoneId, deskId, oldId] = [await idOf(phone), await idOf(desk), await idOf(old)];
    await db.query(`update "session" set "updatedAt" = now() - interval '3 days' where id = $1`, [oldId]);
    await db.query(`update "session" set "updatedAt" = now() - interval '5 days' where id = $1`, [phoneId]);
    const first = await idOf(a);
    await db.query(`update "session" set "updatedAt" = now() - interval '9 days' where id = $1`, [first]);
    await connect(app, phone);

    const res = await api<{ devices: Device[] }>(app, a, "GET", "/api/me/devices");
    expect(res.status).toBe(200);
    const devices = res.json.devices;
    expect(devices.map((d) => d.id)).toEqual([first, phoneId, deskId, oldId]);
    expect(devices.map((d) => [d.current, d.inUse])).toEqual([[true, false], [false, true], [false, false], [false, false]]);
    expect(devices[1]).toMatchObject({ system: "iphone", app: true });
    expect(devices[2]).toMatchObject({ system: "windows", browser: "chrome", app: false });
    expect(devices[3]).toMatchObject({ system: null, browser: null, app: false });
    for (const d of devices) {
      expect(Object.keys(d).sort()).toEqual(["app", "browser", "current", "id", "inUse", "lastUsedAt", "system"]);
      expect(new Date(d.lastUsedAt).toISOString()).toBe(d.lastUsedAt);
    }
    const said = JSON.stringify(res.json);
    const { rows } = await db.query<{ token: string; userAgent: string; ipAddress: string }>('select token, "userAgent", "ipAddress" from "session"');
    expect(rows).toHaveLength(5);
    for (const s of rows) for (const secret of [s.token, s.userAgent, s.ipAddress].filter(Boolean)) expect(said).not.toContain(secret);
  });

  it("leaves out one that has run out, and asks for a session", async () => {
    const a = await signUp(app, "expired_one");
    const other = await signInOn(a, CHROME);
    await db.query(`update "session" set "expiresAt" = now() - interval '1 second' where id = $1`, [await idOf(other)]);
    expect((await list(a)).map((d) => d.current)).toEqual([true]);
    expect((await api(app, null, "GET", "/api/me/devices")).status).toBe(401);
  });
});

describe("ending a device", () => {
  it("signs it out at once: its socket closes, its pushes stop, the others stay", async () => {
    const a = await signUp(app, "ender");
    const [lost, kept] = [await signInOn(a, PHONE), await signInOn(a, CHROME)];
    expect((await api(app, lost, "POST", "/api/push/devices", { token: "a1".repeat(32), env: "production" })).status).toBe(200);
    expect((await api(app, kept, "POST", "/api/push/devices", { token: "b2".repeat(32), env: "production" })).status).toBe(200);
    const [socket, other] = [await connect(app, lost), await connect(app, kept)];

    expect(await api(app, a, "DELETE", `/api/me/devices/${await idOf(lost)}`)).toEqual({ status: 200, json: { ok: true } });
    await socket.closed;
    expect(other.isClosed).toBe(false);
    expect([await signedIn(lost), await signedIn(kept), await signedIn(a)]).toEqual([false, true, true]);
    expect((await db.query<{ token: string }>("select token from push_devices")).rows).toEqual([{ token: "b2".repeat(32) }]);
    expect(await list(a)).toHaveLength(2);
  });

  it("is refused alike for the device one is on, for somebody else's, and for one that is not there", async () => {
    const [a, b] = [await signUp(app, "asks"), await signUp(app, "is_asked")];
    const missing = { status: 404, json: { error: "not_found" } };
    for (const id of [await idOf(a), await idOf(b), "no-such-session"]) expect(await api(app, a, "DELETE", `/api/me/devices/${id}`)).toEqual(missing);
    expect([await signedIn(a), await signedIn(b)]).toEqual([true, true]);
  });

  it("end-others ends all but this one, and nobody else's", async () => {
    const [a, b] = [await signUp(app, "sweeps"), await signUp(app, "bystander")];
    const others = [await signInOn(a, PHONE), await signInOn(a, CHROME)];
    const sockets = await Promise.all(others.map((o) => connect(app, o)));
    const mine = await connect(app, a);
    expect(await api(app, a, "POST", "/api/me/devices/end-others")).toEqual({ status: 200, json: { ok: true } });
    await Promise.all(sockets.map((s) => s.closed));
    expect(mine.isClosed).toBe(false);
    expect(await Promise.all([a, b, ...others].map(signedIn))).toEqual([true, true, false, false]);
    expect((await list(a)).map((d) => d.current)).toEqual([true]);
  });
});
