import { describe, expect, it, vi } from "vitest";
import { ApiError, createApi } from "../src/kit/api.js";
import { LOST, fakeServer } from "./fake-server.js";

/** The admin host's client (src/kit/api.js): same origin only, cookies by the browser, refusals as plain Chinese lines. */
describe("the API client", () => {
  it("talks to /api/admin/* on its own origin only, with the browser's cookies and no redirect followed", async () => {
    const server = fakeServer({ "GET /api/admin/me": () => ({ json: { ok: 1 } }) });
    const api = createApi({ fetchImpl: server.fetchImpl });
    expect(await api.get("/api/admin/me")).toEqual({ ok: 1 });
    expect(server.calls[0].init).toMatchObject({ method: "GET", credentials: "same-origin", redirect: "manual" });
    // The browser sets Origin itself on a same-origin POST: nothing here forges it.
    expect(Object.keys(server.calls[0].init.headers)).not.toContain("origin");
    await expect(api.get("https://elsewhere.example/api/admin/me")).rejects.toThrow(/not an admin path/);
    await expect(api.get("/api/me")).rejects.toThrow(/not an admin path/);
  });

  it("shows words that did not open without the service's own mark, which a browser draws as an empty box", async () => {
    const server = fakeServer({ "GET /api/admin/me": () => ({ json: { text: "（这段内容打不开了）\uFDD2" } }) });
    expect(await createApi({ fetchImpl: server.fetchImpl }).get("/api/admin/me")).toEqual({ text: "（这段内容打不开了）" });
  });

  it("marks a request the app makes by itself, so it never moves the idle clock", async () => {
    const server = fakeServer({ "GET /api/admin/session": () => ({ json: {} }) });
    const api = createApi({ fetchImpl: server.fetchImpl });
    await api.get("/api/admin/session", { background: true });
    await api.get("/api/admin/session");
    expect(server.calls[0].init.headers["x-admin-background"]).toBe("1");
    expect(server.calls[1].init.headers["x-admin-background"]).toBeUndefined();
  });

  it("a refusal: its code, the values beside it and ONE plain line — the service's sentence when it sent one", async () => {
    const server = fakeServer({
      "POST /api/admin/commands/account.takeBack": () => ({ status: 409, json: { error: "over_unreserved", n: "70", held: "30", message: "余额里有 30 点被正在进行的回复占用，现在最多能收回 70 点" } }),
      "POST /api/admin/commands/invite.revoke": () => ({ status: 409, json: { error: "ambiguous" } }),
      "POST /api/admin/commands/x.y": () => ({ status: 418, json: { error: "teapot_thing" } }),
    });
    const api = createApi({ fetchImpl: server.fetchImpl });
    const a = await api.command("account.takeBack", {}).catch((e) => e);
    expect(a).toBeInstanceOf(ApiError);
    expect(a).toMatchObject({ status: 409, code: "over_unreserved", values: { n: "70", held: "30" }, line: "余额里有 30 点被正在进行的回复占用，现在最多能收回 70 点", uncertain: false });
    expect(await api.command("invite.revoke", {}).catch((e) => e.line)).toBe("这个编号对应不止一个邀请码，请多输入几位");
    expect(await api.command("x.y", {}).catch((e) => e.line)).toBe("出错了（teapot_thing），请稍后再试");
  });

  it("a lost answer (the network, a 5xx, a page that is not JSON) is uncertain, never a refusal", async () => {
    const server = fakeServer({
      "POST /api/admin/commands/a.lost": () => LOST,
      "POST /api/admin/commands/a.bad": () => ({ status: 502, json: undefined }),
      "POST /api/admin/commands/a.failed": () => ({ status: 500, json: { error: "internal" } }),
    });
    const api = createApi({ fetchImpl: server.fetchImpl });
    for (const name of ["a.lost", "a.bad", "a.failed"]) {
      const e = await api.command(name, {}).catch((x) => x);
      expect([name, e.uncertain]).toEqual([name, true]);
    }
  });

  it("a session gone (401 unauthenticated / session_expired) tells the app; a wrong code at a sign-in step does not", async () => {
    const onSignedOut = vi.fn();
    const server = fakeServer({
      "GET /api/admin/me": () => ({ status: 401, json: { error: "session_expired" } }),
      "POST /api/admin/auth/two-factor/verify-totp": () => ({ status: 401, json: { error: "invalid_code" } }),
    });
    const api = createApi({ fetchImpl: server.fetchImpl, onSignedOut });
    expect(await api.get("/api/admin/me").catch((e) => e.line)).toBe("登录已超时，请重新登录");
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(await api.post("/api/admin/auth/two-factor/verify-totp", {}).catch((e) => e.line)).toBe("验证码不对或已过期，请重新输入");
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });
});
