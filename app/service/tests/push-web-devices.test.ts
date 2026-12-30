import { randomBytes } from "node:crypto";
import { describe, expect, test } from "vitest";
import { api, cookieHeaderFrom, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { testBrowser, type TestBrowser } from "./helpers/web-push.ts";

/** A browser registered for notifications (`POST /api/push/web`): a row of the device registry like a phone's (tests/push-devices.test.ts). */
const { app, db } = useApp({ agentWorker: false });

interface Row {
  id: string;
  principal_id: string;
  session_id: string;
  token: string;
  env: string;
  p256dh: string | null;
  auth: string | null;
  app_version: string | null;
  seen: string;
}
const devices = async () => (await db.query<Row>("select id, principal_id, session_id, token, env, p256dh, auth, app_version, last_seen_at::text as seen from push_devices order by token")).rows;
const register = (who: Actor | null, b: TestBrowser) => api(app, who, "POST", "/api/push/web", { endpoint: b.endpoint, keys: b.keys });
const elsewhere = async (a: Actor): Promise<Actor> => ({ ...a, cookie: cookieHeaderFrom((await signIn(app, a.email, a.password)).headers["set-cookie"]) });
const done = { status: 200, json: { ok: true } };

describe("GET /api/site", () => {
  test("gives the key a page subscribes with", async () => {
    const { json } = await api(app, null, "GET", "/api/site");
    expect(json.webPushKey).toMatch(/^[\w-]{87}$/);
    expect(Buffer.from(json.webPushKey, "base64url")).toHaveLength(65);
  });
});

describe("POST /api/push/web", () => {
  test("binds the browser to the caller's session, its keys kept without padding", async () => {
    const a = await signUp(app, "browser_owner");
    const b = testBrowser();
    const padded = { ...b, keys: { p256dh: `${b.keys.p256dh}=`, auth: `${b.keys.auth}==` } };
    expect(await register(a, padded)).toEqual(done);
    expect(await devices()).toEqual([expect.objectContaining({ principal_id: a.id, token: b.endpoint, env: "web", ...b.keys, app_version: null })]);
  });

  test("without a session: 401, nothing stored", async () => {
    expect(await register(null, testBrowser())).toEqual({ status: 401, json: { error: "unauthenticated" } });
    expect(await devices()).toEqual([]);
  });

  test("an address that is no browser's push service is 400 push_service_unknown; malformed keys or bodies 400 invalid_request; nothing is stored", async () => {
    const a = await signUp(app, "browser_wrong");
    const good = testBrowser();
    for (const endpoint of ["https://example.com/push", "http://fcm.googleapis.com/fcm/send/a", "https://fcm.googleapis.com:8443/a", "https://127.0.0.1/a", "nonsense", "", `https://fcm.googleapis.com/${"a".repeat(2000)}`]) {
      expect([endpoint.slice(0, 40), await register(a, { ...good, endpoint })]).toEqual([endpoint.slice(0, 40), { status: 400, json: { error: "push_service_unknown" } }]);
    }
    for (const body of [
      {}, { endpoint: good.endpoint }, { endpoint: good.endpoint, keys: {} }, { endpoint: 5, keys: good.keys }, { keys: good.keys },
      { endpoint: good.endpoint, keys: { ...good.keys, auth: "short" } },
      { endpoint: good.endpoint, keys: { ...good.keys, p256dh: `B${randomBytes(64).toString("base64url")}` } },
    ]) expect([body, await api(app, a, "POST", "/api/push/web", body)]).toEqual([body, { status: 400, json: { error: "invalid_request" } }]);
    expect(await devices()).toEqual([]);
  });

  test("again with nothing changed leaves the row as it is, so that a push on its way still finds it; other keys renew it", async () => {
    const a = await signUp(app, "browser_again");
    const b = testBrowser();
    await register(a, b);
    const before = await devices();
    expect(await register(a, b)).toEqual(done);
    expect(await devices()).toEqual(before);
    const { keys } = testBrowser();
    expect(await register(a, { ...b, keys })).toEqual(done);
    const [after] = await devices();
    expect(after).toMatchObject({ id: before[0]!.id, ...keys });
    expect(after!.seen).not.toBe(before[0]!.seen);
  });

  test("a session has one device: another address takes the place of the first, and of a phone's", async () => {
    const a = await signUp(app, "browser_moves");
    const [one, two] = [testBrowser(), testBrowser()];
    await api(app, a, "POST", "/api/push/devices", { token: "a1".repeat(32), env: "production" });
    await register(a, one);
    expect((await devices()).map((d) => d.token)).toEqual([one.endpoint]);
    await register(a, two);
    expect((await devices()).map((d) => d.token)).toEqual([two.endpoint]);
    await api(app, a, "POST", "/api/push/devices", { token: "a1".repeat(32), env: "production" });
    expect(await devices()).toEqual([expect.objectContaining({ token: "a1".repeat(32), env: "production", p256dh: null, auth: null })]);
  });

  test("the address names the browser: registered from another account it moves there, and from another session of the same person too", async () => {
    const [a, c] = [await signUp(app, "browser_first"), await signUp(app, "browser_second")];
    const b = testBrowser();
    await register(a, b);
    const [first] = await devices();
    await register(c, b);
    const [moved] = await devices();
    expect(moved).toMatchObject({ principal_id: c.id, token: b.endpoint });
    expect(moved!.seen).not.toBe(first!.seen);
    await register(await elsewhere(c), b);
    const last = await devices();
    expect(last).toHaveLength(1);
    expect(last[0]!.principal_id).toBe(c.id);
    expect(last[0]!.session_id).not.toBe(moved!.session_id);
  });

  test("two browsers of one person keep a row each; signing out takes its own, DELETE /api/push/devices/current too", async () => {
    const a = await signUp(app, "browser_pair");
    const [here, there] = [testBrowser("https://fcm.googleapis.com/fcm/send/1"), testBrowser("https://updates.push.services.mozilla.com/wpush/v2/2")];
    const second = await elsewhere(a);
    await register(a, here);
    await register(second, there);
    expect((await devices()).map((d) => d.token)).toEqual([here.endpoint, there.endpoint]);
    expect(await api(app, second, "DELETE", "/api/push/devices/current")).toEqual(done);
    expect((await devices()).map((d) => d.token)).toEqual([here.endpoint]);
    expect((await api(app, a, "POST", "/api/auth/sign-out", {})).status).toBe(200);
    expect(await devices()).toEqual([]);
  });
});
